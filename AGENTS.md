# AI Agent Instructions

Paseo plugins, one per directory under `plugins/`, each installable on its own with
`paseo plugin add git:salty-flower/paseo-plugins:plugins/<name>`.
Read the [plugin reference](https://paseo.sh/docs/plugins/reference.md) before changing a plugin's contract.

## Layout

| Path | Contains |
| --- | --- |
| `plugins/<name>/` | `paseo-plugin.json`, `OVERVIEW.md`, `index.client.*` / `index.server.ts`, and `client/`, `server/`, `shared/`; nothing else that is code |
| `plugins/pad/` | the pad's own files are `index.*`, `*/pad-*` and `shared/pad.ts`; every other file under `client/`, `server/`, `shared/` and `assets/` is genui's, listed in `vendor.json` |
| `plugins/permission-router/server/l1/` | TypeScript declarations and copies of the classifier's three L1 modules |
| `opencode-plugins/permission-classifier/` | Installable OpenCode server plugin and source of truth for L1 and the default runtime policy |
| `daemon-patches/<name>/` | `patch.cjs` and its regression `patch.test.mjs`; see [daemon-patches/README.md](daemon-patches/README.md) |
| `scripts/` | Typechecks, regression tests, and scripts for syncing plugin files |

## Rules

- Use pnpm; `pnpm-lock.yaml` is the only lockfile, and `nix flake check` installs from it.
- A plugin needs no build step: every file the daemon loads is committed.
  Paseo supplies the SDK, React, React Native, TanStack Query and Zod at runtime; anything else would need a lockfile and a manifest `build`.
- Never edit genui's files in `plugins/pad/`, because the next re-vendor would drop the edit and `nix flake check` compares them byte for byte with upstream.
  Change the pad in its own files; bump genui with `node scripts/vendor-genui.mjs <commit>`.
- Keep `requirements.paseo` in each manifest true: raise it when code adopts a newer API.
- `OVERVIEW.md` follows Paseo's [listing contract](https://paseo.sh/docs/plugins/publishing.md#your-listing-page):
  what the plugin does, setup, limits; no install commands, no badges.
  Install instructions live in `README.md`.
- Client code uses React Native primitives and `theme.colors` only, so it works on desktop, web and mobile.
- A daemon patch exists only because Paseo lacks the capability; each one names the plugin that needs it and goes once Paseo ships an equivalent.
- Edit the classifier's L1 files and default policy at their source, then run `pnpm run sync:permission-l1` to update the router's committed copies.

## Bumping Paseo

`@getpaseo/plugin` in `package.json` and `paseo.version` in `flake.nix` move together; evaluation fails while they differ.

1. Set both, and the AppImage `url` and `hash` in `flake.nix`.
2. `pnpm install --lockfile-only --ignore-scripts`.
   pnpm resolves no version published less than a day ago (`minimumReleaseAge`), so a release from today waits until tomorrow.
3. `nix flake check`; take the new `pnpmDeps` hash in `flake.nix` from the hash mismatch.
4. A daemon patch whose anchor moved fails here: read the new upstream code before changing the anchor.

## Verify

```sh
pnpm run typecheck
pnpm run check
nix flake check
```

`prek run --all-files` runs the same hooks as a commit.
Commit messages: `<plugin or area>: <what changed>`, for example `pad: show section age in the pill`.
