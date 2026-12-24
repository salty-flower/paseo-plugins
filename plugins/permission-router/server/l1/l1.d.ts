// Types for the OpenCode classifier's deterministic L1 modules, which the router reuses for
// providers that have no classifier of their own (Antigravity). The `.js` files beside this one
// are symlinks into home/agents/opencode-classifier/src; plugin.nix replaces them with copies.

export interface ParsedSegment {
  head: string;
  subcommand: string;
  args: string[];
  wrappers: string[];
  isDynamic: boolean;
}

export interface ActionEnvelope {
  readonly actionType: "shell" | "mcp_tool" | "file_op" | "network" | "other";
  readonly action: string;
  readonly workdir: string;
  readonly resources: string[];
  readonly fullCommand?: string;
  readonly toolName?: string;
  readonly canonicalArgs?: string;
  readonly parsedSubcommands: ParsedSegment[];
  readonly envAssignments: Record<string, string>;
  readonly payloadHash: string;
}

export interface HardFloorResult {
  matched: boolean;
  category: string | null;
  reason: string | null;
}

export interface DirtyReport {
  dirty: boolean;
  dirtyPaths: Array<{ path: string; reason: string }>;
  nonDirectExecutable: boolean;
  nonDirectPaths: string[];
  fileHashes: Record<string, string>;
}
