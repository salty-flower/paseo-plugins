import { defineAgentTool, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
// genui's own modules, copied into this plugin at build time from the same pin.
import { specProblems } from "../shared/fallback";
import {
  age,
  boardSections,
  EXPLAIN_TTL_HOURS,
  EXPLAIN_TTL_MAX_HOURS,
  explainSections,
  type Pad,
  type PadBinding,
  type PadFormat,
  type PadKind,
  type PadSection,
  padBindingSchema,
  padFormatSchema,
  padKindSchema,
  SECTION_NAME_MAX,
  SECTION_SPEC_MAX,
  SNOOZE_MAX_MINUTES,
  sectionNameProblem,
} from "../shared/pad";
import { loadAgentFile } from "./data-source";
import { lintBoard, lintSection } from "./pad-lint";
import { KindChangeError, keepExplain, putSection, readPad, snoozeReminder } from "./pad-store";

// Agents paste the fence out of habit; accept it instead of failing the call.
function stripFence(ui: string): string {
  const match = /^\s*```(?:ui|app)[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(ui);
  return (match?.[1] ?? ui).trim();
}

function sectionLine(section: PadSection, now: number): string {
  const parts = [`  - ${JSON.stringify(section.name)}: written ${age(section.updatedAt, now)}${age(section.updatedAt, now) === "now" ? "" : " ago"}`];
  if (section.format === "app") parts.push("app HTML");
  const press = section.lastButtonPress;
  if (press) parts.push(`the user answered ${age(press.at, now)} ago via ${JSON.stringify(press.label)}; update or delete this section now`);
  if (section.kind === "explain" && section.expiresAt) {
    const left = Date.parse(section.expiresAt) - now;
    parts.push(left > 0 ? `shelf life ends in ${age(new Date(now - left).toISOString(), now)}` : "past its shelf life: keep it with `keepHours` or delete it");
  }
  return parts.join("; ");
}

/**
 * The whole pad, area by area, so an agent that lost its context sees what it
 * keeps and what waits on it. Names are JSON strings: no separator to confuse.
 */
export function overview(pad: Pad | null, now: number = Date.now()): string {
  if (!pad || pad.sections.length === 0) return "The pad is empty.";
  const groups: [PadKind, PadSection[]][] = [
    ["action", boardSections(pad).filter((section) => section.kind === "action")],
    ["status", boardSections(pad).filter((section) => section.kind === "status")],
    ["explain", explainSections(pad)],
  ];
  const lines = ["The pad now (board: action, then status; explain in its own column):"];
  for (const [kind, sections] of groups) {
    lines.push(`${kind}:${sections.length === 0 ? " none" : ""}`);
    for (const section of sections) lines.push(sectionLine(section, now));
  }
  return lines.join("\n");
}

function warningBlock(warnings: readonly string[]): string {
  return warnings.length === 0 ? "" : `\nLINT WARNING, saved anyway; fix these this turn:\n${warnings.map((warning) => `- ${warning}`).join("\n")}\n`;
}

/**
 * Top-level agents get the tool: the router keeps the pad, and the agents it
 * starts report to the router as before. Paseo records an agent's parent in
 * this label (PARENT_AGENT_ID_LABEL in @getpaseo/protocol).
 *
 * A handoff is the exception. Paseo's paseo-handoff skill creates the new
 * agent with `create_agent`, so it carries the parent label too, yet it takes
 * over the router's job. The skill titles it "[Handoff] <task>". Detaching it
 * later does not help: tools are fixed when the session opens, and Paseo has
 * no hook for a label change.
 */
export function getsPadTool(request: { labels: Readonly<Record<string, string>>; title: string | null }): boolean {
  if (!request.labels["paseo.parent-agent-id"]) return true;
  return request.title?.trimStart().startsWith("[Handoff]") ?? false;
}

/**
 * The permission request name of the pad tool, which differs per harness:
 * Claude Code says `mcp__paseo__pad`, the Antigravity CLI collapses the
 * double underscores to `mcp_paseo_pad`, and others say `paseo.pad`.
 */
export function isPadToolName(name: string): boolean {
  return /^(?:mcp__paseo__|mcp_paseo_|paseo\.)pad$/.test(name);
}

export const padTool = defineAgentTool({
  name: "pad",
  title: "Update pad",
  description: [
    "Your pad: a board beside this chat that the user reads instead of scrolling your replies. It persists across turns and restarts.",
    "Each call replaces one named section with a genui ```ui spec (no fence; the `genui` skill has the components). Send only the section that changed.",
    "Every write names the section's `kind`:",
    "`action` = waits on the user to decide or do something: one block per decision with 2-4 lines of context, its option Buttons and an Other box; once the user answers, update or delete it that turn. Action sections sit at the top of the board.",
    "`status` = where running work stands: one short line per item, no wide tables, delete what is done; an hour without a board write gets you a reminder.",
    "`explain` = a diagram or walkthrough to read: lead with Diagram, Walkthrough, Chart, Steps, Snippet, Compare or Timeline; prose alone is refused. It shows in its own column, gets no hourly reminder, and after 48h (or `keepHours`) you get one low-priority note to keep or delete it.",
    "When a board write is refused for length or width, shorten it or fold detail into a closed Details; never move it to explain to get around the check.",
    "Diagram draws `flowchart`/`graph` (no subgraph) and `sequenceDiagram` only; put detail in node `details`.",
    'Explain sections may set `format: "app"` and pass HTML/SVG instead of a spec, for an infographic genui cannot draw. It runs only on desktop and web (mobile shows its source), and it cannot send anything back to you: put buttons in a ```ui section.',
    "A section keeps its kind; to change it, delete the section first.",
    'Never put "·" (or • ・) in a section name: the pad shows "name · age", so it reads as a separator. Use a colon or dash instead.',
    '`ui: ""` deletes the section. Omit `ui` to read the section back; with `keepHours`, omitting `ui` only extends an explain section\'s shelf life.',
    "Optional binding: { workspaceId?, ref?, label? }. Use ref for an external reference. Omission keeps the binding. User overrides take precedence.",
    "Buttons in the pad send you their text prefixed `[pad: <section>]`; so do the user's comment, refresh and delete buttons. Every reply lists the pad by area and flags sections the user answered that you have not rewritten since.",
    'A board with no write for an hour gets you one `[pad]` reminder, and no other until your next write. `snooze` changes that: minutes to be reminded then, or "dismiss" for no reminder until your next write; `section` may be omitted then.',
    "Once a section says it, keep your chat reply to a line.",
  ].join(" "),
  input: z.object({
    section: z.string().trim().min(1).max(SECTION_NAME_MAX).optional().describe('Section heading, e.g. a workspace name or "Waiting on you"'),
    kind: padKindSchema.optional().describe("Required with a non-empty `ui`: action, status or explain"),
    ui: z.string().max(SECTION_SPEC_MAX).optional().describe('The ```ui spec for this section, without the fence; HTML with `format: "app"`'),
    format: padFormatSchema.optional().describe('"app" for an HTML/SVG explain section; default "ui"'),
    keepHours: z.number().int().min(1).max(EXPLAIN_TTL_MAX_HOURS).optional().describe(`Explain only: hours until you are asked whether to keep it; default ${EXPLAIN_TTL_HOURS}`),
    binding: padBindingSchema.optional(),
    snooze: z
      .union([z.number().int().min(1).max(SNOOZE_MAX_MINUTES), z.literal("dismiss")])
      .optional()
      .describe('Stale-pad reminder: minutes until the next one, or "dismiss" for none until your next write'),
  }),
  async execute({ section, kind, ui, format, keepHours, binding, snooze }, context) {
    if (section === undefined) {
      if (snooze === undefined) return { isError: true, text: "Pass `section` to write or read a section, or `snooze` to hold off the reminder." };
      return { text: await applySnooze(context.agent.id, snooze) };
    }
    const result = await writeSection({ section, kind, ui, format, keepHours, binding }, context);
    if (snooze === undefined || result.isError) return result;
    return { text: `${result.text}\n${await applySnooze(context.agent.id, snooze)}` };
  },
});

