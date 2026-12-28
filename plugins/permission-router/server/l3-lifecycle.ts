// Workspace-bound L3 approver lifecycle and request routing.
// Enforces: single-flight L3 spawn per workspace, approver-instance binding so stale timers
// never retire a newer approver, synchronous state transitions before async archive cleanup,
// confirmation-tracked delivery for Paseo's fire-and-forget respondToPermission (including memory
// hits), independent agent->workspace health lookup, 45s L3 cap, 120s unattended L4 fail-closed
// deny, and pre-execution SHA-256 hash re-verification.

import type { ApproverSettingChange, GlobalApproverSettings, RouteState, WorkspaceRouterStatus } from "../shared/router";
import { ApproverSettingsStore } from "./approver-settings";
import { type TimelineCursor, WorkerAuthorizationTracker } from "./authorization-context";
import { RUNTIME_POLICY } from "./compiled-policy";
import { L3_REQUEST_HEADER, L3_VERDICT_SENTINEL, type L3TurnReading, readL3Turn } from "./l3-verdict";
import type { WorkspaceApprovalMemory } from "./memory";
import { checkNonDirectOverlayDirty, reverifyFileHashes } from "./overlay-check";
import { buildL3ReviewBundle, type L3ReviewBundle, unwrapTimelineEntries } from "./review-bundle";
import { canonicalActionKeyFor, type ParsedRouteMeta, type PendingRouterRecord, resolveStructuralLineage } from "./route-meta";

export const L3_APPROVER_ROLE_META_KEY = "permission-router.role";
export const L3_APPROVER_ROLE_VALUE = "l3-approver";
export const L3_TIMEOUT_MS = 45_000;
export const UNATTENDED_L4_TIMEOUT_MS = 120_000;
export const REPLY_CONFIRM_TIMEOUT_MS = 3_000;
export const MAX_CONSECUTIVE_L3_SOFT_DENIALS = 2;
/** Wait before re-reading the approver timeline when its final reply has not landed yet. */
export const TIMELINE_SETTLE_MS = 500;
/**
 * Rotate an approver session once it has reviewed this many requests or been sent this many
 * prompt characters, so its conversation never grows into provider-side compaction, which
 * would drop the cached prefix and the context sent earlier.
 */
export const MAX_REQUESTS_PER_APPROVER = 25;
export const MAX_PROMPT_CHARS_PER_APPROVER = 200_000;

export type L3TurnOutcome = { kind: "completed" } | { kind: "failed"; error?: { message?: string } } | { kind: "canceled"; reason?: string };

export type RouterReply = { behavior: "allow" } | { behavior: "deny"; message: string };

export interface RouterHostAdapter {
  respondToPermission(agentId: string, requestId: string, response: RouterReply & { selectedActionId?: string }): Promise<void>;
  /**
   * Optional host check used if `agent.permission.after` does not arrive within
   * `replyConfirmTimeoutMs` after Paseo's fire-and-forget `respondToPermission` (B6).
   * Returns `true` if the permission is still pending on the daemon, `false` if resolved.
   */
  isPermissionStillPending?(agentId: string, requestId: string): Promise<boolean>;
  /**
   * Resolves the root OpenCode session ID persisted for a Paseo agent so unresolved
   * `session.get()` timeouts can still be deterministically confirmed as top-level
   * interactive (`meta.sessionId === rootSessionId`) or child unattended.
   */
  getRootOpenCodeSessionId?(agentId: string): Promise<string | null>;
  getTimelinePage(agentId: string): Promise<unknown>;
  /**
   * Reads the worker timeline forward from `cursor` (from the start when null), so the task
   * prompt at the head is found however long the worker has run.
   */
  getTimelineSince?(agentId: string, cursor: TimelineCursor | null): Promise<unknown>;
  /** Reads the page of rows just before `cursor`, to reach the start of a long approver turn. */
  getTimelineBefore?(agentId: string, cursor: TimelineCursor): Promise<unknown>;
  spawnWorkspaceL3Approver(workspaceId: string, cwd: string, model: string): Promise<string>;
  sendToL3Approver(approverAgentId: string, prompt: string): Promise<void>;
  archiveAgent(agentId: string): Promise<void>;
  notifyUser?(title: string, body: string, agentId: string): Promise<void>;
  queryOverlayUpper?(runId: string | null | undefined): Promise<Set<string> | null>;
  hashFile?(filePath: string): string | null;
}

export interface L3VerdictInput {
  requestId: string;
  payloadHash: string;
  behavior: "allow" | "deny" | "escalate";
  reason: string;
}

interface WorkspaceRuntimeState {
  workspaceId: string;
  cwd: string;
  l2Healthy: boolean;
  l2LastDegradationReason: string | null;
  l3AgentId: string | null;
  l3Healthy: boolean;
  lastDegradationReason: string | null;
  spawnInFlight: Promise<string> | null;
  consecutiveDenialsByAgent: Map<string, number>;
}

function isAlreadyResolvedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not found|no pending permission|already resolved|expired/i.test(msg);
}

