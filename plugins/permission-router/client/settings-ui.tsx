import { type PluginSurfaceProps, useRpc, useWorkspace, useWorkspaces, type WorkspaceRef } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { type ApproverSettingChange, getApproverSettingsRpc, listApproverModelsRpc, type StoredWorkspaceApprover, setApproverSettingRpc } from "../shared/router";

const GLOBAL_DEFAULT_OPTION = "__global_default__";

interface ModelOption {
  id: string;
  label: string;
}

function modelLabelFor(modelId: string, models: readonly ModelOption[]): string {
  const match = models.find(({ id }) => id === modelId);
  return match ? `${match.label} (${match.id})` : modelId;
}

function selectOptionsWithCurrent(models: readonly ModelOption[], currentModel: string | null): Array<{ label: string; value: string }> {
  const options = models.map(({ id, label }) => ({
    value: id,
    label: `${label} · ${id}`,
  }));
  if (currentModel && !options.some((opt) => opt.value === currentModel)) {
    options.unshift({
      value: currentModel,
      label: `${currentModel} (current)`,
    });
  }
  return options;
}

interface WorkspaceApproverCardProps {
  workspaceId: string;
  title: string;
  hint: string;
  enabled: boolean;
  workspaceModel: string | null;
  defaultModel: string;
  models: readonly ModelOption[];
  disabled: boolean;
  enabledError: string | null;
  modelError: string | null;
  onChange(change: ApproverSettingChange): void;
}

function WorkspaceApproverCard({ workspaceId, title, hint, enabled, workspaceModel, defaultModel, models, disabled, enabledError, modelError, onChange }: WorkspaceApproverCardProps) {
  const defaultSummary = modelLabelFor(defaultModel, models);
  const options = [{ value: GLOBAL_DEFAULT_OPTION, label: `Use global default (${defaultSummary})` }, ...selectOptionsWithCurrent(models, workspaceModel)];

  return (
    <SettingsCard>
      <SettingsSwitch
        label={title}
        hint={hint}
        error={enabledError}
        value={enabled}
        disabled={disabled}
        onValueChange={(nextEnabled) => onChange({ kind: "enabled", workspaceId, enabled: nextEnabled })}
      />
      <SettingsSelect
        label="Approver model"
        hint={workspaceModel ? "Workspace override. Changing it retires the workspace's active approver." : `Inherits global default (${defaultSummary}).`}
        error={modelError}
        value={workspaceModel ?? GLOBAL_DEFAULT_OPTION}
        options={options}
        disabled={disabled}
        onValueChange={(value) =>
          onChange({
            kind: "workspaceModel",
            workspaceId,
            model: value === GLOBAL_DEFAULT_OPTION ? null : value,
          })
        }
      />
    </SettingsCard>
  );
}

interface LiveWorkspaceRowProps {
  workspaceRef: WorkspaceRef;
  stored: StoredWorkspaceApprover | undefined;
  readable: boolean;
  defaultModel: string;
  models: readonly ModelOption[];
  disabled: boolean;
  enabledError: string | null;
  modelError: string | null;
  onChange(change: ApproverSettingChange): void;
}

function LiveWorkspaceRow({ workspaceRef, stored, readable, defaultModel, models, disabled, enabledError, modelError, onChange }: LiveWorkspaceRowProps) {
  const workspace = useWorkspace(workspaceRef);
  if (!workspace || workspace.archivingAt) return null;

  const title = workspace.title || workspace.name || workspace.directory || workspace.id;
  const parts = [workspace.projectDisplayName, workspace.directory].filter((part): part is string => Boolean(part));
  const hint = parts.length > 0 ? parts.join(" · ") : workspace.id;
  const enabled = readable && (stored?.enabled ?? true);

  return (
    <WorkspaceApproverCard
      workspaceId={workspace.id}
      title={title}
      hint={hint}
      enabled={enabled}
      workspaceModel={stored?.model ?? null}
      defaultModel={defaultModel}
      models={models}
      disabled={disabled}
      enabledError={enabledError}
      modelError={modelError}
      onChange={onChange}
    />
  );
}

