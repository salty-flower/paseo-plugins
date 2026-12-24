# OpenCode permission classifier

This OpenCode 2 server plugin checks tool calls against a deterministic Hard Floor and checks executable targets for changes.
It can score eligible permission requests with an optional System One model.
It attaches a versioned `[permission-route:…]` record to pending permissions for the [Paseo permission router](../../plugins/permission-router/OVERVIEW.md).
Without Paseo, the OpenCode client can still present the resulting permission prompts.

## Install

Add the absolute path to this directory to the OpenCode server's `opencode.json(c)`.
OpenCode loads the directory directly with its [local plugin loader](https://opencode.ai/docs/build/plugins/#load).
On Nix, use the flake's `opencode-permission-classifier` package as the directory.

```json
{
  "plugins": ["/opt/opencode-plugins/permission-classifier"],
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "paseo_*", "resource": "*", "effect": "ask" },
    { "action": "external_directory", "resource": "*", "effect": "ask" },
    { "action": "webfetch", "resource": "*", "effect": "ask" }
  ]
}
```

The example makes common actions eligible for review.
Set OpenCode's native `permissions` for the actions you want to gate.
The classifier preserves native denies and checks the Hard Floor and dirty executable targets even on native allows.
Ordinary native allows that pass these checks can run immediately.
The plugin's local audit log is `$XDG_STATE_HOME/opencode/classifier-audit.jsonl`, with `~/.local/state` as the fallback state directory.

## Policy

The committed `policy.json` is a conservative starter policy and the source of truth for the router's bundled policy.
The version 1 object has `opencodeAllowedBashCommands` and `deniedBashCommands` arrays for consumers compiling native static rules, `autoModeProse` for model guidance, and `hardFloor` for deterministic configuration.
Lists of shell aliases, trusted sandboxed providers, and trusted loopback origins start empty.
Only set `hardFloor.sandboxedPaseoProviderPrefixes` for providers you have verified are sandboxed.
Add trusted services to `hardFloor.trustedLoopbackOrigins` as normalized HTTP or HTTPS origins with hostname `127.0.0.1`, for example `http://127.0.0.1:49179`.
Include a non-default port and omit the default port, path, trailing slash, query, and fragment.
The top-level version 1 field `unsandboxedWorkdirCountsAsLocal` defaults to `false`, so an action classified as local is treated as cross-boundary when OpenCode has no sandbox run ID.
Set it to `true` in `policy.json` to keep the original local classification for those actions.
With that opt-in, a configured L2 model failure can allow an otherwise eligible local action to run directly on the host.
Use the same policy in the Paseo router to opt into the corresponding L3 fallback.
An update to the shared L1 code or default policy requires `pnpm run sync:permission-l1` from the repository root.

## Optional L2 scoring

The public bundle leaves `calibration.json`'s `defaultModel` set to `null`.
Without a model, eligible asks go to L3 with L2 marked disabled.
Hard Floor and dirty targets still take their direct human routes.

To enable L2, configure a supported System One decision provider and credentials in OpenCode.
Select a model by setting `defaultModel` in `calibration.json`, or pass a `model` option on this plugin entry in `opencode.json(c)`.

```json
{
  "plugins": [
    {
      "package": "/opt/opencode-plugins/permission-classifier",
      "options": {
        "model": { "providerID": "opencode-go", "id": "jev-1.16", "version": "jev-1.16" }
      }
    }
  ]
}
```

The scorer looks up thresholds by `providerID/id@version` and boundary class in `calibration.json`.
Verify calibration with your own representative actions before relying on automatic approvals.
The scorer sends the decision questions, action data, recent human messages, and policy prose to the configured provider.
If a configured model times out, fails, or lacks calibration, the split fallback can allow calls that retain the local classification.
Cross-boundary calls continue to review, and the disabled path sends eligible asks to review even for sandbox-local calls.
