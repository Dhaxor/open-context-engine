# Change Log

## 0.14.0 — Trace Studio 6.0 in VS Code

- Trace Studio 6.0 adds a five-mode workspace, task evidence, revision-aware source navigation, project memories and an interactive timeline in the editor tab.
- Trusted Git workspaces can approve a check for the current window, verify a task in an isolated checkout and inspect the result before landing. Save modified editor buffers first.
- A saved zero-cost inference policy applies to the extension's model and embedding configuration.
- The extension bundles the OpenAI client and excludes stale webview builds and source maps from its install package.

## 0.13.0 — Trace workspace edits and shell controls

- Trace disables shell commands and explains why when a required sandbox is unavailable on the extension host.
- Agent edits use the same workspace path checks as the CLI. Trace records the text applied by VS Code, including edits made during save, and preserves unsaved work in dirty documents.
- For the multi-project inbox, Autopilot and Intelligence 3.0, install the matching npm package and run `oce trace` in a trusted repository. The extension keeps its compact Trace view.

## 0.12.0 — Trace agent cancellation

- **Stop a turn while the model is responding.** The shared agent checks for cancellation when the response arrives, before acting on proposed tools.
- The extension keeps its compact Trace view. For the Universal Agent Hub, parallel task queue and project intelligence, launch browser Studio with `oce trace` from the matching npm package.

## 0.11.0 — follow context changes in Trace

- **Compare context across turns.** In the Trace editor tab, expand the turn summary to see how token usage changed and which sources entered or left the context window.
- **Review changes side by side.** Switch between inline and split diffs in the session review.

## 0.10.0 — verify changes before merging

- **Keep searching during a rebuild.** When another process is replacing the index, the extension can use a separate keyword index while it waits. This also handles Windows, where the database can change in place while the extension has it open.

## 0.9.1 — the first run works

- **Security: an address from a folder no longer gets your key.**
  `openContext.llm.baseUrl` and API keys in settings are read from your user
  settings only. If a folder names a different address, the agent stops and says
  so. A folder's settings can make approval mode and the shell settings
  stricter, not looser. The same goes for edits, web search, memory, the audit
  log and the agent's limits.
- **Security: each provider has its own API key.** There was one key for all of
  them, and after switching provider the old provider's key went to the new one.
  The key you have stays with the provider selected in your user settings, or
  with the one its form names. If that provider needs no key, such as Ollama on
  this machine, and the form says nothing, no provider gets it. Add a key for any
  other provider you use.
- **Security: the agent asks before another provider uses the address in
  `openContext.llm.baseUrl`.** Switching from `custom` to `openai` used to send
  the OpenAI key to the custom server. If you use a proxy, you are asked once
  for each provider. **Open Context: Choose Model Address** changes the answer.
  Ollama is no exception, unless the address is Ollama's own. There the question
  is only whether an API key from an earlier version goes along, if you have one.
- **`custom` without an address stops and says so.** It used to send its key,
  your messages and code to OpenAI.
- **An approval mode picked in the composer is for the open folder only.** It was
  saved for every folder, so Full auto in a throwaway checkout carried over to
  the next project. `openContext.agent.approvalMode` sets it everywhere.
- **Security: on Windows, a program in the folder is not run** in place of the
  installed one, such as a `git.exe`.
- **`local` embeddings without their package no longer leave an empty index.**
  Search works by keyword until the provider you choose has what it needs, and
  the notice says what that is. A folder indexed with embeddings can be searched
  without that key: the index is kept, with a keyword index beside it, and the
  notice names the settings that open it again.
- **Choosing Ollama before it runs no longer empties the index.** Search stays on
  keywords and a notice says what to do; run **Open Context: Index Workspace**
  once Ollama is ready. When Ollama stops later, a search answers from keywords
  at once instead of after several seconds. Ollama models that the extension
  does not list now work.