export function PermissionRouterSettingsScreen({ theme, host, layout }: PluginSurfaceProps) {
  const queryClient = useQueryClient();
  const fetchSettings = useRpc(getApproverSettingsRpc);
  const fetchModels = useRpc(listApproverModelsRpc);
  const saveSetting = useRpc(setApproverSettingRpc);
  const allWorkspaces = useWorkspaces();
  const hostWorkspaces = allWorkspaces.filter((ref) => ref.hostId === host.id);

  const settingsQuery = useQuery({
    queryKey: ["permission-router", host.id, "approver-settings"],
    queryFn: () => fetchSettings({}),
  });
  const modelsQuery = useQuery({
    queryKey: ["permission-router", host.id, "approver-models"],
    queryFn: () => fetchModels({}),
  });
  const mutation = useMutation({
    mutationFn: (change: ApproverSettingChange) => saveSetting(change),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["permission-router", host.id, "approver-settings"] }),
        queryClient.invalidateQueries({ queryKey: ["permission-router", host.id, "workspace"] }),
      ]);
    },
  });

  const pad = layout.compact ? 14 : 20;
  const gap = layout.compact ? 16 : 24;
  const smSize = theme.fontSize?.sm ?? 12;

  if (settingsQuery.isPending) {
    return (
      <View style={{ padding: pad }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Loading permission router settings…</Text>
      </View>
    );
  }

  if (settingsQuery.isError) {
    return (
      <View style={{ padding: pad, gap: 12 }}>
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, fontSize: smSize }}>
          {settingsQuery.error.message}
        </Text>
        <SettingsCard>
          <SettingsAction label="Could not load permission router settings" actionLabel="Retry" onPress={() => void settingsQuery.refetch()} />
        </SettingsCard>
      </View>
    );
  }

  const settings = settingsQuery.data;
  const models = modelsQuery.data?.models ?? [];
  const defaultOptions = selectOptionsWithCurrent(models, settings.defaultModel);
  const controlsDisabled = !settings.readable || mutation.isPending;
  const storedById = new Map(settings.workspaces.map((entry) => [entry.id, entry]));
  const liveIds = new Set(hostWorkspaces.map((ref) => ref.id));
  const extraStored = settings.workspaces.filter((entry) => !liveIds.has(entry.id));

  const failedChange = mutation.isError ? mutation.variables : null;
  const failedMessage = mutation.isError ? mutation.error.message : null;
  const defaultModelError = failedChange?.kind === "defaultModel" ? failedMessage : null;
  const workspaceErrorFor = (workspaceId: string, kind: "enabled" | "workspaceModel"): string | null =>
    failedChange && failedChange.kind === kind && failedChange.workspaceId === workspaceId ? failedMessage : null;

  const modelsHint = modelsQuery.isFetching
    ? "Loading available read-only Claude models from Paseo…"
    : modelsQuery.isError
      ? modelsQuery.error.message
      : models.length === 0
        ? "No trusted Claude providers with plan mode are currently enabled."
        : `${models.length} read-only Claude model${models.length === 1 ? "" : "s"} available across trusted Claude providers.`;

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: pad, gap }}>
      <SettingsSection title="L3 approver">
        <SettingsCard>
          {!settings.readable ? (
            <SettingsRow
              label="Approver settings file is unreadable"
              hint="Repair $XDG_STATE_HOME/paseo-permission-router/settings.json (default ~/.local/state/paseo-permission-router/settings.json) before saving changes. L3 review is currently off."
              error="Unreadable settings.json"
            />
          ) : null}
          <SettingsSelect
            label="Default model"
            hint="Used by workspaces without a workspace-specific override. Changing it retires active approvers using the default."
            value={settings.defaultModel}
            options={defaultOptions}
            disabled={controlsDisabled}
            error={defaultModelError}
            onValueChange={(model) => mutation.mutate({ kind: "defaultModel", model })}
          />
          <SettingsAction label="Approver model catalog" hint={modelsHint} actionLabel="Refresh" disabled={modelsQuery.isFetching} onPress={() => void modelsQuery.refetch()} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Workspaces">
        <View style={{ gap: 12 }}>
          {hostWorkspaces.map((ref) => (
            <LiveWorkspaceRow
              key={ref.key}
              workspaceRef={ref}
              stored={storedById.get(ref.id)}
              readable={settings.readable}
              defaultModel={settings.defaultModel}
              models={models}
              disabled={controlsDisabled}
              enabledError={workspaceErrorFor(ref.id, "enabled")}
              modelError={workspaceErrorFor(ref.id, "workspaceModel")}
              onChange={(change) => mutation.mutate(change)}
            />
          ))}
          {extraStored.map((entry) => (
            <WorkspaceApproverCard
              key={entry.id}
              workspaceId={entry.id}
              title={entry.id}
              hint="Saved override (workspace is not currently open)"
              enabled={settings.readable && entry.enabled}
              workspaceModel={entry.model}
              defaultModel={settings.defaultModel}
              models={models}
              disabled={controlsDisabled}
              enabledError={workspaceErrorFor(entry.id, "enabled")}
              modelError={workspaceErrorFor(entry.id, "workspaceModel")}
              onChange={(change) => mutation.mutate(change)}
            />
          ))}
          {hostWorkspaces.length === 0 && extraStored.length === 0 ? (
            <SettingsCard>
              <SettingsRow label="No active workspaces" hint="Open a workspace in Paseo to configure per-workspace L3 approval or model overrides." />
            </SettingsCard>
          ) : null}
        </View>
      </SettingsSection>
    </ScrollView>
  );
}
