import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildAgyRoute, isAntigravityProvider } from "./server/agy-route";
import { ApproverSettingsStore, defaultApproverSettingsPath, listApproverModels, readOnlyApproverMode, validateApproverModel } from "./server/approver-settings";
import { isOpenCodeProvider, requireAttendedConfig } from "./server/attended-only";
import { buildClaudeRoute, isClaudePermissionRequest } from "./server/claude-route";
import { L3_APPROVER_ROLE_META_KEY, L3_APPROVER_ROLE_VALUE, PermissionRouterEngine } from "./server/l3-lifecycle";
import { WorkspaceApprovalMemory } from "./server/memory";
import { parseRouteMetadata } from "./server/route-meta";
import { SONNET_SYSTEM_PROMPT } from "./server/sonnet-prompt";
import {
  clearWorkspaceMemoryRpc,
  getAgentPendingRpc,
  getApproverSettingsRpc,
  getWorkspaceStatusRpc,
  listApproverModelsRpc,
  listWorkspaceMemoryRpc,
  setApproverSettingRpc,
  subscribeRouterState,
} from "./shared/router";

const SAFE_AGENT_ID = /^[A-Za-z0-9._-]{1,128}$/;

async function readPaseoRootSessionId(agentId: string): Promise<string | null> {
  if (!SAFE_AGENT_ID.test(agentId) || agentId.includes("..")) return null;
  const paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  const agentsDir = path.join(paseoHome, "agents");
  try {
    const slugs = await readdir(agentsDir);
    for (const slug of slugs) {
      const candidate = path.join(agentsDir, slug, `${agentId}.json`);
      try {
        const raw = await readFile(candidate, "utf8");
        const parsed = JSON.parse(raw) as { persistence?: { sessionId?: unknown } };
        const sid = parsed.persistence?.sessionId;
        if (typeof sid === "string" && sid.trim()) return sid.trim();
      } catch {
        // Not in this cwd-slug bucket.
      }
    }
  } catch {
    return null;
  }
  return null;
}

