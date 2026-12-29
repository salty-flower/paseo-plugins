import type { ActionEnvelope } from "./l1";

export function canonicalJson(value: unknown): string;

export function canonicalizeAction(input: {
  action: string;
  resources?: string[];
  metadata?: Record<string, unknown>;
  fullCommand?: string | null;
  mcpInput?: Record<string, unknown> | null;
  workdir?: string;
  aliases?: Record<string, unknown>;
}): ActionEnvelope;