export class PermissionRouterEngine {
  private readonly pending = new Map<string, PendingRouterRecord>();
  private readonly workspaces = new Map<string, WorkspaceRuntimeState>();
  private readonly agentToWorkspace = new Map<string, string>();
  private readonly listeners = new Set<(workspaceId: string, status: WorkspaceRouterStatus) => void>();
  private readonly host: RouterHostAdapter;
  private readonly memory: WorkspaceApprovalMemory;
  private readonly approverSettings: ApproverSettingsStore;
  private readonly unsandboxedWorkdirCountsAsLocal: boolean;
  private readonly l3TimeoutMs: number;
  private readonly unattendedL4TimeoutMs: number;
  private readonly replyConfirmTimeoutMs: number;
  private readonly timelineSettleMs: number;
  /**
   * Request ids sent to each approver and not yet settled. A request leaves only after its
   * verdict is applied or it is degraded, so a session owing a verdict is never rotated away.
   * Turns are tied to requests by the router prompt in the turn, not by order: another agent
   * can prompt the approver too.
   */
  private readonly approverQueues = new Map<string, string[]>();
  /** What each approver session has been sent, so bundles carry only what it has not seen. */
  private readonly approverLedgers = new Map<string, { sent: Set<string>; chars: number; requests: number }>();
  private readonly authorization: WorkerAuthorizationTracker;
  private readonly maxRequestsPerApprover: number;
  private readonly maxPromptCharsPerApprover: number;

  constructor(options: {
    host: RouterHostAdapter;
    memory: WorkspaceApprovalMemory;
    approverSettings?: ApproverSettingsStore;
    policy?: { unsandboxedWorkdirCountsAsLocal?: boolean };
    l3TimeoutMs?: number;
    unattendedL4TimeoutMs?: number;
    replyConfirmTimeoutMs?: number;
    timelineSettleMs?: number;
    maxRequestsPerApprover?: number;
    maxPromptCharsPerApprover?: number;
  }) {
    this.host = options.host;
    this.memory = options.memory;
    this.approverSettings = options.approverSettings ?? new ApproverSettingsStore(null);
    const policy = (options.policy ?? RUNTIME_POLICY) as { unsandboxedWorkdirCountsAsLocal?: boolean } | null;
    this.unsandboxedWorkdirCountsAsLocal = policy?.unsandboxedWorkdirCountsAsLocal === true;
    this.l3TimeoutMs = options.l3TimeoutMs ?? L3_TIMEOUT_MS;
    this.unattendedL4TimeoutMs = options.unattendedL4TimeoutMs ?? UNATTENDED_L4_TIMEOUT_MS;
    this.replyConfirmTimeoutMs = options.replyConfirmTimeoutMs ?? REPLY_CONFIRM_TIMEOUT_MS;
    this.timelineSettleMs = options.timelineSettleMs ?? TIMELINE_SETTLE_MS;
    this.maxRequestsPerApprover = options.maxRequestsPerApprover ?? MAX_REQUESTS_PER_APPROVER;
    this.maxPromptCharsPerApprover = options.maxPromptCharsPerApprover ?? MAX_PROMPT_CHARS_PER_APPROVER;
    const host = this.host;
    this.authorization = new WorkerAuthorizationTracker(async (agentId, cursor) =>
      host.getTimelineSince ? host.getTimelineSince(agentId, cursor) : cursor ? { entries: [] } : host.getTimelinePage(agentId),
    );
  }

  private forgetApprover(approverId: string): void {
    this.approverQueues.delete(approverId);
    this.approverLedgers.delete(approverId);
  }

  /** Requests that still need a verdict, excluding settled requests and replies already in delivery. */
  private approverOwes(approverId: string): number {
    const queue = this.approverQueues.get(approverId);
    if (!queue) return 0;
    const owed = queue.filter((id) => {
      const rec = this.pending.get(id);
      return rec !== undefined && rec.assignedApproverId === approverId && rec.tracked.state === "pending_l3" && !rec.responding;
    });
    this.approverQueues.set(approverId, owed);
    return owed.length;
  }

  private settleFromQueue(approverId: string, requestId: string): void {
    const queue = this.approverQueues.get(approverId);
    const idx = queue?.indexOf(requestId) ?? -1;
    if (idx >= 0) queue?.splice(idx, 1);
  }

  private approverSpent(approverId: string): boolean {
    const ledger = this.approverLedgers.get(approverId);
    if (!ledger) return false;
    return ledger.requests >= this.maxRequestsPerApprover || ledger.chars >= this.maxPromptCharsPerApprover;
  }

