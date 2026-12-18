import type { UiNode, Value } from "../shared/core/types";
// genui's own Diagram parsers, so the check draws exactly what the renderer draws.
import { parseFlowchart } from "../shared/diagram/flowchart";
import { parseSequence } from "../shared/diagram/sequence";
import type { PadKind } from "../shared/pad";

/**
 * What one section may hold, per kind. `item` caps one visible string (a Text,
 * a list row's detail, a table cell); `section` caps the first screen of the
 * section; `columns` is the widest table that fits a narrow pad without
 * scrolling sideways.
 */
export const LINT_LIMITS = {
  action: { item: 200, section: 1600, columns: 2 },
  status: { item: 120, section: 1200, columns: 2 },
  explain: { item: 280, section: 3500, columns: 3 },
} as const satisfies Record<PadKind, { item: number; section: number; columns: number }>;
/** Past this many times a soft limit, the section is refused instead of warned about. */
export const HARD_FACTOR = 1.5;
/** A table wider than this scrolls sideways at any pad width: refused in every kind. */
export const MAX_COLUMNS = 3;
/** First-screen characters across the whole board, action and status together. */
export const BOARD_LIMIT = 4500;
/** More status sections than this: one per workstream again, which the user reads as clutter. */
export const STATUS_SECTIONS_MAX = 3;
/** Unfolded Text blocks a status section may show before it reads as prose. */
export const STATUS_TEXTS_MAX = 2;

export interface LintResult {
  /** Refuse the write: the pad keeps the previous version. */
  errors: string[];
  /** Save, and tell the agent to fix these this turn. */
  warnings: string[];
  /** Characters the user sees without opening anything. */
  visibleChars: number;
}

/** Components whose own strings are prose on the first screen. */
const PROSE = new Set([
  "Text",
  "Callout",
  "Draft",
  "List",
  "Steps",
  "Timeline",
  "Table",
  "KeyValue",
  "Metric",
  "Badge",
  "Status",
  "Tree",
  "Roadmap",
  "Plan",
  "Entity",
  "Card",
  "Details",
  "Tabs",
  "Button",
]);
/** Layout props whose strings only name things: titles count, children are walked as nodes. */
const TITLE_ONLY = new Set(["Card", "Details", "Tabs"]);
/** Prop names that hold no reader-facing words: actions, paths, links, enums. */
const NOT_TEXT = new Set(["action", "actions", "src", "url", "path", "image", "tone", "icon", "variant", "type", "kind", "language", "id", "open", "columns"]);

/** Something the user can press or answer. */
const INTERACTIVE = new Set(["Button", "Form", "Decision", "Plan", "Other", "FollowUps", "OptionCards", "Choice", "Radio", "Select", "Checklist", "Input", "TextArea", "Toggle", "Findings"]);

/** A picture or a structure, which is what an explain section is for. */
export const VISUAL = new Set([
  "Diagram",
  "Chart",
  "Walkthrough",
  "Steps",
  "Timeline",
  "Tree",
  "Compare",
  "Hotspots",
  "Image",
  "ImageSearch",
  "Gallery",
  "Map",
  "Snippet",
  "Code",
  "Diff",
  "Benchmark",
  "Waterfall",
  "Treemap",
  "SegmentedBar",
  "Sparkline",
  "Gauge",
  "CalendarHeatmap",
  "Roadmap",
  "Provenance",
  "Acceptance",
  "Decision",
]);

function isNode(value: unknown): value is UiNode {
  return value !== null && typeof value === "object" && (value as UiNode).kind === "node";
}

/** Strings a prop shows, skipping actions, bindings and nested components. */
function strings(value: Value | undefined, out: string[]): string[] {
  if (typeof value === "string") out.push(value);
  else if (typeof value === "number") out.push(String(value));
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === "object" && !isNode(value)) {
    const record = value as Record<string, Value>;
    if (record.kind === "action" || record.kind === "binding") return out;
    for (const [key, item] of Object.entries(record)) if (!NOT_TEXT.has(key)) strings(item, out);
  }
  return out;
}

/** Child nodes of a node, in prop order. */
function children(node: UiNode): UiNode[] {
  const found: UiNode[] = [];
  const visit = (value: Value | undefined) => {
    if (isNode(value)) found.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
  };
  for (const value of Object.values(node.props)) visit(value);
  return found;
}

interface Walk {
  visible: number;
  longest: { length: number; text: string; component: string } | null;
  texts: number;
  types: Set<string>;
  visibleTypes: Set<string>;
  tables: number[];
  diagrams: string[];
}

function walk(node: UiNode, state: Walk, visible: boolean): void {
  state.types.add(node.type);
  if (visible) state.visibleTypes.add(node.type);
  if (node.type === "Diagram") state.diagrams.push(typeof node.props.mermaid === "string" ? node.props.mermaid : "");
  if (node.type === "Table" && Array.isArray(node.props.columns)) state.tables.push(node.props.columns.length);
  if (visible && node.type === "Text") state.texts++;

  if (visible && PROSE.has(node.type)) {
    const shown: string[] = [];
    for (const [key, value] of Object.entries(node.props)) {
      if (NOT_TEXT.has(key) || (TITLE_ONLY.has(node.type) && key === "children")) continue;
      strings(value, shown);
    }
    for (const text of shown) {
      state.visible += text.length;
      if (!TITLE_ONLY.has(node.type) && (state.longest === null || text.length > state.longest.length)) {
        state.longest = { length: text.length, text, component: node.type };
      }
    }
  }

  const kids = children(node);
  // A closed Details shows its title only; Tabs and Carousel show their first child.
  const folded = node.type === "Details" && node.props.open !== true;
  const firstOnly = node.type === "Tabs" || node.type === "Carousel";
  for (const [index, child] of kids.entries()) walk(child, state, visible && !folded && (!firstOnly || index === 0));
}

