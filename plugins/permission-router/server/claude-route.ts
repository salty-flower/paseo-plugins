// Builds route metadata for Claude Code permission requests on the host.
//
// OpenCode's classifier plugin runs L1 and L2 inside OpenCode and writes the route into the
// request. Claude Code has no such OpenCode plugin: its own permission mode (including Auto Mode)
// acts first, and a permission prompt reaches Paseo only after Claude declined to auto-approve it.
// The router therefore runs the same deterministic L1 here on Claude tool prompts, while leaving
// non-tool prompts (`ExitPlanMode`, `EnterPlanMode`, `AskUserQuestion`) directly with the human.

import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { type AgyPermissionAction, type OnceActionIds, pickOnceActions } from "./agy-route";
import { RUNTIME_POLICY } from "./compiled-policy";
import { canonicalizeAction, canonicalJson } from "./l1/canonicalizer.js";
import { inspectExecutionTargets } from "./l1/dirty-check.js";
import { evaluateHardFloor, isCredentialPath } from "./l1/hard-floor.js";
import type { ParsedRouteMeta } from "./route-meta";

const MAX_WIRE_PAYLOAD_BYTES = 16_384;
const MAX_WIRE_SUBCOMMANDS = 64;
const MAX_L2_REASON_CHARS = 1_000;
const DIRTY_CHECK_BUDGET_MS = 1_200;

/** `claude` and configured Claude variants (`claude-mix`, `claude-unsandboxed`, etc.), with or without a `/model` suffix. */
const CLAUDE_PROVIDER = /^claude(?:-[a-z0-9-]+)?(?:\/|$)/;

/** Claude mode/interaction prompts that must always stay directly with the human. */
const NON_TOOL_PROMPT_NAMES = new Set(["ExitPlanMode", "EnterPlanMode", "AskUserQuestion"]);

const READ_LIKE_TOOLS: Record<string, "read" | "glob" | "grep" | "ls"> = {
  Read: "read",
  Glob: "glob",
  Grep: "grep",
  LS: "ls",
};

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "NotebookEdit"]);

/** Path and UI-presentation keys excluded when extracting a file mutation payload. */
const MUTATION_OMIT_KEYS = new Set(["file_path", "notebook_path", "path", "toolSummary", "toolAction"]);

const MCP_NAME_PATTERN = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/;

export interface ClaudePermissionRequest {
  id: string;
  provider?: string;
  kind?: string;
  name?: string;
  title?: string;
  description?: string;
  mcp?: { server?: string; tool?: string };
  input?: Record<string, unknown>;
  detail?: Record<string, unknown>;
  actions?: AgyPermissionAction[];
  /** Paseo's Claude provider sets `toolUseId`, matching the worker timeline's `callId`. */
  metadata?: Record<string, unknown>;
}

export interface ClaudeRoute {
  humanSummary: string;
  meta: ParsedRouteMeta;
  actionIds?: OnceActionIds;
}

export function isClaudeProvider(provider: unknown): boolean {
  return typeof provider === "string" && CLAUDE_PROVIDER.test(provider);
}

/**
 * Identifies permission requests emitted by Paseo's Claude provider adapter.
 * Rejects non-Claude `request.provider` values even if `agentProvider` has a `claude-*` name.
 */
export function isClaudePermissionRequest(agentProvider: unknown, request?: { provider?: unknown } | null): boolean {
  const reqProvider = request?.provider;
  if (reqProvider === "claude") return true;
  if (reqProvider !== undefined) return false;
  return isClaudeProvider(agentProvider);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function trimmed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t ? t : null;
}

function record(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      return record(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return null;
}

function expandHome(target: string): string {
  if (target === "~") return os.homedir();
  if (target.startsWith("~/")) return path.join(os.homedir(), target.slice(2));
  return target;
}

function resolveAgainstCwd(cwd: string, target: string): string {
  return path.resolve(cwd || "/", expandHome(target));
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function clampText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : stripUndefined(item)));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, stripUndefined(v)]),
    );
  }
  return value;
}

