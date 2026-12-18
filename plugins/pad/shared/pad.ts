import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** Longest section name; a heading, not a sentence. */
export const SECTION_NAME_MAX = 60;
/** Longest spec per section: genui's compiler refuses a longer ```ui source (LIMITS.sourceChars). */
export const SECTION_SPEC_MAX = 20_000;
/**
 * Separates names in older tool replies and in the stale reminder; a name
 * containing it could not be told apart from two names, so new sections may not.
 */
export const NAME_SEPARATOR = " · ";
/** The middle dot and the dots agents type in its place. */
const SEPARATOR_LOOKALIKES = /[\u00B7\u2022\u2219\u22C5\u30FB\uFF65]/;

/** Why a section name cannot be written, or null when it can. */
export function sectionNameProblem(name: string): string | null {
  const dot = SEPARATOR_LOOKALIKES.exec(name)?.[0];
  if (!dot) return null;
  return `Section names may not contain "${dot}": the pad uses "·" to separate a section's name from its age, so the name would read as two things. Use a colon, a dash or parentheses instead, for example "MR 42: review".`;
}

/**
 * What a section is for. `action`: waits on the user to decide or do
 * something. `status`: where a workstream stands. `explain`: a diagram or
 * walkthrough to read. The first two make up the board; explain sections have
 * their own column, no hourly reminder, and a shelf life instead.
 */
export const PAD_KINDS = ["action", "status", "explain"] as const;
export const padKindSchema = z.enum(PAD_KINDS);
export type PadKind = z.infer<typeof padKindSchema>;
/** How a section's source is drawn: a genui ```ui spec, or ```app HTML (explain only). */
export const padFormatSchema = z.enum(["ui", "app"]);
export type PadFormat = z.infer<typeof padFormatSchema>;
/** How long an explain section lasts before its agent is asked whether to keep it. */
export const EXPLAIN_TTL_HOURS = 48;
/** Longest shelf life the agent may give an explain section: thirty days. */
export const EXPLAIN_TTL_MAX_HOURS = 30 * 24;

export const padBindingSchema = z.object({
  workspaceId: z.string().trim().min(1).max(256).optional(),
  ref: z.string().min(1).max(256).optional(),
  label: z.string().trim().min(1).max(256).optional(),
});
export type PadBinding = z.infer<typeof padBindingSchema>;

export const padSectionSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  ui: z.string(),
  updatedAt: z.string(),
  binding: padBindingSchema.optional(),
  userOverride: z.boolean().optional(),
  /** Pads written before sections had a kind hold progress, so they read as status. */
  kind: padKindSchema.default("status"),
  format: padFormatSchema.optional(),
  /** The user's last press, comment or refresh on this section; the agent's next write or delete clears it. */
  lastButtonPress: z.object({ at: z.string(), label: z.string() }).optional(),
  /** Explain only: when the agent gets asked whether to keep it, and when it was. */
  expiresAt: z.string().optional(),
  expiryRemindedAt: z.string().optional(),
  /** First-screen characters at the last write, for the board-wide budget. */
  visibleChars: z.number().int().nonnegative().optional(),
});
export type PadSection = z.infer<typeof padSectionSchema>;
/** A section as the store's callers write it; `kind` falls back to status. */
export type PadSectionInput = z.input<typeof padSectionSchema>;

export function isBoard(section: PadSection): boolean {
  return section.kind !== "explain";
}

/** The board's action sections first, then status, each in the agent's order. */
export function boardSections(pad: Pad): PadSection[] {
  return [...pad.sections.filter((section) => section.kind === "action"), ...pad.sections.filter((section) => section.kind === "status")];
}

/** Explain sections, newest first. */
export function explainSections(pad: Pad): PadSection[] {
  return pad.sections.filter((section) => section.kind === "explain").sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function sectionId(section: PadSection): string {
  return section.id ?? `name:${section.name}`;
}

/**
 * The stale-pad reminder. `remindedAt` is the last reminder sent, which holds
 * off the next one until the agent writes again. The agent sets `snoozedUntil`
 * or `dismissed` through the pad tool; its next write lifts `dismissed`.
 */
export const padReminderSchema = z.object({
  remindedAt: z.string().optional(),
  snoozedUntil: z.string().optional(),
  dismissed: z.literal(true).optional(),
});
export type PadReminder = z.infer<typeof padReminderSchema>;

export const padSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  sections: z.array(padSectionSchema),
  updatedAt: z.string(),
  reminder: padReminderSchema.optional(),
});
export type Pad = z.infer<typeof padSchema>;

