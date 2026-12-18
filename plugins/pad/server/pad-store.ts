import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { EXPLAIN_TTL_HOURS, nextReminderAt, type Pad, type PadBinding, type PadFormat, type PadKind, type PadSection, padSchema, sectionId } from "../shared/pad";
import { recordBinding, recordRemoval, padRoot as root } from "./pad-events";

const agentIdPattern = /^[A-Za-z0-9_-]+$/;

// One JSON file per owner agent, so a daemon restart keeps every pad; plugin
// timeline rows would not survive it.
function fileOf(agentId: string): string {
  // Agent ids are UUIDs; refuse anything that could leave the directory.
  if (!agentIdPattern.test(agentId)) throw new Error(`invalid agent id: ${agentId}`);
  return path.join(root, `${agentId}.json`);
}

export async function readPad(agentId: string): Promise<Pad | null> {
  try {
    return padSchema.parse(JSON.parse(await readFile(fileOf(agentId), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writePad(pad: Pad): Promise<void> {
  await mkdir(root, { recursive: true });
  const file = fileOf(pad.agentId);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(pad));
  await rename(temp, file);
}

// Tool calls from one agent can overlap; serialize read-modify-write per agent.
const chains = new Map<string, Promise<unknown>>();
function serialized<T>(agentId: string, work: () => Promise<T>): Promise<T> {
  const next = (chains.get(agentId) ?? Promise.resolve()).then(work, work);
  const settled = next
    .catch(() => undefined)
    .then(() => {
      if (chains.get(agentId) === settled) chains.delete(agentId);
    });
  chains.set(agentId, settled);
  return next;
}

function sameBinding(a: PadBinding | undefined, b: PadBinding | undefined): boolean {
  return (a === undefined) === (b === undefined) && a?.workspaceId === b?.workspaceId && a?.ref === b?.ref && a?.label === b?.label;
}

function bindingChanges(pad: Pad, previous: PadSection | undefined, next: PadSection, now: string, workspaceChanged = false): void {
  if (previous?.userOverride !== next.userOverride || !sameBinding(previous?.binding, next.binding) || (workspaceChanged && (next.binding || next.userOverride))) {
    recordBinding(pad, next, now);
  }
}

/** A write that would move a section to another kind; the agent deletes it first, so moving is deliberate. */
export class KindChangeError extends Error {
  readonly section: string;
  readonly from: PadKind;
  readonly to: PadKind;
  constructor(section: string, from: PadKind, to: PadKind) {
    super(`"${section}" is a ${from} section. To make it ${to}, delete it first (\`ui: ""\`), then write it again with \`kind: "${to}"\`.`);
    this.section = section;
    this.from = from;
    this.to = to;
  }
}

export interface SectionOptions {
  /** Required to change nothing about an existing section's kind; a new section without one is status. */
  kind?: PadKind;
  format?: PadFormat;
  /** Explain only: hours until the agent is asked whether to keep it. */
  keepHours?: number;
  visibleChars?: number;
}

/**
 * Replaces one section, or deletes it when `ui` is null; new sections go last.
 * A rewrite drops the user's recorded press: the agent has answered it.
 */
export function putSection(agentId: string, workspaceId: string | null, name: string, ui: string | null, binding?: PadBinding, options: SectionOptions = {}): Promise<Pad | null> {
  return serialized(agentId, async () => {
    const now = new Date().toISOString();
    const pad = (await readPad(agentId)) ?? { agentId, workspaceId, sections: [], updatedAt: now };
    const index = pad.sections.findIndex((section) => section.name === name);
    const previous = pad.sections[index];
    const workspaceChanged = workspaceId !== null && workspaceId !== pad.workspaceId;
    let next: PadSection | undefined;
    if (ui === null) {
      if (index === -1) return pad.sections.length === 0 ? null : pad;
      pad.sections.splice(index, 1);
    } else {
      const kind = options.kind ?? previous?.kind ?? "status";
      if (previous && previous.kind !== kind) throw new KindChangeError(name, previous.kind, kind);
      // User overrides stay in effect across agent writes.
      const effective = previous?.userOverride || binding === undefined ? previous?.binding : binding;
      const id = previous ? previous.id : randomUUID();
      next = { id, name, ui, updatedAt: now, binding: effective, userOverride: previous?.userOverride, kind };
      if (options.format === "app") next.format = "app";
      if (options.visibleChars !== undefined) next.visibleChars = options.visibleChars;
      if (kind === "explain") next.expiresAt = new Date(Date.parse(now) + (options.keepHours ?? EXPLAIN_TTL_HOURS) * 3_600_000).toISOString();
      if (index === -1) pad.sections.push(next);
      else pad.sections[index] = next;
    }
    pad.workspaceId = workspaceId ?? pad.workspaceId;
    pad.updatedAt = now;
    // A dismissal lasts until the agent's next board write; a snooze keeps its
    // time. Explain sections have no part in that reminder, so they leave it.
    const touchedBoard = (next ?? previous)?.kind !== "explain";
    if (pad.reminder?.dismissed && touchedBoard) {
      const { dismissed: _, ...rest } = pad.reminder;
      pad.reminder = Object.keys(rest).length > 0 ? rest : undefined;
    }
    if (pad.sections.length === 0) {
      await rm(fileOf(agentId), { force: true });
    } else {
      await writePad(pad);
    }
    if (next) bindingChanges(pad, previous, next, now, workspaceChanged);
    else if (previous) recordRemoval(pad, previous, now);
    if (workspaceChanged) {
      for (const section of pad.sections) {
        if (section !== next && (section.binding || section.userOverride)) recordBinding(pad, section, now);
      }
    }
    return pad.sections.length > 0 ? pad : null;
  });
}

export function overrideBinding(agentId: string, id: string, binding: PadBinding): Promise<PadSection> {
  return serialized(agentId, async () => {
    const pad = await readPad(agentId);
    const index = pad?.sections.findIndex((section) => sectionId(section) === id) ?? -1;
    const previous = pad?.sections[index];
    if (!pad || !previous) throw new Error("This pad section is no longer available.");
    if (previous.userOverride && sameBinding(previous.binding, binding)) return previous;
    const next = { ...previous, binding, userOverride: true };
    const now = new Date().toISOString();
    pad.sections[index] = next;
    await writePad(pad);
    bindingChanges(pad, previous, next, now);
    return next;
  });
}

/**
 * Records the user's press, comment or refresh on a section, so the agent's
 * tool replies and reminders can say the section waits on it. Null when the
 * section is gone; the press still reached the agent.
 */
export function recordButtonPress(agentId: string, id: string, label: string, at: string): Promise<PadSection | null> {
  return serialized(agentId, async () => {
    const pad = await readPad(agentId);
    const section = pad?.sections.find((entry) => sectionId(entry) === id);
    if (!pad || !section) return null;
    section.lastButtonPress = { at, label };
    await writePad(pad);
    return section;
  });
}

/** Moves an explain section's shelf life to `hours` from now without rewriting it. */
export function keepExplain(agentId: string, name: string, hours: number, now: number = Date.now()): Promise<PadSection | null> {
  return serialized(agentId, async () => {
    const pad = await readPad(agentId);
    const section = pad?.sections.find((entry) => entry.name === name);
    if (!pad || !section || section.kind !== "explain") return null;
    section.expiresAt = new Date(now + hours * 3_600_000).toISOString();
    delete section.expiryRemindedAt;
    await writePad(pad);
    return section;
  });
}

/**
 * Marks these explain sections as reminded, after their note went out. A
 * section the agent rewrote in the meantime carries a new expiry and is left
 * alone. Returns the sections marked.
 */
export function markExplainsReminded(agentId: string, due: readonly PadSection[], now: number = Date.now()): Promise<PadSection[]> {
  return serialized(agentId, async () => {
    const pad = await readPad(agentId);
    if (!pad) return [];
    const at = new Date(now).toISOString();
    const marked: PadSection[] = [];
    for (const section of pad.sections) {
      const sent = due.find((entry) => sectionId(entry) === sectionId(section));
      if (!sent || section.expiresAt !== sent.expiresAt || section.expiryRemindedAt) continue;
      section.expiryRemindedAt = at;
      marked.push(section);
    }
    if (marked.length > 0) await writePad(pad);
    return marked;
  });
}

/**
 * Deletes one section by id, for the user's per-section clear, and returns it.
 * By id, not name, so a press on a stale card cannot delete a section the
 * agent recreated since.
 */
export function removeSection(agentId: string, id: string): Promise<PadSection | null> {
  return serialized(agentId, async () => {
    const pad = await readPad(agentId);
    const index = pad?.sections.findIndex((section) => sectionId(section) === id) ?? -1;
    const previous = pad?.sections[index];
    if (!pad || !previous) return null;
    const now = new Date().toISOString();
    pad.sections.splice(index, 1);
    pad.updatedAt = now;
    if (pad.sections.length === 0) await rm(fileOf(agentId), { force: true });
    else await writePad(pad);
    recordRemoval(pad, previous, now);
    return previous;
  });
}

/** Deletes the whole pad and returns what it held. */
export function clearPad(agentId: string): Promise<Pad | null> {
  return serialized(agentId, async () => {
    const pad = await readPad(agentId);
    if (!pad) return null;
    await rm(fileOf(agentId), { force: true });
    const now = new Date().toISOString();
    for (const section of pad.sections) recordRemoval(pad, section, now);
    return pad;
  });
}

/**
 * The agent's say over reminders: one after `minutes`, or none until its next
 * write. Either replaces a reminder already sent. Null without a pad.
 */
export function snoozeReminder(agentId: string, snooze: number | "dismiss", now: number = Date.now()): Promise<Pad | null> {
  return serialized(agentId, async () => {
    const pad = await readPad(agentId);
    if (!pad) return null;
    pad.reminder = snooze === "dismiss" ? { dismissed: true } : { snoozedUntil: new Date(now + snooze * 60_000).toISOString() };
    await writePad(pad);
    return pad;
  });
}

/**
 * Marks a reminder as sent when one is due, so two checks cannot both send it.
 * Returns the pad to remind about, or null when none is due.
 */
export function claimReminder(agentId: string, now: number = Date.now()): Promise<Pad | null> {
  return serialized(agentId, async () => {
    const pad = await readPad(agentId);
    const due = pad ? nextReminderAt(pad) : null;
    if (!pad || due === null || due > now) return null;
    pad.reminder = { remindedAt: new Date(now).toISOString() };
    await writePad(pad);
    return pad;
  });
}

export type PadSnapshotRead = { pad: Pad } | { agentId: string };

export async function readPadSnapshot(): Promise<PadSnapshotRead[]> {
  const names = await readdir(root);
  const agentIds = names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length));
  return Promise.all(
    agentIds
      .filter((agentId) => agentIdPattern.test(agentId))
      .map(async (agentId) => {
        // A file may disappear between listing and reading. Keep its owner in the coverage report.
        const pad = await readPad(agentId).catch(() => null);
        return pad?.agentId === agentId ? { pad } : { agentId };
      }),
  );
}

export async function listPads(): Promise<Pad[]> {
  try {
    return (await readPadSnapshot()).flatMap((result) => ("pad" in result ? [result.pad] : []));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
