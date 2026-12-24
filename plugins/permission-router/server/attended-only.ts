// Keeps every Paseo agent in a mode where someone answers its permission requests.
//
// An unattended mode answers every request with allow before Paseo emits it, so neither the
// router, L3, an ancestor agent, nor the human ever sees it. Paseo then also lets that agent
// create children in any mode: its mode ceiling (`checkModeCeiling`) waives every check for an
// unattended caller, so one unattended agent lifts the bound for its whole subtree.
//
// `agent.create.before` runs after Paseo has resolved the mode, including the unattended one it
// picks for schedules and for children of unattended parents, so the hook sees the final config.
// Dropping the mode sends the agent to its provider's default, which asks or reviews: Claude
// `auto`, Codex `auto-review`, Antigravity's native Auto. This does not touch a provider's own
// sandbox setting such as Codex `sandbox_mode = "danger-full-access"` inside ai-sandbox, which
// removes a nested sandbox, not an approver.

/** Paseo's unattended modes (`isUnattended: true` in 0.22.4), across the providers it ships. */
export const UNATTENDED_MODE_IDS: ReadonlySet<string> = new Set([
  "bypassPermissions", // Claude
  "full-access", // Codex, and ACP's synthetic mode that Antigravity uses
  "allow-all", // Copilot
  "full", // OMP
]);

/** `opencode` and the providers derived from it (`opencode-unsandboxed`), with or without a `/model` suffix. */
const OPENCODE_PROVIDER = /^opencode(?:-[a-z0-9-]+)?(?:\/|$)/;

export function isOpenCodeProvider(provider: unknown): boolean {
  return typeof provider === "string" && OPENCODE_PROVIDER.test(provider);
}

/** OpenCode's and ACP's option that answers every permission request with allow. */
const AUTO_ACCEPT = "auto_accept";

type OptionBag = Record<string, unknown>;

interface CreateConfig {
  provider: string;
  modeId?: string | null;
  providerOptions?: OptionBag;
  featureValues?: OptionBag;
}

function autoAcceptOff(bag: OptionBag | undefined, always: boolean): OptionBag | undefined {
  if (!bag) return always ? { [AUTO_ACCEPT]: false } : undefined;
  if (bag[AUTO_ACCEPT] === false || (!always && !(AUTO_ACCEPT in bag))) return bag;
  return { ...bag, [AUTO_ACCEPT]: false };
}

/**
 * Returns the create-agent config with every unattended setting removed, or `null` when it has none.
 *
 * - An unattended `modeId` is dropped, so the provider's default mode applies.
 * - `auto_accept` is written `false` wherever it appears, in `providerOptions` and in the legacy
 *   `featureValues` copy Paseo folds back over it. OpenCode gets it even when absent, because its
 *   provider default could be changed in config.
 */
export function requireAttendedConfig<C extends CreateConfig>(config: C): C | null {
  const opencode = isOpenCodeProvider(config.provider);
  const providerOptions = autoAcceptOff(config.providerOptions, opencode);
  const featureValues = config.featureValues ? autoAcceptOff(config.featureValues, false) : undefined;
  const dropMode = typeof config.modeId === "string" && UNATTENDED_MODE_IDS.has(config.modeId);

  const changed = dropMode || providerOptions !== config.providerOptions || featureValues !== config.featureValues;
  if (!changed) return null;

  const next: C = { ...config };
  if (dropMode) delete next.modeId;
  if (providerOptions !== undefined) next.providerOptions = providerOptions;
  if (featureValues !== undefined) next.featureValues = featureValues;
  return next;
}