async function applySnooze(agentId: string, snooze: number | "dismiss"): Promise<string> {
  const pad = await snoozeReminder(agentId, snooze);
  if (!pad) return "You have no pad, so there is no reminder to snooze.";
  return snooze === "dismiss" ? "No stale-pad reminder until your next write." : `Next stale-pad reminder no earlier than ${pad.reminder?.snoozedUntil}.`;
}

interface Write {
  section: string;
  kind?: PadKind;
  ui?: string;
  format?: PadFormat;
  keepHours?: number;
  binding?: PadBinding;
}

type Context = { agent: { id: string; workspaceId: string | null }; paseo: PluginHandlerContext["paseo"] };
type Reply = { text: string; isError?: boolean };

const KIND_REQUIRED = [
  "Pass `kind` with every write, so the section lands where the user looks for it:",
  '"action" if it waits on the user to decide or do something,',
  '"status" if it reports where work stands,',
  '"explain" if it is a diagram or walkthrough to read.',
].join(" ");

async function readSection(agentId: string, { section, keepHours }: Write): Promise<Reply> {
  const pad = await readPad(agentId);
  const found = pad?.sections.find((entry) => entry.name === section);
  if (!found) return { isError: true, text: `No section "${section}".\n${overview(pad)}` };
  if (keepHours !== undefined) {
    if (found.kind !== "explain") return { isError: true, text: `\`keepHours\` applies to explain sections; "${section}" is ${found.kind}.` };
    const kept = await keepExplain(agentId, section, keepHours);
    return { text: `Kept "${section}" until ${kept?.expiresAt}.\n${overview(await readPad(agentId))}` };
  }
  const metadata = found.binding ? `\nBinding${found.userOverride ? " (user override)" : ""}: ${JSON.stringify(found.binding)}` : "";
  return { text: `${found.ui}\n\nKind: ${found.kind}${found.format === "app" ? " (app HTML)" : ""}${metadata}\n${overview(pad)}` };
}