- **A folder that was never indexed says so** instead of "No results found.".
  Where only keyword search is available, the first search builds the index,
  also with `openContext.indexOnStartup` off. With that off, a keyword index is
  kept until you save an embedding key, which builds the semantic index at once,
  or run **Open Context: Index Workspace**. It used to be cleared as soon as a
  key or Ollama turned up.
- **An index that `oce index` rebuilds in a terminal is picked up** when it is
  finished. The extension went on with the old one until you reloaded the
  window. An index for other embedding settings is left as it is, also after a
  reload. Search then uses keywords until you run **Open Context: Index
  Workspace** or choose another embedding provider or model, or until
  `oce index` builds an index for yours again. While `oce index` is still at
  work, its index is not replaced: a message asks you to run **Open Context:
  Index Workspace** when it has finished. To search the new index, choose the
  provider and the model it was built with, in any order. This works in a folder
  that you have opened with this version before. The first time, an index that
  `oce index` made for other settings is still replaced if your embedding
  provider works.
- **Code between functions can be found**, such as constants and class fields. An
  index that 0.9.0 made with embeddings gets it when you run **Open Context:
  Index Workspace**, which embeds every file again.
- **The model list offers only current models.** New defaults: Claude Opus 5.6
  for Anthropic and Gemini Helium for Google. A model you set yourself is kept.
  Until you set `openContext.agent.maxTokens`, models that think before
  answering get 16000 output tokens instead of 4096.
- **Callers and callees come with search results.** The links between files
  matched no file, so nothing was added. They work for relative imports in
  TypeScript and JavaScript and for the project's own modules in Python.
- A `custom` server on this machine, such as LM Studio, needs no API key.
- Messages about Ollama say what to run. Model routing uses your
  `openContext.llm.baseUrl`.
- The address of an Anthropic proxy can end in `/v1`.
- The screenshots on the Marketplace and Open VSX pages load again.

## 0.9.0 — the agent meets you where you work

- **Fix with agent.** Errors and warnings get a **Fix with Open Context
  agent** quick fix: an agent turn with the problem and the code around it,
  labelled `Fix: …` in the transcript. A failed terminal command (with shell
  integration) can be handed over with **Fix Last Failed Command with Agent**,
  and selected terminal output with **Ask Agent to Fix This** — both in the
  terminal's context menu. Turn the quick fix off with
  `openContext.agent.quickFix.enabled`.
- **Background sessions tell you.** When a session you are not looking at
  finishes a turn, fails, or waits for an approval, you get a notification —
  with **Review** for a parallel session — and a count on the Open Context
  icon until you look. Nothing for the session on screen.
  (`openContext.agent.notifications.enabled`.) Session tabs now show their
  spinner while a turn runs, and a parallel session's changed-file count
  updates after each turn.
- **Your MCP servers, in the agent.** Add servers to
  `openContext.agent.mcpServers` (user settings) or `~/.open-context/config.json`
  and the agent gets their tools. Read-only tools run freely; any other tool
  asks first in every mode until you answer *always* or list it in
  `autoApprove`. A workspace cannot add servers, and none start in Restricted
  Mode. The context sheet shows which servers connected.
- **Set Up MCP for Another Tool…** adds this project's Open Context server to
  Claude Code, Cursor, VS Code (Copilot), Windsurf, or Claude Desktop.
- **Memories panel.** The bookmark button (or **Show Memories**) lists what
  the agent remembers about the workspace — correct a note, forget it, or add
  your own. **Remember this** on an answer or an editor selection drafts one;
  `/remember <note>` saves one from the composer. Recalled memories now show
  in the context window, and evicting one keeps it out of the next request.
  Parallel sessions share the workspace's memories instead of each keeping
  its own in a worktree that disappears when it lands.
- **Rewind after a reload.** Checkpoints and the changes tray come back with
  a resumed conversation — after a window reload, and after a settings change
  rebuilds the session (which used to drop them). **Rewind here** is offered
  on every earlier turn, not only on turns that edited files.

## 0.8.0 — the agent checks its own work

