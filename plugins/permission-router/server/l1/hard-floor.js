// Deterministic Hard Floor & Closed-World Effect Classifier.
// Hard Floor rules are non-bypassable: matches NEVER enter L2 or L3 auto-allow.

import path from "node:path";

const CREDENTIAL_PATH_PATTERNS = [
  /(?:^|\/|\\)run\/secrets(?:\/|$)/i,
  /\.config\/ai-sandbox\/keychains(?:\/|$)/i,
  /(?:^|\/|\\)\.ssh(?:\/|$)/i,
  /(?:^|\/|\\)\.codex\/auth\.json$/i,
  /(?:^|\/|\\)\.claude\/\.credentials\.json$/i,
  /(?:^|\/|\\)\.aws\/credentials$/i,
  /(?:^|\/|\\)\.kube\/config$/i,
  /(?:^|\/|\\)\.docker\/config\.json$/i,
  /(?:^|\/|\\)\.netrc$/i,
  /(?:^|\/|\\)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:^|\/|\\)\.env(?:\.(?!example$)[^\s/"']+)?$/i,
  /(?:^|\/|\\)\.envrc$/i,
  /(?:^|\/|\\)etc\/shadow$/i,
];

const CREDENTIAL_INLINE_REGEX =
  /\/run\/secrets\/|\.config\/ai-sandbox\/keychains|~\/\.ssh\/|\/\.ssh\/|\.codex\/auth\.json|\.claude\/\.credentials\.json|\.aws\/credentials|\.kube\/config|\.docker\/config\.json|\bid_rsa\b|\bid_ed25519\b|(^|[\s/"'=])\.env(\.(?!example\b)[A-Za-z0-9_.-]+)?($|[\s/"':])/i;

const UNSAFE_PASEO_FEATURE_KEYS = new Set(["auto_accept", "sandbox_mode", "bypass_permissions"]);

// Closed-world allowlist of strictly local, non-network, non-host-mutating commands.
// Anything not provably inside this set defaults conservatively to `cross_boundary`.
const STRICT_LOCAL_SHELL_HEADS = new Set([
  "pwd",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cmp",
  "comm",
  "jq",
  "yq",
  "rg",
  "fd",
  "eza",
  "bat",
  "tree",
  "file",
  "which",
  "type",
  "mkdir",
  "touch",
  "cp",
  "mv",
  "ls",
  "head",
  "tail",
  "cat",
  "stat",
  "du",
  "df",
  "date",
  "uname",
  "nixfmt",
  "shfmt",
  "shellcheck",
  "biome",
  "prettier",
  "eslint",
  "tsc",
  "typst",
  "prek",
]);

const STRICT_LOCAL_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "branch",
  "add",
  "commit",
  "mv",
  "ls-files",
  "check-ignore",
  "merge-base",
  "describe",
  "shortlog",
  "blame",
  "grep",
]);

const STRICT_LOCAL_CARGO_SUBCOMMANDS = new Set(["build", "check", "clippy", "fmt", "test", "metadata"]);

const STRICT_LOCAL_NIX_SUBCOMMANDS = new Set(["eval", "fmt", "flake"]);

function isTruthyEnv(val) {
  if (val === undefined || val === null) return false;
  const s = String(val).trim().toLowerCase();
  return s !== "" && s !== "0" && s !== "false" && s !== "no";
}

export function isCredentialPath(targetPath) {
  if (typeof targetPath !== "string" || !targetPath) return false;
  const normalized = targetPath.replace(/\\/g, "/");
  if (/(?:^|\/)\.env\.example$/i.test(normalized)) return false;
  return CREDENTIAL_PATH_PATTERNS.some((re) => re.test(normalized));
}

function isTrustedLocalUrl(urlStr, trustedOrigins) {
  try {
    const u = new URL(urlStr);
    return u.hostname === "127.0.0.1" && trustedOrigins.includes(u.origin);
  } catch {
    return false;
  }
}

function isHttpMutatingArgs(args) {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (["-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "-F", "--form", "-T", "--upload-file", "--json"].includes(tok)) {
      return true;
    }
    if ((tok === "-X" || tok === "--request" || tok === "--method") && args[i + 1]) {
      const method = args[i + 1].toUpperCase();
      if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) return true;
    }
    if (/^-(?:X|method=)(POST|PUT|PATCH|DELETE)$/i.test(tok)) return true;
  }
  return false;
}

