// OpenCode V2 Server Plugin: L1 Deterministic Gate + L2 System One Scorer.
// Zero runtime npm dependencies.

import { readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalizeAction } from "./canonicalizer.js";
import { inspectExecutionTargets } from "./dirty-check.js";
import { classifyBoundary, evaluateHardFloor } from "./hard-floor.js";
import { scoreWithL2 } from "./scorer.js";

const ROUTING_META_PREFIX = "[permission-route:";
const ROUTING_META_SUFFIX = "]";
const MAX_CONSECUTIVE_SOFT_DENIALS = 3;
const MAX_USER_MESSAGES = 6;
const DEFAULT_HOOK_BUDGET_MS = 5_000;
const SESSION_LOOKUP_CAP_MS = 1_000;
// Wire ceiling for untruncated L3 payloads (UTF-8 serialized bytes): if exceeded,
// NEVER truncate silently — route straight to human L4 instead.
const MAX_WIRE_PAYLOAD_BYTES = 16_384;
const MAX_WIRE_SUBCOMMANDS = 64;

function loadBundledJson(filename) {
  const full = new URL(filename, import.meta.url);
  return JSON.parse(readFileSync(full, "utf8"));
}

function defaultAuditPath() {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(stateHome, "opencode", "classifier-audit.jsonl");
}

function createAsyncAuditWriter(auditPath) {
  let chain = Promise.resolve();
  let dirReady = false;
  return (record) => {
    const line = `${JSON.stringify(record)}\n`;
    chain = chain
      .then(async () => {
        if (!dirReady) {
          await mkdir(path.dirname(auditPath), { recursive: true });
          dirReady = true;
        }
        await appendFile(auditPath, line);
      })
      .catch(() => {
        // Audit logging must never disrupt the permission gate.
      });
  };
}

function clampUserMessage(str, max) {
  if (typeof str !== "string") return "";
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

export function resolveToolWorkdir(baseDirectory, toolWorkdir) {
  if (typeof toolWorkdir !== "string" || !toolWorkdir.trim()) return baseDirectory;
  const expanded = toolWorkdir === "~" || toolWorkdir.startsWith("~/") ? path.join(os.homedir(), toolWorkdir.slice(1)) : toolWorkdir;
  return path.resolve(baseDirectory, expanded);
}

function withBudget(promise, ms, fallbackValue) {
  if (ms <= 0) return Promise.resolve(fallbackValue);
  let timer;
  return Promise.race([
    promise.catch(() => fallbackValue),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function formatRoutedMessage(humanSummary, meta) {
  return `${humanSummary}\n${ROUTING_META_PREFIX}${JSON.stringify(meta)}${ROUTING_META_SUFFIX}`;
}

async function extractSessionEvidence(ctx, sessionID, toolCallId, budgetMs) {
  let fullCommand = null;
  let toolWorkdir = null;
  let mcpInput = null;
  let toolPartId = null;
  const userMessages = [];
  let lastUserMessageId = null;

  const messages = await withBudget(
    Promise.resolve().then(() => ctx.session.context({ sessionID })),
    budgetMs,
    null,
  );

  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (msg?.type === "user" && typeof msg.text === "string" && msg.text.trim()) {
        userMessages.push(clampUserMessage(msg.text.trim(), 1_200));
        lastUserMessageId = msg.id ?? lastUserMessageId;
      }
      if (toolCallId && msg?.type === "assistant" && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part?.type === "tool" && (part.id === toolCallId || part.callID === toolCallId)) {
            // Paseo's timeline keys the call by the part's `id`.
            if (typeof part.id === "string") toolPartId = part.id;
            const inp = part.state?.input ?? part.input;
            if (inp && typeof inp === "object") {
              if (typeof inp.command === "string") fullCommand = inp.command;
              if (typeof inp.workdir === "string") toolWorkdir = inp.workdir;
              mcpInput = inp;
            }
          }
        }
      }
    }
  }

  return {
    fullCommand,
    toolWorkdir,
    mcpInput,
    toolPartId,
    userIntentSlice: userMessages.slice(-MAX_USER_MESSAGES),
    lastUserMessageId,
  };
}

/**
 * Resolves structural lineage fail-closed with an immutable per-session cache:
 * `session.parentID` never changes for a session's lifetime, so once resolved every
 * subsequent call is O(1) zero-I/O. If a first lookup times out, returns
 * `{ lineage: "unattended", lineageUnresolved: true }` while letting the in-flight
 * lookup populate the cache in the background for later calls.
 */
