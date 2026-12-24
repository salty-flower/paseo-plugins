// Host-side overlay `upper` membership check and pre-execution SHA-256 hash
// re-verification. 100% clock-free.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const VALID_RUN_ID = /^[A-Za-z0-9._-]{1,128}$/;

export function isSafeRunId(runId: string | null | undefined): runId is string {
  return typeof runId === "string" && VALID_RUN_ID.test(runId) && !runId.includes("..");
}

export function hashFileSha256(filePath: string): string | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Re-verifies every recorded Direct-worktree SHA-256 file hash immediately before
 * releasing a permission on L3 `allow`.
 */
export function reverifyFileHashes(
  fileHashes: Record<string, string>,
  hashFn: (filePath: string) => string | null = hashFileSha256,
): { ok: boolean; mismatches: Array<{ path: string; expected: string; actual: string | null }> } {
  const mismatches: Array<{ path: string; expected: string; actual: string | null }> = [];
  for (const [filePath, expected] of Object.entries(fileHashes)) {
    const actual = hashFn(filePath);
    if (actual !== expected) {
      mismatches.push({ path: filePath, expected, actual });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * Queries `ai-sandbox review <runId> --plain --include-tmp` on the host to obtain the
 * exact deterministic set of overlay-captured paths for a sandboxed run.
 * Returns null if runId is missing/invalid or `ai-sandbox` cannot be queried (caller fails closed).
 */
export async function queryOverlayUpperPaths(runId: string | null | undefined, aiSandboxBin = "ai-sandbox"): Promise<Set<string> | null> {
  if (!isSafeRunId(runId)) return null;
  try {
    const { stdout } = await execFileAsync(aiSandboxBin, ["review", runId, "--plain", "--include-tmp"], { timeout: 2_500, maxBuffer: 4 * 1024 * 1024 });
    const paths = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // Plain output format includes status/digest columns followed by the absolute path.
      const match = /(\/[^\t]+)$/.exec(trimmed);
      if (match?.[1]) {
        paths.add(path.resolve(match[1].trim()));
      }
    }
    return paths;
  } catch {
    return null;
  }
}

/**
 * Checks whether any non-Direct executable path referenced by the worker exists in the
 * run's overlay `upper` capture. Fails closed when `nonDirectPaths` is non-empty and
 * the host cannot verify overlay membership cleanly.
 */
export async function checkNonDirectOverlayDirty(
  nonDirectPaths: string[],
  runId: string | null | undefined,
  queryOverlay: (id: string | null | undefined) => Promise<Set<string> | null> = queryOverlayUpperPaths,
): Promise<{ dirty: boolean; matchedPaths: string[]; reason: string | null }> {
  if (nonDirectPaths.length === 0) {
    return { dirty: false, matchedPaths: [], reason: null };
  }
  const upperSet = await queryOverlay(runId);
  if (upperSet === null) {
    return {
      dirty: true,
      matchedPaths: nonDirectPaths,
      reason: "overlay_upper_unverifiable_fail_closed",
    };
  }
  const matched = nonDirectPaths.filter((p) => upperSet.has(path.resolve(p)));
  if (matched.length > 0) {
    return {
      dirty: true,
      matchedPaths: matched,
      reason: "overlay_upper_captured",
    };
  }
  return { dirty: false, matchedPaths: [], reason: null };
}