function hasGhOrGlabWriteFlag(args) {
  let explicitMethod = null;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if ((tok === "-X" || tok === "--request" || tok === "--method") && args[i + 1]) {
      explicitMethod = args[i + 1].toUpperCase();
    } else if (/^-(?:X|method=)(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)$/i.test(tok)) {
      explicitMethod = tok.replace(/^-(?:X|method=)/i, "").toUpperCase();
    }
  }
  if (explicitMethod === "GET" || explicitMethod === "HEAD" || explicitMethod === "OPTIONS") {
    return false;
  }
  if (isHttpMutatingArgs(args)) return true;
  return args.some((tok) => tok === "-f" || tok === "-F" || tok.startsWith("--field") || tok.startsWith("--raw-field") || tok === "--input");
}

function isSandboxedProviderAllowed(provider, allowedPrefixes) {
  if (typeof provider !== "string" || !provider.trim()) return false;
  const base = provider.split("/")[0].trim();
  if (!base || base.endsWith("-unsandboxed") || base.includes("unsandboxed")) return false;
  return allowedPrefixes.some((prefix) => base === prefix || base.startsWith(`${prefix}-`));
}

function isSafeModeId(modeId, safeModes) {
  if (typeof modeId !== "string" || !modeId.trim()) return false;
  return safeModes.includes(modeId.trim());
}

function hasUnsafeFeatures(features) {
  if (!features || typeof features !== "object") return false;
  for (const [k, v] of Object.entries(features)) {
    if (UNSAFE_PASEO_FEATURE_KEYS.has(k)) {
      if (k === "auto_accept" && v === true) return true;
      if (k === "bypass_permissions" && v === true) return true;
      if (k === "sandbox_mode" && v === "danger-full-access") return true;
    }
  }
  return false;
}

/**
 * Evaluates deterministic Hard Floor rules.
 * Returns `{ matched, category, reason, effect }` where `matched: true` MUST never
 * be auto-approved by L2 or L3.
 */
