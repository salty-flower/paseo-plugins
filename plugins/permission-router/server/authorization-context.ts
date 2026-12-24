// Reads a worker's Paseo timeline for L3: who asked it to do what, by provenance, and the
// tool calls it made.
//
// Paseo records a person's prompt as a `user_message`, and a prompt another agent sent through
// `send_agent_prompt` or `create_agent` as a `tool_call` carrying `agentMessage.sender`. The daemon
// derives that sender from a trailing marker whose `length` it computes over the whole body, so a
// sending agent cannot dress its text up as a person's; provider-emitted tool calls cannot carry
// `agentMessage` at all. The task prompt sits at the start of a long timeline, so the tracker scans
// forward from the start once per worker and then only reads what is new.
//
// A rewind does not change the epoch for the plugin's client, which declares rewind support:
// Paseo instead sends `retirements` ({seq, retireFromSeq}) in the page that covers the rewind's own
// seq, which a forward read always reaches. Messages in a retired range are dropped and reported
// as retracted, because an approver session may already have been sent them.

import { unwrapTimelineEntries, type WorkerToolCall, workerToolCall } from "./review-bundle";

export const MAX_AUTHORIZATION_MESSAGE_CHARS = 12_000;
const PAGE_LIMIT = 200;
const MAX_PAGES_PER_REFRESH = 50;

export interface AuthorizationMessage {
  /** Stable per worker; used to send each message to an approver session only once. */
  key: string;
  tier: "human" | "delegated";
  text: string;
  senderAgentId?: string;
  senderTitle?: string;
  /** The sender is the agent that created this worker. */
  fromParent?: boolean;
}

export interface TimelineCursor {
  epoch: string;
  seq: number;
}

/** One page read forward from `cursor` (from the start when `cursor` is null). */
export type FetchTimelineSince = (agentId: string, cursor: TimelineCursor | null) => Promise<unknown>;

export { PAGE_LIMIT as TIMELINE_PAGE_LIMIT };

function clampMessage(text: string): string {
  if (text.length <= MAX_AUTHORIZATION_MESSAGE_CHARS) return text;
  const omitted = text.length - MAX_AUTHORIZATION_MESSAGE_CHARS;
  return `${text.slice(0, MAX_AUTHORIZATION_MESSAGE_CHARS)}\n[truncated ${omitted} chars]`;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Classifies one timeline item as an authorization message, or `null` when it is not one. */
function authorizationMessage(raw: unknown, parentAgentId: string | null): AuthorizationMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;

  if (item.type === "user_message") {
    const text = str(item.text)?.trim();
    if (!text) return null;
    const id = str(item.messageId) ?? str(item.clientMessageId) ?? str(item.id) ?? text;
    return { key: `human:${id}`, tier: "human", text: clampMessage(text) };
  }

  if (item.type === "tool_call" && item.agentMessage && typeof item.agentMessage === "object") {
    const message = item.agentMessage as Record<string, unknown>;
    const sender = (message.sender ?? {}) as Record<string, unknown>;
    const senderAgentId = str(sender.id);
    const text = str(message.text)?.trim();
    if (message.event !== "message" || !senderAgentId || !text) return null;
    return {
      key: `delegated:${str(item.callId) ?? text}`,
      tier: "delegated",
      text: clampMessage(text),
      senderAgentId,
      ...(str(sender.title) ? { senderTitle: str(sender.title) } : {}),
      fromParent: parentAgentId !== null && senderAgentId === parentAgentId,
    };
  }
  return null;
}

/** Classifies timeline items into authorization messages; everything else is not authorization. */
export function extractAuthorizationMessages(timelinePageOrItems: unknown, parentAgentId: string | null): AuthorizationMessage[] {
  const out: AuthorizationMessage[] = [];
  for (const { item } of unwrapTimelineEntries(timelinePageOrItems)) {
    const message = authorizationMessage(item, parentAgentId);
    if (message) out.push(message);
  }
  return out;
}

interface Retirement {
  seq: number;
  retireFromSeq: number;
}