- **Fixed: agent edits are saved to disk.** Since the first release the edit
  path checked whether the document was dirty *after* applying the edit — it
  always is — so it never saved: new files reached disk empty and edits to
  open files stayed in unsaved buffers, invisible to tests, builds and git.
  Edits are saved now, except into a buffer you already had unsaved changes
  in. A save that fails is reported to the agent.
- **Fixed: edits show in the sidebar and rewind restores them.** Edits never
  reached the session's transcript or checkpoints, so the changes tray stayed
  empty and Rewind had no files to restore.
- **The agent can run your tests.** The shell is on by default and runs under
  the OS sandbox (`openContext.agent.shell.sandbox`): Seatbelt on macOS,
  bubblewrap on Linux. Commands ask first in Ask first and Auto-edit; in Full
  auto they run unasked only inside Seatbelt, which also limits writes — the
  approval card says whether a command is sandboxed.
- **Review changes.** A turn's changes tray, a parallel session's review
  sheet, and `/review-changes` (or `/review` in the main checkout) have the
  agent review the diff against the surrounding code — a normal turn you can
  follow up on ("fix the first one").
- **Repo map.** The agent maps the codebase's structure before answering
  broad questions instead of spending a dozen searches.
- **Memory in the context window.** Remembered notes show in the context
  meter and sheet.
- Fixed: a session could subscribe twice while the agent was starting, leaking
  one session's events into another after a switch; `/reset` in a parallel
  session replayed the old conversation; changing
  `openContext.agent.approvalMode` in settings did not reach open sessions.
- An end-to-end suite runs the extension in a real VS Code (1.103 and stable)
  against a scripted model on every change.

## 0.7.0

- **A rebuilt, agentic sidebar.** The chat panel is now the Agent view, running
  the same Trace session as `oce trace` (Studio and the TUI fold the same
  events with the same reducer):
  - **Live plan** — the model's own checklist, updated as it works.
  - **Activity you can read** — searches, file reads, and commands fold into
    one line per run ("3 searches · 4 files"), each saying what it touched;
    expand a search to see every chunk's score and why it was retrieved.
  - **Sub-agents** — a delegated investigation shows its own steps nested
    under it while it runs.
  - **Approvals** — an approval mode picker in the composer (Ask first /
    Auto-edit / Full auto, setting `openContext.agent.approvalMode`). Ask-first
    edits and commands show the diff, a blast-radius risk, and how many indexed
    callers the change reaches; answer with y / a / n.
  - **Changes tray** — every turn that edits files ends with the files it
    changed, a multi-file diff review, and undo / reapply.
  - **Checkpoints** — rewind the conversation and the files to any earlier turn.
  - **Context window** — a meter of what the model sees, with pin / evict per
    retrieved chunk.
  - **Parallel sessions** — in a git repository, start another session in its
    own worktree and branch; review its diff and land it when done.
- **Open Agent in Editor** opens Trace Studio in an editor tab — timeline,
  transcript, and evidence rail — on the same sessions as the sidebar.
- Conversations persist per workspace and reopen with their transcript; chats
  from the previous sidebar are imported into the history once.
- `openContext.agent.maxSteps` now defaults to 25 (was 10): multi-step agent
  work was hitting the cap.

## 0.6.0

- **The Indexing panel shows what grade of symbol lookup the workspace can
  serve** — an installed language server (with its name) when one covers the
  dominant source language, otherwise the AST index. Informational: the MCP
  symbol tools pick the best available automatically.
- **Class declarations are indexed.** A chunker fix means Python/TS/JS class
  definitions now exist as searchable chunks with their own symbol names —
  find-symbol-definition works for classes, and definition-shaped ranking can
  lift the declaring file above importers (external Flask recall@10
  0.926 → 0.963).
## 0.5.0

- **Local embeddings work out of the box.** The default local embedding
  model is the ungated all-MiniLM-L6-v2; the previous default is gated
  on Hugging Face and 401s on first download. The settings enum marks
  which models are gated.

## 0.4.7

- Version sync; no extension changes.

## 0.4.6

- Version sync; no extension changes.

