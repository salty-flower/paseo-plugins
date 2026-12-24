// Parses the L3 approver's verdict out of its own assistant replies.
// The approver runs on a provider with `paseoTools` disabled, so Paseo serves it no plugin
// tools; it answers with one sentinel line instead, and the router reads the line from the
// approver's timeline when its turn ends. Only `assistant_message` items are scanned: the
// prompt the router sent is a `user_message` and must never count as a verdict.

import { unwrapTimelineEntries } from "./review-bundle";

export const L3_VERDICT_SENTINEL = "PERMISSION_VERDICT:";
/**
 * First line of every router prompt. Paseo cuts the longest strings of an oversized timeline
 * item, which can break the bundle's JSON line, but keeps a prompt's opening line.
 */
export const L3_REQUEST_HEADER = "L3 review request:";

export interface L3Verdict {
  requestId: string;
  payloadHash: string;
  behavior: "allow" | "deny" | "escalate";
  reason: string;
}

const VERDICT_KEYS = ["behavior", "payloadHash", "reason", "requestId"];
const BEHAVIORS = new Set(["allow", "deny", "escalate"]);

/** Exactly the four keys, each a non-empty string in range; anything else is no verdict. */
function asVerdict(value: unknown): L3Verdict | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (Object.keys(rec).sort().join(",") !== VERDICT_KEYS.join(",")) return null;
  const { requestId, payloadHash, behavior, reason } = rec;
  if (typeof requestId !== "string" || requestId.length === 0) return null;
  if (typeof payloadHash !== "string" || payloadHash.length < 16) return null;
  if (typeof behavior !== "string" || !BEHAVIORS.has(behavior)) return null;
  if (typeof reason !== "string" || reason.length === 0 || reason.length > 400) return null;
  return { requestId, payloadHash, behavior: behavior as L3Verdict["behavior"], reason };
}

/** A sentinel line: a verdict, or a malformed line for a known request, or for an unknown one. */
type VerdictLine = { verdict: L3Verdict } | { invalid: string | null };

function verdictLines(text: string): VerdictLine[] {
  const lines: VerdictLine[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line
      .trim()
      .replace(/^`+|`+$/g, "")
      .trim();
    if (!trimmed.startsWith(L3_VERDICT_SENTINEL)) continue;
    const body = trimmed.slice(L3_VERDICT_SENTINEL.length);
    let verdict: L3Verdict | null = null;
    try {
      verdict = asVerdict(JSON.parse(body));
    } catch {
      // Malformed JSON: no verdict on this line.
    }
    if (verdict) {
      lines.push({ verdict });
    } else {
      const named = /"requestId"\s*:\s*"([^"\\]+)"/.exec(body);
      lines.push({ invalid: named ? named[1] : null });
    }
  }
  return lines;
}

/**
 * The last line per request wins: a reply may quote a line before reaching its own. A
 * malformed final line also wins, as no verdict, so an earlier quoted one never stands in for
 * it; a malformed line that names no request voids every verdict before it.
 */
function lastPerRequest(lines: VerdictLine[]): L3Verdict[] {
  const byRequest = new Map<string, L3Verdict | null>();
  for (const line of lines) {
    if ("verdict" in line) {
      byRequest.delete(line.verdict.requestId);
      byRequest.set(line.verdict.requestId, line.verdict);
    } else if (line.invalid !== null) {
      byRequest.delete(line.invalid);
      byRequest.set(line.invalid, null);
    } else {
      for (const key of byRequest.keys()) byRequest.set(key, null);
    }
  }
  return [...byRequest.values()].filter((v): v is L3Verdict => v !== null);
}

function assistantVerdicts(items: unknown[]): L3Verdict[] {
  const lines: VerdictLine[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (item.type !== "assistant_message" || typeof item.text !== "string") continue;
    lines.push(...verdictLines(item.text));
  }
  return lastPerRequest(lines);
}

/**
 * Returns the final verdict per request in the approver's assistant replies, in the order
 * each request's final line appears. A line is `PERMISSION_VERDICT: {json}`, optionally wrapped
 * in backticks; a line that carries the sentinel but fails the schema is dropped, never repaired.
 */
export function extractL3Verdicts(timelinePage: unknown): L3Verdict[] {
  return assistantVerdicts(unwrapTimelineEntries(timelinePage).map((e) => e.item));
}

/**
 * The request ids of router prompts among these items, from each prompt's header line. The
 * router's own `send` lands as a `user_message` (several queued prompts may share one turn); a
 * prompt another agent sends lands as a `tool_call` carrying `agentMessage`, so it never counts.
 */
function routerPromptRequestIds(items: unknown[]): string[] {
  const ids: string[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (item.type !== "user_message" || typeof item.text !== "string") continue;
    for (const line of item.text.split("\n")) {
      if (!line.startsWith(L3_REQUEST_HEADER)) continue;
      const id = line.slice(L3_REQUEST_HEADER.length).trim();
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

export interface L3TurnReading {
  /** The rows hold this turn. */
  found: boolean;
  /** Requests whose router prompt this turn answered; empty for a turn the router did not start. */
  requestIds: string[];
  /** Final verdict per request in this turn's replies. */
  verdicts: L3Verdict[];
}

/** Reads one approver turn out of timeline rows by the turn id Paseo puts on each row. */
export function readL3Turn(timelineRows: unknown, turnId: string | null): L3TurnReading {
  const own =
    turnId === null
      ? []
      : unwrapTimelineEntries(timelineRows)
          .filter((e) => e.turnId === turnId)
          .map((e) => e.item);
  if (own.length === 0) return { found: false, requestIds: [], verdicts: [] };
  return { found: true, requestIds: routerPromptRequestIds(own), verdicts: assistantVerdicts(own) };
}
