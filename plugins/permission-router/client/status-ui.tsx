import { type PluginChatFooterItemProps, type PluginClientContext, type PluginWorkspacePanelProps, type PluginWorkspaceRowBadgeItemProps, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  type ApproverSettingChange,
  clearWorkspaceMemoryRpc,
  getAgentPendingRpc,
  getWorkspaceStatusRpc,
  listApproverModelsRpc,
  listWorkspaceMemoryRpc,
  type RouteState,
  setApproverSettingRpc,
  subscribeRouterState,
  type WorkspaceRouterStatus,
} from "../shared/router";
import { PermissionRouterSettingsScreen } from "./settings-ui";

function stateTone(state: RouteState): "info" | "warning" | "danger" {
  if (state === "pending_l3") return "info";
  if (state === "human_only_hard_floor" || state === "human_only_dirty") return "danger";
  return "warning";
}

function stateLabel(state: RouteState): string {
  switch (state) {
    case "pending_l3":
      return "L3 reviewing";
    case "l3_escalated_to_human":
      return "L3 → Human";
    case "human_only_hard_floor":
      return "Hard Floor";
    case "human_only_dirty":
      return "Dirty → Human";
    case "human_only_l3_off":
      return "L3 off → Human";
    case "l3_degraded_to_human":
      return "L3 degraded";
  }
}

function RouterWorkspaceBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const queryClient = useQueryClient();
  const fetchStatus = useRpc(getWorkspaceStatusRpc);
  const { data } = useQuery({
    queryKey: ["permission-router", host.id, "workspace", workspaceId],
    queryFn: () => fetchStatus({ workspaceId }),
    staleTime: 4_000,
    // Periodic 5s resync ensures 5-second observability even if the subscription stream drops.
    refetchInterval: 5_000,
  });

  useSubscription(subscribeRouterState, { workspaceId }, (event: { workspaceId: string; status: WorkspaceRouterStatus }) => {
    queryClient.setQueryData(["permission-router", host.id, "workspace", workspaceId], event.status);
  });

  if (!data) return null;
  if (data.pending.length > 0) {
    const top = data.pending[0];
    return <WorkspaceRowBadge icon="ShieldAlert" label={`${stateLabel(top.state)}${data.pending.length > 1 ? ` (${data.pending.length})` : ""}`} tone={stateTone(top.state)} />;
  }
  if (!data.l2Healthy && data.l2LastDegradationReason) {
    return <WorkspaceRowBadge icon="ShieldOff" label="L2 degraded" tone="warning" />;
  }
  if (!data.l3Healthy && data.lastDegradationReason) {
    return <WorkspaceRowBadge icon="ShieldOff" label="L3 degraded" tone="warning" />;
  }
  return null;
}

function RouterChatFooter({ agentId, host, theme }: PluginChatFooterItemProps) {
  const fetchPending = useRpc(getAgentPendingRpc);
  const { data } = useQuery({
    queryKey: ["permission-router", host.id, "agent", agentId],
    queryFn: () => fetchPending({ agentId }),
    refetchInterval: 3_000,
  });

  if (!data) return null;
  const showL2Deg = !data.l2Healthy && Boolean(data.l2LastDegradationReason);
  const showL3Deg = !data.l3Healthy && Boolean(data.lastDegradationReason);
  if (data.items.length === 0 && !showL2Deg && !showL3Deg) return null;

  const fontSize = theme.fontSize?.sm ?? 12;

  return (
    <View style={{ marginTop: 6, marginBottom: 4, gap: 6 }}>
      {data.items.map((item) => (
        <View
          key={item.requestId}
          style={{
            padding: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize, fontWeight: "600" }}>{`${stateLabel(item.state)} · ${item.action} (${item.lineage})`}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize, marginTop: 2 }}>{item.reason}</Text>
        </View>
      ))}
      {showL2Deg ? (
        <View
          style={{
            padding: 8,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize }}>{`L2 degraded: ${data.l2LastDegradationReason}`}</Text>
        </View>
      ) : null}
      {showL3Deg ? (
        <View
          style={{
            padding: 8,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize }}>{`L3 degraded: ${data.lastDegradationReason}`}</Text>
        </View>
      ) : null}
    </View>
  );
}

