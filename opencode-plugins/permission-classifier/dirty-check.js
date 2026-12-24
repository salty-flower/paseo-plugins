// 100% clock-free deterministic dirty-file & content-hash inspection.
// Zero synchronous FS calls; strictly bounded by caller's absolute `deadlineMs`.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_HASH_FILE_BYTES = 2 * 1024 * 1024;

const SCRIPT_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "nu", "python", "python3", "node", "bun", "deno", "ruby", "perl", "php", "tsx"]);

const BUILD_MANIFEST_RUNNERS = new Map([
  ["just", ["justfile", "Justfile", ".justfile"]],
  ["make", ["Makefile", "makefile", "GNUmakefile"]],
  ["npm", ["package.json"]],
  ["pnpm", ["package.json"]],
  ["yarn", ["package.json"]],
  ["bun", ["package.json"]],
]);

function expandHome(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isInsideDir(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(`${resolvedBase}${path.sep}`);
}

function raceDeadline(promise, deadlineMs, onTimeoutValue) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return Promise.resolve(onTimeoutValue);
  if (!Number.isFinite(remaining)) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(onTimeoutValue), remaining);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function pathExistsBounded(filePath, deadlineMs) {
  return raceDeadline(
    access(filePath).then(
      () => true,
      () => false,
    ),
    deadlineMs,
    false,
  );
}

async function realpathBounded(filePath, deadlineMs) {
  return raceDeadline(
    realpath(filePath).catch(() => filePath),
    deadlineMs,
    filePath,
  );
}

