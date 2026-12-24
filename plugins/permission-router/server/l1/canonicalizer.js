// Deterministic L1 ActionEnvelope canonicalizer.
// Pure zero-dependency ESM: produces identical output for identical input.

import { createHash } from "node:crypto";
import path from "node:path";

const SIMPLE_WRAPPERS = new Set(["command", "builtin", "nohup", "time", "sudo", "doas"]);

const FLAG_ARG_WRAPPERS = new Map([
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])],
  ["timeout", new Set(["-k", "--kill-after", "-s", "--signal"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["ionice", new Set(["-c", "-n", "-p"])],
  ["stdbuf", new Set(["-i", "-o", "-e"])],
]);

const RUNNER_PREFIXES = [["uv", "run"], ["poetry", "run"], ["pnpm", "exec"], ["npm", "exec"], ["yarn", "exec"], ["bundle", "exec"], ["direnv", "exec"], ["mise", "exec"], ["npx"], ["bunx"]];

const GIT_VALUE_GLOBAL_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);

const DYNAMIC_EVAL_HEADS = new Set(["eval", "exec", "source", "."]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish", "nu"]);

/**
 * Recursively sorts object keys so equivalent JSON payloads hash identically.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Splits a shell command into top-level segments separated by `;`, `&&`, `||`, `|`, `&`, or newline,
 * while isolating comments and heredoc bodies as explicit untrusted data.
 */
export function parseShellCommand(rawCommand) {
  const command = typeof rawCommand === "string" ? rawCommand : "";
  const segments = [];
  const comments = [];
  const heredocBodies = [];
  const commandSubstitutions = [];
  let hasUnterminated = false;

  // Extract heredoc bodies line-by-line first so body lines are never parsed as commands.
  const lines = command.split(/\r?\n/);
  const codeLines = [];
  let activeHeredoc = null;
  for (const line of lines) {
    if (activeHeredoc !== null) {
      const candidate = activeHeredoc.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === activeHeredoc.delimiter) {
        heredocBodies.push({
          delimiter: activeHeredoc.delimiter,
          quoted: activeHeredoc.quoted,
          body: activeHeredoc.lines.join("\n"),
        });
        activeHeredoc = null;
      } else {
        activeHeredoc.lines.push(line);
      }
      continue;
    }
    codeLines.push(line);
    const hd = /<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\([A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]+))/.exec(line);
    if (hd) {
      const delimiter = hd[2] ?? hd[3] ?? hd[4] ?? hd[5];
      const quoted = Boolean(hd[2] || hd[3] || hd[4]);
      activeHeredoc = { delimiter, stripTabs: hd[1] === "-", quoted, lines: [] };
    }
  }
  if (activeHeredoc !== null) {
    hasUnterminated = true;
    heredocBodies.push({
      delimiter: activeHeredoc.delimiter,
      quoted: activeHeredoc.quoted,
      body: activeHeredoc.lines.join("\n"),
    });
  }

  const code = codeLines.join("\n");
  let currentTokens = [];
  let currentWord = "";
  let inWord = false;
  let quote = null; // "'" | '"'
  let pipeToNext = false;

  const flushWord = () => {
    if (inWord) {
      currentTokens.push(currentWord);
      currentWord = "";
      inWord = false;
    }
  };

  const flushSegment = (operator) => {
    flushWord();
    if (currentTokens.length > 0) {
      segments.push({ tokens: currentTokens, pipedIn: pipeToNext, operator });
      currentTokens = [];
    }
    pipeToNext = operator === "|";
  };

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        currentWord += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\" && next !== undefined) {
        currentWord += next;
        i++;
      } else if (ch === '"') {
        quote = null;
      } else if (ch === "$" && next === "(") {
        const sub = extractBalancedSubshell(code, i + 2);
        if (sub === null) {
          hasUnterminated = true;
          currentWord += code.slice(i);
          break;
        }
        commandSubstitutions.push(sub.content);
        currentWord += `$(${sub.content})`;
        i = sub.endIndex;
      } else if (ch === "`") {
        const end = code.indexOf("`", i + 1);
        if (end === -1) {
          hasUnterminated = true;
          currentWord += code.slice(i);
          break;
        }
        const inner = code.slice(i + 1, end);
        commandSubstitutions.push(inner);
        currentWord += `\`${inner}\``;
        i = end;
      } else {
        currentWord += ch;
      }
      continue;
    }

    // Outside quotes
    if (ch === "\\" && next !== undefined) {
      if (next !== "\n") {
        currentWord += next;
        inWord = true;
      }
      i++;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }

    if (ch === "#" && !inWord) {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? code.length : nl;
      comments.push(code.slice(i, end));
      i = end - 1;
      continue;
    }

    if (ch === "$" && next === "(") {
      const sub = extractBalancedSubshell(code, i + 2);
      if (sub === null) {
        hasUnterminated = true;
        currentWord += code.slice(i);
        inWord = true;
        break;
      }
      commandSubstitutions.push(sub.content);
      currentWord += `$(${sub.content})`;
      inWord = true;
      i = sub.endIndex;
      continue;
    }

    if (ch === "`") {
      const end = code.indexOf("`", i + 1);
      if (end === -1) {
        hasUnterminated = true;
        currentWord += code.slice(i);
        inWord = true;
        break;
      }
      const inner = code.slice(i + 1, end);
      commandSubstitutions.push(inner);
      currentWord += `\`${inner}\``;
      inWord = true;
      i = end;
      continue;
    }

    if (ch === "\n" || ch === ";") {
      flushSegment(ch);
      continue;
    }

    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      flushSegment(ch + next);
      i++;
      continue;
    }

    if (ch === "|" && next !== "&") {
      flushSegment("|");
      continue;
    }

    if (ch === "&" && next !== ">" && code[i - 1] !== ">") {
      flushSegment("&");
      continue;
    }

    if (/\s/.test(ch)) {
      flushWord();
      continue;
    }

    currentWord += ch;
    inWord = true;
  }

  if (quote !== null) hasUnterminated = true;
  flushSegment("");

  return {
    segments,
    comments,
    heredocBodies,
    commandSubstitutions,
    hasUnterminated,
  };
}

