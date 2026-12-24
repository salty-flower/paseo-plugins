import { readFileSync } from "node:fs";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { ApproverSettingChange, ApproverSettings } from "../shared/router";
import { defaultMemoryStorePath, writePrivateState } from "./memory";

const DEFAULT_MODEL = "claude/claude-sonnet-5-5";
type ModelCatalog = Pick<PluginHandlerContext["paseo"]["providers"], "listModels" | "listModes">;

// Paseo's native Claude provider appends system instructions and supports Claude Code plan mode.
export function readOnlyApproverMode(provider: string): string | null {
  return provider === "claude" ? "plan" : null;
}

export async function listApproverModels(providers: ModelCatalog) {
  const [catalog, modes] = await Promise.all([providers.listModels("claude"), providers.listModes("claude")]);
  const mode = readOnlyApproverMode("claude");
  if (catalog.error || modes.error) throw new Error(catalog.error || modes.error || "Could not load approver models.");
  if (!modes.modes?.some(({ id }) => id === mode)) return [];
  return (catalog.models ?? []).filter((model) => model.provider === "claude" && model.id && model.isSelectable !== false).map((model) => ({ id: `claude/${model.id}`, label: model.label }));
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