## 0.4.5

- Version sync with the 0.4.5 release train. No extension changes; releases are versioned in lockstep so tag-driven publishing stays consistent.

## 0.4.1

- **The Indexing section of Settings is real.** What was a "coming soon" placeholder now shows live index status — workspace root, indexed files and chunks, search mode (with the reason when it degrades to keyword-only), and the active embedding provider/model — and edits the settings that govern indexing: index-on-startup, re-index on file changes, the shared embedding cache, and chunk size/overlap. A Rebuild index button runs the same command as the command palette. Every value the webview can write is validated host-side (unknown keys and corrupting values are refused), and all dynamic content renders through text nodes, consistent with the Studio invariant.
- **Toolchain and dependency majors:** TypeScript 7, markdown-it 15 (ships its own types; `@types/markdown-it` removed), ignore 7, `@types/node` 26, `@vscode/vsce` 4 — all verified against the full build, test, and VSIX packaging pipeline.
- Stale "Unreleased" entries that shipped with 0.4.0 (session memory, model routing, streaming render, auto-scroll, edit review/undo, resilient chat) are folded into the 0.4.0 section where they belonged.

## 0.4.0

- **Works on VS Code 1.139, and on every Electron after it.** VS Code 1.139 moved to Electron 43, and the per-ABI SQLite bindings this extension shipped (up to Electron 42) did not match it. The extension now uses better-sqlite3 13, a Node-API addon: one binary per platform loads in every Electron VS Code runs extensions in, and in plain Node on remote hosts (SSH, WSL, Codespaces). A new Electron in VS Code no longer needs a new extension build.
- **Works with no embedding key.** A fresh install indexes with keyword search and says so once, instead of failing with a misleading native-binding error. Saving a Voyage or OpenAI key — from the command, the settings panel, or the chat — rebuilds the index with semantic search, and the chat keeps its conversation. An index built with a key that is later removed is kept, not wiped, and the extension asks for the key.
- **Picking a provider picks its model.** Switching `openContext.embedding.provider` or `openContext.llm.provider` in settings now uses that provider's default model, instead of carrying over `voyage-code-3` or `gpt-5.4`.
- **Six more languages get AST-aware chunking in the extension.** The C, C++, Ruby, PHP, Kotlin, and Swift grammars now ship in the VSIX. The engine supported them, but the extension left their grammars out and fell back to line-based chunking.
- **Linux needs glibc 2.34+** (Ubuntu 22.04 / RHEL 9 / Debian 12 or newer), the floor of the new binding's prebuild. On an older host, activation says so instead of failing mid-index.
- **A smaller VSIX:** one native SQLite binding per platform instead of five.

- **Security hardening.** Every agent-reachable filesystem/exec surface is now workspace-contained (`read-file`, edit tools, shell `cwd` — `../../etc/passwd` and absolute-path escapes are refused); shell commands run with a **scrubbed environment** (API keys/tokens/secrets never reach child processes); the credential blocklist now covers `.env*`, `.npmrc`, `.netrc`, `.git-credentials`, `secrets.*`, tfstate, and everything under `.aws/`/`.ssh/`/`.kube/`/`.gnupg/`, and `read-file` refuses credential-like files outright.
- **Google + Ollama agent LLMs.** Selecting Google no longer throws at runtime — a native Gemini streaming caller (tools, usage) ships; new `ollama` provider runs the agent fully offline against a local model. History budgets now derive from each model's real context window.
- **Local reranker.** `reranker: { provider: "local" }` runs a cross-encoder in-process via the optional `@huggingface/transformers` dep — the full retrieval pipeline (embed + BM25 + rerank) now works with zero cloud keys.
- **Robustness.** Embedding/rerank HTTP calls carry hard timeouts and honor `Retry-After`; SQLite gets `busy_timeout` so the CLI and extension can share a store without SQLITE_BUSY crashes; oversized files are rejected by `stat` before being read into memory; the `search.minScore` setting is now actually enforced (as a bounded relevance floor).
- **Real streaming retrieval.** `StreamingRetriever.retrieveWithStages` now yields stages as they happen — BM25 results arrive before the query embedding round-trip even starts.
- **CLI: config file + new commands.** `~/.open-context/config.json` and `<ws>/.open-context/config.json` (flags/env still win; API keys in files are rejected); `oce status`, `oce clean --yes`, `oce search --json`; `--store-path/--chunk-size/--chunk-overlap/--max-file-size` are now real flags on every store command. Fixed: `oce agent -p anthropic` no longer crashes (LLM vs embedding provider fully separated; new `--embedding-provider/--embedding-model`).
- **Structured logging.** `OCE_LOG=debug|info|error|silent` (+ `OCE_LOG_FORMAT=json`) replaces silent `catch {}` swallows in graph extraction, git state, grammar loading, and reranker fallback. Local stderr only — still zero telemetry.
- **CI/release.** Tests now run on Linux/macOS/Windows on Node 22, plus Node 24 on Linux; Dependabot + CodeQL enabled; npm publishing automated on version tags.