function WorkspaceMemoryPanel({ workspaceId, host, theme, layout }: PluginWorkspacePanelProps) {
  const queryClient = useQueryClient();
  const fetchStatus = useRpc(getWorkspaceStatusRpc);
  const fetchModels = useRpc(listApproverModelsRpc);
  const saveSetting = useRpc(setApproverSettingRpc);
  const [picker, setPicker] = useState<"workspaceModel" | "defaultModel" | null>(null);
  const statusKey = ["permission-router", host.id, "workspace", workspaceId];
  const { data: status, error: statusError } = useQuery({
    queryKey: statusKey,
    queryFn: () => fetchStatus({ workspaceId }),
    refetchInterval: 5_000,
  });
  const models = useQuery({
    queryKey: ["permission-router", host.id, "approver-models", workspaceId],
    queryFn: () => fetchModels({}),
    enabled: picker !== null,
  });
  const settingsMutation = useMutation({
    mutationFn: (change: ApproverSettingChange) => saveSetting(change),
    onSuccess: async () => {
      setPicker(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["permission-router", host.id, "workspace"] }),
        queryClient.invalidateQueries({ queryKey: ["permission-router", host.id, "approver-settings"] }),
      ]);
    },
  });
  const listMemory = useRpc(listWorkspaceMemoryRpc);
  const clearMemory = useRpc(clearWorkspaceMemoryRpc);
  const { data } = useQuery({
    queryKey: ["permission-router", host.id, "memory", workspaceId],
    queryFn: () => listMemory({ workspaceId }),
  });
  const clearMutation = useMutation({
    mutationFn: () => clearMemory({ workspaceId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["permission-router", host.id, "memory", workspaceId],
      });
    },
  });

  const baseSize = theme.fontSize?.base ?? 14;
  const smSize = theme.fontSize?.sm ?? 12;
  const approver = status?.approver;
  const effectiveModel = approver?.workspaceModel ?? approver?.defaultModel;
  const buttonStyle = { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, backgroundColor: theme.colors.surface2 };
  const labelStyle = { color: theme.colors.foreground, fontSize: smSize };
  const mutedStyle = { color: theme.colors.foregroundMuted, fontSize: smSize };
  const chooseModel = (model: string) => {
    if (picker === "defaultModel") settingsMutation.mutate({ kind: picker, model });
    if (picker === "workspaceModel") settingsMutation.mutate({ kind: picker, workspaceId, model });
  };

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 14 : 20 }}>
      {approver && (
        <View style={{ gap: 8, marginBottom: 20 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>L3 approval</Text>
          <Text style={mutedStyle}>{`${approver.enabled ? "On" : "Off"} · ${effectiveModel} (${approver.workspaceModel ? "workspace override" : "global default"})`}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: approver.enabled, disabled: settingsMutation.isPending }}
              accessibilityLabel="L3 approval for this workspace"
              disabled={settingsMutation.isPending}
              style={buttonStyle}
              onPress={() => settingsMutation.mutate({ kind: "enabled", workspaceId, enabled: !approver.enabled })}
            >
              <Text style={labelStyle}>{approver.enabled ? "Turn off" : "Turn on"}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={buttonStyle} onPress={() => setPicker(picker === "workspaceModel" ? null : "workspaceModel")}>
              <Text style={labelStyle}>Workspace model</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={buttonStyle} onPress={() => setPicker(picker === "defaultModel" ? null : "defaultModel")}>
              <Text style={labelStyle}>Global default model</Text>
            </Pressable>
          </View>
          {picker && (
            <View accessibilityLabel={picker === "workspaceModel" ? "Workspace model picker" : "Global default model picker"} style={{ gap: 4 }}>
              <Text style={mutedStyle}>{picker === "workspaceModel" ? "Choose a model for this workspace" : "Choose the default model for all workspaces"}</Text>
              {picker === "workspaceModel" && (
                <Pressable accessibilityRole="button" disabled={settingsMutation.isPending} style={buttonStyle} onPress={() => settingsMutation.mutate({ kind: picker, workspaceId, model: null })}>
                  <Text style={labelStyle}>{`Use global default (${approver.defaultModel})`}</Text>
                </Pressable>
              )}
              {models.isFetching && <Text style={mutedStyle}>Loading approver models…</Text>}
              {models.isError && <Text style={mutedStyle}>{models.error.message}</Text>}
              {models.data?.models.length === 0 && <Text style={mutedStyle}>No supported read-only approver models are available.</Text>}
              {models.data?.models.map(({ id, label }) => (
                <Pressable
                  key={id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: id === (picker === "defaultModel" ? approver.defaultModel : approver.workspaceModel) }}
                  style={buttonStyle}
                  disabled={settingsMutation.isPending}
                  onPress={() => chooseModel(id)}
                >
                  <Text style={labelStyle}>{`${label} · ${id}`}</Text>
                </Pressable>
              ))}
            </View>
          )}
          {settingsMutation.isError && (
            <Text accessibilityRole="alert" style={mutedStyle}>
              {settingsMutation.error.message}
            </Text>
          )}
        </View>
      )}
      {!status && <Text style={mutedStyle}>{statusError?.message ?? "Loading approval settings…"}</Text>}
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>Workspace Approval Memory</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => clearMutation.mutate()}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>Clear all</Text>
        </Pressable>
      </View>
      <View>
        {(data?.entries ?? []).length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>No human-saved approval memory entries for this workspace.</Text>
        ) : (
          (data?.entries ?? []).map((entry) => (
            <View
              key={`${entry.sandboxMode}:${entry.canonicalActionKey}`}
              style={{
                padding: 10,
                marginBottom: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>{`${entry.action} (${entry.sandboxMode})`}</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, marginTop: 2 }}>{`${entry.canonicalActionKey} · ${entry.grantedAtIso}`}</Text>
            </View>
          ))
        )}
      </View>
    </ScrollView>
  );
}

export function contributePermissionRouterUi(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "approver",
    title: "Permission router",
    icon: "ShieldCheck",
    Component: PermissionRouterSettingsScreen,
  });
  const stopSettingsCommand = client.addCommandCenterItem({
    id: "open-permission-router-settings",
    title: "Permission router settings",
    icon: "ShieldCheck",
    keywords: ["approver", "model", "l3", "permissions"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings("approver");
    },
  });
  const stopBadge = client.addWorkspaceRowBadgeItem({
    id: "permission-router-badge",
    title: "Permission router status",
    icon: "ShieldAlert",
    Component: RouterWorkspaceBadge,
  });
  const stopPanel = client.addWorkspacePanel({
    id: "approval-memory",
    title: "Approval memory",
    icon: "ShieldCheck",
    Component: WorkspaceMemoryPanel,
  });
  const stopCommand = client.addCommandCenterItem({
    id: "open-approval-memory",
    title: "Inspect workspace approval memory",
    icon: "ShieldCheck",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "approval-memory" });
    },
  });
  const stopFooter = client.addChatFooterItem
    ? client.addChatFooterItem({
        id: "permission-router-footer",
        Component: RouterChatFooter,
      })
    : () => {};

  return () => {
    stopFooter();
    stopCommand();
    stopPanel();
    stopBadge();
    stopSettingsCommand();
    stopSettings();
  };
}