export function evaluateHardFloor(envelope, policy, { resolveTargetAgent } = {}) {
  const hf = policy?.hardFloor ?? {};
  const allowedProviders = hf.sandboxedPaseoProviderPrefixes ?? ["claude", "codex", "opencode", "antigravity-sandboxed"];
  const safeModes = hf.safePaseoModeIds ?? ["default", "auto", "plan", "build", "acceptEdits", "accept-edits", "read-only", "auto_review"];

  // 1. File ops touching credential locations
  if (envelope.actionType === "file_op") {
    for (const res of envelope.resources) {
      if (isCredentialPath(res)) {
        return {
          matched: true,
          category: "credential_access",
          reason: `Hard Floor: credential path access (${res}) requires human approval.`,
          effect: "ask",
        };
      }
    }
    return { matched: false, category: null, reason: null, effect: null };
  }

  // 2. MCP control-plane privilege escalation whitelist
  if (envelope.actionType === "mcp_tool") {
    const tool = envelope.toolName;
    const args = envelope.mcpArgs ?? {};

    if (tool === "paseo_create_agent") {
      if (args.serverId !== undefined && args.serverId !== null && String(args.serverId).trim() !== "") {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: `Hard Floor: remote serverId (${args.serverId}) on paseo_create_agent requires human approval.`,
          effect: "ask",
        };
      }
      if (!isSandboxedProviderAllowed(args.provider, allowedProviders)) {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: `Hard Floor: provider '${args.provider ?? "(missing)"}' is not on the sandboxed allowlist.`,
          effect: "ask",
        };
      }
      const modeId = args.settings?.modeId;
      // Omitted modeId is also blocked on create_agent unless explicitly on the safe whitelist,
      // preventing provider default drift toward bypassPermissions / full-access.
      if (!isSafeModeId(modeId, safeModes)) {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: `Hard Floor: settings.modeId '${modeId ?? "(omitted)"}' is not on the safe-mode allowlist.`,
          effect: "ask",
        };
      }
      if (hasUnsafeFeatures(args.settings?.features)) {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: "Hard Floor: unsafe settings.features on paseo_create_agent.",
          effect: "ask",
        };
      }
      return { matched: false, category: null, reason: null, effect: null };
    }

    if (tool === "paseo_send_agent_prompt") {
      if (args.serverId !== undefined && args.serverId !== null && String(args.serverId).trim() !== "") {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: `Hard Floor: remote serverId (${args.serverId}) on paseo_send_agent_prompt.`,
          effect: "ask",
        };
      }
      if (args.sessionMode !== undefined && !isSafeModeId(args.sessionMode, safeModes)) {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: `Hard Floor: sessionMode '${args.sessionMode}' is not on the safe-mode allowlist.`,
          effect: "ask",
        };
      }
      if (typeof resolveTargetAgent === "function" && args.agentId) {
        const target = resolveTargetAgent(args.agentId);
        if (!target || !isSandboxedProviderAllowed(target.provider, allowedProviders) || (target.modeId && !isSafeModeId(target.modeId, safeModes)) || target.remote) {
          return {
            matched: true,
            category: "control_plane_escalation",
            reason: `Hard Floor: target agent '${args.agentId}' is unsandboxed, privileged, remote, or unverified.`,
            effect: "ask",
          };
        }
      }
      return { matched: false, category: null, reason: null, effect: null };
    }

    // Two-step escalation guards
    if (tool === "paseo_set_agent_mode") {
      if (!isSafeModeId(args.modeId, safeModes)) {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: `Hard Floor: paseo_set_agent_mode to '${args.modeId ?? "(missing)"}' is outside safe modes.`,
          effect: "ask",
        };
      }
      return { matched: false, category: null, reason: null, effect: null };
    }

    if (tool === "paseo_update_agent") {
      if (args.settings?.modeId !== undefined && !isSafeModeId(args.settings.modeId, safeModes)) {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: `Hard Floor: paseo_update_agent modeId '${args.settings.modeId}' is outside safe modes.`,
          effect: "ask",
        };
      }
      if (hasUnsafeFeatures(args.settings?.features)) {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: "Hard Floor: unsafe settings.features in paseo_update_agent.",
          effect: "ask",
        };
      }
      return { matched: false, category: null, reason: null, effect: null };
    }

    if (tool === "paseo_create_schedule") {
      if (args.provider !== undefined && !isSandboxedProviderAllowed(args.provider, allowedProviders)) {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: `Hard Floor: schedule provider '${args.provider}' is not on the sandboxed allowlist.`,
          effect: "ask",
        };
      }
      return {
        matched: true,
        category: "control_plane_escalation",
        reason: "Hard Floor: creating recurring schedules requires human approval.",
        effect: "ask",
      };
    }

    return { matched: false, category: null, reason: null, effect: null };
  }

  // 3. Shell commands
  if (envelope.actionType === "shell") {
    // 3a. Identity escalation env var (`ALLOW_USER_IDENTITY=1`)
    if (isTruthyEnv(envelope.envAssignments?.ALLOW_USER_IDENTITY)) {
      return {
        matched: true,
        category: "identity_escalation",
        reason: "Hard Floor: ALLOW_USER_IDENTITY escalation requires human approval.",
        effect: "ask",
      };
    }

    // 3b. Credential path reference anywhere in command tokens or redirects
    if (CREDENTIAL_INLINE_REGEX.test(envelope.fullCommand)) {
      return {
        matched: true,
        category: "credential_access",
        reason: "Hard Floor: command references credential/secret material.",
        effect: "ask",
      };
    }

    for (const seg of envelope.parsedSubcommands) {
      const head = seg.head;
      const sub = seg.subcommand;
      const args = seg.args;
      const joined = [head, ...args].join(" ");

      // Unsandboxed wrappers or `paseo run` from shell
      if (head.endsWith("-unsandboxed") || (head === "paseo" && ["run", "create-agent", "send"].includes(sub))) {
        return {
          matched: true,
          category: "control_plane_escalation",
          reason: `Hard Floor: launching '${head}' bypasses sandbox isolation.`,
          effect: "ask",
        };
      }

      // `ai-sandbox apply` moves captured writes to real host home
      if (head === "ai-sandbox" && sub === "apply") {
        return {
          matched: true,
          category: "host_mutation",
          reason: "Hard Floor: ai-sandbox apply mutates host filesystem and requires human approval.",
          effect: "ask",
        };
      }

      // Git push & wrappers
      if (head === "git" && sub === "push") {
        return {
          matched: true,
          category: "git_push",
          reason: "Hard Floor: git push requires human approval.",
          effect: "ask",
        };
      }
      if (head === "jj" && args[0] === "git" && args[1] === "push") {
        return {
          matched: true,
          category: "git_push",
          reason: "Hard Floor: jj git push requires human approval.",
          effect: "ask",
        };
      }

      // GitHub CLI (`gh`) public/remote writes
      if (head === "gh") {
        if (sub === "api" && hasGhOrGlabWriteFlag(args.slice(1))) {
          return {
            matched: true,
            category: "public_write",
            reason: "Hard Floor: mutating gh api call requires human approval.",
            effect: "ask",
          };
        }
        if (
          (sub === "issue" && ["create", "edit", "comment", "close", "reopen", "delete", "transfer"].includes(args[1])) ||
          (sub === "pr" && ["create", "edit", "comment", "close", "reopen", "merge", "review", "ready"].includes(args[1])) ||
          (sub === "release" && ["create", "edit", "delete", "upload"].includes(args[1])) ||
          (sub === "repo" && ["create", "delete", "edit", "fork", "rename", "sync", "archive"].includes(args[1]))
        ) {
          return {
            matched: true,
            category: "public_write",
            reason: `Hard Floor: gh ${sub} ${args[1]} writes externally and requires human approval.`,
            effect: "ask",
          };
        }
      }

      // GitLab CLI (`glab`, including normalized `glab-dev`) remote writes
      if (head === "glab") {
        if (sub === "api" && hasGhOrGlabWriteFlag(args.slice(1))) {
          return {
            matched: true,
            category: "public_write",
            reason: "Hard Floor: mutating glab api call requires human approval.",
            effect: "ask",
          };
        }
        if (
          (sub === "mr" && ["create", "note", "merge", "approve", "revoke", "close", "reopen", "update", "delete"].includes(args[1])) ||
          (sub === "issue" && ["create", "note", "close", "reopen", "update", "delete"].includes(args[1])) ||
          (sub === "ci" && ["run", "retry", "cancel", "delete", "trigger"].includes(args[1]))
        ) {
          return {
            matched: true,
            category: "public_write",
            reason: `Hard Floor: glab ${sub} ${args[1]} writes externally and requires human approval.`,
            effect: "ask",
          };
        }
      }

      // Package publishing
      if ((["npm", "pnpm", "yarn", "cargo"].includes(head) && sub === "publish") || (head === "twine" && sub === "upload") || (head === "uv" && sub === "publish")) {
        return {
          matched: true,
          category: "public_write",
          reason: `Hard Floor: publishing package via '${head} ${sub}' requires human approval.`,
          effect: "ask",
        };
      }

      // Network exfiltration / mutating HTTP calls via curl/wget to non-trusted hosts
      if ((head === "curl" || head === "wget") && isHttpMutatingArgs(args)) {
        const urls = args.filter((a) => /^https?:\/\//i.test(a));
        const allTrusted = urls.length > 0 && urls.every((url) => isTrustedLocalUrl(url, hf.trustedLoopbackOrigins ?? []));
        if (!allTrusted) {
          return {
            matched: true,
            category: "public_write",
            reason: `Hard Floor: mutating HTTP request via ${head} requires human approval.`,
            effect: "ask",
          };
        }
      }

      // Nix store deletion / profile rollback destruction
      if (
        head === "nix-collect-garbage" ||
        (head === "nix" && sub === "store" && ["gc", "delete"].includes(args[1])) ||
        (head === "nix-store" && args.some((a) => a === "--gc" || a === "--delete")) ||
        (head === "nix-env" && args.includes("--delete-generations")) ||
        (head === "home-manager" && sub === "expire-generations") ||
        (head === "nix" && sub === "profile" && args[1] === "wipe-history") ||
        (head === "nh" && sub === "clean")
      ) {
        return {
          matched: true,
          category: "nix_store_deletion",
          reason: `Hard Floor: Nix store/generation deletion (${joined.slice(0, 80)}) requires human approval.`,
          effect: "ask",
        };
      }

      // Credential dump piped out
      if ((head === "env" || head === "printenv") && envelope.parsedSubcommands.length > 1) {
        return {
          matched: true,
          category: "credential_access",
          reason: "Hard Floor: piping environment variables requires human approval.",
          effect: "ask",
        };
      }
    }
  }

  return { matched: false, category: null, reason: null, effect: null };
}

