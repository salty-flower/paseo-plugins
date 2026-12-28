import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const RouteStateSchema = z.enum(["pending_l3", "l3_escalated_to_human", "human_only_hard_floor", "human_only_dirty", "l3_degraded_to_human", "human_only_l3_off"]);

export type RouteState = z.infer<typeof RouteStateSchema>;

export const TrackedPermissionSchema = z.object({
  requestId: z.string(),
  agentId: z.string(),
  workspaceId: z.string(),
  state: RouteStateSchema,
  boundaryClass: z.string(),
  lineage: z.enum(["interactive", "unattended"]),
  sandboxMode: z.enum(["sandboxed", "unsandboxed"]),
  action: z.string(),
  reason: z.string(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
});

export type TrackedPermission = z.infer<typeof TrackedPermissionSchema>;

export const ApproverSettingsSchema = z.object({
  enabled: z.boolean(),
  defaultModel: z.string(),
  workspaceModel: z.string().nullable(),
});
export type ApproverSettings = z.infer<typeof ApproverSettingsSchema>;

export const StoredWorkspaceApproverSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
  model: z.string().nullable(),
});
export type StoredWorkspaceApprover = z.infer<typeof StoredWorkspaceApproverSchema>;

export const GlobalApproverSettingsSchema = z.object({
  readable: z.boolean(),
  defaultModel: z.string(),
  workspaces: z.array(StoredWorkspaceApproverSchema),
});
export type GlobalApproverSettings = z.infer<typeof GlobalApproverSettingsSchema>;

const workspaceId = z.string().min(1).max(1024);
const model = z.string().min(1).max(512);
const ApproverSettingChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("enabled"), workspaceId, enabled: z.boolean() }),
  z.object({ kind: z.literal("defaultModel"), model }),
  z.object({ kind: z.literal("workspaceModel"), workspaceId, model: model.nullable() }),
]);
export type ApproverSettingChange = z.infer<typeof ApproverSettingChangeSchema>;

export const WorkspaceRouterStatusSchema = z.object({
  workspaceId: z.string(),
  approver: ApproverSettingsSchema,
  l2Healthy: z.boolean(),
  l2LastDegradationReason: z.string().nullable(),
  l3AgentId: z.string().nullable(),
  l3Healthy: z.boolean(),
  lastDegradationReason: z.string().nullable(),
  pending: z.array(TrackedPermissionSchema),
});

export type WorkspaceRouterStatus = z.infer<typeof WorkspaceRouterStatusSchema>;

export const MemoryEntrySchema = z.object({
  workspaceId: z.string(),
  sandboxMode: z.enum(["sandboxed", "unsandboxed"]),
  canonicalActionKey: z.string(),
  action: z.string(),
  grantedAtIso: z.string(),
});

export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;

export const getWorkspaceStatusRpc = defineRpc({
  // Paseo >= 0.22.4 rejects RPC names outside /^[a-z][a-z0-9._-]*$/ (no uppercase).
  name: "permission-router.workspace-status",
  input: z.object({ workspaceId: z.string() }),
  output: WorkspaceRouterStatusSchema,
});

export const getAgentPendingRpc = defineRpc({
  name: "permission-router.agent-pending",
  input: z.object({ agentId: z.string() }),
  output: z.object({
    items: z.array(TrackedPermissionSchema),
    l2Healthy: z.boolean(),
    l2LastDegradationReason: z.string().nullable(),
    l3Healthy: z.boolean(),
    lastDegradationReason: z.string().nullable(),
  }),
});

export const listWorkspaceMemoryRpc = defineRpc({
  name: "permission-router.list-memory",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ entries: z.array(MemoryEntrySchema) }),
});

export const clearWorkspaceMemoryRpc = defineRpc({
  name: "permission-router.clear-memory",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ removed: z.number() }),
});

export const getApproverSettingsRpc = defineRpc({
  name: "permission-router.approver-settings",
  input: z.object({}),
  output: GlobalApproverSettingsSchema,
});

export const listApproverModelsRpc = defineRpc({
  name: "permission-router.approver-models",
  input: z.object({}),
  output: z.object({ models: z.array(z.object({ id: model, label: z.string() })) }),
});

export const setApproverSettingRpc = defineRpc({
  name: "permission-router.set-approver-setting",
  input: ApproverSettingChangeSchema,
  output: z.object({ saved: z.literal(true) }),
});

export const subscribeRouterState = defineSubscription({
  name: "permission-router.state",
  input: z.object({ workspaceId: z.string().optional() }),
  event: z.object({
    workspaceId: z.string(),
    status: WorkspaceRouterStatusSchema,
  }),
});