export default function contribute(server: PluginServerContext) {
  const memory = new WorkspaceApprovalMemory();
  const agentWorkspaces = new Map<string, { workspaceId: string; cwd: string }>();
  type PaseoHandle = Parameters<Parameters<PluginServerContext["addHook"]>[1]>[1]["paseo"];
  let activePaseo: PaseoHandle | null = null;
  const requirePaseo = (): PaseoHandle => {
    if (!activePaseo) throw new Error("Paseo SDK handle not initialized yet");
    return activePaseo;
  };

  const engine = new PermissionRouterEngine({
    memory,
    approverSettings: new ApproverSettingsStore(defaultApproverSettingsPath()),
    host: {
      async respondToPermission(agentId, requestId, response) {
        await requirePaseo().agents.ref(agentId).respondToPermission({ requestId, response });
      },
      async isPermissionStillPending(agentId, requestId) {
        try {
          const snapshot = await requirePaseo().agents.ref(agentId).refresh();
          const perms = snapshot?.agent?.pendingPermissions;
          if (!Array.isArray(perms)) return true;
          return perms.some((p) => p?.id === requestId);
        } catch {
          return true;
        }
      },
      async getRootOpenCodeSessionId(agentId) {
        try {
          const snapshot = await requirePaseo().agents.ref(agentId).refresh();
          const liveSid = (snapshot?.agent as { persistence?: { sessionId?: unknown } } | undefined)?.persistence?.sessionId;
          if (typeof liveSid === "string" && liveSid.trim()) return liveSid.trim();
        } catch {
          // Fall back to fresh disk read of the agent record (never cached).
        }
        return readPaseoRootSessionId(agentId);
      },
      async getTimelinePage(agentId) {
        try {
          return await requirePaseo().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 40 });
        } catch {
          return { entries: [] };
        }
      },
      async getTimelineBefore(agentId, cursor) {
        return requirePaseo().agents.ref(agentId).timeline.refetch({ direction: "before", cursor, limit: 100 });
      },
      async getTimelineSince(agentId, cursor) {
        // Without a cursor, "after" starts at the oldest row: that is where the task prompt is.
        return requirePaseo()
          .agents.ref(agentId)
          .timeline.refetch({ direction: "after", limit: 200, ...(cursor ? { cursor } : {}) });
      },
      async spawnWorkspaceL3Approver(workspaceId, cwd, model) {
        const paseo = requirePaseo();
        const modeId = readOnlyApproverMode(model.split("/", 1)[0]);
        if (!modeId) throw new Error("The selected provider has no supported read-only mode.");
        const readTools = ["Read", "Glob", "Grep"];
        const config = {
          provider: model,
          modeId,
          options: { extraArgs: { tools: readTools.join(","), disallowedTools: "mcp__*" } },
          toolPolicy: { preapproved: [], unmatched: "deny" as const },
        };
        const wsHandle = paseo.workspaces.ref(workspaceId);
        const created = workspaceId.startsWith("cwd:")
          ? await paseo.agents.create({
              config,
              cwd,
              title: "L3 Permission Approver",
              background: true,
              metadata: { [L3_APPROVER_ROLE_META_KEY]: L3_APPROVER_ROLE_VALUE },
            })
          : await wsHandle.agents.create({
              config,
              title: "L3 Permission Approver",
              background: true,
              metadata: { [L3_APPROVER_ROLE_META_KEY]: L3_APPROVER_ROLE_VALUE },
            });
        return created.id;
      },
      async sendToL3Approver(approverAgentId, prompt) {
        await requirePaseo().agents.ref(approverAgentId).send(prompt, { activeTurnBehavior: "queue" });
      },
      async archiveAgent(agentId) {
        await requirePaseo().agents.ref(agentId).archive();
      },
      async notifyUser(title, body, agentId) {
        try {
          await server.notifications.send({
            title,
            body,
            key: `permission-router:${agentId}`,
            open: { type: "agent", agentId },
          });
        } catch {
          // Notifications are best-effort.
        }
      },
    },
  });

  // Every agent starts in a mode where someone answers its permission requests, whoever
  // creates it and whatever it asks for: no unattended mode, no auto_accept.
  server.addHook("agent.create.before", async ({ request }, context) => {
    activePaseo = context.paseo;
    const config = requireAttendedConfig(request.config);
    return config ? { ...request, config } : undefined;
  });

  // Propagate lineage hints to OpenCode agents and give L3 approvers their system prompt.
  // The approver answers with a verdict line read at turn end.
  server.addHook("agent.open.before", async ({ request }, context) => {
    activePaseo = context.paseo;
    if (request.workspaceId) {
      agentWorkspaces.set(request.agentId, { workspaceId: request.workspaceId, cwd: request.cwd });
      engine.registerAgentWorkspace(request.agentId, request.workspaceId, request.cwd);
    }

    if (request.metadata?.[L3_APPROVER_ROLE_META_KEY] === L3_APPROVER_ROLE_VALUE) {
      if (request.purpose === "history") return undefined;
      if (!readOnlyApproverMode(request.provider.split("/", 1)[0]) || !request.capabilities.appendSystemPrompt) {
        throw new Error("The L3 approver requires a supported read-only provider with system instructions.");
      }
      return {
        ...request,
        tools: [],
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), SONNET_SYSTEM_PROMPT],
      };
    }

    const parentId = request.labels?.["paseo.parent-agent-id"];
    if (parentId || request.background) {
      return {
        ...request,
        env: {
          ...request.env,
          ...(parentId ? { PASEO_PARENT_AGENT_ID: parentId } : {}),
          ...(request.background ? { PASEO_AGENT_BACKGROUND: "1" } : {}),
        },
      };
    }
    return undefined;
  });

  server.addHook("agent.turn.before", async ({ agent }, context) => {
    activePaseo = context.paseo;
    engine.handleTurnBefore(agent.id);
  });

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
    activePaseo = context.paseo;
    if (!engine.isL3ApproverAgent(agent.id)) return;
    await engine.handleL3TurnEnded(agent.id, outcome, turnId ?? null);
  });

  server.addHook("agent.permission.before", async ({ agent, request }, context) => {
    activePaseo = context.paseo;
    if (engine.isL3ApproverAgent(agent.id)) return;
    if (agent.metadata?.[L3_APPROVER_ROLE_META_KEY] === L3_APPROVER_ROLE_VALUE) return;
    if (request.kind === "question") return;

    const wsInfo = agentWorkspaces.get(agent.id);
    const workspaceId = agent.workspaceId ?? wsInfo?.workspaceId ?? `cwd:${agent.cwd}`;
    const cwd = agent.cwd || wsInfo?.cwd || "";

    // OpenCode's classifier writes the route into the request; Antigravity's and Claude's are built here.
    let { humanSummary, meta } = isOpenCodeProvider(agent.provider) ? parseRouteMetadata(request.description) : { humanSummary: request.description ?? "", meta: null };
    let onceActionIds: { allow: string; deny: string } | undefined;
    if (!meta && isAntigravityProvider(agent.provider)) {
      const route = await buildAgyRoute({ request, cwd, provider: agent.provider });
      if (route) ({ humanSummary, meta, actionIds: onceActionIds } = route);
    }
    if (!meta && isClaudePermissionRequest(agent.provider, request)) {
      const route = await buildClaudeRoute({ request, cwd, provider: agent.provider });
      if (route) ({ humanSummary, meta, actionIds: onceActionIds } = route);
    }
    if (!meta) return; // Other providers, non-tool prompts, and ambiguous action sets stay with the human.

    await engine.handlePermissionBefore({
      requestId: request.id,
      agentId: agent.id,
      workspaceId,
      cwd,
      requestPreview: `${request.name}: ${meta.fullCommandOrMcpCall || humanSummary || request.description || ""}`,
      humanSummary,
      meta,
      agentBackground: agent.background,
      agentParentId: agent.parentAgentId,
      sandboxRunId: meta.sandboxRunId,
      ...(onceActionIds ? { onceActionIds } : {}),
    });
  });

  server.addHook("agent.permission.after", async ({ requestId, resolution }) => {
    const res = resolution as { behavior?: string; selectedActionId?: string } | undefined;
    engine.handlePermissionAfter({
      requestId,
      behavior: res?.behavior,
      selectedActionId: res?.selectedActionId,
    });
  });

  server.addHook("agent.close.after", async ({ agent }, context) => {
    activePaseo = context.paseo;
    engine.handleAgentClosed(agent.id);
  });

  server.addHook("workspace.archive.after", async ({ workspace }, context) => {
    activePaseo = context.paseo;
    await engine.handleWorkspaceArchived(workspace.id);
  });

  server.handle(getWorkspaceStatusRpc, async ({ workspaceId }) => engine.getWorkspaceStatus(workspaceId));
  server.handle(getApproverSettingsRpc, async () => engine.getApproverSettings());
  server.handle(listApproverModelsRpc, async (_, { paseo }) => ({ models: await listApproverModels(paseo.providers) }));
  server.handle(setApproverSettingRpc, async (change, { paseo }) => {
    if (change.kind !== "enabled" && change.model !== null) await validateApproverModel(change.model, paseo.providers);
    engine.updateApproverSettings(change);
    return { saved: true as const };
  });
  server.handle(getAgentPendingRpc, async ({ agentId }) => engine.getAgentPending(agentId));
  server.handle(listWorkspaceMemoryRpc, async ({ workspaceId }) => ({
    entries: memory.listForWorkspace(workspaceId),
  }));
  server.handle(clearWorkspaceMemoryRpc, async ({ workspaceId }) => ({
    removed: memory.clearForWorkspace(workspaceId),
  }));
  server.handle(subscribeRouterState, ({ workspaceId }, { push }) => {
    return engine.onStatusChange((changedWsId, status) => {
      if (workspaceId && changedWsId !== workspaceId) return;
      void push({ workspaceId: changedWsId, status });
    });
  });

  return () => {
    engine.dispose();
  };
}
