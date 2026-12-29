# Trace — desktop

The Open Context Engine agent workspace as an installable app.

This is a shell, not a fourth implementation. The Electron main process starts
the same `TraceSession` and the same server the CLI runs, then puts a window in
front of the same Studio bundle. What the shell adds is the part a browser tab
cannot do: desktop notifications when the agent is blocked on you, an
application menu, `trace://` deep links, and remembered window bounds.

## Why Electron

The index is a native SQLite handle (`better-sqlite3` + `sqlite-vec`) that has
to live in the same process as the server. Electron hosts that directly — the
VS Code extension already runs the same `better-sqlite3` inside Electron. A
Rust shell would need Node shipped alongside it as a sidecar process purely to
hold the database open.

## Run it

Use Node 22 or 24, npm and Git. From the repository root run

```bash
npm ci
npm --prefix desktop ci --ignore-scripts
node desktop/node_modules/electron/install.js
npm run build
npm run desktop
```

Run as a regular user with [Chromium sandboxing](https://www.electronjs.org/docs/latest/tutorial/sandbox) available. Trace refuses a launch with sandboxing disabled. If a Linux AppImage launcher reports that the host lacks user namespaces, use a sandbox-compatible package or browser Studio.

Choose a trusted project to index. A shortcut opens a folder picker. The app
can open without a paid key. The fallback for a fresh profile is keyword
search and Ollama. To run an agent, start Ollama with a tool-capable model
or configure a provider with `oce setup`. If Ollama is running with no models,
choose **Find local models**, select a download and choose **Review download**.
Trace opens a native confirmation with the exact model, approximate size and
Ollama address. Cancel is the default. Approving starts a registry download
through that server. You can cancel a transfer in Local models. Test the
downloaded model and choose **Use model** when ready.

To set task spending limits for one workspace, supply launch options from the
repository root. Replace these example prices with your own rates.

```bash
npm --prefix desktop start -- --workspace /absolute/path/to/project \
  --rates trace=1=3 --daily-usd 2 --reserve-usd 0.25 \
  --reserve-models trace=0.30 --tool-rates run-command=0.10
```

The packaged executable accepts the same options. Prices are estimates.
With a limit or tool prices enabled, give each MCP tool and enabled web
search an explicit price, including zero for free calls. Switching folders
drops launch options. Reopen the new folder with its own prices and checks.

Open **Run task** in a Git project, enter a goal, choose a verification
command and select **Review check**. Confirm the workspace and command in
the native prompt. Only **Start task** starts the task. Checks can execute
project code, including edits by the agent, and failed output can reach the
model. Trust only projects you would run yourself. Worktrees isolate Git
changes and share your operating system permissions. Install the tools the
check requires on PATH.

Use **New session** in the app menu or the plus beside Sessions to name
a parallel session in a Git project. Cancel to leave the conversation where
it is. Outside a Git project, starting over asks before clearing the chat.

The verification choice lasts until you quit or switch workspace. For a custom command
or multiple checks, supply each explicitly at launch.

```bash
npm run desktop -- --workspace ~/code/my-project --check "npm test"
```

## Packaging

Each launch from source and each package build stages the production
dependencies in a fresh temporary directory using the root lockfile. It
fetches the Electron-specific SQLite prebuild there and tests SQLite, FTS5
and sqlite-vec before opening a window. Network access may be needed for
the runtime, native modules and packaging tools. The CLI keeps its Node
binary. The Linux prebuild needs newer system libraries than Ubuntu 20.04.

```bash
npm --prefix desktop run pack
npm --prefix desktop run dist
```

`pack` makes an unpacked app. `dist` targets the current host and writes
to `desktop/release/`. Windows targets NSIS and a portable ZIP, macOS targets
DMG and ZIP, and Linux targets AppImage and deb. Extract the entire Windows
ZIP before opening Trace.exe. Local previews use the root package version.
These commands never publish. A local build does not establish signing,
installer support or automatic updates.

## Where the logic lives

Electron code cannot be unit-tested without launching a browser and a GPU
process, so `main.js` holds only wiring. Everything with a decision in it lives
in `src/trace/desktop/` and runs in the normal test suite:

| Module | Responsibility |
| --- | --- |
| `shell.ts` | window-bounds validation, the menu template, deep links, navigation trust, when to notify |
| `layout-store.ts` | validated profile storage for theme, width, visibility and named layouts |
| `config.ts` | resolving the workspace's embedding config without commander |

Two of those are worth calling out. `reconcileBounds` refuses to restore a
window onto a display that is no longer attached — reopening off-screen is
indistinguishable from the app failing to start. And `attentionFor` notifies on
exactly three things: an approval is waiting, a turn finished while you were
elsewhere, or an error. Notifying on ordinary progress teaches people to ignore
the app.

## The bridge to Studio

`preload.js` re-publishes menu and deep-link actions as DOM `CustomEvent`s.
The main Studio window can read and save a bounded layout through the preload
bridge. The main process checks the requesting frame, validates layout fields
and replaces `studio-layout.json` in the desktop profile. Up to 12 layouts are
shared across projects on this profile. A new loopback port preserves these
settings. Console commands, open files and session contents stay out of this file.

## Native regression test

After setup and build, run `npm --prefix desktop run test:pack`. Add
`-- --dist` to produce distribution files in the same build. The test
launches the unpacked app in a temporary profile and Git project. The
Windows, macOS and Linux CI jobs build both distribution formats with
`-- --dist` and run the unpacked app. Linux uses Xvfb. These checks cover
bundled native modules, JavaScript parsing, gRPC service discovery, isolation,
docking and saved layouts across a restart. Installer and update behavior
require separate tests on disposable systems.
A local scripted model exercises a task retry, worktree edit, approval and
a real project test. It also checks cancellation, session creation and
workspace handoff. The harness simulates responses to the native consent
dialog and uses no provider account.

On Linux, the Electron 42 x64 SQLite binary requires glibc 2.34 or newer
and a libstdc++ with GLIBCXX_3.4.29. The CLI uses a separate Node binary.
To repeat the Linux job on a compatible headless host, run
`xvfb-run -a -s "-screen 0 1600x1000x24" npm --prefix desktop run test:pack -- --dist`.

To test an extracted ZIP, point `TRACE_PACKAGED_BIN` at the absolute path of
the extracted executable, set `NODE_PATH` to the absolute path of
`desktop/node_modules` and run `node scripts/check-electron.cjs` from the root.

## Signed desktop distribution

Use a protected, clean checkout of main and the manual **Sign Trace desktop for review** workflow. This produces review artifacts only. Build dependencies are installed before the signing step. Each native runner uses a separate protected environment. Restrict each environment to trusted builds and reviewers.

- Pin the Ed25519 public key as DER SPKI in base64 in the variable `TRACE_UPDATE_PUBLIC_KEY`. Provide its matching PEM through the protected signing environment as `TRACE_UPDATE_SIGNING_KEY`. For an offline signing machine use `TRACE_UPDATE_SIGN_KEY_FILE` with an absolute path instead.
- In **desktop-windows**, configure the existing certificate and password through electron-builder's `CSC_LINK` and `CSC_KEY_PASSWORD`, plus the exact `TRACE_WINDOWS_PUBLISHER` common name. The release step checks Authenticode on both the EXE and NSIS installer.
- In **desktop-macos**, provide the Developer ID certificate and password through the same CSC settings, and the Apple notarization settings `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. The app must pass codesign, stapler and Gatekeeper checks.
- In **desktop-linux**, the signed manifest covers the AppImage. Distributions installed through a package manager remain on system updates.
- Keep private material outside the project and shell history. See [electron-builder signing](https://www.electron.build/docs/features/code-signing/) and [auto updates](https://www.electron.build/docs/features/auto-update/). Run `npm --prefix desktop run check:updates` before `npm --prefix desktop run dist:signed`. The latter fails on missing signing settings or previously populated output.

The update tests build the release runtime in a temporary directory. An in-memory signing fixture and an inert download exercise the actual update provider, version check and cache. The tests check that an altered manifest fails, an older version stays unavailable and an ordinary quit cannot install a pending update. The packaged desktop test starts with an empty local model inventory. It checks a rejected download and a single approved request against a loopback fixture, preserves the draft when switching models, cancels a quit and verifies a worktree edit and workspace switch. Neither test contacts the release channel.

Release owners should verify installers on clean devices, then attach versioned **Trace-<version>-<os>-<arch>** assets to **desktop-v<version>** in this GitHub repository. Update the matching **trace-<platform>-<arch>.json** pointers in the separate **trace-desktop** release last. Do not rename files. Test that the previous release can download, verify and restart. Unpublished manifests or an incompatible public key stop the update. Retain the trusted key across versions. Changing it requires a separately trusted installer.

Official installers add **Updates** to the native menu. Manual checks and optional automatic downloads use a fixed release channel. The app checks the signed platform, architecture, version and checksum metadata before requesting an asset. Electron's updater checks the artifact hash and applies the platform installer. Automatic checks run after launch and then every six hours when enabled. Installation always requires an explicit restart and waits for idle tasks. Development and ordinary unsigned builds do not poll.