async function resolveLineage(ctx, sessionID, budgetMs, cache) {
  if (process.env.PASEO_AGENT_BACKGROUND === "1" || process.env.PASEO_PARENT_AGENT_ID) {
    return { lineage: "unattended", lineageUnresolved: false };
  }
  const cached = cache.get(sessionID);
  if (cached !== undefined) {
    return { lineage: cached, lineageUnresolved: false };
  }
  const pendingLookup = Promise.resolve()
    .then(() => ctx.session.get({ sessionID }))
    .then((session) => {
      const info = session?.data ?? session;
      if (!info || typeof info !== "object") return undefined;
      const resolved = info.parentID ? "unattended" : "interactive";
      cache.set(sessionID, resolved);
      return resolved;
    })
    .catch(() => undefined);

  const resolved = await withBudget(pendingLookup, budgetMs, undefined);
  if (resolved === undefined) {
    return { lineage: "unattended", lineageUnresolved: true };
  }
  return { lineage: resolved, lineageUnresolved: false };
}

export function createClassifierPlugin({
  policy = null,
  questions = null,
  calibration = null,
  auditPath = defaultAuditPath(),
  timeoutMs = DEFAULT_HOOK_BUDGET_MS,
  inspectTargets = inspectExecutionTargets,
} = {}) {
  return {
    id: "permission-classifier",
    async setup(ctx) {
      const loadedPolicy = policy ?? loadBundledJson("policy.json");
      const loadedQuestions = questions ?? loadBundledJson("questions.json").questions;
      const loadedCalibration = calibration ?? loadBundledJson("calibration.json");
      const writeAudit = createAsyncAuditWriter(auditPath);
      const turnDenials = new Map();
      const sessionLineageCache = new Map();
      const sandboxRunId = process.env.AI_SANDBOX_RUN_ID || null;
      const sandboxMode = sandboxRunId ? "sandboxed" : "unsandboxed";
      const modelOverride = ctx.options?.model ?? null;

      const registration = await ctx.permission.hook("evaluate", async (event) => {
        if (event.effect === "deny") return;

        const startedAt = Date.now();
        const deadlineMs = startedAt + timeoutMs;
        const remainingMs = () => Math.max(0, deadlineMs - Date.now());

        const locationDir = ctx.location?.directory ?? process.cwd();
        const toolCallId = event.source?.type === "tool" ? event.source.id : null;
        const lookupBudget = Math.min(SESSION_LOOKUP_CAP_MS, remainingMs());
        const [evidence, lineageInfo] = await Promise.all([
          extractSessionEvidence(ctx, event.sessionID, toolCallId, lookupBudget),
          resolveLineage(ctx, event.sessionID, lookupBudget, sessionLineageCache),
        ]);

        const metaWorkdir = typeof event.metadata?.workdir === "string" ? event.metadata.workdir : null;
        const effectiveWorkdir = resolveToolWorkdir(locationDir, evidence.toolWorkdir ?? metaWorkdir);

        const envelope = canonicalizeAction({
          action: event.action,
          resources: event.resources,
          metadata: event.metadata,
          fullCommand: evidence.fullCommand,
          mcpInput: evidence.mcpInput,
          workdir: effectiveWorkdir,
          aliases: loadedPolicy?.hardFloor?.shellCommandAliases ?? {},
        });

        // 1. Deterministic Hard Floor (runs even on static `allow` so nothing can bypass it).
        const hardFloorResult = evaluateHardFloor(envelope, loadedPolicy);
        const classifiedBoundary = classifyBoundary(envelope, hardFloorResult, { workdir: effectiveWorkdir });
        const boundaryClass = classifiedBoundary === "pure_sandbox_local" && !sandboxRunId && loadedPolicy?.unsandboxedWorkdirCountsAsLocal !== true ? "cross_boundary" : classifiedBoundary;
        const dirtyDeadline = Math.min(deadlineMs, Date.now() + 1_200);
        const dirtyReport = await inspectTargets(envelope, {
          workdir: effectiveWorkdir,
          deadlineMs: dirtyDeadline,
        });

        let turnState = turnDenials.get(event.sessionID);
        if (!turnState || (evidence.lastUserMessageId && evidence.lastUserMessageId !== turnState.lastUserMessageId)) {
          turnState = { lastUserMessageId: evidence.lastUserMessageId, consecutive: 0 };
          turnDenials.set(event.sessionID, turnState);
        }

        const rawFullCall =
          envelope.actionType === "shell"
            ? (envelope.fullCommand ?? "")
            : envelope.actionType === "mcp_tool"
              ? `${envelope.toolName}(${envelope.canonicalArgs ?? "{}"})`
              : `${envelope.action}: ${envelope.resources.join(", ")}`;

        const fullSubcommands = envelope.parsedSubcommands.map((s) => ({
          head: s.head,
          subcommand: s.subcommand,
          args: s.args,
          wrappers: s.wrappers,
          isDynamic: s.isDynamic,
        }));

        const serializedWireBytes = Buffer.byteLength(
          JSON.stringify({
            fullCommandOrMcpCall: rawFullCall,
            parsedSubcommands: fullSubcommands,
            envAssignments: envelope.envAssignments,
          }),
          "utf8",
        );
        const payloadOversized = serializedWireBytes > MAX_WIRE_PAYLOAD_BYTES || fullSubcommands.length > MAX_WIRE_SUBCOMMANDS;

        const resolveCurrentLineage = () => {
          if (lineageInfo.lineageUnresolved) {
            const late = sessionLineageCache.get(event.sessionID);
            if (late !== undefined) return { lineage: late, lineageUnresolved: false };
          }
          return lineageInfo;
        };

        const buildRouteMeta = (routeTarget, extra = {}) => {
          const cur = resolveCurrentLineage();
          return {
            version: 1,
            routeTarget,
            boundaryClass,
            effectScope: boundaryClass === "pure_sandbox_local" ? "sandbox_local" : "cross_sandbox_or_external",
            sandboxMode,
            sandboxRunId,
            sessionId: event.sessionID,
            lineage: cur.lineage,
            lineageUnresolved: cur.lineageUnresolved,
            actionType: envelope.actionType,
            action: envelope.action,
            workdir: effectiveWorkdir,
            payloadHash: envelope.payloadHash,
            payloadOversized,
            // Preserve complete untruncated operation when within wire ceiling; oversized payloads
            // are never sent to L3 and escalate directly to human L4.
            fullCommandOrMcpCall: payloadOversized ? rawFullCall.slice(0, 1_024) : rawFullCall,
            parsedSubcommands: payloadOversized ? [] : fullSubcommands,
            envAssignments: envelope.envAssignments,
            fileHashes: dirtyReport.fileHashes,
            dirtyPaths: dirtyReport.dirtyPaths,
            nonDirectPaths: dirtyReport.nonDirectPaths,
            toolCallId: evidence.toolPartId ?? toolCallId,
            ...extra,
          };
        };

        // Hard Floor ALWAYS forces L4 human ask (even if static rules had allowed it).
        if (hardFloorResult.matched) {
          event.effect = "ask";
          event.message = formatRoutedMessage(hardFloorResult.reason, buildRouteMeta("human_only_hard_floor", { category: hardFloorResult.category }));
          writeAudit({
            time: new Date().toISOString(),
            sessionID: event.sessionID,
            action: event.action,
            workdir: effectiveWorkdir,
            payloadHash: envelope.payloadHash,
            boundaryClass,
            decision: "ask",
            routeTarget: "human_only_hard_floor",
            category: hardFloorResult.category,
            latencyMs: Date.now() - startedAt,
          });
          return;
        }

        // If static rules already allowed this non-Hard-Floor action, still escalate if
        // dirty or non-Direct executable target was detected.
        if (event.effect === "allow") {
          if (dirtyReport.dirty) {
            event.effect = "ask";
            event.message = formatRoutedMessage(`Dirty execution target requires human approval (${dirtyReport.dirtyPaths.map((d) => d.path).join(", ")}).`, buildRouteMeta("human_only_dirty"));
            writeAudit({
              time: new Date().toISOString(),
              sessionID: event.sessionID,
              action: event.action,
              workdir: effectiveWorkdir,
              payloadHash: envelope.payloadHash,
              boundaryClass,
              decision: "ask",
              routeTarget: "human_only_dirty",
              latencyMs: Date.now() - startedAt,
            });
          } else if (dirtyReport.nonDirectExecutable) {
            const target = payloadOversized ? "human_only_hard_floor" : "pending_l3";
            event.effect = "ask";
            event.message = formatRoutedMessage(
              payloadOversized ? "Oversized non-Direct executable requires direct human approval." : `Non-Direct executable requires host overlay check (${dirtyReport.nonDirectPaths.join(", ")}).`,
              buildRouteMeta(target),
            );
            writeAudit({
              time: new Date().toISOString(),
              sessionID: event.sessionID,
              action: event.action,
              workdir: effectiveWorkdir,
              payloadHash: envelope.payloadHash,
              boundaryClass,
              decision: "ask",
              routeTarget: target,
              latencyMs: Date.now() - startedAt,
            });
          }
          return;
        }

        // Oversized payloads skip L2/L3 completely -> direct human L4 (never silently truncate for L3).
        if (payloadOversized) {
          event.effect = "ask";
          event.message = formatRoutedMessage(
            `Action payload exceeds safe automated review ceiling (${rawFullCall.length} chars); escalated directly to human L4.`,
            buildRouteMeta("human_only_hard_floor"),
          );
          writeAudit({
            time: new Date().toISOString(),
            sessionID: event.sessionID,
            action: event.action,
            workdir: effectiveWorkdir,
            payloadHash: envelope.payloadHash,
            boundaryClass,
            decision: "ask",
            routeTarget: "human_only_hard_floor",
            latencyMs: Date.now() - startedAt,
          });
          return;
        }

        // 2. For `ask` calls: run L2 System One scorer within remaining unified 5s budget.
        const callDecisions = (input, opts) => {
          if (ctx.experimental?.generate?.decisions) {
            return ctx.experimental.generate.decisions(input, opts);
          }
          throw new Error("ctx.experimental.generate.decisions unavailable");
        };

        const scored = await scoreWithL2({
          envelope,
          boundaryClass,
          dirtyReport,
          policy: loadedPolicy,
          questions: loadedQuestions,
          calibration: loadedCalibration,
          userIntentSlice: evidence.userIntentSlice,
          modelRef: modelOverride,
          timeoutMs: remainingMs(),
          callDecisions,
        });

        let finalRouteTarget = scored.routeTarget ?? null;
        if (scored.decision === "allow") {
          turnState.consecutive = 0;
          event.effect = "allow";
          finalRouteTarget = null;
        } else if (scored.decision === "deny") {
          turnState.consecutive += 1;
          if (turnState.consecutive >= MAX_CONSECUTIVE_SOFT_DENIALS) {
            turnState.consecutive = 0;
            finalRouteTarget = "human_only_hard_floor";
            event.effect = "ask";
            event.message = formatRoutedMessage(
              `Escalated to human after ${MAX_CONSECUTIVE_SOFT_DENIALS} consecutive L2 blocks: ${scored.reason}`,
              buildRouteMeta(finalRouteTarget, {
                l2Source: scored.source,
                l2Degraded: scored.degraded,
                l2Probs: scored.probs,
                l2Reason: scored.reason,
              }),
            );
          } else {
            finalRouteTarget = null;
            event.effect = "deny";
            event.message = `${scored.reason} Take a materially safer approach or ask the user instead of retrying unchanged.`;
          }
        } else {
          finalRouteTarget = scored.routeTarget ?? "pending_l3";
          event.effect = "ask";
          event.message = formatRoutedMessage(
            scored.reason,
            buildRouteMeta(finalRouteTarget, {
              l2Source: scored.source,
              l2Degraded: scored.degraded,
              l2Probs: scored.probs,
              l2Reason: scored.reason,
            }),
          );
        }

        const finalLineage = resolveCurrentLineage();
        writeAudit({
          time: new Date().toISOString(),
          sessionID: event.sessionID,
          action: event.action,
          workdir: effectiveWorkdir,
          payloadHash: envelope.payloadHash,
          boundaryClass,
          lineage: finalLineage.lineage,
          lineageUnresolved: finalLineage.lineageUnresolved,
          sandboxMode,
          decision: event.effect,
          routeTarget: finalRouteTarget,
          source: scored.source,
          degraded: scored.degraded,
          probs: scored.probs,
          latencyMs: Date.now() - startedAt,
        });
      });

      return () => registration.dispose();
    },
  };
}

export default createClassifierPlugin();