function extractMutationPayload(input: Record<string, unknown>, detail: Record<string, unknown>): Record<string, unknown> {
  const fromInput = stripUndefined(Object.fromEntries(Object.entries(input).filter(([k, v]) => !MUTATION_OMIT_KEYS.has(k) && v !== undefined))) as Record<string, unknown>;
  if (Object.keys(fromInput).length > 0) return fromInput;
  const fromDetail: Record<string, unknown> = {};
  for (const key of ["content", "oldString", "newString", "unifiedDiff"] as const) {
    if (detail[key] !== undefined) fromDetail[key] = stripUndefined(detail[key]);
  }
  return fromDetail;
}

function formatFileMutationDetail(resources: string[], mutation: Record<string, unknown>): string | undefined {
  if (Object.keys(mutation).length === 0) return undefined;
  const serialized = canonicalJson(mutation);
  return resources.length > 0 ? `${resources.join(", ")} ${serialized}` : serialized;
}

interface DescribedCall {
  action: string;
  resources: string[];
  metadata: Record<string, unknown>;
  fullCommand: string | null;
  mcpInput: Record<string, unknown> | null;
  credentialCandidates: string[];
  displayDetail?: string;
}

function describeCall(request: ClaudePermissionRequest, cwd: string): DescribedCall {
  const input = record(request.input) ?? {};
  const detail = record(request.detail) ?? {};
  const name = trimmed(request.name) ?? "";

  const mcpServer = trimmed(request.mcp?.server);
  const mcpTool = trimmed(request.mcp?.tool);
  if (mcpServer && mcpTool) {
    return {
      action: `${mcpServer}_${mcpTool}`,
      resources: [],
      metadata: {},
      fullCommand: null,
      mcpInput: input,
      credentialCandidates: [],
    };
  }

  const mcpMatch = MCP_NAME_PATTERN.exec(name);
  if (mcpMatch) {
    const server = mcpMatch[1].trim();
    const tool = mcpMatch[2].trim();
    if (server && tool) {
      return {
        action: `${server}_${tool}`,
        resources: [],
        metadata: {},
        fullCommand: null,
        mcpInput: input,
        credentialCandidates: [],
      };
    }
  }

  if (name === "Bash" || name === "Shell" || detail.type === "shell") {
    const command = str(input.command) ?? str(detail.command) ?? "";
    return {
      action: "bash",
      resources: [],
      metadata: {},
      fullCommand: command,
      mcpInput: null,
      credentialCandidates: [],
    };
  }

  const readAction = READ_LIKE_TOOLS[name];
  if (readAction) {
    const target = str(input.file_path) ?? str(input.path) ?? str(detail.filePath);
    const resources = target ? [resolveAgainstCwd(cwd, target)] : [];
    const credentialCandidates = [...resources];

    if (readAction === "glob" || readAction === "grep") {
      const pattern = str(input.pattern) ?? str(detail.query);
      const glob = str(input.glob);
      const fileType = str(input.type);
      const baseDir = resources[0] ?? (cwd || "/");
      for (const qualifier of [pattern, glob]) {
        if (qualifier) {
          const expanded = expandHome(qualifier);
          credentialCandidates.push(expanded, path.resolve(baseDir, expanded));
        }
      }
      const metadata: Record<string, unknown> = {
        ...(pattern ? { pattern } : {}),
        ...(glob ? { glob } : {}),
        ...(fileType ? { type: fileType } : {}),
      };
      const displayDetail = resources.length > 0 && pattern ? `${resources.join(", ")} (${pattern})` : resources.length === 0 && pattern ? pattern : undefined;
      return {
        action: readAction,
        resources,
        metadata: resources.length === 0 && Object.keys(metadata).length === 0 && Object.keys(input).length > 0 ? input : metadata,
        fullCommand: null,
        mcpInput: null,
        credentialCandidates,
        ...(displayDetail ? { displayDetail } : {}),
      };
    }

    return {
      action: readAction,
      resources,
      metadata: resources.length === 0 && Object.keys(input).length > 0 ? input : {},
      fullCommand: null,
      mcpInput: null,
      credentialCandidates,
    };
  }

  if (EDIT_TOOLS.has(name)) {
    const target = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path) ?? str(detail.filePath);
    const resources = target ? [resolveAgainstCwd(cwd, target)] : [];
    const mutation = extractMutationPayload(input, detail);
    const metadata = Object.keys(mutation).length > 0 ? mutation : resources.length === 0 && Object.keys(input).length > 0 ? (stripUndefined(input) as Record<string, unknown>) : {};
    const displayDetail = formatFileMutationDetail(resources, metadata);
    return {
      action: "edit",
      resources,
      metadata,
      fullCommand: null,
      mcpInput: null,
      credentialCandidates: [...resources],
      ...(displayDetail ? { displayDetail } : {}),
    };
  }

  if (name === "Write") {
    const target = str(input.file_path) ?? str(input.path) ?? str(detail.filePath);
    const resources = target ? [resolveAgainstCwd(cwd, target)] : [];
    const mutation = extractMutationPayload(input, detail);
    const metadata = Object.keys(mutation).length > 0 ? mutation : resources.length === 0 && Object.keys(input).length > 0 ? (stripUndefined(input) as Record<string, unknown>) : {};
    const displayDetail = formatFileMutationDetail(resources, metadata);
    return {
      action: "write",
      resources,
      metadata,
      fullCommand: null,
      mcpInput: null,
      credentialCandidates: [...resources],
      ...(displayDetail ? { displayDetail } : {}),
    };
  }

  if (name === "WebFetch") {
    const url = str(input.url) ?? str(detail.url);
    const resources = url ? [url] : [];
    return {
      action: "webfetch",
      resources,
      metadata: resources.length === 0 && Object.keys(input).length > 0 ? input : {},
      fullCommand: null,
      mcpInput: null,
      credentialCandidates: [],
    };
  }

  if (name === "WebSearch") {
    const query = str(input.query) ?? str(detail.query);
    const resources = query ? [query] : [];
    return {
      action: "websearch",
      resources,
      metadata: resources.length === 0 && Object.keys(input).length > 0 ? input : {},
      fullCommand: null,
      mcpInput: null,
      credentialCandidates: [],
    };
  }

  // Unknown tool: `claude_<name>` canonicalizes as `mcp_tool`, hashing its args and showing them to L3.
  return {
    action: `claude_${name || "unknown"}`,
    resources: [],
    metadata: {},
    fullCommand: null,
    mcpInput: input,
    credentialCandidates: [],
  };
}