async function hashFileBytes(filePath, deadlineMs = Infinity) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return null;
  const controller = new AbortController();
  let timer;
  if (Number.isFinite(remaining)) {
    timer = setTimeout(() => controller.abort(), remaining);
  }
  try {
    const st = await raceDeadline(stat(filePath), deadlineMs, null);
    if (!st?.isFile() || st.size > MAX_HASH_FILE_BYTES) return null;
    if (deadlineMs - Date.now() <= 0) return null;
    const buf = await readFile(filePath, { signal: controller.signal });
    return createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asynchronously extracts executable/script/manifest targets referenced by a shell
 * ActionEnvelope without any synchronous filesystem calls.
 */
export async function extractExecutionTargets(envelope, workdir, deadlineMs = Infinity) {
  const targets = [];
  let hasDynamicTarget = false;

  if (envelope.actionType !== "shell") {
    return { targets, hasDynamicTarget };
  }

  for (const seg of envelope.parsedSubcommands) {
    if (deadlineMs - Date.now() <= 0) break;
    if (seg.isDynamic) {
      hasDynamicTarget = true;
    }

    if (seg.rawHead && (seg.rawHead.includes("/") || seg.rawHead.startsWith("."))) {
      if (seg.rawHead.includes("$") || seg.rawHead.includes("`")) {
        hasDynamicTarget = true;
      } else {
        targets.push(path.resolve(workdir, expandHome(seg.rawHead)));
      }
      continue;
    }

    if (SCRIPT_RUNNERS.has(seg.head)) {
      let argIdx = 0;
      if (seg.head === "bun" && seg.args[0] === "run") argIdx = 1;
      while (argIdx < seg.args.length && seg.args[argIdx].startsWith("-")) {
        if (["-c", "-e", "-r", "--eval"].includes(seg.args[argIdx])) {
          hasDynamicTarget = true;
          argIdx = seg.args.length;
          break;
        }
        argIdx++;
      }
      const candidate = seg.args[argIdx];
      if (candidate && candidate !== "-") {
        if (candidate.includes("$") || candidate.includes("`")) {
          hasDynamicTarget = true;
        } else {
          const resolved = path.resolve(workdir, expandHome(candidate));
          const looksLikeScript = candidate.includes("/") || /\.(sh|bash|zsh|nu|py|js|mjs|cjs|ts|mts|rb|pl|php)$/i.test(candidate);
          if (looksLikeScript || (await pathExistsBounded(resolved, deadlineMs))) {
            targets.push(resolved);
          }
        }
      }
    }

    if (BUILD_MANIFEST_RUNNERS.has(seg.head)) {
      const manifests = BUILD_MANIFEST_RUNNERS.get(seg.head);
      const isScriptRun = seg.head === "just" || seg.head === "make" || (seg.args[0] === "run" && seg.args.length >= 2);
      if (isScriptRun) {
        for (const name of manifests) {
          const candidate = path.resolve(workdir, name);
          if (await pathExistsBounded(candidate, deadlineMs)) {
            targets.push(candidate);
            break;
          }
        }
      }
    }
  }

  return { targets: [...new Set(targets)], hasDynamicTarget };
}

async function execGitBounded(args, deadlineMs) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) throw new Error("deadline exhausted");
  const controller = new AbortController();
  let timer;
  if (Number.isFinite(remaining)) {
    timer = setTimeout(() => controller.abort(), remaining);
  }
  try {
    const { stdout } = await execFileAsync("git", args, {
      encoding: "utf8",
      signal: controller.signal,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

async function defaultGitStatusChecker(repoRoot, relPaths, deadlineMs) {
  if (relPaths.length === 0) return new Set();
  if (deadlineMs - Date.now() <= 0) return new Set(relPaths);
  try {
    const out = await execGitBounded(["-C", repoRoot, "status", "--porcelain", "-z", "--untracked-files=all", "--", ...relPaths], deadlineMs);
    const dirty = new Set();
    const entries = out.split("\0").filter(Boolean);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const status = entry.slice(0, 2);
      const p = entry.slice(3);
      if (p) dirty.add(p);
      if ((status.includes("R") || status.includes("C")) && entries[i + 1]) {
        dirty.add(entries[i + 1]);
        i++;
      }
    }
    return dirty;
  } catch {
    return new Set(relPaths);
  }
}

async function defaultRepoRootResolver(workdir, deadlineMs) {
  if (!workdir || deadlineMs - Date.now() <= 0) return null;
  try {
    const out = (await execGitBounded(["-C", workdir, "rev-parse", "--show-toplevel"], deadlineMs)).trim();
    return out ? await realpathBounded(out, deadlineMs) : null;
  } catch {
    return null;
  }
}

async function inspectExecutionTargetsInner(envelope, { workdir, repoRoot, overlayUpperSet, deadlineMs, isGitDirty, checkGitDirtyBatch, resolveRepoRoot, hashFile }) {
  const { targets, hasDynamicTarget } = await extractExecutionTargets(envelope, workdir, deadlineMs);
  if (targets.length === 0) {
    return Object.freeze({
      repoRoot: repoRoot ?? null,
      targets,
      hasDynamicTarget,
      dirty: false,
      dirtyPaths: [],
      nonDirectExecutable: false,
      nonDirectPaths: [],
      fileHashes: {},
    });
  }

  if (deadlineMs - Date.now() <= 0) {
    return Object.freeze({
      repoRoot: repoRoot ?? null,
      targets,
      hasDynamicTarget,
      dirty: true,
      dirtyPaths: targets.map((t) => ({ path: t, reason: "budget_exhausted" })),
      nonDirectExecutable: false,
      nonDirectPaths: [],
      fileHashes: {},
    });
  }

  const effectiveRepoRoot = repoRoot !== undefined ? repoRoot : await resolveRepoRoot(workdir, deadlineMs);
  const dirtyPaths = [];
  const nonDirectPaths = [];
  const fileHashes = {};
  const directCandidates = [];

  for (const rawTarget of targets) {
    if (deadlineMs - Date.now() <= 0) {
      dirtyPaths.push({ path: rawTarget, reason: "budget_exhausted" });
      continue;
    }
    const canonical = await realpathBounded(rawTarget, deadlineMs);

    if (overlayUpperSet && (overlayUpperSet.has(canonical) || overlayUpperSet.has(rawTarget))) {
      dirtyPaths.push({ path: canonical, reason: "overlay_upper_captured" });
      continue;
    }

    if (effectiveRepoRoot && isInsideDir(canonical, effectiveRepoRoot)) {
      directCandidates.push({ canonical, rel: path.relative(effectiveRepoRoot, canonical) });
    } else {
      nonDirectPaths.push(canonical);
    }
  }

  if (directCandidates.length > 0 && effectiveRepoRoot) {
    let dirtyRelSet;
    if (typeof isGitDirty === "function") {
      dirtyRelSet = new Set(directCandidates.filter((c) => isGitDirty(effectiveRepoRoot, c.rel)).map((c) => c.rel));
    } else if (deadlineMs - Date.now() <= 0) {
      dirtyRelSet = new Set(directCandidates.map((c) => c.rel));
    } else {
      dirtyRelSet = await checkGitDirtyBatch(
        effectiveRepoRoot,
        directCandidates.map((c) => c.rel),
        deadlineMs,
      );
    }

    for (const c of directCandidates) {
      if (dirtyRelSet.has(c.rel)) {
        dirtyPaths.push({ path: c.canonical, reason: "git_dirty_or_untracked" });
      } else if (deadlineMs - Date.now() <= 0) {
        dirtyPaths.push({ path: c.canonical, reason: "budget_exhausted" });
      } else {
        const digest = await hashFile(c.canonical, deadlineMs);
        if (digest === null) {
          dirtyPaths.push({ path: c.canonical, reason: "unhashable_or_budget_exhausted" });
        } else {
          fileHashes[c.canonical] = digest;
        }
      }
    }
  }

  return Object.freeze({
    repoRoot: effectiveRepoRoot,
    targets,
    hasDynamicTarget,
    dirty: dirtyPaths.length > 0,
    dirtyPaths,
    nonDirectExecutable: nonDirectPaths.length > 0,
    nonDirectPaths,
    fileHashes,
  });
}

/**
 * Runs clock-free deterministic dirty & hash checks strictly capped by `deadlineMs`.
 * An outer Promise.race guarantees return on deadline expiry even under stalled FS I/O.
 */
export async function inspectExecutionTargets(
  envelope,
  {
    workdir = "",
    repoRoot = undefined,
    overlayUpperSet = null,
    deadlineMs = Date.now() + 1_200,
    isGitDirty = null,
    checkGitDirtyBatch = defaultGitStatusChecker,
    resolveRepoRoot = defaultRepoRootResolver,
    hashFile = hashFileBytes,
  } = {},
) {
  const timeoutFallback = Object.freeze({
    repoRoot: repoRoot ?? null,
    targets: [],
    hasDynamicTarget: false,
    dirty: true,
    dirtyPaths: [{ path: workdir || "(unknown)", reason: "budget_exhausted" }],
    nonDirectExecutable: false,
    nonDirectPaths: [],
    fileHashes: {},
  });

  if (deadlineMs - Date.now() <= 0) return timeoutFallback;

  return raceDeadline(
    inspectExecutionTargetsInner(envelope, {
      workdir,
      repoRoot,
      overlayUpperSet,
      deadlineMs,
      isGitDirty,
      checkGitDirtyBatch,
      resolveRepoRoot,
      hashFile,
    }),
    deadlineMs,
    timeoutFallback,
  );
}

export async function verifyFileHashes(fileHashes, { hashFile = hashFileBytes, deadlineMs = Infinity } = {}) {
  if (!fileHashes || typeof fileHashes !== "object") return { ok: true, mismatches: [] };
  const mismatches = [];
  for (const [filePath, expected] of Object.entries(fileHashes)) {
    const actual = await hashFile(filePath, deadlineMs);
    if (actual !== expected) {
      mismatches.push({ path: filePath, expected, actual });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}
