# Permission router

Permission Router handles tool approval requests from OpenCode, Claude Code, and Antigravity agents in Paseo.
It shows pending reviews in the workspace list and agent footer, and keeps human-saved approvals scoped to the workspace, sandbox mode, and exact action.
It also removes unattended permission modes and automatic acceptance when a new Paseo agent is created.

## How permissions are routed

1. **L1 — Deterministic gate.** The OpenCode classifier checks requests before they reach Paseo.
   The router runs the same Hard Floor and dirty-file checks on supported Claude Code and Antigravity tool prompts.
   Sensitive actions such as credential access, pushes, and external writes go straight to human review.
2. **L2 — Optional scorer.** OpenCode can use a configured decision model to score eligible requests.
   The supplied OpenCode configuration leaves scoring off.
   In Claude Code Auto Mode and Antigravity Auto, the provider evaluates tool calls first and only prompts that reach Paseo enter L3.
3. **L3 — Workspace approver.** A read-only Claude Code session reviews remaining requests using the worker's action, relevant task instructions, and recent tool calls.
   The reviewer can approve once, deny with a reason, or send the request to the human.
4. **L4 — Human approval.** Review the original permission prompt in Paseo.
   Interactive prompts can wait indefinitely, while unattended prompts time out and are denied after 120 seconds.

The router checks matching approval memory before sending an eligible request to L3.
Only a human's **Allow always** decision on an eligible top-level request is saved.

## Setup

Use Paseo 0.22.4 or later with plugins enabled on the daemon.
For OpenCode, configure the [companion classifier in the OpenCode 2 server](../../opencode-plugins/permission-classifier/README.md) that Paseo launches or connects to.
Keep the router and classifier versions together so they use the same permission metadata.
Set an attended mode as the provider default, and use attended modes on existing agents.
The creation hook drops unattended mode selections so the provider default applies.

Open **Settings → Plugins → Permission router** (or run **Permission router settings** in Command Center) to change the global default L3 model or configure L3 enablement and model overrides per workspace.
You can also open **Approval memory** from the workspace Command Center to see the effective L3 state and model or clear saved approvals for that workspace.
The model picker reads available models from Paseo for the native `claude` provider and any sandboxed Claude provider IDs explicitly allowlisted in `RUNTIME_POLICY.trustedClaudeApproverProviders` (never `*-unsandboxed`) that support Claude Code `plan` mode and system-prompt append.
The initial default is `claude/claude-sonnet-5-5`.
Claude Code and provider credentials are needed for automated L3 review.

Turn L3 off in a workspace to send its pending and future L3 requests to the human.
Existing approval memory still applies, and Hard Floor and dirty targets keep their existing routes.
Turning L3 off or changing the effective model retires the current approver.
With a model change, any ongoing L3 reviews go to the human and the next eligible request starts a new reviewer.

The daemon saves approvals in `$XDG_STATE_HOME/paseo-permission-router/memory.json` and settings beside it in `settings.json`.
Without `XDG_STATE_HOME`, the directory is `~/.local/state/paseo-permission-router`.
Keep this state directory outside Paseo's home and any agent write grants, and keep daemon client credentials out of agent reach.
A process with the daemon user's unrestricted filesystem access can modify the state directly.
The workspace panel provides the settings controls and lets you clear a workspace's approval memory.

## Integrations and limits

The optional `ai-sandbox` integration uses `AI_SANDBOX_RUN_ID` supplied to OpenCode to distinguish sandboxed runs from host runs.
For executable paths outside the checkout, the daemon can use `ai-sandbox review` to check whether they were modified in the sandbox overlay.
When an overlay is needed and cannot be verified, the request goes to the human.
The `*-unsandboxed` provider naming convention identifies host variants for the permission rules.
Only provider prefixes explicitly trusted by the runtime policy are treated as sandboxed for control-plane checks.

The reviewer sends a bounded bundle to the Claude provider, including commands or tool arguments and relevant human or delegated instructions.
It can also read project files during review.
OpenCode sends the action and recent user messages to its decision provider only when L2 is enabled.
The router handles Claude Code tool prompts while leaving plan and question prompts (`ExitPlanMode`, `EnterPlanMode`, `AskUserQuestion`) with the human.
It handles Antigravity prompts with identifiable single-use yes and no actions.
An ancestor agent can answer some subagent permission prompts directly through Paseo, and the router excludes those responses from saved memory.
Interactive human approval remains available when L2 is off and L3 has no usable reviewer.
With L2 configured, an L3 failure can still release deterministically local requests inside an identified sandbox run.
The top-level version 1 field `unsandboxedWorkdirCountsAsLocal` defaults to `false`.
Set it to `true` in `RUNTIME_POLICY` and the OpenCode classifier's `policy.json` to let eligible local requests from agents without a sandbox run ID use the same failure fallback.
This can release a local action on the host after an L3 failure.
Requests marked L2 disabled still go to the human on L3 failure.

### Nix policy override

Install the flake's `permission-router` package as a directory source, or copy it into your own derivation and replace only `server/compiled-policy.ts`.
That file must export `RUNTIME_POLICY` as a TypeScript constant containing the same JSON object shape as the [classifier policy](../../opencode-plugins/permission-classifier/policy.json).
For OpenCode, write the same object to `policy.json` in its plugin directory and configure its native static permissions independently.
The bundled `server/sonnet-prompt.ts` is the source of truth for the L3 system prompt.
