// Host-only, tamper-resistant Workspace Approval Memory.
// Stored outside every ai-sandbox writable root, keyed by {workspaceId, sandboxMode, canonicalActionKey}.
// Human L4 write-only; L2/L3 never write; strictly subordinate to Hard Floor.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MemoryEntry } from "../shared/router";

interface MemoryStoreFile {
  version: 1;
  entries: MemoryEntry[];
}

export function defaultMemoryStorePath(): string {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(stateHome, "paseo-permission-router", "memory.json");
}

function readStore(filePath: string): MemoryStoreFile | null {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<MemoryStoreFile> | null;
  return parsed?.version === 1 && Array.isArray(parsed.entries) ? { version: 1, entries: parsed.entries } : null;
}

function entryKey(workspaceId: string, sandboxMode: "sandboxed" | "unsandboxed", canonicalActionKey: string): string {
  return `${workspaceId}\0${sandboxMode}\0${canonicalActionKey}`;
}

export function writePrivateState(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    renameSync(tmp, filePath);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

export class WorkspaceApprovalMemory {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? defaultMemoryStorePath();
  }

  /**
   * Reads a consistent atomic snapshot of persisted entries.
   */
  readSnapshot(): MemoryEntry[] {
    try {
      return readStore(this.filePath)?.entries ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Checks whether a prior human L4 approval exists for this exact
   * {workspaceId, sandboxMode, canonicalActionKey}.
   * Hard Floor MUST always be checked BEFORE calling `has(...)`.
   */
  has(input: { workspaceId: string; sandboxMode: "sandboxed" | "unsandboxed"; canonicalActionKey: string; boundaryClass: string }): boolean {
    if (input.boundaryClass === "hard_floor") return false;
    const target = entryKey(input.workspaceId, input.sandboxMode, input.canonicalActionKey);
    return this.readSnapshot().some((e) => entryKey(e.workspaceId, e.sandboxMode, e.canonicalActionKey) === target);
  }

  /**
   * Records a human L4 approval. Rejects any attempt to persist Hard Floor items
   * or non-human grants.
   */
  recordHumanApproval(input: {
    workspaceId: string;
    sandboxMode: "sandboxed" | "unsandboxed";
    canonicalActionKey: string;
    action: string;
    boundaryClass: string;
    grantedBy: "human_l4" | "l2" | "l3";
  }): boolean {
    if (input.grantedBy !== "human_l4") return false;
    if (input.boundaryClass === "hard_floor") return false;
    const entries = this.readSnapshot();
    const target = entryKey(input.workspaceId, input.sandboxMode, input.canonicalActionKey);
    if (entries.some((e) => entryKey(e.workspaceId, e.sandboxMode, e.canonicalActionKey) === target)) {
      return true;
    }
    const next: MemoryEntry = {
      workspaceId: input.workspaceId,
      sandboxMode: input.sandboxMode,
      canonicalActionKey: input.canonicalActionKey,
      action: input.action,
      grantedAtIso: new Date().toISOString(),
    };
    writePrivateState(this.filePath, { version: 1, entries: [...entries, next] });
    return true;
  }

  listForWorkspace(workspaceId: string): MemoryEntry[] {
    return this.readSnapshot().filter((e) => e.workspaceId === workspaceId);
  }

  clearForWorkspace(workspaceId: string): number {
    const entries = this.readSnapshot();
    const kept = entries.filter((e) => e.workspaceId !== workspaceId);
    const removed = entries.length - kept.length;
    if (removed > 0) writePrivateState(this.filePath, { version: 1, entries: kept });
    return removed;
  }
}