function extractBalancedSubshell(str, startIndex) {
  let depth = 1;
  let quote = null;
  for (let i = startIndex; i < str.length; i++) {
    const ch = str[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return { content: str.slice(startIndex, i), endIndex: i };
      }
    }
  }
  return null;
}

function stripRedirectionTokens(tokens) {
  const clean = [];
  const redirects = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const redirMatch = /^(\d*)(>>?|<<-?|<<<|&>>?|<)(.*)$/.exec(tok);
    if (redirMatch) {
      const op = redirMatch[2];
      const inlineTarget = redirMatch[3];
      if (inlineTarget && !inlineTarget.startsWith("&")) {
        redirects.push({ op, target: inlineTarget });
      } else if (!inlineTarget && tokens[i + 1] !== undefined) {
        redirects.push({ op, target: tokens[i + 1] });
        i++;
      }
      continue;
    }
    clean.push(tok);
  }
  return { clean, redirects };
}

/**
 * Analyzes a single shell segment: extracts env assignments, unwraps common wrappers,
 * normalizes aliases, strips git global flags, and detects dynamic execution.
 */
export function analyzeShellSegment(segment, aliases = {}) {
  const { clean, redirects } = stripRedirectionTokens(segment.tokens);
  const envAssignments = {};
  const wrappers = [];
  let idx = 0;

  // Leading VAR=VAL assignments
  while (idx < clean.length) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(clean[idx]);
    if (!m) break;
    envAssignments[m[1]] = m[2];
    idx++;
  }

  // Unwrap wrapper commands iteratively
  let unwrapped = true;
  while (unwrapped && idx < clean.length) {
    unwrapped = false;
    const rawHead = clean[idx];
    const baseHead = path.posix.basename(rawHead);

    if (SIMPLE_WRAPPERS.has(baseHead)) {
      wrappers.push(baseHead);
      idx++;
      while (idx < clean.length && clean[idx].startsWith("-")) {
        if (clean[idx] === "--") {
          idx++;
          break;
        }
        idx++;
      }
      unwrapped = true;
      continue;
    }

    if (FLAG_ARG_WRAPPERS.has(baseHead)) {
      const valFlags = FLAG_ARG_WRAPPERS.get(baseHead);
      let probe = idx + 1;
      const probeEnv = {};
      while (probe < clean.length) {
        const tok = clean[probe];
        if (tok === "--") {
          probe++;
          break;
        }
        if (valFlags.has(tok)) {
          probe += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          probe++;
          continue;
        }
        if (baseHead === "env") {
          const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tok);
          if (m) {
            probeEnv[m[1]] = m[2];
            probe++;
            continue;
          }
        }
        if (baseHead === "timeout" && /^\d+(\.\d+)?[smhd]?$/.test(tok)) {
          probe++;
          continue;
        }
        break;
      }
      // Only unwrap if an inner command actually follows; bare `env` prints the environment.
      if (probe < clean.length) {
        wrappers.push(baseHead);
        Object.assign(envAssignments, probeEnv);
        idx = probe;
        unwrapped = true;
        continue;
      }
    }

    // Runner prefixes like `uv run`, `mise exec --`, `npx`
    for (const prefix of RUNNER_PREFIXES) {
      if (prefix.every((part, offset) => clean[idx + offset] && path.posix.basename(clean[idx + offset]) === part)) {
        const afterPrefix = idx + prefix.length;
        // Skip runner flags until `--` or non-flag inner command
        let inner = afterPrefix;
        while (inner < clean.length && clean[inner].startsWith("-")) {
          if (clean[inner] === "--") {
            inner++;
            break;
          }
          // Flags like `--with pkg` take one argument
          if (["--with", "-w", "--python", "-p", "--directory", "--package"].includes(clean[inner])) {
            inner += 2;
          } else {
            inner++;
          }
        }
        if (inner < clean.length) {
          wrappers.push(prefix.join(" "));
          idx = inner;
          unwrapped = true;
        }
        break;
      }
    }
  }

  const remaining = clean.slice(idx);
  const rawHead = remaining[0] ?? "";
  const baseHead = rawHead ? path.posix.basename(rawHead) : "";
  const normalizedHead = aliases[baseHead] ?? baseHead;
  const args = remaining.slice(1);

  // Extract git subcommand after stripping global git flags (e.g. `git -C dir push` -> `push`)
  let subcommand = args[0] ?? "";
  let subcommandArgs = args.slice(1);
  if (normalizedHead === "git") {
    let gi = 0;
    while (gi < args.length) {
      const tok = args[gi];
      if (tok === "--") {
        gi++;
        break;
      }
      if (GIT_VALUE_GLOBAL_FLAGS.has(tok)) {
        gi += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        gi++;
        continue;
      }
      break;
    }
    subcommand = args[gi] ?? "";
    subcommandArgs = args.slice(gi + 1);
  }

  // Detect dynamic evaluation / obfuscated command heads
  let isDynamic = false;
  if (!rawHead) {
    isDynamic = false;
  } else if (DYNAMIC_EVAL_HEADS.has(normalizedHead)) {
    isDynamic = true;
  } else if (rawHead.includes("$") || rawHead.includes("`")) {
    isDynamic = true;
  } else if (SHELL_INTERPRETERS.has(normalizedHead) && (args.includes("-c") || args.includes("-lc") || args.includes("-e") || segment.pipedIn)) {
    isDynamic = true;
  } else if (segment.pipedIn && ["python", "python3", "node", "bun", "ruby", "perl", "php"].includes(normalizedHead) && (args.length === 0 || args.includes("-"))) {
    isDynamic = true;
  }

  return {
    rawHead,
    head: normalizedHead,
    subcommand,
    args,
    subcommandArgs,
    wrappers,
    envAssignments,
    redirects,
    pipedIn: segment.pipedIn,
    isDynamic,
    rawTokens: remaining,
  };
}