  onStatusChange(listener: (workspaceId: string, status: WorkspaceRouterStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  registerAgentWorkspace(agentId: string, workspaceId: string, cwd = ""): void {
    this.agentToWorkspace.set(agentId, workspaceId);
    this.getOrCreateWorkspace(workspaceId, cwd);
  }

  private getOrCreateWorkspace(workspaceId: string, cwd = ""): WorkspaceRuntimeState {
    let ws = this.workspaces.get(workspaceId);
    if (!ws) {
      ws = {
        workspaceId,
        cwd,
        l2Healthy: true,
        l2LastDegradationReason: null,
        l3AgentId: null,
        l3Healthy: true,
        lastDegradationReason: null,
        spawnInFlight: null,
        consecutiveDenialsByAgent: new Map(),
      };
      this.workspaces.set(workspaceId, ws);
    } else if (cwd && !ws.cwd) {
      ws.cwd = cwd;
    }
    return ws;
  }

  private emitWorkspace(workspaceId: string): void {
    const status = this.getWorkspaceStatus(workspaceId);
    for (const listener of this.listeners) {
      try {
        listener(workspaceId, status);
      } catch {
        // Subscriber errors must not affect routing.
      }
    }
  }

  getWorkspaceStatus(workspaceId: string): WorkspaceRouterStatus {
    const ws = this.workspaces.get(workspaceId);
    const pending = [...this.pending.values()].filter((r) => r.tracked.workspaceId === workspaceId).map((r) => r.tracked);
    return {
      workspaceId,
      approver: this.approverSettings.get(workspaceId),
      l2Healthy: ws?.l2Healthy ?? true,
      l2LastDegradationReason: ws?.l2LastDegradationReason ?? null,
      l3AgentId: ws?.l3AgentId ?? null,
      l3Healthy: ws?.l3Healthy ?? true,
      lastDegradationReason: ws?.lastDegradationReason ?? null,
      pending,
    };
  }

  getApproverSettings(): GlobalApproverSettings {
    return this.approverSettings.getSnapshot();
  }

  updateApproverSettings(change: ApproverSettingChange): void {
    const affected = [...this.workspaces.values()]
      .filter((ws) => change.kind === "defaultModel" || ws.workspaceId === change.workspaceId)
      .map((ws) => ({ ws, previous: this.approverSettings.get(ws.workspaceId) }));
    this.approverSettings.update(change);
    for (const { ws, previous } of affected) {
      const next = this.approverSettings.get(ws.workspaceId);
      const changedModel = (previous.workspaceModel ?? previous.defaultModel) !== (next.workspaceModel ?? next.defaultModel);
      if (previous.enabled !== next.enabled || changedModel) {
        const agentId = ws.l3AgentId;
        ws.l3AgentId = null;
        ws.spawnInFlight = null;
        ws.l3Healthy = true;
        ws.lastDegradationReason = null;
        for (const rec of this.pending.values()) {
          if (rec.tracked.workspaceId !== ws.workspaceId || !rec.l3Timer || rec.responding || rec.tracked.state !== "pending_l3") continue;
          if (!next.enabled) this.transitionToL4(rec, "human_only_l3_off", "L3 approval is off for this workspace.");
          else this.transitionToL4(rec, "l3_escalated_to_human", "The L3 approver model changed during review.");
        }
        if (agentId) {
          this.forgetApprover(agentId);
          void this.host.archiveAgent(agentId).catch(() => {});
        }
      }
      this.emitWorkspace(ws.workspaceId);
    }
  }

  getAgentPending(agentId: string): {
    items: PendingRouterRecord["tracked"][];
    l2Healthy: boolean;
    l2LastDegradationReason: string | null;
    l3Healthy: boolean;
    lastDegradationReason: string | null;
  } {
    const items = [...this.pending.values()].filter((r) => r.tracked.agentId === agentId).map((r) => r.tracked);
    // Independent agent -> workspace lookup keeps health visible even when items.length === 0 (B7).
    const wsId = this.agentToWorkspace.get(agentId) ?? items[0]?.workspaceId;
    const ws = wsId ? this.workspaces.get(wsId) : undefined;
    return {
      items,
      l2Healthy: ws?.l2Healthy ?? true,
      l2LastDegradationReason: ws?.l2LastDegradationReason ?? null,
      l3Healthy: ws?.l3Healthy ?? true,
      lastDegradationReason: ws?.lastDegradationReason ?? null,
    };
  }

  isL3ApproverAgent(agentId: string): boolean {
    for (const ws of this.workspaces.values()) {
      if (ws.l3AgentId === agentId) return true;
    }
    return false;
  }

  handleTurnBefore(agentId: string): void {
    for (const ws of this.workspaces.values()) {
      ws.consecutiveDenialsByAgent.delete(agentId);
    }
  }

  private clearTimers(rec: PendingRouterRecord): void {
    if (rec.l3Timer) {
      clearTimeout(rec.l3Timer);
      rec.l3Timer = undefined;
    }
    if (rec.l4Timer) {
      clearTimeout(rec.l4Timer);
      rec.l4Timer = undefined;
    }
    if (rec.confirmTimer) {
      clearTimeout(rec.confirmTimer);
      rec.confirmTimer = undefined;
    }
  }

  /**
   * Tracked permission delivery aware of Paseo 0.22.1's fire-and-forget `respondToPermission` (B6).
   * Keeps `rec` tracked in `pending` until `agent.permission.after` confirms resolution; if
   * confirmation does not arrive within `replyConfirmTimeoutMs`, re-queries pending status and
   * retries once before degrading to human L4 instead of silently losing state.
   */
  private async deliverReply(rec: PendingRouterRecord, response: { behavior: "allow" } | { behavior: "deny"; message: string }, contextLabel: string, attempt = 0): Promise<boolean> {
    if (attempt === 0 && rec.responding) return false;
    rec.responding = true;
    rec.answeredByRouter = true;
    if (rec.l3Timer) {
      clearTimeout(rec.l3Timer);
      rec.l3Timer = undefined;
    }
    if (rec.confirmTimer) {
      clearTimeout(rec.confirmTimer);
      rec.confirmTimer = undefined;
    }

    const selectedActionId = rec.onceActionIds?.[response.behavior];
    try {
      await this.host.respondToPermission(rec.tracked.agentId, rec.tracked.requestId, selectedActionId ? { ...response, selectedActionId } : response);
    } catch (err) {
      if (this.pending.get(rec.tracked.requestId) !== rec) return true;
      if (isAlreadyResolvedError(err)) {
        this.clearTimers(rec);
        this.pending.delete(rec.tracked.requestId);
        this.emitWorkspace(rec.tracked.workspaceId);
        return true;
      }
      if (attempt === 0) {
        return this.deliverReply(rec, response, contextLabel, 1);
      }
      this.failDeliveryToL4(rec, contextLabel, err instanceof Error ? err.message : String(err));
      return false;
    }

    // Re-check after await: `agent.permission.after` may already have cleared the request.
    if (this.pending.get(rec.tracked.requestId) === rec && rec.responding) {
      rec.confirmTimer = setTimeout(() => {
        void this.verifyUnconfirmedDelivery(rec.tracked.requestId, response, contextLabel, attempt);
      }, this.replyConfirmTimeoutMs);
    }
    return true;
  }

  private async verifyUnconfirmedDelivery(requestId: string, response: { behavior: "allow" } | { behavior: "deny"; message: string }, contextLabel: string, attempt: number): Promise<void> {
    const rec = this.pending.get(requestId);
    if (!rec?.responding) return;
    rec.confirmTimer = undefined;

    if (typeof this.host.isPermissionStillPending === "function") {
      try {
        const stillPending = await this.host.isPermissionStillPending(rec.tracked.agentId, requestId);
        // Re-check after await: `agent.permission.after` may have resolved while refreshing.
        if (this.pending.get(requestId) !== rec || !rec.responding) return;
        if (!stillPending) {
          this.clearTimers(rec);
          this.pending.delete(requestId);
          this.emitWorkspace(rec.tracked.workspaceId);
          return;
        }
      } catch {
        if (this.pending.get(requestId) !== rec || !rec.responding) return;
      }
    }

    if (this.pending.get(requestId) !== rec || !rec.responding) return;
    if (attempt === 0) {
      await this.deliverReply(rec, response, contextLabel, 1);
      return;
    }

    this.failDeliveryToL4(rec, contextLabel, `no permission resolution confirmation after ${this.replyConfirmTimeoutMs}ms`);
  }

  private failDeliveryToL4(rec: PendingRouterRecord, contextLabel: string, detail: string): void {
    this.clearTimers(rec);
    rec.responding = false;
    rec.answeredByRouter = false;
    console.error(`[permission-router] ${contextLabel} delivery failed for ${rec.tracked.requestId}: ${detail}`);
    const ws = this.getOrCreateWorkspace(rec.tracked.workspaceId);
    ws.l3Healthy = false;
    ws.lastDegradationReason = `${contextLabel} failed: ${detail}`;
    this.transitionToL4(rec, "l3_degraded_to_human", `${contextLabel} failed (${detail}); requires human L4.`);
  }

  private transitionToL4(rec: PendingRouterRecord, nextState: RouteState, reason: string): void {
    if (rec.l3Timer) {
      clearTimeout(rec.l3Timer);
      rec.l3Timer = undefined;
    }
    rec.assignedApproverId = null;
    rec.tracked = {
      ...rec.tracked,
      state: nextState,
      reason,
      updatedAtMs: Date.now(),
    };
    this.emitWorkspace(rec.tracked.workspaceId);

    if (rec.tracked.lineage === "unattended" && !rec.l4Timer) {
      rec.l4Timer = setTimeout(() => {
        void this.handleUnattendedL4Timeout(rec.tracked.requestId);
      }, this.unattendedL4TimeoutMs);
    }

    void this.host.notifyUser?.(`Approval required (${nextState})`, `${rec.tracked.action}: ${reason}`, rec.tracked.agentId);
  }

  private async handleUnattendedL4Timeout(requestId: string): Promise<void> {
    const rec = this.pending.get(requestId);
    if (!rec) return;
    if (rec.l4Timer) {
      clearTimeout(rec.l4Timer);
      rec.l4Timer = undefined;
    }
    await this.deliverReply(
      rec,
      {
        behavior: "deny",
        message: `Unattended L4 approval timed out after ${Math.round(this.unattendedL4TimeoutMs / 1000)}s (fail-closed).`,
      },
      "unattended L4 timeout",
    );
  }

  /**
   * Synchronously detaches and degrades every in-flight `pending_l3` request bound to
   * `approverId`, then archives `approverId` asynchronously so a slow archive RPC can
   * never extend `pending_l3` past the 45s bound or archive a newer approver instance (B5).
   */
  private retireApproverInstance(ws: WorkspaceRuntimeState, approverId: string | null, reason: string, triggeringRequestId?: string): void {
    // Only clear ws.l3AgentId if it still points to THIS stale approver instance.
    if (approverId && ws.l3AgentId === approverId) {
      ws.l3AgentId = null;
    }
    ws.l3Healthy = false;
    ws.lastDegradationReason = reason;

    const affected = [...this.pending.values()].filter(
      (r) =>
        r.tracked.workspaceId === ws.workspaceId &&
        r.tracked.state === "pending_l3" &&
        !r.responding &&
        ((approverId !== null && r.assignedApproverId === approverId) || (triggeringRequestId !== undefined && r.tracked.requestId === triggeringRequestId)),
    );

    for (const rec of affected) {
      this.degradeL3FailureSync(rec, reason);
    }
    this.emitWorkspace(ws.workspaceId);

    // Fire-and-forget archive AFTER all pending state transitions have already settled.
    if (approverId) {
      this.forgetApprover(approverId);
      void this.host.archiveAgent(approverId).catch(() => {});
    }
  }

  private degradeL3FailureSync(rec: PendingRouterRecord, reason: string): void {
    const localFallbackAllowed = rec.meta.sandboxMode === "sandboxed" || this.unsandboxedWorkdirCountsAsLocal;
    if (rec.meta.boundaryClass === "pure_sandbox_local" && localFallbackAllowed && rec.meta.l2Source !== "l2_disabled") {
      void this.deliverReply(rec, { behavior: "allow" }, "L3 degraded pure_sandbox_local fail-open");
      return;
    }
    this.transitionToL4(rec, "l3_degraded_to_human", `${reason}; escalated to human L4.`);
  }

  /**
   * Entry point called from `agent.permission.before` when an OpenCode agent enters `ask`, or
   * when an Antigravity agent asks and the router built its route (agy-route.ts).
   */
  async handlePermissionBefore(input: {
    requestId: string;
    agentId: string;
    workspaceId: string;
    cwd: string;
    requestPreview: string;
    humanSummary: string;
    meta: ParsedRouteMeta;
    agentBackground?: boolean;
    agentParentId?: string | null;
    agentLabels?: Record<string, string>;
    sandboxRunId?: string | null;
    onceActionIds?: { allow: string; deny: string };
  }): Promise<void> {
    if (this.pending.has(input.requestId)) return;

    this.agentToWorkspace.set(input.agentId, input.workspaceId);
    const ws = this.getOrCreateWorkspace(input.workspaceId, input.cwd);

    if (input.meta.l2Degraded === true) {
      ws.l2Healthy = false;
      ws.l2LastDegradationReason = input.meta.l2Reason ?? "L2 degraded";
    } else if (input.meta.l2Source === "l2_scorer") {
      ws.l2Healthy = true;
      ws.l2LastDegradationReason = null;
    }

    let lineage = resolveStructuralLineage({
      agentBackground: input.agentBackground,
      agentParentId: input.agentParentId,
      agentLabels: input.agentLabels,
      metaLineage: input.meta.lineage,
      metaLineageUnresolved: input.meta.lineageUnresolved,
    });
    let lineageUnresolved = input.meta.lineageUnresolved === true;
    const canonicalActionKey = canonicalActionKeyFor(input.meta.action, input.meta.payloadHash);
    const now = Date.now();
    const effectiveRunId = input.meta.sandboxRunId ?? input.sandboxRunId ?? null;

    let initialState: RouteState = input.meta.payloadOversized ? "human_only_hard_floor" : input.meta.routeTarget;
    let initialReason = input.meta.payloadOversized
      ? "Action payload exceeded safe L3 wire ceiling; escalated directly to human L4."
      : input.humanSummary || input.meta.l2Reason || "Pending approval.";

    // Register provisional record BEFORE any `await` so an early `agent.permission.after`
    // cleanly cancels it instead of leaving a phantom entry or orphan timer.
    const rec: PendingRouterRecord = {
      tracked: {
        requestId: input.requestId,
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        state: initialState,
        boundaryClass: input.meta.boundaryClass,
        lineage,
        sandboxMode: input.meta.sandboxMode,
        action: input.meta.action,
        reason: initialReason,
        createdAtMs: now,
        updatedAtMs: now,
      },
      meta: { ...input.meta, lineage, lineageUnresolved, sandboxRunId: effectiveRunId },
      humanSummary: input.humanSummary,
      canonicalActionKey,
      assignedApproverId: null,
      answeredByRouter: false,
      answerableByAncestor: Boolean(input.agentParentId || input.agentLabels?.["paseo.parent-agent-id"]),
      ...(input.onceActionIds ? { onceActionIds: input.onceActionIds } : {}),
      responding: false,
    };

    this.pending.set(input.requestId, rec);

    // If OpenCode's `session.get()` timed out on a top-level Paseo agent, confirm
    // deterministically whether `meta.sessionId` equals the agent's live root OpenCode session ID.
    if (
      lineageUnresolved &&
      input.agentBackground !== true &&
      !input.agentParentId &&
      !input.agentLabels?.["paseo.parent-agent-id"] &&
      input.meta.sessionId &&
      typeof this.host.getRootOpenCodeSessionId === "function"
    ) {
      try {
        const rootSessionId = await this.host.getRootOpenCodeSessionId(input.agentId);
        if (this.pending.get(input.requestId) !== rec) return;
        if (rootSessionId) {
          lineage = input.meta.sessionId === rootSessionId ? "interactive" : "unattended";
          lineageUnresolved = false;
          rec.tracked = { ...rec.tracked, lineage };
          rec.meta = { ...rec.meta, lineage, lineageUnresolved };
        }
      } catch {
        if (this.pending.get(input.requestId) !== rec) return;
      }
    }

    // 1. Check host-only Workspace Approval Memory via tracked delivery.
    if (
      !input.meta.payloadOversized &&
      input.meta.boundaryClass !== "hard_floor" &&
      initialState !== "human_only_hard_floor" &&
      initialState !== "human_only_dirty" &&
      input.meta.dirtyPaths.length === 0 &&
      input.meta.nonDirectPaths.length === 0 &&
      this.memory.has({
        workspaceId: input.workspaceId,
        sandboxMode: input.meta.sandboxMode,
        canonicalActionKey,
        boundaryClass: input.meta.boundaryClass,
      })
    ) {
      await this.deliverReply(rec, { behavior: "allow" }, "Workspace Approval Memory hit");
      return;
    }

    // 2. Host-side overlay `upper` dirty check for non-Direct executable targets.
    if (initialState === "pending_l3" && input.meta.nonDirectPaths.length > 0) {
      if (input.meta.sandboxMode === "sandboxed") {
        const overlayCheck = await checkNonDirectOverlayDirty(input.meta.nonDirectPaths, effectiveRunId, this.host.queryOverlayUpper);
        if (this.pending.get(input.requestId) !== rec) return;
        if (overlayCheck.dirty) {
          initialState = "human_only_dirty";
          initialReason = `Dirty non-Direct execution target (${overlayCheck.reason}): ${overlayCheck.matchedPaths.join(", ")}`;
        }
      }
    }

    // 3. Hard Floor, oversized, & dirty targets bypass L3 directly to Human L4.
    if (initialState !== "pending_l3") {
      this.transitionToL4(rec, initialState, initialReason);
      return;
    }

    if (!this.approverSettings.get(input.workspaceId).enabled) {
      this.transitionToL4(rec, "human_only_l3_off", "L3 approval is off for this workspace.");
      return;
    }

    // Dispatch to the workspace's read-only L3 approver with a 45s cap.
    this.emitWorkspace(input.workspaceId);
    rec.l3Timer = setTimeout(() => {
      this.handleL3Timeout(input.requestId);
    }, this.l3TimeoutMs);

    let dispatchedApproverId: string | null = null;
    try {
      const parentAgentId = input.agentParentId ?? input.agentLabels?.["paseo.parent-agent-id"] ?? null;
      const worker = await this.authorization.refresh(input.agentId, parentAgentId);
      if (this.pending.get(input.requestId) !== rec || rec.tracked.state !== "pending_l3") return;
      dispatchedApproverId = await this.ensureL3Approver(ws);
      if (this.pending.get(input.requestId) !== rec || rec.tracked.state !== "pending_l3") return;
      rec.assignedApproverId = dispatchedApproverId;
      // Build and record against the ledger synchronously, so a concurrent dispatch to the same
      // approver sees these keys as sent and does not repeat them.
      const ledger = this.approverLedgers.get(dispatchedApproverId) ?? { sent: new Set<string>(), chars: 0, requests: 0 };
      this.approverLedgers.set(dispatchedApproverId, ledger);
      const { bundle, sentKeys } = buildL3ReviewBundle({
        requestId: input.requestId,
        workerAgentId: input.agentId,
        workerParentAgentId: parentAgentId,
        workspaceId: input.workspaceId,
        requestPreview: input.requestPreview,
        meta: rec.meta,
        authorization: worker.messages,
        retracted: worker.retracted,
        authorizationComplete: worker.complete,
        toolCalls: worker.toolCalls,
        alreadySent: ledger.sent,
      });
      const prompt = formatL3Prompt(bundle);
      for (const key of sentKeys) ledger.sent.add(key);
      ledger.chars += prompt.length;
      ledger.requests += 1;
      // Enqueue before sending: a fast approver turn may end before `send` resolves.
      const queue = this.approverQueues.get(dispatchedApproverId) ?? [];
      queue.push(input.requestId);
      this.approverQueues.set(dispatchedApproverId, queue);
      try {
        await this.host.sendToL3Approver(dispatchedApproverId, prompt);
      } catch (err) {
        const idx = queue.indexOf(input.requestId);
        if (idx >= 0) queue.splice(idx, 1);
        throw err;
      }
    } catch (err) {
      // Only retire the exact approver instance this request dispatched to, and never touch
      // a newer approver if this request has already timed out or moved out of `pending_l3` (B5b).
      if (this.pending.get(input.requestId) !== rec || rec.tracked.state !== "pending_l3") return;
      const msg = err instanceof Error ? err.message : String(err);
      this.retireApproverInstance(ws, dispatchedApproverId, `L3 dispatch failed: ${msg}`, input.requestId);
    }
  }

  private async ensureL3Approver(ws: WorkspaceRuntimeState): Promise<string> {
    if (ws.spawnInFlight) return ws.spawnInFlight;
    if (ws.l3AgentId && ws.l3Healthy) {
      // A spent session keeps serving while it still owes verdicts; it rotates once idle.
      const busy = this.approverOwes(ws.l3AgentId) > 0;
      if (!this.approverSpent(ws.l3AgentId) || busy) return ws.l3AgentId;
    }

    const settings = this.approverSettings.get(ws.workspaceId);
    const promise = Promise.resolve()
      .then(async (): Promise<string> => {
        if (ws.l3AgentId) {
          const oldId = ws.l3AgentId;
          ws.l3AgentId = null;
          this.forgetApprover(oldId);
          void this.host.archiveAgent(oldId).catch(() => {});
        }
        const spawnedId = await this.host.spawnWorkspaceL3Approver(ws.workspaceId, ws.cwd, settings.workspaceModel ?? settings.defaultModel);
        if (ws.spawnInFlight !== promise || this.workspaces.get(ws.workspaceId) !== ws) {
          void this.host.archiveAgent(spawnedId).catch(() => {});
          throw new Error("Workspace approver changed while it was starting.");
        }
        ws.l3AgentId = spawnedId;
        ws.l3Healthy = true;
        this.emitWorkspace(ws.workspaceId);
        return spawnedId;
      })
      .finally(() => {
        if (ws.spawnInFlight === promise) ws.spawnInFlight = null;
      });

    ws.spawnInFlight = promise;
    return promise;
  }

  private handleL3Timeout(requestId: string): void {
    const rec = this.pending.get(requestId);
    if (!rec || rec.tracked.state !== "pending_l3" || rec.responding) return;
    const ws = this.getOrCreateWorkspace(rec.tracked.workspaceId);
    const reason = `L3 review timed out after ${Math.round(this.l3TimeoutMs / 1000)}s`;
    this.retireApproverInstance(ws, rec.assignedApproverId, reason, requestId);
  }

  /**
   * The approver's latest rows, extended backwards while the oldest row read still belongs to
   * `turnId`: a long investigation can push the turn's prompt out of the tail page.
   */
  private async readApproverRows(approverId: string, turnId: string | null): Promise<unknown[]> {
    let page = await this.host.getTimelinePage(approverId);
    const rows = [...unwrapTimelineRows(page)];
    for (let pages = 0; turnId !== null && this.host.getTimelineBefore && pages < MAX_TURN_PAGES_BACK; pages++) {
      const oldest = unwrapTimelineEntries({ entries: rows.slice(0, 1) })[0];
      const start = readStartCursor(page);
      if (!oldest || oldest.turnId !== turnId || !start || !readHasOlder(page)) break;
      try {
        page = await this.host.getTimelineBefore(approverId, start);
      } catch {
        break;
      }
      const older = unwrapTimelineRows(page);
      if (older.length === 0) break;
      rows.unshift(...older);
    }
    return rows;
  }

  private async readApproverTurn(approverId: string, turnId: string | null): Promise<L3TurnReading> {
    let turn = readL3Turn({ entries: await this.readApproverRows(approverId, turnId) }, turnId);
    const unanswered = turn.requestIds.some((id) => !turn.verdicts.some((v) => v.requestId === id));
    if ((!turn.found || unanswered) && this.timelineSettleMs > 0) {
      // The final assistant message can land in the timeline just after `turn_completed`.
      await new Promise((r) => setTimeout(r, this.timelineSettleMs));
      turn = readL3Turn({ entries: await this.readApproverRows(approverId, turnId) }, turnId);
    }
    return turn;
  }

  /**
   * Called from `agent.turn.after` for an L3 approver. Finds the turn's rows by its turn id,
   * applies the final verdict for each request whose router prompt the turn answered, and
   * degrades those it answered without one. A turn some other agent started is ignored, and so
   * is any turn whose rows cannot be found, failed ones included (a turn that fails to start has
   * no turn id): its requests, if any, are left to the L3 timeout.
   */
  async handleL3TurnEnded(approverId: string, outcome: L3TurnOutcome, turnId: string | null = null): Promise<void> {
    if (!this.workspaceOfApprover(approverId)) return;
    const turn = await this.readApproverTurn(approverId, turnId);
    if (turn.found && turn.requestIds.length === 0) return;
    if (!turn.found) return;
    const answered = new Set(turn.requestIds);

    const ws = this.workspaceOfApprover(approverId);
    if (!ws) return;
    if (outcome.kind !== "completed") {
      const detail = outcome.kind === "failed" ? (outcome.error?.message ?? "unknown error") : (outcome.reason ?? "canceled");
      this.retireApproverInstance(ws, approverId, `L3 turn ${outcome.kind}: ${detail}`, [...answered][0]);
      return;
    }

    for (const verdict of turn.verdicts) {
      if (!answered.has(verdict.requestId)) continue;
      const rec = this.pending.get(verdict.requestId);
      if (!rec || rec.assignedApproverId !== approverId) continue;
      if (rec.tracked.state !== "pending_l3" || rec.responding) continue;
      await this.handleL3Verdict(verdict, approverId);
      this.settleFromQueue(approverId, verdict.requestId);
    }

    for (const requestId of answered) {
      const rec = this.pending.get(requestId);
      this.settleFromQueue(approverId, requestId);
      if (!rec || rec.assignedApproverId !== approverId) continue;
      if (rec.tracked.state !== "pending_l3" || rec.responding) continue;
      this.degradeL3FailureSync(rec, `L3 approver ended its turn without a valid ${L3_VERDICT_SENTINEL} line`);
    }
  }

  private workspaceOfApprover(approverId: string): WorkspaceRuntimeState | undefined {
    for (const ws of this.workspaces.values()) {
      if (ws.l3AgentId === approverId) return ws;
    }
    return undefined;
  }

  async handleL3Verdict(verdict: L3VerdictInput, approverId?: string): Promise<{ accepted: boolean; note: string }> {
    const rec = this.pending.get(verdict.requestId);
    if (!rec || rec.tracked.state !== "pending_l3" || rec.responding) {
      return { accepted: false, note: "Request is no longer pending L3 review." };
    }
    if (approverId !== undefined && rec.assignedApproverId !== approverId) {
      return { accepted: false, note: "Request was not dispatched to this approver." };
    }

    if (verdict.payloadHash !== rec.meta.payloadHash) {
      this.transitionToL4(rec, "l3_degraded_to_human", "L3 verdict rejected: payloadHash mismatch.");
      return { accepted: false, note: "payloadHash mismatch; escalated to human L4." };
    }

    if (rec.meta.boundaryClass === "hard_floor") {
      this.transitionToL4(rec, "human_only_hard_floor", "Hard Floor cannot be approved by L3.");
      return { accepted: false, note: "Hard Floor violation; escalated to human L4." };
    }

    const ws = this.getOrCreateWorkspace(rec.tracked.workspaceId);
    ws.l3Healthy = true;

    if (verdict.behavior === "escalate") {
      this.transitionToL4(rec, "l3_escalated_to_human", `L3 escalated: ${verdict.reason}`);
      return { accepted: true, note: "Escalated to human L4 (request remains pending)." };
    }

    if (verdict.behavior === "deny") {
      const prev = ws.consecutiveDenialsByAgent.get(rec.tracked.agentId) ?? 0;
      const nextCount = prev + 1;
      ws.consecutiveDenialsByAgent.set(rec.tracked.agentId, nextCount);
      if (nextCount >= MAX_CONSECUTIVE_L3_SOFT_DENIALS) {
        ws.consecutiveDenialsByAgent.set(rec.tracked.agentId, 0);
        this.transitionToL4(rec, "l3_escalated_to_human", `L3 blocked ${nextCount} consecutive actions (${verdict.reason}); escalated to human L4.`);
        return { accepted: true, note: "Consecutive denial cap reached; escalated to human L4." };
      }
      const ok = await this.deliverReply(rec, { behavior: "deny", message: `Blocked by L3 approver: ${verdict.reason}` }, "L3 soft-deny");
      return ok ? { accepted: true, note: "Soft-denied with feedback to worker." } : { accepted: false, note: "Failed to deliver soft-deny; escalated to human L4." };
    }

    const hashCheck = reverifyFileHashes(rec.meta.fileHashes, this.host.hashFile);
    if (!hashCheck.ok) {
      const changed = hashCheck.mismatches.map((m) => m.path).join(", ");
      this.transitionToL4(rec, "human_only_dirty", `TOCTOU detected: file hash changed during L3 review (${changed}); escalated to human L4.`);
      return { accepted: false, note: "File hash mismatch (TOCTOU); escalated to human L4." };
    }

    ws.consecutiveDenialsByAgent.set(rec.tracked.agentId, 0);
    const ok = await this.deliverReply(rec, { behavior: "allow" }, "L3 allow");
    return ok ? { accepted: true, note: "Approved (single-use allow once)." } : { accepted: false, note: "Failed to deliver allow; escalated to human L4." };
  }

  /**
   * Authoritative completion confirmation from Paseo's `agent.permission.after` hook (B6).
   * Records Workspace Approval Memory ONLY when Human L4 chose `always` on a non-Hard-Floor call.
   * The event does not name who answered, and an ancestor agent can answer a subagent's request
   * through `respond_to_permission`, so only a top-level agent's `always` can be the human's.
   */
  handlePermissionAfter(input: { requestId: string; behavior?: string; selectedActionId?: string }): void {
    const rec = this.pending.get(input.requestId);
    if (!rec) return;
    this.clearTimers(rec);
    this.pending.delete(input.requestId);

    if (!rec.answeredByRouter && !rec.answerableByAncestor && input.behavior === "allow" && input.selectedActionId === "always") {
      this.memory.recordHumanApproval({
        workspaceId: rec.tracked.workspaceId,
        sandboxMode: rec.tracked.sandboxMode,
        canonicalActionKey: rec.canonicalActionKey,
        action: rec.tracked.action,
        boundaryClass: rec.meta.boundaryClass,
        grantedBy: "human_l4",
      });
    }

    this.emitWorkspace(rec.tracked.workspaceId);
  }

  handleAgentClosed(agentId: string): void {
    this.authorization.forget(agentId);
    const ws = this.workspaceOfApprover(agentId);
    if (!ws) return;

    const pendingReviews = this.approverOwes(agentId);
    if (pendingReviews > 0) {
      const reviews = pendingReviews === 1 ? "review" : "reviews";
      this.retireApproverInstance(ws, agentId, `L3 approver closed with ${pendingReviews} pending ${reviews}. A new approver starts on the next L3 request`);
      return;
    }

    ws.l3AgentId = null;
    ws.l3Healthy = true;
    ws.lastDegradationReason = null;
    this.forgetApprover(agentId);
    this.emitWorkspace(ws.workspaceId);
  }

  async handleWorkspaceArchived(workspaceId: string): Promise<void> {
    for (const [reqId, rec] of this.pending.entries()) {
      if (rec.tracked.workspaceId === workspaceId) {
        this.clearTimers(rec);
        this.pending.delete(reqId);
      }
    }
    for (const [agentId, wsId] of this.agentToWorkspace.entries()) {
      if (wsId === workspaceId) this.agentToWorkspace.delete(agentId);
    }
    const ws = this.workspaces.get(workspaceId);
    this.workspaces.delete(workspaceId);
    if (ws?.l3AgentId) {
      this.forgetApprover(ws.l3AgentId);
      void this.host.archiveAgent(ws.l3AgentId).catch(() => {});
    }
  }

  dispose(): void {
    for (const rec of this.pending.values()) this.clearTimers(rec);
    this.pending.clear();
    this.approverQueues.clear();
    this.approverLedgers.clear();
    this.listeners.clear();
  }
}

/** Pages of older rows read to reach the start of one approver turn. */
const MAX_TURN_PAGES_BACK = 10;

function unwrapTimelineRows(page: unknown): unknown[] {
  if (!page || typeof page !== "object") return [];
  const entries = (page as { entries?: unknown }).entries;
  return Array.isArray(entries) ? entries : [];
}

function readStartCursor(page: unknown): TimelineCursor | null {
  const start = (page && typeof page === "object" ? (page as { startCursor?: unknown }).startCursor : null) as Record<string, unknown> | null | undefined;
  return start && typeof start.epoch === "string" && typeof start.seq === "number" ? { epoch: start.epoch, seq: start.seq } : null;
}

function readHasOlder(page: unknown): boolean {
  return Boolean(page && typeof page === "object" && (page as { hasOlder?: unknown }).hasOlder === true);
}

function formatL3Prompt(bundle: L3ReviewBundle): string {
  // Compact JSON: the bundle is read by a model, and indentation only adds tokens.
  return [
    `${L3_REQUEST_HEADER} ${bundle.requestId}`,
    "Review this pending agent permission request. Authorization rules are in your system prompt.",
    `End your reply with one line \`${L3_VERDICT_SENTINEL} {"requestId":…,"payloadHash":…,"behavior":"allow"|"deny"|"escalate","reason":…}\` for this request, copying requestId and payloadHash from this bundle; if several requests arrived together, end with one such line for each.`,
    "",
    JSON.stringify(bundle),
  ].join("\n");
}
