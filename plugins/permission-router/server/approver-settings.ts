import { readFileSync } from "node:fs";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { ApproverSettingChange, ApproverSettings, GlobalApproverSettings } from "../shared/router";
import { defaultMemoryStorePath, writePrivateState } from "./memory";

const DEFAULT_MODEL = "claude/claude-sonnet-5-5";
type ModelCatalog = Pick<PluginHandlerContext["paseo"]["providers"], "listModels" | "listModes"> & Partial<Pick<PluginHandlerContext["paseo"]["providers"], "snapshot">>;

// Paseo's native Claude provider and its sandboxed variants (`extends: "claude"`, excluding
// `*-unsandboxed`) append system instructions and support Claude Code plan mode.
export function readOnlyApproverMode(provider: string): string | null {
  if (provider === "claude") return "plan";
  if (provider.startsWith("claude-") && !provider.includes("unsandboxed")) return "plan";
  return null;
}

interface ProviderModelOption {
  id: string;
  label: string;
}

interface ProviderCandidate {
  provider: string;
  label?: string;
  models?: ReadonlyArray<{ provider: string; id: string; label: string; isSelectable?: boolean }>;
  modes?: ReadonlyArray<{ id: string }>;
}

async function listModelsForProvider(providers: ModelCatalog, candidate: ProviderCandidate, strict: boolean): Promise<ProviderModelOption[]> {
  const mode = readOnlyApproverMode(candidate.provider);
  if (!mode) return [];

  let modes = candidate.modes;
  if (!modes || modes.length === 0) {
    const result = await providers.listModes(candidate.provider);
    if (result.error) {
      if (strict) throw new Error(result.error || "Could not load approver models.");
      return [];
    }
    modes = result.modes ?? [];
  }
  if (!modes.some(({ id }) => id === mode)) return [];

  let models = candidate.models;
  if (!models || models.length === 0) {
    const catalog = await providers.listModels(candidate.provider);
    if (catalog.error) {
      if (strict) throw new Error(catalog.error || "Could not load approver models.");
      return [];
    }
    models = catalog.models ?? [];
  }

  const prefix = candidate.provider === "claude" ? null : candidate.label || candidate.provider;
  return models
    .filter((model) => model.provider === candidate.provider && model.id && model.isSelectable !== false)
    .map((model) => ({
      id: `${candidate.provider}/${model.id}`,
      label: prefix ? `${prefix} · ${model.label}` : model.label,
    }));
}

export async function listApproverModels(providers: ModelCatalog): Promise<ProviderModelOption[]> {
  if (typeof providers.snapshot !== "function") {
    return listModelsForProvider(providers, { provider: "claude" }, true);
  }

  let candidates: ProviderCandidate[] = [];
  try {
    const snap = await providers.snapshot();
    candidates = snap.entries
      .filter((entry) => entry.enabled !== false && readOnlyApproverMode(entry.provider) !== null)
      .sort((a, b) => (a.provider === "claude" ? -1 : b.provider === "claude" ? 1 : 0));
  } catch {
    // Fall back to the default native Claude provider if snapshot discovery is temporarily unavailable.
  }

  if (candidates.length === 0) {
    return listModelsForProvider(providers, { provider: "claude" }, true);
  }

  const strict = candidates.length === 1;
  const groups = await Promise.all(candidates.map((candidate) => listModelsForProvider(providers, candidate, strict)));
  const seen = new Set<string>();
  const combined: ProviderModelOption[] = [];
  for (const group of groups) {
    for (const option of group) {
      if (seen.has(option.id)) continue;
      seen.add(option.id);
      combined.push(option);
    }
  }
  return combined;
}

export async function validateApproverModel(model: string, providers: ModelCatalog): Promise<void> {
  if (!readOnlyApproverMode(model.split("/", 1)[0]) || !(await listApproverModels(providers)).some(({ id }) => id === model)) {
    throw new Error("Select a model from a provider with a supported read-only approver mode.");
  }
}

const StoredSettingsSchema = z.object({
  version: z.literal(1),
  defaultModel: z.string().nullable(),
  workspaces: z.array(
    z.object({
      id: z.string(),
      enabled: z.boolean(),
      model: z.string().nullable(),
    }),
  ),
});
type StoredSettings = z.infer<typeof StoredSettingsSchema>;

export function defaultApproverSettingsPath(): string {
  return path.join(path.dirname(defaultMemoryStorePath()), "settings.json");
}

export class ApproverSettingsStore {
  private state: StoredSettings = { version: 1, defaultModel: null, workspaces: [] };
  private readable = true;
  private readonly filePath: string | null;

  constructor(filePath: string | null) {
    this.filePath = filePath;
    if (!filePath) return;
    try {
      this.state = StoredSettingsSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.readable = false;
        console.warn("Permission router could not read approver settings. L3 review is off.");
      }
    }
  }

  get(workspaceId: string): ApproverSettings {
    const workspace = this.state.workspaces.find(({ id }) => id === workspaceId);
    return {
      enabled: this.readable && (workspace?.enabled ?? true),
      defaultModel: this.state.defaultModel ?? DEFAULT_MODEL,
      workspaceModel: workspace?.model ?? null,
    };
  }

  getSnapshot(): GlobalApproverSettings {
    return {
      readable: this.readable,
      defaultModel: this.state.defaultModel ?? DEFAULT_MODEL,
      workspaces: this.state.workspaces.map((entry) => ({ ...entry })),
    };
  }

  update(change: ApproverSettingChange): void {
    if (!this.readable) throw new Error("Repair the approver settings file before saving changes.");
    const next = { ...this.state };
    if (change.kind === "defaultModel") {
      next.defaultModel = change.model;
    } else {
      const current = this.get(change.workspaceId);
      const entry = {
        id: change.workspaceId,
        enabled: change.kind === "enabled" ? change.enabled : current.enabled,
        model: change.kind === "workspaceModel" ? change.model : current.workspaceModel,
      };
      next.workspaces = this.state.workspaces.filter(({ id }) => id !== change.workspaceId);
      if (!entry.enabled || entry.model !== null) next.workspaces.push(entry);
    }
    if (this.filePath) writePrivateState(this.filePath, next);
    this.state = next;
  }
}