- **Reworked `oce` CLI into an interactive coding agent.** Bare `oce` now launches a full REPL: streamed styled output, live tool-call lines with timing, inline diff/command previews with `y`/`a`/`n` approvals, and slash commands (`/help` `/compact` `/plan` `/diff` `/usage` `/mode` `/sessions` `/resume` …). Approval modes `--auto-edit` / `--full-auto`, session persistence with `--continue` / `--resume`, and `--print [--json]` for scripting.
- **Harness upgraded toward best-in-class:** model-summarized history compaction (with drop-oldest fallback), a live plan/todo tool, sub-agent delegation for broad explorations, environment context (platform/git/index) in the system prompt, and a composable permission system (suggest / auto-edit / full-auto).

- **⚠ Security: the agent's shell tool now defaults to OFF.** `openContext.agent.shell.enabled` shipped as `true` with an empty allowlist, meaning a fresh install let the model run arbitrary commands. It is now opt-in; when enabling it, consider also pinning `openContext.agent.shell.allowlist`.
- **Workspace/org policy enforcement.** A committed `.open-context/policy.json` (or an org-signed `policy.lock`) can disable the agent's shell/edit/web-search tools, pin shell allowlists, force local-only embeddings, and exclude paths from indexing. Policies always win over settings; the extension shows one warning when a capability was stripped.
- **Tamper-evident audit log (opt-in, Enterprise).** `openContext.agent.audit.enabled` appends every agent run and tool call to a hash-chained `.open-context/audit/audit.jsonl`; verify with `oce audit --verify`. A policy with `"audit": { "required": true }` forces it on.
- **Fully-local in-process embeddings.** New `local` embedding provider (`jina-embeddings-v2-base-code` or `all-MiniLM-L6-v2`) — no API key and no Ollama server; needs the optional `@huggingface/transformers` package. Models cache under `~/.open-context/models`.
- **Six new indexed languages.** C, C++, Ruby, PHP, Kotlin, and Swift now get AST-aware chunking and code-graph edges (imports/exports/inheritance) instead of line-based fallback.
- **Faster agent turns.** Read-only tool calls within a turn now execute in parallel; turns containing edits or shell commands stay strictly ordered. Provider-reported token usage is tracked per run.
- **Embedding cache (on by default).** Vectors are cached by content hash in `~/.open-context/embed-cache.db`, shared across repos and branches — identical code never embeds (or bills) twice. Disable with `openContext.embedding.cache.enabled`.
- **Team index sync (Team license, CLI).** `oce push-index` publishes the index as an artifact; `oce pull-index` installs it and re-embeds only the local diff. Pairs with the embedding cache for a one-embedding-bill-per-team story.