/** How long a pad goes without an agent write before the agent is reminded. */
export const STALE_AFTER_MS = 60 * 60_000;
/** Longest snooze the agent may ask for: a week. */
export const SNOOZE_MAX_MINUTES = 7 * 24 * 60;

/**
 * The agent's last write to the board; section times move only when the agent
 * writes them. Explain sections do not count: they go stale by shelf life.
 */
export function lastAgentWrite(pad: Pad): number {
  return Math.max(0, ...pad.sections.filter(isBoard).map((section) => Date.parse(section.updatedAt)));
}

/**
 * When the next reminder may go out, or null when none will: the agent
 * dismissed them, or was already reminded since its last write. One quiet
 * stretch gets one reminder, so a pad nobody tends is not nagged forever.
 */
export function nextReminderAt(pad: Pad): number | null {
  if (!pad.sections.some(isBoard)) return null;
  const reminder = pad.reminder ?? {};
  const lastWrite = lastAgentWrite(pad);
  if (reminder.dismissed) return null;
  if (reminder.remindedAt && Date.parse(reminder.remindedAt) >= lastWrite) return null;
  const snoozed = reminder.snoozedUntil ? Date.parse(reminder.snoozedUntil) : 0;
  return Math.max(lastWrite + STALE_AFTER_MS, snoozed);
}

/** Explain sections past their shelf life that their agent has not been asked about yet. */
export function expiredExplains(pad: Pad, now: number = Date.now()): PadSection[] {
  return pad.sections.filter((section) => section.kind === "explain" && section.expiresAt !== undefined && Date.parse(section.expiresAt) <= now && !section.expiryRemindedAt);
}

/** Every pad whose owner runs in this workspace, oldest owner first. */
export const padsInWorkspaceRpc = defineRpc({
  name: "pad.in_workspace",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({ pads: z.array(padSchema) }),
});

/** Agents with a pad, for the composer pills. */
export const padListRpc = defineRpc({
  name: "pad.list",
  input: z.object({}),
  output: z.object({
    pads: z.array(
      z.object({
        agentId: z.string(),
        workspaceId: z.string().nullable(),
        sections: z.number(),
        updatedAt: z.string(),
      }),
    ),
  }),
});

/**
 * Whether a user deletion is sent to the agent. Sending wakes an archived
 * agent, so when the agent is archived and `wake` is absent, nothing is
 * deleted and the reply says `archived`: the client asks the user, then calls
 * again with their choice.
 */
const wake = z.boolean().optional();
export const padClearRpc = defineRpc({
  name: "pad.clear",
  input: z.object({ agentId: z.string().min(1), wake }),
  output: z.object({ cleared: z.boolean(), archived: z.literal(true).optional() }),
});

export const padRemoveSectionRpc = defineRpc({
  name: "pad.remove_section",
  input: z.object({ agentId: z.string().min(1), sectionId: z.string().min(1), wake }),
  output: z.object({ removed: z.boolean(), archived: z.literal(true).optional() }),
});

/**
 * A message from a section reached its agent: the user answered it. Kept on
 * the section until the agent's next write or delete. Presses that send
 * nothing are reported only as `button.pressed` events.
 */
export const padAnsweredRpc = defineRpc({
  name: "pad.answered",
  input: z.object({ agentId: z.string().min(1), sectionId: z.string().min(1), label: z.string().min(1).max(1024), at: z.iso.datetime() }),
  output: z.object({ recorded: z.boolean() }),
});

export const padBindRpc = defineRpc({
  name: "pad.bind",
  input: z.object({ agentId: z.string().min(1), sectionId: z.string().min(1), binding: padBindingSchema }),
  output: z.object({ section: padSectionSchema }),
});