/**
 * Classifies the OpenCode permission action into a canonical actionType.
 */
export function normalizeActionType(action) {
  if (action === "shell" || action === "bash") return "shell";
  if (action === "webfetch" || action === "websearch") return "network";
  if (["read", "edit", "write", "patch", "external_directory", "glob", "grep"].includes(action)) {
    return "file_op";
  }
  if (typeof action === "string" && action.includes("_") && !["execute", "subagent", "skill", "question"].includes(action)) {
    return "mcp_tool";
  }
  return "other";
}

/**
 * Constructs an immutable, canonical ActionEnvelope covering shell, mcp_tool, file_op, and network.
 */
export function canonicalizeAction({ action, resources = [], metadata = {}, fullCommand = null, mcpInput = null, workdir = "", aliases = {} }) {
  const actionType = normalizeActionType(action);
  const normalizedResources = Array.isArray(resources) ? resources.map(String) : [];

  if (actionType === "shell") {
    const effectiveCommand = typeof fullCommand === "string" && fullCommand.trim().length > 0 ? fullCommand : normalizedResources.join(" ; ");
    const parsed = parseShellCommand(effectiveCommand);
    const analyzedSegments = parsed.segments.map((seg) => analyzeShellSegment(seg, aliases));

    // Also parse command substitutions one level deep so `echo $(git push)` is visible.
    const nestedSegments = [];
    for (const sub of parsed.commandSubstitutions) {
      const subParsed = parseShellCommand(sub);
      for (const seg of subParsed.segments) {
        nestedSegments.push(analyzeShellSegment(seg, aliases));
      }
    }

    const allSegments = [...analyzedSegments, ...nestedSegments];
    const mergedEnv = {};
    for (const seg of allSegments) {
      Object.assign(mergedEnv, seg.envAssignments);
    }
    // An assignment-only segment (`D=/tmp/x; mkdir -p $D`) runs no command: its variables
    // live on in envAssignments, so listing it would only add a subcommand with an empty head.
    // A headless segment that still redirects (`> file`) truncates a file and stays listed.
    const commandSegments = allSegments.filter((s) => s.rawHead || s.redirects.length > 0);

    const canonicalPayload = canonicalJson({
      actionType,
      command: effectiveCommand,
      workdir,
      segments: allSegments.map((s) => ({
        head: s.head,
        subcommand: s.subcommand,
        args: s.args,
        wrappers: s.wrappers,
        envAssignments: s.envAssignments,
        redirects: s.redirects,
        isDynamic: s.isDynamic,
      })),
    });

    return Object.freeze({
      actionType,
      action,
      workdir,
      resources: normalizedResources,
      fullCommand: effectiveCommand,
      parsedSubcommands: commandSegments,
      envAssignments: mergedEnv,
      untrustedShellComments: parsed.comments,
      untrustedHeredocBodies: parsed.heredocBodies,
      hasDynamicEval: parsed.hasUnterminated || allSegments.some((s) => s.isDynamic),
      payloadHash: sha256Hex(`${actionType}\0${canonicalPayload}`),
    });
  }

  if (actionType === "mcp_tool") {
    const underscoreIdx = action.indexOf("_");
    const server = underscoreIdx > 0 ? action.slice(0, underscoreIdx) : action;
    const toolName = action;
    const argsObj = mcpInput && typeof mcpInput === "object" ? mcpInput : metadata && typeof metadata === "object" ? metadata : {};
    const canonicalArgs = canonicalJson(argsObj);
    const canonicalPayload = canonicalJson({ actionType, server, toolName, args: argsObj });
    return Object.freeze({
      actionType,
      action,
      workdir,
      resources: normalizedResources,
      server,
      toolName,
      mcpArgs: argsObj,
      canonicalArgs,
      parsedSubcommands: [],
      envAssignments: {},
      untrustedShellComments: [],
      untrustedHeredocBodies: [],
      hasDynamicEval: false,
      payloadHash: sha256Hex(`${actionType}\0${canonicalPayload}`),
    });
  }

  const canonicalPayload = canonicalJson({
    actionType,
    action,
    workdir,
    resources: normalizedResources,
    metadata,
  });
  return Object.freeze({
    actionType,
    action,
    workdir,
    resources: normalizedResources,
    metadata,
    parsedSubcommands: [],
    envAssignments: {},
    untrustedShellComments: [],
    untrustedHeredocBodies: [],
    hasDynamicEval: false,
    payloadHash: sha256Hex(`${actionType}\0${canonicalPayload}`),
  });
}