function readPage(page: unknown): {
  epoch: string | null;
  endCursor: TimelineCursor | null;
  hasNewer: boolean;
  stale: boolean;
  retirements: Retirement[];
} {
  const rec = (page && typeof page === "object" ? page : {}) as Record<string, unknown>;
  const end = rec.endCursor as Record<string, unknown> | null | undefined;
  const endCursor = end && typeof end.epoch === "string" && typeof end.seq === "number" ? { epoch: end.epoch, seq: end.seq } : null;
  const retirements = Array.isArray(rec.retirements)
    ? rec.retirements.flatMap((r) => {
        const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
        return typeof o.seq === "number" && typeof o.retireFromSeq === "number" ? [{ seq: o.seq, retireFromSeq: o.retireFromSeq }] : [];
      })
    : [];
  return {
    epoch: typeof rec.epoch === "string" ? rec.epoch : null,
    endCursor,
    hasNewer: rec.hasNewer === true,
    stale: rec.staleCursor === true || rec.reset === true,
    retirements,
  };
}

interface Seen<T> {
  seq: number | null;
  value: T;
}

interface WorkerScan {
  cursor: TimelineCursor | null;
  messages: Seen<AuthorizationMessage>[];
  toolCalls: Map<string, Seen<WorkerToolCall>>;
  /** Keys of messages a rewind removed after they were read. */
  retracted: Set<string>;
}

export interface WorkerTimelineState {
  messages: AuthorizationMessage[];
  /** Oldest first; a call that changed status appears once, with its latest status. */
  toolCalls: WorkerToolCall[];
  /** Message keys a rewind removed; an approver sent them earlier must stop relying on them. */
  retracted: string[];
  /** False when the last read failed, so newer instructions may be missing. */
  complete: boolean;
}

function emptyScan(): WorkerScan {
  return { cursor: null, messages: [], toolCalls: new Map(), retracted: new Set() };
}

function retire(scan: WorkerScan, r: Retirement): void {
  const inRange = (seq: number | null) => seq !== null && seq >= r.retireFromSeq && seq < r.seq;
  scan.messages = scan.messages.filter((m) => {
    if (!inRange(m.seq)) return true;
    scan.retracted.add(m.value.key);
    return false;
  });
  for (const [key, call] of scan.toolCalls) {
    if (inRange(call.seq)) scan.toolCalls.delete(key);
  }
}

/** Keeps each worker's authorization messages and tool calls, reading only new rows after the first scan. */
export class WorkerAuthorizationTracker {
  private readonly scans = new Map<string, WorkerScan>();
  private readonly fetchSince: FetchTimelineSince;

  constructor(fetchSince: FetchTimelineSince) {
    this.fetchSince = fetchSince;
  }

  async refresh(agentId: string, parentAgentId: string | null): Promise<WorkerTimelineState> {
    let scan = this.scans.get(agentId) ?? emptyScan();
    // Stays false only if a read fails or the page budget runs out before the newest row.
    let complete = false;
    for (let pages = 0; pages < MAX_PAGES_PER_REFRESH; pages++) {
      let page: unknown;
      try {
        page = await this.fetchSince(agentId, scan.cursor);
      } catch {
        // Review with what is known, but say so: a missing newer message may be a restriction.
        break;
      }
      const { epoch, endCursor, hasNewer, stale, retirements } = readPage(page);
      // A replaced timeline invalidates what was read: start over, and retract everything sent.
      if (scan.cursor && (stale || (epoch !== null && epoch !== scan.cursor.epoch))) {
        const retracted = new Set([...scan.retracted, ...scan.messages.map((m) => m.value.key)]);
        scan = { ...emptyScan(), retracted };
        continue;
      }
      // Retirements apply before the page's own entries.
      for (const r of retirements) retire(scan, r);
      const known = new Set(scan.messages.map((m) => m.value.key));
      for (const { item, seq } of unwrapTimelineEntries(page)) {
        const message = authorizationMessage(item, parentAgentId);
        if (message) {
          if (!known.has(message.key)) {
            scan.messages.push({ seq, value: message });
            known.add(message.key);
            // Re-added after a rewind (the same message sent again) means it applies again.
            scan.retracted.delete(message.key);
          }
          continue;
        }
        const call = workerToolCall(item);
        if (call) {
          // A later row for the same call carries its newer status; it keeps its first position.
          const previous = scan.toolCalls.get(call.key);
          scan.toolCalls.set(call.key, { seq: previous?.seq ?? seq, value: call });
        }
      }
      if (endCursor) scan.cursor = endCursor;
      if (!hasNewer || !endCursor) {
        complete = true;
        break;
      }
    }
    this.scans.set(agentId, scan);
    return {
      messages: scan.messages.map((m) => m.value),
      toolCalls: [...scan.toolCalls.values()].map((c) => c.value),
      retracted: [...scan.retracted],
      complete,
    };
  }

  forget(agentId: string): void {
    this.scans.delete(agentId);
  }
}