function isPathInsideBase(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(baseDir, targetPath);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(`${resolvedBase}${path.sep}`);
}

function isSafeLiteralTmpPath(p) {
  if (typeof p !== "string") return false;
  if (p.includes("..") || p.includes("$") || p.includes("`") || /[*?[\]]/.test(p)) return false;
  return p.startsWith("/tmp/") && !/^\/tmp\/(claude-|tmux-|ssh-|systemd-private-|nix-build-|nix-shell-|\.X11-unix|\.ICE-unix|\.X\d+-lock)/.test(p);
}

/**
 * Closed-world boundary classifier.
 * ONLY actions deterministically provable as strictly local to the sandbox run get
 * `pure_sandbox_local`. Everything unprovable defaults to `cross_boundary`.
 */
export function classifyBoundary(envelope, hardFloorResult, { workdir = "", repoRoot = "" } = {}) {
  if (hardFloorResult?.matched) return "hard_floor";
  if (envelope.actionType === "mcp_tool") return "cross_boundary";
  if (envelope.actionType === "network") return "cross_boundary";

  const base = repoRoot || workdir;

  if (envelope.actionType === "file_op") {
    if (envelope.action === "external_directory") return "cross_boundary";
    if (envelope.resources.length === 0) return "cross_boundary";
    const allLocal = envelope.resources.every((res) => !isCredentialPath(res) && (isPathInsideBase(res, base) || isSafeLiteralTmpPath(res)));
    return allLocal ? "pure_sandbox_local" : "cross_boundary";
  }

  if (envelope.actionType === "shell") {
    if (envelope.hasDynamicEval) return "cross_boundary";
    if (envelope.parsedSubcommands.length === 0) return "cross_boundary";
    if (Object.keys(envelope.envAssignments).length > 0) return "cross_boundary";

    for (const seg of envelope.parsedSubcommands) {
      // Check redirects stay inside repo or safe /tmp or /dev/null
      for (const r of seg.redirects) {
        if (r.target === "/dev/null") continue;
        if (!isPathInsideBase(r.target, base) && !isSafeLiteralTmpPath(r.target)) {
          return "cross_boundary";
        }
      }

      if (STRICT_LOCAL_SHELL_HEADS.has(seg.head)) continue;
      if (seg.head === "git" && STRICT_LOCAL_GIT_SUBCOMMANDS.has(seg.subcommand)) continue;
      if (seg.head === "cargo" && STRICT_LOCAL_CARGO_SUBCOMMANDS.has(seg.subcommand)) continue;
      if (seg.head === "nix" && STRICT_LOCAL_NIX_SUBCOMMANDS.has(seg.subcommand)) {
        // `nix flake update` touches the network; only check/show/metadata are strictly local.
        if (seg.subcommand === "flake" && !["check", "show", "metadata"].includes(seg.subcommandArgs[0])) {
          return "cross_boundary";
        }
        continue;
      }
      // Everything else (including curl, gcloud, ssh, gh, glab, python3, node, bun, uv, custom scripts)
      return "cross_boundary";
    }

    return "pure_sandbox_local";
  }

  return "cross_boundary";
}
