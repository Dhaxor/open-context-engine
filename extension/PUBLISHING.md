# Publishing the Open Context Engine extension

The extension ships a native SQLite binding (`better-sqlite3`) and a per-OS
SQLite extension (`sqlite-vec`). Both are platform-specific. Getting either
wrong reproduces the class of error a real user hit on first index
(`NODE_MODULE_VERSION 127 ... requires NODE_MODULE_VERSION 137`). This doc
captures the publishing model and the constraints behind it.

## What we ship

| `--target` | OS | CPU | Runner | Status |
|---|---|---|---|---|
| `win32-x64` | Windows | x64 | `windows-latest` | ✅ Supported |
| `linux-x64` | Linux glibc ≥ 2.34 | x64 | `ubuntu-22.04` | ✅ Supported |
| `darwin-x64` | macOS 11+ | Intel | `macos-15-intel` | ✅ Supported (macos-13 was retired; `macos-26-intel` is the next Intel label) |
| `darwin-arm64` | macOS 11+ | Apple Silicon | `macos-latest` | ✅ Supported |
| `win32-arm64` | Windows 11 ARM | arm64 | — | ❌ See "Unsupported platforms" |
| `linux-arm64` | Linux glibc ≥ 2.34 | arm64 | `ubuntu-22.04-arm` | ✅ Supported |
| `alpine-*` | musl libc | — | — | ❌ See "Unsupported platforms" |

VS Code Marketplace serves the matching `.vsix` to each client automatically
based on `--target`. Clients on unsupported platforms see "No compatible
version" — *that is the intended fail mode* until we ship binaries for them.

## Why these constraints

- **One binary per platform serves every VS Code (0.4).** `better-sqlite3` 13
  is a Node-API addon, and its npm package carries a prebuilt binary for every
  platform. Node-API is ABI-stable, so the same binary loads in every Electron
  VS Code runs extensions in (37 in 1.103 through 43 in 1.139) and in plain
  Node on remote hosts (SSH, WSL, Codespaces), which run the extension host
  on VS Code Server's bundled Node. `engines.vscode` stays `^1.103.0`, and a
  new Electron in VS Code needs no rebuild and no republish.
  Before 0.4, each VSIX carried one binary per Electron ABI
  (`dist-native/abi-<N>/`) and copied the matching one into place at
  activation. Each Electron bump opened a `release-blocker` drift issue, and
  VS Code 1.139 (Electron 43, ABI 148) broke every build that lacked a
  rebuild for it.
- **The Linux glibc floor is 2.34** (Ubuntu 22.04 / RHEL 9 / Debian 12). It
  is set by the `better-sqlite3` prebuild (`GLIBC_2.34`, `GLIBCXX_3.4.29`);
  `sqlite-vec` needs only glibc 2.14. On an older host the binding fails to
  load, and activation reports "system glibc too old" instead of breaking
  mid-index.
- **The npm CLI stays on `better-sqlite3` 12.** The CLI's users include
  glibc < 2.34 hosts (Ubuntu 20.04 among them), where 12's prebuilds still
  load. The core code runs on both drivers, and CI proves it: the "Core suite
  on the extension's SQLite driver" job runs the whole core test suite
  against the extension's version.
- **Each `.vsix` is verified on a runner of its own platform.** Nothing is
  compiled, but the native smoke test runs the packaged binaries for real,
  which needs matching hardware.

## Unsupported platforms (and what users should do)

Each of these has a documented failure path in the extension's runtime
guard, so affected users get a specific error message instead of a silent
"indexing didn't happen."

| Platform | Reason | Workaround |
|---|---|---|
| `win32-arm64` | No `sqlite-vec-windows-arm64` package exists — the VSIX would ship without vector search | Run the x64 build of VS Code, which Windows 11 on ARM runs under emulation (with a perf hit), and install the extension there — native arm64 VS Code can't load the x64 binary. Or use VS Code's WSL backend with `linux-arm64`/`linux-x64`. |
| Alpine / musl | `sqlite-vec` publishes glibc builds only | Use a glibc-based devcontainer image (debian, ubuntu, fedora). |
| glibc < 2.34 | Below the `better-sqlite3` prebuild's floor | Upgrade the distribution, or use the CLI/MCP server (`npm install -g @dhaxor/open-context` — the unscoped `open-context-engine` on npm is an unrelated package), which supports older glibc. |

## Local: build one VSIX for your own platform

```bash
cd extension
npm ci --ignore-scripts
npm run package -- linux-x64          # → ../artifacts/open-context-engine-linux-x64-<version>.vsix
node ./scripts/verify-vsix.mjs ../artifacts/open-context-engine-linux-x64-*.vsix linux-x64
code --install-extension ../artifacts/open-context-engine-linux-x64-*.vsix
```