/**
 * Route metadata for one Claude Code tool permission request, or `null` when the request must
 * stay directly with the human (non-tool prompts such as plan/question, or ambiguous action buttons).
 */
export async function buildClaudeRoute(input: { request: ClaudePermissionRequest; cwd: string; provider: string; policy?: unknown }): Promise<ClaudeRoute | null> {
  const { request, cwd } = input;
  if (request.kind !== undefined && request.kind !== "tool") return null;
  const name = trimmed(request.name) ?? "";
  if (NON_TOOL_PROMPT_NAMES.has(name)) return null;

  let actionIds: OnceActionIds | undefined;
  if (request.actions !== undefined && request.actions !== null) {
    if (!Array.isArray(request.actions)) return null;
    if (request.actions.length > 0) {
      const picked = pickOnceActions(request.actions);
      if (!picked) return null;
      actionIds = picked;
    }
  }

  const call = describeCall(request, cwd);
  const policy = (input.policy !== undefined ? input.policy : RUNTIME_POLICY) as {
    hardFloor?: { shellCommandAliases?: Record<string, unknown> };
  } | null;
  const envelope = canonicalizeAction({
    action: call.action,
    resources: call.resources,
    metadata: call.metadata,
    fullCommand: call.fullCommand,
    mcpInput: call.mcpInput,
    workdir: cwd,
    aliases: policy?.hardFloor?.shellCommandAliases ?? {},
  });

  let hardFloor = evaluateHardFloor(envelope, policy);
  if (!hardFloor.matched) {
    // Supplement L1 file_op checks for `ls` (normalized as `other` in canonicalizer) and Glob/Grep patterns.
    for (const candidate of call.credentialCandidates) {
      if (isCredentialPath(candidate)) {
        hardFloor = {
          matched: true,
          category: "credential_access",
          reason: `Hard Floor: credential path access (${candidate}) requires human approval.`,
        };
        break;
      }
    }
  }

  const dirty = await inspectExecutionTargets(envelope, {
    workdir: cwd,
    deadlineMs: Date.now() + DIRTY_CHECK_BUDGET_MS,
  });

  const sandboxMode = input.provider.includes("unsandboxed") ? "unsandboxed" : "sandboxed";
  const rawInput = record(request.input);
  // Disabling Claude Code's built-in sandbox widens execution authority under every Claude provider
  // (`claude`, `claude-mix`, and `*-unsandboxed` alike), so always isolate its hash and L3 command text.
  const bypassSandbox = rawInput?.dangerouslyDisableSandbox === true;
  const baseCall =
    envelope.actionType === "shell"
      ? (envelope.fullCommand ?? "")
      : envelope.actionType === "mcp_tool"
        ? `${envelope.toolName}(${envelope.canonicalArgs ?? "{}"})`
        : `${envelope.action}: ${call.displayDetail ?? envelope.resources.join(", ")}`;
  const rawFullCall = bypassSandbox ? `[claude dangerouslyDisableSandbox] ${baseCall}` : baseCall;
  const payloadHash = bypassSandbox ? sha256(`${envelope.payloadHash}\0dangerouslyDisableSandbox`) : envelope.payloadHash;

  const rawReason = trimmed(request.description);
  const l2Reason = rawReason ? clampText(rawReason, MAX_L2_REASON_CHARS) : undefined;

  const subcommands = envelope.parsedSubcommands.map((s) => ({
    head: s.head,
    subcommand: s.subcommand,
    args: s.args,
    wrappers: s.wrappers,
    isDynamic: s.isDynamic,
  }));
  const wireBytes = Buffer.byteLength(
    JSON.stringify({
      fullCommandOrMcpCall: rawFullCall,
      parsedSubcommands: subcommands,
      envAssignments: envelope.envAssignments,
      ...(l2Reason ? { l2Reason } : {}),
    }),
    "utf8",
  );
  const payloadOversized = wireBytes > MAX_WIRE_PAYLOAD_BYTES || subcommands.length > MAX_WIRE_SUBCOMMANDS;

  let routeTarget: ParsedRouteMeta["routeTarget"] = "pending_l3";
  let humanSummary = l2Reason ?? `Claude Code asked to approve ${trimmed(request.title) ?? (name || "a tool call")}.`;
  if (hardFloor.matched) {
    routeTarget = "human_only_hard_floor";
    humanSummary = hardFloor.reason ?? humanSummary;
  } else if (dirty.dirty) {
    routeTarget = "human_only_dirty";
    humanSummary = `Dirty execution target requires human approval (${dirty.dirtyPaths.map((d) => d.path).join(", ")}).`;
  } else if (payloadOversized) {
    routeTarget = "human_only_hard_floor";
    humanSummary = "Action payload exceeded safe L3 wire ceiling; escalated directly to human L4.";
  }

  const meta: ParsedRouteMeta = {
    version: 1,
    routeTarget,
    // Claude only prompts Paseo after its own mode/rules declined to auto-approve, so L3 failure must never fail open.
    boundaryClass: hardFloor.matched ? "hard_floor" : "cross_boundary",
    effectScope: "cross_sandbox_or_external",
    sandboxMode,
    sandboxRunId: null,
    sessionId: null,
    lineage: "interactive",
    lineageUnresolved: false,
    actionType: envelope.actionType,
    action: envelope.action,
    workdir: cwd,
    payloadHash,
    payloadOversized,
    fullCommandOrMcpCall: payloadOversized ? rawFullCall.slice(0, 1_024) : rawFullCall,
    parsedSubcommands: payloadOversized ? [] : subcommands,
    envAssignments: envelope.envAssignments,
    fileHashes: dirty.fileHashes,
    dirtyPaths: dirty.dirtyPaths,
    nonDirectPaths: dirty.nonDirectPaths,
    ...(hardFloor.category ? { category: hardFloor.category } : {}),
    l2Source: "claude_permission_prompt",
    ...(l2Reason ? { l2Reason } : {}),
    toolCallId: trimmed(request.metadata?.toolUseId) ?? trimmed(request.metadata?.toolCallId) ?? null,
  };
  return {
    humanSummary,
    meta,
    ...(actionIds ? { actionIds } : {}),
  };
}