const eventTime = z.object({
  at: z.iso.datetime(),
  timeZone: z.string().min(1).max(128),
});
const observation = eventTime.extend({
  agentId: z.string().min(1),
  workspaceId: z.string().nullable(),
  sectionId: z.string().min(1),
});
const viewed = observation.extend({
  type: z.literal("section.viewed"),
  viewing: z.boolean(),
  dwellMs: z.number().int().nonnegative().optional(),
});
const pressed = observation.extend({
  type: z.literal("button.pressed"),
  buttonLabel: z.string().min(1).max(1024),
});
const bound = observation.extend({
  type: z.literal("section.bound"),
  binding: padBindingSchema,
  userOverride: z.boolean(),
  snapshot: z.literal(true).optional(),
});
const removed = observation.extend({ type: z.literal("section.removed") });
const snapshotComplete = eventTime.extend({
  type: z.literal("snapshot.complete"),
  pads: z.array(
    z.discriminatedUnion("complete", [
      z.object({ agentId: z.string().min(1), complete: z.literal(true), workspaceId: z.string().nullable(), sectionIds: z.array(z.string().min(1)) }),
      z.object({ agentId: z.string().min(1), complete: z.literal(false) }),
    ]),
  ),
});

export const padInteractionRpc = defineRpc({
  name: "pad.interaction",
  input: z.discriminatedUnion("type", [viewed, pressed]),
  output: z.object({}),
});
const eventDetails = z.discriminatedUnion("type", [bound, removed, viewed, pressed, snapshotComplete]);
export type PadEventDetails = z.infer<typeof eventDetails>;
export const padEventSchema = eventDetails.and(z.object({ v: z.literal(1), id: z.uuid() }));

/** What a pad button sends, so the agent knows the click came from its pad. */
export function padReply(section: string, text: string): string {
  return `[pad: ${section}] ${text}`;
}

/** What the section's comment box sends: the user's words, so the agent knows which section they are about. */
export function padComment(section: string, text: string): string {
  return padReply(section, text.trim());
}

/** The label a comment or a refresh is recorded under, as if it were a button. */
export const COMMENT_LABEL = "Comment";
export const REFRESH_LABEL = "Refresh";

/** What the section's refresh button sends. */
export function padRefreshRequest(section: string): string {
  return padReply(section, "Refresh this section: check where this work stands now and rewrite the section with the pad tool.");
}

/** What the agent hears when the user deletes one of its sections. */
export function padRemovedNotice(section: string): string {
  return padReply(section, "The user removed this section from your pad. Write it again only when it has something new they need.");
}

/** What the agent hears when the user clears its whole pad. */
export const padClearedNotice = "[pad] The user cleared your pad. Write a section again only when it has something new they need.";

/** What the agent hears when its pad has gone an hour without a write. */
export function padStaleReminder(pad: Pad, now: number = Date.now()): string {
  const since = new Date(lastAgentWrite(pad)).toISOString();
  const board = boardSections(pad);
  const sections = board.map((section) => `${section.name} (${age(section.updatedAt, now)})`).join(", ");
  const answered = board.filter((section) => section.lastButtonPress).map((section) => JSON.stringify(section.name));
  return [
    `[pad] Your pad has not changed in ${age(since, now)}: ${sections}.`,
    "Rewrite the sections that are out of date.",
    ...(answered.length > 0 ? [`The user already answered ${answered.join(", ")}: update or delete ${answered.length === 1 ? "it" : "them"}.`] : []),
    "This is the only reminder until your next write. If the pad is still current, there is nothing to do; to be reminded again later, call the pad tool with `snooze: <minutes>`.",
  ].join(" ");
}

/**
 * What the agent hears when explain sections pass their shelf life. It goes
 * out only while the agent is not running a turn: keeping or dropping a
 * diagram can wait.
 */
export function padExplainExpiry(sections: readonly PadSection[], now: number = Date.now()): string {
  const names = sections.map((section) => `${JSON.stringify(section.name)} (written ${age(section.updatedAt, now)} ago)`).join(", ");
  return [
    `[pad] Low priority: explain section${sections.length === 1 ? "" : "s"} ${names} reached the end of ${sections.length === 1 ? "its" : "their"} shelf life.`,
    'If one is still worth reading, keep it with the pad tool: `section` and `keepHours`, no `ui`. Otherwise delete it with `ui: ""`. Nothing is deleted for you.',
  ].join(" ");
}

/** "3m ago" style age; the pill and the panel header share it. */
export function age(iso: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}