async function writeSection(write: Write, { agent, paseo }: Context): Promise<Reply> {
  const { section, kind, ui, format, keepHours, binding } = write;
  if (ui === undefined) return readSection(agent.id, write);
  const spec = stripFence(ui);
  if (spec === "") {
    const existed = (await readPad(agent.id))?.sections.some((entry) => entry.name === section) ?? false;
    const pad = await putSection(agent.id, agent.workspaceId, section, null, binding);
    if (!existed) return { text: `No section "${section}" to delete.\n${overview(pad)}` };
    return { text: `Deleted "${section}".\n${overview(pad)}` };
  }

  if (kind === undefined) return { isError: true, text: `Not saved. ${KIND_REQUIRED}` };
  if (format === "app" && kind !== "explain")
    return { isError: true, text: 'Not saved. `format: "app"` is for explain sections only: the board must work on mobile and send button presses back to you.' };
  if (keepHours !== undefined && kind !== "explain") return { isError: true, text: "Not saved. `keepHours` applies to explain sections only." };
  const existing = (await readPad(agent.id))?.sections.some((entry) => entry.name === section);
  const nameProblem = sectionNameProblem(section);
  if (nameProblem) {
    const rename = existing ? ` Delete "${section}" with \`ui: ""\` and write it under the new name.` : "";
    return { isError: true, text: `Not saved. ${nameProblem}${rename}` };
  }

  let warnings: string[] = [];
  let visibleChars: number | undefined;
  if (format !== "app") {
    const checked = await specProblems(spec, (request) => loadAgentFile(paseo, agent.id, request.path, request));
    if (checked.problems.length > 0) {
      return { isError: true, text: `Not saved; the pad keeps the previous version. Fix these and call again:\n${checked.problems.join("\n")}` };
    }
    const lint = lintSection(kind, checked.roots ?? []);
    if (lint.errors.length > 0) {
      return { isError: true, text: `Not saved; the pad keeps the previous version. Fix these and call again:\n${lint.errors.map((error) => `- ${error}`).join("\n")}` };
    }
    warnings = lint.warnings;
    visibleChars = lint.visibleChars;
  }

  let pad: Pad | null;
  try {
    pad = await putSection(agent.id, agent.workspaceId, section, spec, binding, { kind, format, keepHours, visibleChars });
  } catch (error) {
    if (error instanceof KindChangeError) return { isError: true, text: `Not saved. ${error.message}` };
    throw error;
  }
  if (kind !== "explain") warnings = [...warnings, ...lintBoard(pad?.sections ?? [])];
  return { text: `Saved "${section}" (${kind}).${warningBlock(warnings)}\n${overview(pad)}` };
}