- **Linux arm64 is now a supported platform.** The release matrix gained a native `ubuntu-22.04-arm` leg (same glibc 2.34 floor as x64) — no cross-compiling, and `sqlite-vec-linux-arm64` ships in the VSIX. Raspberry Pi 5 / Graviton / Ampere dev boxes and arm64 devcontainers get first-class support.
- **Session memory (on by default)** — the agent now remembers codebase insights across chat sessions, stored locally in `.open-context/memories.json`. Relevant memories ride along in the agent's context per query. Disable with `openContext.agent.memory.enabled`.
- **Model routing (opt-in)** — `openContext.agent.routing.enabled` routes each query to a cost-appropriate tier: quick lookups go to a fast model (e.g. Haiku), multi-file/analytical work to the strongest (e.g. Opus), everything else to your configured model. Tier models are overridable; the chat shows which tier each turn used.
- **Smooth streaming render** — agent responses no longer flicker. The chat bubble keeps a stable rendered prefix (the *committed* markdown) and a live plain-text *tail* that grows by single text-node append per token, with a dedicated cursor element anchored to the end. Full markdown-it + highlight.js only re-runs when a paragraph or code fence closes — not every animation frame.
- **Auto-scroll respects the user** — if you scroll up to read, the chat stops yanking you back down. A floating "Latest" pill reattaches with one click. Sending a new message snaps to the bottom regardless.
- **Review & undo agent edits** — every file the agent changes now shows *Open diff* (native side-by-side), *Undo*, and *Redo*, with a per-turn "N files changed · Undo all" summary. Undo/redo apply exact inverses and keep the index in sync.
- **Undo Last Agent Edit** command (also in the chat title bar).
- **Resilient chat** — the conversation no longer disappears when the panel is hidden or moved (`retainContextWhenHidden`), and the last active conversation is restored after a window reload.

## 0.2.0

**One VSIX now covers VS Code 1.103 → current.** Each platform package bundles a `better_sqlite3.node` per supported Electron ABI (37.x / 39.x / 42.x); at activation the extension selects the one matching your VS Code's runtime. The `engines.vscode` floor drops from `^1.124.0` back to `^1.103.0` — the 0.1.1 restriction existed only because a single binary can't span Electron ABIs, and that constraint is gone. When VS Code ships a new Electron, a target is appended and republished; no floor bump, no stranded users.

If your VS Code's ABI isn't in the shipped set, activation now stops with an error naming your ABI and the shipped ones (instead of a cryptic `NODE_MODULE_VERSION` crash mid-index).

## 0.1.1

**This release fixes the `NODE_MODULE_VERSION 127` first-index crash that paying users hit on the `0.1.0` VSIX.**

The published `.vsix` is now built for VS Code's Electron runtime (Electron 42.3.0 / Node 24) and shipped as a separate package per `(os, arch)`. See `PUBLISHING.md` for the supported matrix and the runtime guard that now gives users a clear error message if their environment ends up incompatible after all.

**Breaking — minimum VS Code version is now 1.124.0.** Older VS Code uses an older Electron / Node ABI; a single rebuilt `better-sqlite3` binary can't span both. Users on VS Code < 1.124 will stay on the previous `0.1.0` release until v0.2 ships multi-ABI bundling.

**Currently unsupported (file an issue if this affects you):** `win32-arm64`, `linux-arm64`, Alpine/musl Linux.

Smaller things:

- **Real error messages instead of silent indexing failures.** The startup-index catch site now opens a notification + Output channel entry instead of swallowing to `console.error` where no user could see it. The same classifier covers NMV mismatch, glibc skew, musl/Alpine, wrong-arch binaries, and missing sqlite-vec platform packages.
- New "Open Context Engine" Output channel containing the raw load error and timestamps for support tickets.

## 0.1.0

Initial release of Open Context Engine:

- Semantic codebase search powered by local embeddings
- AI chat with codebase context (OpenAI, Anthropic, Google)
- Sidebar tree view of indexed files
- Quick search (Ctrl+Shift+K)
- Editor context menu: "Explain with Context", "Find Similar Code"
- Auto-indexing with file watcher
- Supports OpenAI, Voyage AI, and Ollama embeddings
- Full MCP server mode for Claude Code / Cursor integration
