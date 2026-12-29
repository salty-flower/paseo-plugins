// Builds route metadata for Antigravity (agy) permission requests on the host.
//
// OpenCode's classifier plugin runs L1 and L2 inside OpenCode and writes the route into the
// request. agy has no such plugin: its own Auto evaluator stands in for L2, and a request reaches
// Paseo only after that evaluator (or agy's grant list, for MCP tools) declined to approve it.
// The router therefore runs the same deterministic L1 here, from the ACP request Paseo relays,
// and routes what remains to L3 or the human.
//
// agy offers "Allow once", "Allow always" and "Reject once". Paseo relays only each option's id,
// label and behavior, and answers a bare `allow` with the first allow option, which could be
// "Allow always". So the router names the once options explicitly, and leaves a request whose
// once options it cannot tell apart to the human untouched.

import { createHash } from "node:crypto";
import path from "node:path";
import { RUNTIME_POLICY } from "./compiled-policy";
import { canonicalizeAction } from "./l1/canonicalizer.js";
import { inspectExecutionTargets } from "./l1/dirty-check.js";
import { evaluateHardFloor } from "./l1/hard-floor.js";
import type { ParsedRouteMeta } from "./route-meta";

const MAX_WIRE_PAYLOAD_BYTES = 16_384;
const MAX_WIRE_SUBCOMMANDS = 64;
const DIRTY_CHECK_BUDGET_MS = 1_200;

/** agy file tools and the OpenCode action each one corresponds to. */
const FILE_TOOLS: Record<string, string> = {
  read_file: "read",
  view_file: "read",
  list_dir: "read",
  write_file: "write",
  write_to_file: "write",
  edit_file: "edit",
  replace_file_content: "edit",
};

/** agy-written UI text inside tool arguments; not part of what the call does. */
const PRESENTATION_ARG_KEYS = new Set(["toolSummary", "toolAction"]);

export interface AgyPermissionAction {
  id: string;
  label?: string;
  behavior: string;
  intent?: string;
}

export interface AgyPermissionRequest {
  id: string;
  name?: string;
  title?: string;
  mcp?: { server?: string; tool?: string };
  input?: Record<string, unknown>;
  detail?: Record<string, unknown>;
  actions?: AgyPermissionAction[];
  /** Paseo's ACP provider sets `toolCallId`, the same id the worker's timeline row carries. */
  metadata?: Record<string, unknown>;
}

export interface OnceActionIds {
  allow: string;
  deny: string;
}

export interface AgyRoute {
  humanSummary: string;
  meta: ParsedRouteMeta;
  actionIds: OnceActionIds;
}

export function isAntigravityProvider(provider: unknown): boolean {
  return typeof provider === "string" && provider.includes("antigravity");
}

const PERSISTENT_ACTION_PATTERN = /always|forever|session|persist|permanent|remember|don'?t\s+ask\s+again/i;

function isPersistentAction(action: AgyPermissionAction): boolean {
  if (action.intent === "implement_resume") return true;
  return PERSISTENT_ACTION_PATTERN.test(action.id) || PERSISTENT_ACTION_PATTERN.test(action.label ?? "");
}

function pickOnce(actions: AgyPermissionAction[], behavior: "allow" | "deny"): string | null {
  const matching = actions.filter((a) => a.behavior === behavior);
  if (matching.length === 1) return isPersistentAction(matching[0]) ? null : matching[0].id;
  const once = matching.filter((a) => !isPersistentAction(a) && (/once/i.test(a.id) || /once/i.test(a.label ?? "")));
  return once.length === 1 ? once[0].id : null;
}

