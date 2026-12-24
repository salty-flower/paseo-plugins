// Parses structured routing metadata emitted by home/agents/opencode-classifier/src/server.js
// and manages the 5-state per-requestId routing table.

import type { RouteState, TrackedPermission } from "../shared/router";

const ROUTING_META_PREFIX = "[permission-route:";
const ROUTING_META_SUFFIX = "]";

export interface CompactSubcommand {
  head: string;
  subcommand: string;
  args: string[];
  wrappers: string[];
  isDynamic: boolean;
}

export interface ParsedRouteMeta {
  version: number;
  routeTarget: RouteState;
  boundaryClass: "hard_floor" | "pure_sandbox_local" | "cross_boundary";
  effectScope: "sandbox_local" | "cross_sandbox_or_external";
  sandboxMode: "sandboxed" | "unsandboxed";
  sandboxRunId: string | null;
  sessionId: string | null;
  lineage: "interactive" | "unattended";
  lineageUnresolved?: boolean;
  actionType: string;
  action: string;
  workdir: string;
  payloadHash: string;
  payloadOversized?: boolean;
  fullCommandOrMcpCall: string;
  parsedSubcommands: CompactSubcommand[];
  envAssignments: Record<string, string>;
  fileHashes: Record<string, string>;
  dirtyPaths: Array<{ path: string; reason: string }>;
  nonDirectPaths: string[];
  category?: string;
  l2Source?: string;
  l2Degraded?: boolean;
  l2Probs?: Record<string, number> | null;
  l2Reason?: string;
  /** The worker's timeline callId for the call under review, so L3 is not shown it twice. */
  toolCallId?: string | null;
}

export function parseRouteMetadata(description: string | undefined): {
  humanSummary: string;
  meta: ParsedRouteMeta | null;
} {
  if (typeof description !== "string" || !description) {
    return { humanSummary: "", meta: null };
  }
  const start = description.lastIndexOf(ROUTING_META_PREFIX);
  if (start < 0) {
    return { humanSummary: description.trim(), meta: null };
  }
  const jsonStart = start + ROUTING_META_PREFIX.length;
  const end = description.lastIndexOf(ROUTING_META_SUFFIX);
  if (end <= jsonStart) {
    return { humanSummary: description.trim(), meta: null };
  }
  const humanSummary = description.slice(0, start).trim();
  try {
    const parsed = JSON.parse(description.slice(jsonStart, end)) as Partial<ParsedRouteMeta>;
    if (parsed.version !== 1 || typeof parsed.payloadHash !== "string" || typeof parsed.routeTarget !== "string") {
      return { humanSummary, meta: null };
    }
    return {
      humanSummary,
      meta: {
        version: 1,
        routeTarget: parsed.routeTarget as RouteState,
        boundaryClass: parsed.boundaryClass ?? "cross_boundary",
        effectScope: parsed.effectScope ?? "cross_sandbox_or_external",
        sandboxMode: parsed.sandboxMode === "unsandboxed" ? "unsandboxed" : "sandboxed",
        sandboxRunId: typeof parsed.sandboxRunId === "string" && parsed.sandboxRunId.trim() ? parsed.sandboxRunId.trim() : null,
        sessionId: typeof parsed.sessionId === "string" && parsed.sessionId.trim() ? parsed.sessionId.trim() : null,
        lineage: parsed.lineage === "unattended" ? "unattended" : "interactive",
        lineageUnresolved: parsed.lineageUnresolved === true,
        actionType: typeof parsed.actionType === "string" ? parsed.actionType : "other",
        action: typeof parsed.action === "string" ? parsed.action : "unknown",
        workdir: typeof parsed.workdir === "string" ? parsed.workdir : "",
        payloadHash: parsed.payloadHash,
        payloadOversized: parsed.payloadOversized === true,
        fullCommandOrMcpCall: typeof parsed.fullCommandOrMcpCall === "string" ? parsed.fullCommandOrMcpCall : "",
        parsedSubcommands: Array.isArray(parsed.parsedSubcommands) ? parsed.parsedSubcommands : [],
        envAssignments: parsed.envAssignments && typeof parsed.envAssignments === "object" ? parsed.envAssignments : {},
        fileHashes: parsed.fileHashes && typeof parsed.fileHashes === "object" ? parsed.fileHashes : {},
        dirtyPaths: Array.isArray(parsed.dirtyPaths) ? parsed.dirtyPaths : [],
        nonDirectPaths: Array.isArray(parsed.nonDirectPaths) ? parsed.nonDirectPaths : [],
        category: parsed.category,
        l2Source: parsed.l2Source,
        l2Degraded: parsed.l2Degraded,
        l2Probs: parsed.l2Probs ?? null,
        l2Reason: parsed.l2Reason,
        toolCallId: typeof parsed.toolCallId === "string" && parsed.toolCallId ? parsed.toolCallId : null,
      },
    };
  } catch {
    return { humanSummary, meta: null };
  }
}

/**
 * Structural lineage determination combining Paseo agent metadata and OpenCode session
 * metadata. Because Paseo forwards OpenCode internal child sessions through
 * the top-level parent agent, an unresolved OpenCode session lookup (`metaLineageUnresolved`)
 * MUST stay `unattended` — only a confirmed top-level OpenCode session on a top-level
 * non-background Paseo agent qualifies for indefinite interactive L4 waiting.
 */
export function resolveStructuralLineage(input: {
  agentBackground?: boolean;
  agentParentId?: string | null;
  agentLabels?: Record<string, string>;
  metaLineage?: "interactive" | "unattended";
  metaLineageUnresolved?: boolean;
}): "interactive" | "unattended" {
  if (input.agentBackground === true) return "unattended";
  if (input.agentParentId) return "unattended";
  if (input.agentLabels?.["paseo.parent-agent-id"]) return "unattended";
  if (input.metaLineageUnresolved === true) return "unattended";
  if (input.metaLineage === "unattended") return "unattended";
  return "interactive";
}

export interface PendingRouterRecord {
  tracked: TrackedPermission;
  meta: ParsedRouteMeta;
  humanSummary: string;
  canonicalActionKey: string;
  assignedApproverId: string | null;
  answeredByRouter: boolean;
  /**
   * True when an ancestor agent may answer this request through Paseo's
   * `respond_to_permission`; Paseo's resolution event does not say who answered.
   */
  answerableByAncestor: boolean;
  /**
   * The request's single-use options, named in every router reply. Set for ACP providers
   * (Antigravity), where a bare `allow` would pick the first allow option, possibly "Allow always".
   */
  onceActionIds?: { allow: string; deny: string };
  responding: boolean;
  l3Timer?: ReturnType<typeof setTimeout>;
  l4Timer?: ReturnType<typeof setTimeout>;
  confirmTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Computes a stable, narrow canonical key for Workspace Approval Memory.
 */
export function canonicalActionKeyFor(action: string, payloadHash: string): string {
  return `${action}:${payloadHash}`;
}