/** Why a Diagram source does not draw, or the lines the renderer will skip. */
export function diagramCheck(source: string): { error?: string; skipped: string[] } {
  const header = source.trim().split("\n")[0]?.trim() ?? "";
  const flow = parseFlowchart(source);
  if (flow && flow.nodes.length > 0) return { skipped: flow.skipped };
  const sequence = parseSequence(source);
  if (sequence && sequence.participants.length > 0) return { skipped: sequence.skipped };
  return {
    error: `Diagram "${header.slice(0, 40)}" would show as source code: the pad draws only \`flowchart\`/\`graph\` with nodes and \`sequenceDiagram\` with participants. Redraw it as one of those, or use Steps/Timeline.`,
    skipped: [],
  };
}

function quote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return JSON.stringify(flat.length > 48 ? `${flat.slice(0, 45)}…` : flat);
}

/**
 * Checks one section's evaluated tree against the rules of its kind. Text is
 * counted as the user sees it on the first screen: Diagram sources, code,
 * button actions, paths and the inside of a closed Details cost nothing.
 */
export function lintSection(kind: PadKind, roots: readonly UiNode[]): LintResult {
  const limits = LINT_LIMITS[kind];
  const state: Walk = { visible: 0, longest: null, texts: 0, types: new Set(), visibleTypes: new Set(), tables: [], diagrams: [] };
  for (const root of roots) walk(root, state, true);
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const columns of state.tables) {
    if (columns > MAX_COLUMNS) {
      errors.push(`A Table has ${columns} columns; the pad is narrow and scrolls sideways past ${MAX_COLUMNS}. Split it, or use List/Steps/KeyValue rows.`);
    } else if (columns > limits.columns) {
      warnings.push(`A Table has ${columns} columns; a ${kind} section reads best with ${limits.columns}. Fold the extra column into a row's text or a Details.`);
    }
  }

  for (const source of state.diagrams) {
    const { error, skipped } = diagramCheck(source);
    if (error) errors.push(error);
    else if (skipped.length > 0) {
      warnings.push(`A Diagram has lines the pad does not draw (subgraph, style, loop/alt frames): ${skipped.slice(0, 3).map(quote).join(", ")}. Drop them or move that detail into node \`details\`.`);
    }
  }

  const hard = Math.round(limits.section * HARD_FACTOR);
  if (state.visible > hard) {
    errors.push(
      `The section shows ${state.visible} characters before anything is opened; a ${kind} section may show ${limits.section}, and ${hard} is refused. Fold detail into Details (closed), or ${kind === "explain" ? "move it into Diagram node details or Walkthrough steps" : "cut it"}.`,
    );
  } else if (state.visible > limits.section) {
    warnings.push(`The section shows ${state.visible} characters before anything is opened; keep a ${kind} section under ${limits.section}.`);
  }

  if (state.longest && state.longest.length > limits.item) {
    warnings.push(`A ${state.longest.component} string has ${state.longest.length} characters (${quote(state.longest.text)}); keep one item under ${limits.item} in a ${kind} section.`);
  }

  if (kind === "explain") {
    if (![...state.visibleTypes].some((type) => VISUAL.has(type))) {
      errors.push(
        "An explain section must show a picture or a structure, not prose: use Diagram, Chart, Walkthrough, Steps, Timeline, Tree, Compare, Snippet or similar, outside a closed Details. Progress belongs in a status section, not here.",
      );
    }
  } else if (kind === "status" && state.texts > STATUS_TEXTS_MAX) {
    warnings.push(`The section shows ${state.texts} Text blocks; a status section keeps to ${STATUS_TEXTS_MAX}. Use List/Steps/Status rows, one line each.`);
  } else if (kind === "action" && ![...state.types].some((type) => INTERACTIVE.has(type))) {
    warnings.push("An action section gives the user nothing to press or answer: add Button options, a Form, a Decision or an Other box beside the question.");
  }

  return { errors, warnings, visibleChars: state.visible };
}

/** Warnings about the board as a whole once this write lands. */
export function lintBoard(sections: readonly { kind: PadKind; visibleChars?: number }[]): string[] {
  const warnings: string[] = [];
  const board = sections.filter((section) => section.kind !== "explain");
  const total = board.reduce((sum, section) => sum + (section.visibleChars ?? 0), 0);
  if (total > BOARD_LIMIT) warnings.push(`The board shows ${total} characters across its sections; keep it under ${BOARD_LIMIT}. Delete what is done.`);
  const statuses = board.filter((section) => section.kind === "status").length;
  if (statuses > STATUS_SECTIONS_MAX) warnings.push(`The board has ${statuses} status sections; merge them into ${STATUS_SECTIONS_MAX} or fewer, one row per workstream.`);
  return warnings;
}