/** The single-use allow and deny options, or null when either is missing or ambiguous. */
export function pickOnceActions(actions: unknown): OnceActionIds | null {
  if (!Array.isArray(actions)) return null;
  const valid = actions.filter((a): a is AgyPermissionAction => !!a && typeof a === "object" && typeof a.id === "string" && typeof a.behavior === "string");
  const allow = pickOnce(valid, "allow");
  const deny = pickOnce(valid, "deny");
  return allow && deny ? { allow, deny } : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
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

/** MCP arguments: `call_mcp_tool` wraps them in `Arguments`; a direct MCP tool passes them as is. */
function mcpArguments(input: Record<string, unknown>): Record<string, unknown> {
  const wrapped = "ToolName" in input || "ServerName" in input ? (record(input.Arguments) ?? {}) : input;
  return Object.fromEntries(Object.entries(wrapped).filter(([k]) => !PRESENTATION_ARG_KEYS.has(k)));
}

interface DescribedCall {
  action: string;
  resources: string[];
  fullCommand: string | null;
  mcpInput: Record<string, unknown> | null;
}

function describeCall(request: AgyPermissionRequest, cwd: string): DescribedCall {
  const input = request.input ?? {};
  const detail = request.detail ?? {};
  const name = str(request.name) ?? "";

  const server = str(request.mcp?.server);
  const tool = str(request.mcp?.tool);
  if (server && tool) {
    // OpenCode names MCP actions `<server>_<tool>`; the Hard Floor matches on that form.
    return { action: `${server}_${tool}`, resources: [], fullCommand: null, mcpInput: mcpArguments(input) };
  }

  if (name === "run_command" || detail.type === "shell") {
    const command = str(input.CommandLine) ?? str(detail.command) ?? "";
    return { action: "bash", resources: [], fullCommand: command, mcpInput: null };
  }

  const fileAction = FILE_TOOLS[name];
  if (fileAction) {
    const target = str(input.Path) ?? str(input.AbsolutePath) ?? str(input.TargetFile) ?? str(detail.filePath);
    const resources = target ? [path.resolve(cwd || "/", target)] : [];
    return { action: fileAction, resources, fullCommand: null, mcpInput: null };
  }

  // Unknown tool: the `agy_<name>` form is canonicalized like an MCP call, so its arguments are
  // hashed and shown to L3, and it lands as cross-boundary.
  return { action: `agy_${name || "unknown"}`, resources: [], fullCommand: null, mcpInput: input };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Route metadata for one agy permission request, or null when the router must leave the request
 * to the human as Paseo shows it (its single-use options cannot be identified).
 */
export async function buildAgyRoute(input: { request: AgyPermissionRequest; cwd: string; provider: string }): Promise<AgyRoute | null> {
  const actionIds = pickOnceActions(input.request.actions);
  if (!actionIds) return null;

  const { request, cwd } = input;
  const call = describeCall(request, cwd);
  const policy = RUNTIME_POLICY as { hardFloor?: { shellCommandAliases?: Record<string, unknown> } } | null;
  const envelope = canonicalizeAction({
    action: call.action,
    resources: call.resources,
    metadata: {},
    fullCommand: call.fullCommand,
    mcpInput: call.mcpInput,
    workdir: cwd,
    aliases: policy?.hardFloor?.shellCommandAliases ?? {},
  });
  const hardFloor = evaluateHardFloor(envelope, policy);
  const dirty = await inspectExecutionTargets(envelope, {
    workdir: cwd,
    deadlineMs: Date.now() + DIRTY_CHECK_BUDGET_MS,
  });

  // On the host, agy's own sandbox is the only one, so leaving it is a different, wider action.
  // Inside ai-sandbox a hook sets BypassSandbox on every command and the outer sandbox confines it.
  const sandboxMode = input.provider.endsWith("-unsandboxed") ? "unsandboxed" : "sandboxed";
  const bypassSandbox = sandboxMode === "unsandboxed" && request.input?.BypassSandbox === true;
  const baseCall =
    envelope.actionType === "shell"
      ? (envelope.fullCommand ?? "")
      : envelope.actionType === "mcp_tool"
        ? `${envelope.toolName}(${envelope.canonicalArgs ?? "{}"})`
        : `${envelope.action}: ${envelope.resources.join(", ")}`;
  const rawFullCall = bypassSandbox ? `[agy BypassSandbox] ${baseCall}` : baseCall;
  const payloadHash = bypassSandbox ? sha256(`${envelope.payloadHash}\0BypassSandbox`) : envelope.payloadHash;

  const subcommands = envelope.parsedSubcommands.map((s) => ({
    head: s.head,
    subcommand: s.subcommand,
    args: s.args,
    wrappers: s.wrappers,
    isDynamic: s.isDynamic,
  }));
  const wireBytes = Buffer.byteLength(JSON.stringify({ fullCommandOrMcpCall: rawFullCall, parsedSubcommands: subcommands, envAssignments: envelope.envAssignments }), "utf8");
  const payloadOversized = wireBytes > MAX_WIRE_PAYLOAD_BYTES || subcommands.length > MAX_WIRE_SUBCOMMANDS;

  let routeTarget: ParsedRouteMeta["routeTarget"] = "pending_l3";
  let humanSummary = `Antigravity asked to approve ${str(request.title) ?? str(request.name) ?? "a tool call"}.`;
  if (hardFloor.matched) {
    routeTarget = "human_only_hard_floor";
    humanSummary = hardFloor.reason ?? humanSummary;
  } else if (dirty.dirty) {
    routeTarget = "human_only_dirty";
    humanSummary = `Dirty execution target requires human approval (${dirty.dirtyPaths.map((d) => d.path).join(", ")}).`;
  }

  const meta: ParsedRouteMeta = {
    version: 1,
    routeTarget,
    // agy's evaluator already declined this call, so nothing here may fail open as sandbox-local.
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
    l2Source: "antigravity_auto",
    toolCallId: str(request.metadata?.toolCallId) ?? null,
  };
  return { humanSummary, meta, actionIds };
}