`npm run package -- <target>` runs `scripts/package-vsix.mjs`, the command
CI runs on every leg. It keeps only that target's `better-sqlite3` prebuild.
`verify-vsix.mjs` checks the packaged binaries' architecture and that the
files the README links to exist in the repository and, on a host of the same
platform, runs a real store through the unpacked VSIX
(`scripts/smoke-native.cjs`: WAL, sqlite-vec KNN, FTS5). To try the binding
under a specific Electron:

```bash
ELECTRON_RUN_AS_NODE=1 npx electron@43.6.0 scripts/smoke-native.cjs .
```

The VSIX contains the extension host and three webviews in `dist`. The
OpenAI client is part of the host bundle. Only its license ships separately.
The verifier rejects extra build outputs and runtime modules resolved from
outside the extracted extension.

To exercise the packaged files without installing in your working profile,
unzip one trusted, locally generated VSIX into an empty directory outside
the checkout. From `extension/`, run the tests with an installed VS Code.

```sh
OCE_TEST_EXTENSION_DIR=/absolute/path/to/unpacked/extension \
  OCE_TEST_VSCODE=/absolute/path/to/code npm run test:e2e
```

Use the editor's executable, including the full path to `Code.exe` on
Windows. The test uses an isolated workspace, a temporary profile, a local
model fixture and the tests from the checkout. On headless Linux run the
command under Xvfb. Stable VS Code uses the packaged files in CI.

One rewind case uses VS Code's own file deletion. Choose a temporary
directory on a volume that supports the editor's Trash. On Linux a
temporary directory on the home filesystem is usually suitable. A second
run with `OCE_E2E_EXPECT_TRASH_REFUSAL=1` on a mount known to refuse Trash
must keep the original bytes, report zero restored files and warn about
the skipped path. Keep the variable unset for the normal run.

F5 (the dev host) needs no native step: `better-sqlite3` loads its prebuild
straight from `node_modules`.

**Why `--ignore-scripts`.** Lockfiles don't record better-sqlite3's
`"gypfile": false`, so a plain `npm ci` runs `node-gyp rebuild` for it.
`binding.gyp` makes that a no-op when a prebuild exists, but node-gyp still
has to find a compiler first. On Windows that means Visual Studio's C++
workload, and node-gyp 11 (Node 22's npm) doesn't recognise Visual Studio 18,
which is what `windows-latest` now ships. Skipping install scripts loses
nothing: the prebuild ships in the package, and esbuild's binary comes from
its platform package. CI installs the extension the same way.

## CI: build all five supported platforms

`.github/workflows/release-vsix.yml` defines a 5-leg matrix. Trigger paths:

- **Tag push** (`git tag v0.1.1 && git push origin v0.1.1`) → builds all 5
  platforms and publishes each to the Marketplace (see "Marketplace: trusted
  publishing") and to Open VSX.
- **`workflow_dispatch`** with `publish: false` → builds all 5 without
  publishing. Useful for verifying a release before tagging.
- **PR touching `extension/**`** → builds and verifies all 5 as a smoke test.

Every leg packages its VSIX with `scripts/package-vsix.mjs`, verifies it, and
runs the native smoke under Node and under Electron 37.2.3 (VS Code 1.103)
and 43.6.0 (VS Code 1.139); linux-arm64 skips the Electron run. The same
`v*.*.*` tag also publishes the npm package (`npm-publish.yml`), which then
updates the listing in the official MCP registry (`mcp-registry.yml`, no
secret needed). `server.json` must carry the release's version; the npm
workflow stops before publishing if it doesn't.

The publish job runs on a single Ubuntu runner and loops `vsce publish
--packagePath` explicitly. We do not glob (PowerShell doesn't and the workflow
needs to be portable if we ever move it).

## Marketplace: trusted publishing

The `publish` job has no Marketplace token. `vsce publish --oidc` trades
GitHub's OIDC token for a Marketplace one that lasts 15 minutes
([trusted publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)).
Two settings make that work, both in place since 24 December 2026:

1. **The policy** at
   <https://marketplace.visualstudio.com/manage/publishers/open-context>, tab
   *Trusted Publishing*: owner `Dhaxor`, repository `open-context-engine`,
   workflow `release-vsix.yml`, environment `marketplace`. Renaming the
   workflow file or the environment breaks publishing until the policy is
   recreated with the new name.
2. **The GitHub environment** `marketplace` (Settings → Environments), limited
   to tags matching `v*.*.*`, so a branch can never publish.

If a release stops partway through the platforms, use *Re-run failed jobs*:
versions already uploaded are skipped.

This replaced a personal access token (`VSCE_PAT`), which expired in December
2026 and blocked releases until then.

## Open VSX

`publish-openvsx` publishes with the `OPEN_VSX_TOKEN` secret (an Open VSX
access token from <https://open-vsx.org/user-settings/tokens>), then asks the
public API until the release is listed and fails if it isn't after ten
minutes. An accepted upload can still be held — 0.7.0 was — so a failure
there means: sign in to Open VSX and check the extension's status under
Settings → Extensions.
