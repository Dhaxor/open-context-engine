# Changelog

## 0.14.0 — Trace Studio 6.0, Autopilot 2.0 and Intelligence 4.0

- **Studio 6.0** adds Focus, Build, Review, Explore and Fleet, an interactive execution timeline, checkpoint branches, conflict-aware draft recovery, responsive preview comparisons and Figma references.
- **Autopilot 2.0** links acceptance criteria to checks and revisions. Reproduce a failure, replay a new regression test or compare two isolated solutions under a shared budget. If a repair also changes the existing test, inspect the path and confirm the evidence before landing. Review event-driven workflows and issue comments before dispatch.
- **Trace Intelligence 4.0** compiles task evidence, maps predicted impact, tracks source-backed project memory and recommends models from verified project outcomes. Local setup includes a sample edit, hardware estimates and a persistent zero-cost inference policy. Local implementation turns use shorter descriptions for built-in tools. See the [paired trials](https://github.com/Dhaxor/open-context-engine/blob/84284eb84b211a4730a3b3c803b9ad4e7b3f2876/eval/agent/results/trace6/README.md#shorter-tool-descriptions) for input counts and verification failures.
- **Work across devices** with background workers, native companion sources, scoped guest proposals, generic alerts and encrypted transfer of selected settings and memories.
- **Control a deployment** with environment records, locked-policy checks, summary audit exports, a local skill catalog and workflows for signed desktop packaging and updates.
- See the [development and validation guide](https://github.com/Dhaxor/open-context-engine/blob/84284eb84b211a4730a3b3c803b9ad4e7b3f2876/TRACE-6.md) for limitations and test instructions.

## 0.13.0 — Trace Studio 5.0, Autopilot and Intelligence 3.0

- **Studio 5.0** brings approvals, failed checks and work ready for review into one inbox across projects. Save layouts, compare local previews and invite a reviewer to a selected diff.
- **Trace Autopilot** can schedule work, coordinate agents in isolated worktrees and run follow-up checks. Set spending limits, review the plan before edits and inspect a rollback before applying it.
- **Trace Intelligence 3.0** lets you follow callers and map HTTP, GraphQL and gRPC services across projects. Review a proposed repair lesson before allowing Trace to reuse it.
- **Compare agents** on the same tasks in Studio. Check which tools ran or waited for approval separately from timing and token use.
- **Connect other tools** through local plugins, issue imports and a scoped observer SDK. Phone access and live review are opt-in.

## 0.12.0 — Trace Studio 4.0 and the Universal Agent Hub

- **Hand off the next turn.** Enable installed Codex, Claude Code, OpenCode, Gemini CLI, ACP or Ollama assistants. Switching shares the current conversation and tool output with the chosen assistant. External programs run with your account permissions.
- **Run independent tasks together.** Use up to four workers per project, order tasks by prerequisites and pause work with overlapping predicted scope. Set repair and usage thresholds, then request an optional second-agent review before deciding what to land.
- **Trace Intelligence 2.0** connects cross-project searches, source-linked decisions, previous check failures, language server references and LCOV coverage. The queue separates candidate tests from checks that actually ran.
- **Review in Studio.** Draft comments on a diff or local browser preview. Reverting a text hunk invalidates earlier checks. Opt in to an interactive terminal or open a draft GitHub PR from a verified snapshot after confirmation.

## 0.11.0 — Studio 3.0, autonomous tasks and Trace Intelligence

- **Studio 3.0** adds multiple trusted projects, session history, an indexed file editor, command tabs, local preview and side-by-side review.
- **Autonomous tasks** run on isolated Git branches, verify changes, feed failures into bounded repairs and stop for human review. Pause, redirect or recover work from the local journal.
- **Trace Intelligence** connects source files, references and candidate tests, compares context across turns and reuses project notes only while their source revisions match.

## 0.10.0 — verify changes before merging

- **Check a parallel session before it lands.** Start Studio with `oce trace --check "npm run typecheck" --check "npm test"` in a trusted repository. In Review, run the checks and expand each result to see its output. A change to the Git snapshot or the target commit requires a fresh check. Without a `--check` option, Studio runs only `git diff --check`.
- **Pick up a task where you left it.** Studio keeps a separate draft for each session while the page is open. You can revise a plan in the composer, inspect the source and token count of each piece of evidence, and review new files and commits on the branch.
- **Keep the previous index during a rebuild.** When a model, search mode or schema change requires a replacement, the one-shot `oce index` command builds it separately. A failed replacement leaves the previous index available with its original settings. Allow space for both indexes during the rebuild.
- **Diagnose setup issues offline.** Run `oce doctor` to check the runtime, SQLite, Git, local index and provider and MCP settings. Use `oce doctor --json` for scripts.

## 0.9.1 — the first run works

**Security**

- **A cloned repository could take your API key.** In 0.9.0 and earlier, a
  project's `.open-context/config.json` could name its own server address, and
  `oce` sent it the key from your environment, the conversation and your code.
  An address that is not the provider's own now needs your permission, once:
  `trustedBaseUrls` in `~/.open-context/config.json`, or
  `OCE_TRUSTED_BASE_URLS` in CI. If your team commits a proxy address, each
  person has to allow it. If you ran the agent in a repository you do not
  trust, replace the key.
- **One provider's key could go to another's server.** With your own server
  saved for one provider, a project that uses another one sent that one's key
  there. A saved address and model now belong to the provider they were saved
  with. If an embedding address has no provider next to it, `oce` asks for one.
  `--llm-base-url` with the address of Groq, OpenRouter or Cerebras uses that
  provider's key; without `-p`, the OpenAI key went there.
- **On Windows, a repository could run its own programs.** A `git.exe` or
  `rg.exe` in the project folder was started instead of the installed one.
- `oce mcp --http` without a token refuses requests that come from a website,
  and any request over 1 MB.

**Fixed: a new install**

- **`oce index` with no settings works.** It needed a package that npm does not
  install, so every file failed and search found nothing. With nothing set up,
  `oce` now uses keyword search and prints how to add semantic search. Install
  the package and the next `oce index` moves the index up.
- **The first index of a small project takes under a second, not several.** Node
  spent seconds to minutes optimizing the parsers for TypeScript, JavaScript,
  C++, Ruby, Kotlin and Swift, which also held up the exit. On Node 24 that took
  over 1 GB of memory, and projects with Swift files ended in "Fatal process out
  of memory". On Windows, `oce mcp` could crash as it stopped. A program of
  your own that uses the library needs `node --liftoff-only` for this.
- **Reading never clears an index.** A plain `oce search` after
  `oce index -p none` emptied it. Only `oce index`, `oce watch`, `oce mcp`,
  `push-index` and `pull-index` may rebuild one; the other commands use the
  index as it was built, or stop and name the command to run. That includes an
  index that has just been begun and has nothing in it yet.
- **Working default models.** Google, Groq, Cerebras and OpenRouter had retired
  the models `oce setup` recommended. Setup picks current ones, a saved config
  that names one shut down for everyone switches over with a notice, and the
  defaults are looked up every week. Configs saved for Groq, Cerebras and
  OpenRouter find their key, and the one for Ollama reaches the server. Gemini 3
  and later can use tools over several steps. When a provider no longer has your
  model, `oce` names it and says how to pick another. Cerebras is listed as
  paid: its trial needs a payment method.
- Local and Ollama embedding models that `oce` does not list can be used:
  it asks the model how long its vectors are. `pull-index` takes them too, and
  an empty index that 0.9.0 left behind needs no `oce clean`.

**Fixed: search**

- **Code that no search could find is in the index.** In a file with functions,
  the rest was left out: constants, tables, class fields, statements, and
  functions held by a constant (`export const run = () => ...`). That was 3% to
  9% of the code in the four projects we measured. Comments are searched too,
  and decorators stay with the code below them.
  A keyword index is read again on the next run. One with embeddings needs
  `oce index`, or "Index Workspace" in VS Code, because its files have to be
  embedded again; until then, files are added as they change.
- **Callers and callees come with the results.** Import links were stored
  without a file extension and matched no file, so graph expansion added
  nothing. It follows relative imports in TypeScript and JavaScript, `require`
  too, and imports of the project's own modules in Python, also through an
  `index.ts` or `__init__.py` that passes them on. Path aliases such as
  `@/lib/x`, default exports without a name, and imports in other languages are
  not followed yet. Existing
  indexes are repaired on the next index run, without embedding anything again.
- A minified file without `.min.` in its name took minutes and up to 500 times
  its size in the index, because every function in it was stored with the whole
  line. It now takes under a second, and its own size.
- `find-symbol-definition` finds constants, fields of classes, and functions
  held by a constant. It shows every place with that name, up to five, tests
  last. In C++, methods written outside their class are found by their name, and
  as `Cart::add`. Members of interfaces and of C structs are not looked up yet.
- A result over 8,000 characters was left out of the answer, even the best one.
  It is now cut, also where a single line is that long. Long tables, JSON and
  Markdown are stored in smaller parts, so the part that matches is shown. Lines
  after a gap in the code have their right numbers.
- When a query cannot be embedded (no network, Ollama stopped), search answers
  from keywords and says so.
- **Two processes can work on one folder.** One of them indexes at a time, and
  the other waits and says for which. Both could end in "UNIQUE constraint
  failed" or "database is locked" before. A process that was killed holds nobody
  up. Files saved while the first index is built are in it, and files that a
  server or `oce watch` could not store because the index was locked are tried
  again.
- An index run that is stopped, or whose provider goes down, no longer leaves
  the index empty: old results stay until the new ones are there. Only a run for
  another provider or model starts from nothing.
- Files made to stall the import parser or a definition lookup no longer do.

**Fixed: MCP**

- Tools say when the index is empty, still being built or incomplete, instead
  of "not found". `index-status` has the details. The built-in agent's tools do
  the same, and so do `oce search`, `oce map` and `oce status`. Files that
  failed, and a run that was stopped too early, are remembered in the index, so
  a new process knows about them.
- A running server uses an index that another `oce` command has rebuilt, and
  answers from the old one until then. On Windows it says that the index is
  being built instead. If the server's own settings name another provider than
  the new index has, its tools say so, and how to search or rebuild it. It used
  to need a restart, and on Windows files edited before that could lose semantic
  search.
- The server stops when its client closes the connection. It used to stay
  behind after every closed editor window. After the update, end the servers of
  0.9.0 that are still there, or restart the computer: they go on storing the
  files you save without the code that 0.9.0 left out. The next index run
  corrects that.
- When the server cannot start, the client is told why, also when an option of
  `oce mcp` is mistyped.
- Tool descriptions reach the client also in projects that have their own `zod`.

**Fixed: the CLI**

- `oce index <folder>` indexes that folder, not the current one. Extra
  arguments and missing folders are errors. Unquoted searches use every word.
- `oce setup --global` saves for all projects. `--route` uses your configured
  address. `OLLAMA_BASE_URL` applies to the agent.
- `push-index` publishes nothing when it cannot make embeddings or when files
  failed, so a CI job where `sqlite-vec` does not work or the provider is down
  no longer replaces the index your team is using. To share an index without
  embeddings, add `--provider none`. The artifact is replaced in one step and
  keeps its owner, group and mode. `s3://` is refused with the way that works.
- `pull-index` refuses an artifact that this machine cannot use, before it
  replaces the index, and says when a download is not a complete artifact.
- Git no longer offers the index. Commit the small `.open-context/.gitignore`
  that `oce` writes, and the folder is gone from `git status`.
- The GitHub Action also reviews pull requests of more than 20,000 lines, for
  which GitHub returns no diff.
- The GitHub Action works without extra setup: it indexes for keyword search.
  Its comment holds the review alone, without progress messages.
- `-p custom` with a server on this machine, such as LM Studio, needs no key.
  `oce review` takes `--llm-base-url`.

Node 22.12 or newer is required.

## 0.9.0 — the agent meets you where you work

- **Your MCP servers, in the agent.** `mcpServers` in
  `~/.open-context/config.json` (the shape Claude Code and Cursor use:
  `command`/`args`/`env` for stdio, `url`/`headers` for Streamable HTTP or
  SSE; `${env:NAME}` and `${workspaceFolder}` expand) gives `oce agent`,
  `oce trace` and the VS Code agent those servers' tools, namespaced
  `mcp__<server>__<tool>`. A tool marked `readOnlyHint` runs freely; every
  other one asks in every approval mode — full-auto included — until answered
  "always" or listed in the server's `autoApprove`. Servers come from user
  config only: a workspace's `.open-context/config.json` cannot start
  programs (`McpToolHub`, `src/agent/mcp-client.ts`; `--no-mcp` to skip).
- **`oce mcp install <client>`** adds Open Context to Claude Code
  (`.mcp.json`, or `claude mcp add` for user scope), Cursor
  (`.cursor/mcp.json`), VS Code (`.vscode/mcp.json`), Windsurf, or Claude
  Desktop — merged into the servers already there, comments tolerated, an
  unreadable file left alone. `--print` previews, `--remove` undoes; it uses
  npx when `oce` is not installed.
- **Checkpoints survive a reload.** A saved conversation now keeps its
  timeline (each checkpoint with the before/after of the files its turn
  edited) in `sessions/checkpoints/<id>.json`, so a resumed session — `oce
  trace --continue`, a reloaded VS Code window, a settings rebuild — brings
  back its changes and can still rewind. The newest checkpoints that fit
  8 MB are kept, as one contiguous run.
- **Memory you can see and correct.** Memories injected into the prompt now
  reach the evidence rail (`onMemoryInjected` only rode on per-run options the
  Trace session never passed); evicting one keeps it out of the next prompt.
  `SessionMemory.edit()` corrects a memory by superseding it, and an instance
  re-reads `memories.json` when another process (the MCP server, the CLI)
  wrote it, instead of overwriting what that process remembered.

## 0.8.0 — the agent checks its own work

- **Edits reach the trace.** The edit tools reported each change only to
  their `onEdit` callback; `TraceSession` waited for an `edit_proposed`
  stream event no agent emits. Edits now flow into the session
  (`observeEdit`), so Studio, the TUI and the VS Code sidebar show them and
  checkpoints record the files a turn changed — rewind restores them.
- **Shell approvals that respect the sandbox.** `PermissionManager` takes
  `alwaysAsk`: tools that ask in every mode, full-auto included, until
  answered "always" (the VS Code agent uses it for an uncontained shell).
- **repo-map is an agent tool**, not only an MCP tool: the CLI agent,
  Trace, and sub-agents get the codebase outline for broad questions.
- **Review is shared.** `oce review`'s diff parser and prompt moved to
  `src/agent/review.ts`; `TraceSession.prompt(text, { label })` runs a
  composed prompt (a review carrying a whole diff) under a short label.
- **Memory** (b6c189e): hybrid recall, supersedes, a markdown twin, MCP
  memory tools, an evidence-rail `memory` bucket, and `oce memory`.

## 0.7.1

- `mcpName` in package.json for the official MCP registry, and
  smithery.yaml for smithery.ai.
- **Local embeddings are the default** — hybrid search with no key.
- **Project instructions:** AGENTS.md, then CLAUDE.md / .cursorrules, ride in
  the agent's system prompt.
- **repo-map** — a budgeted symbol outline: the `repo-map` MCP tool and
  `oce map`.
- **OS-sandboxed shell** (opt-in, or required by policy): Seatbelt on macOS
  (no network, writes limited to the workspace), bubblewrap on Linux
  (network isolated).
- **`oce review`** and a reusable GitHub Action (usage in `action.yml`) that reviews a PR diff grounded in the
  indexed codebase.
- Index commands fail loudly on a nonexistent workspace root.

## 0.7.0 — the agentic sidebar

- The VS Code chat was rebuilt as an agent sidebar on the Trace stack (see
  extension/CHANGELOG.md). In the core: `assembleAgentStack` (src/trace/stack.ts)
  is the one wiring path the CLI and the extension share; resumed sessions
  retell their transcript (src/trace/replay.ts); `SessionRegistry.replace`;
  Studio's transport and host are pluggable (studio/transport.ts).

## 0.6.0

- **Class declarations are indexed**, and exact symbol declarations are
  promoted in ranking (external Flask recall@10 0.926 → 0.963).
- LSP symbol tools open files (`didOpen`) before querying.
- A third external gold set: gin v1.10.0 (Go), 26 cases; nightly CI runs it
  and refreshes the benchmarks page.
- License activation is rate-limited and enforces Polar seat limits.

## 0.5.0 — trusted publishing, adaptive fusion, compiler-grade symbol tools

- **npm publishes with zero secrets.** Trusted Publishing (OIDC): the
  registry trusts this repository's npm-publish.yml workflow directly —
  no granular token to rotate or leak, ahead of npm's Jan-2027 removal
  of token-based direct publishing.
- **Adaptive fusion.** Queries are classified by shape (definition vs
  intent) and the BM25/semantic fusion weights tilt accordingly. Hybrid
  recall@10 on the external Flask gold set: 0.852 → 0.926 — parity with
  keyword-only, previously hybrid's worst ground. A/B with
  `oce eval --no-adaptive-fusion`.
- **LSP-backed symbol tools.** find-symbol-definition / references use a
  language server when one is installed (tsserver, pyright, gopls,
  rust-analyzer; `OCE_LSP_*_CMD` overrides, `OCE_LSP=off` to disable),
  falling back to the AST index untouched. Results are tagged
  [LSP-verified].
- **Self-serve Team licenses.** `oce activate polar_lk_…` exchanges a
  Polar license key for an offline-verifiable signed token; the pricing
  page's checkout now completes the loop without support.
- **Local embeddings work out of the box.** The default local model is
  the ungated all-MiniLM-L6-v2 (the previous default 401s on Hugging
  Face); a refused model download explains the fix.
- **Docs + generated benchmarks** on the Worker-served site: /docs task
  guides and /benchmarks rendered from the committed eval reports.
  Nightly CI runs the full matrix plus both gold sets and the agent
  eval suite.

## 0.4.7

- Re-release: 0.4.5 and 0.4.6 never reached the registry. 0.4.5's publish
  failed in CI (fixed in 0.4.6), and 0.4.6's tokenless OIDC publish was
  refused by the registry (E404) — npm's Trusted Publishing record needs a
  2FA-verified re-save that only the package owner can do. This version ships
  the same content as 0.4.6 through the standing granular token; everything
  below is new on npm since 0.4.4.

## 0.4.6

- The 0.4.5 tag's test gate failed on Linux: agent-task path validation used
  `path.isAbsolute`, which calls `C:bs.js` relative on POSIX — so the escape
  check passed a Windows dev machine and failed every CI leg. Validation now
  refuses Windows drive paths, leading separators, and `..` on all platforms,
  with a dedicated cross-platform test.

## 0.4.5 — operate it: tokenless npm publishing, agent evals, honest numbers, checkout

- **npm publishes without a token now.** Trusted Publishing (OIDC): the
  registry trusts this exact repository + workflow — `id-token: write` is the
  credential. No NPM_TOKEN to rotate, leak, or lose to npm's Jan-2027 removal
  of granular-token direct publishing.
- **`oce eval-agent`** — end-to-end agent tasks (fix a failing test, create a
  module, rename a symbol, delete dead code, add an endpoint) in throwaway
  workspaces, graded by verification scripts. The first harness that can catch
  a prompt, tool, or provider regression in the agent itself.
- **Dual-mode retrieval baselines, measured fresh.** This repo: keyword 0.886
  / hybrid 0.943. Flask (external): keyword 0.926 / hybrid 0.889. The honest
  finding, committed with the numbers: fusion demotes confident BM25 hits on
  definition-shaped queries — tuning it is tracked open work, and the
  baselines are the harness. (June's 0.977 no longer reproduces.)
- **Fixed: OpenAI embeddings rejected chunks over 8192 tokens**, silently
  dropping their whole file from the index. Oversized chunks now embed their
  head; full contents stay stored.
- **The Team plan is purchasable** — pricing's button goes through Polar.

## 0.4.4 — npm package is `@dhaxor/open-context`

npm's typosquat guard rejects the unscoped name `open-context` as too similar
to the existing `opencontext`, and suggests the scoped form — which also can
never be taken or impersonated. Install:

```bash
npm install -g @dhaxor/open-context
```

Same CLI (`oce`), same code. The 0.4.2/0.4.3 tags taught us the two things
that had to be fixed for any name to ship: the publish gate and the token.

## 0.4.3 — republish of 0.4.2

The 0.4.2 tag's `npm publish` failed before reaching the registry: the
package's `prepublishOnly` gate ran the extension's typecheck, which needs
`extension/node_modules` that the publish workflow never installs. The gate
now verifies what the npm package actually ships (core typecheck + tests);
the extension is gated by its own release workflow, which installs its deps.

## 0.4.2 — npm package renamed to `open-context`

The name `open-context-engine` on npm is owned by a different account, so no
release from this repository could ever publish under it (0.4.0's changelog
claimed an npm release that never happened — the publish was failing on the
name all along). The package now ships as **`open-context`**: same CLI (`oce`),
same code, versioned forward. The VS Code extension's Marketplace identity
(`open-context.open-context-engine`) is unchanged.

```bash
npm install -g open-context
```

## 0.4.1

### Fixes

- **The file watcher no longer strands stale chunks.** A file rejected during
  a debounced flush — replaced with binary bytes, or unreadable at that
  instant — was parked for removal with no timer armed, so its old chunks
  stayed in the index until the next unrelated edit. The watcher now re-arms
  itself and completes the eviction.
- **`oce watch` reports removals honestly.** When additions and deletions
  landed in one debounce window, the `[reindex]` line always said `0 removed`
  because it relayed the add-result verbatim. Removals from the same window
  are folded into the report.
- **`oce index` closes its store before exit.** Process teardown masked it,
  but the open handle kept the database locked against `oce clean` on Windows
  and left WAL files behind.
- **`release-check.sh` runs on Windows dev machines.** It assumed npm's POSIX
  `$PREFIX/bin/oce` layout; Windows npm puts the shim at the prefix root.

### Internal

- All pending dependency majors landed: TypeScript 7, vitest 5 (with an
  explicit vite 8 devDependency — vitest 5 takes vite as a required peer),
  openai 7, chokidar 6, ignore 7, markdown-it 15, @types/node 26, vsce 4.
- The 1,025-line `src/cli/index.ts` is now `io`/`config`/six command modules
  plus a thin entry point, with 33 tests running the real commands in-process
  (keyword-only path, no keys needed).
- New regression suites: the file watcher (real-store create/edit/delete,
  binary eviction, error survival, mid-flush queuing), `MultiContext` and
  `packWithDependencies` (previously exported-but-untested), and a Studio
  guard that fails the build if a raw-HTML sink ever appears next to
  model-derived strings.
- The shared design tokens between the marketing site and Trace are enforced
  by test instead of by hand.
- `eval/external/` — a Flask 3.1.2 gold set (27 cases, recall@10 0.926
  keyword-only) with a committed baseline, so ranking changes are validated
  against a codebase this repo has never seen.

## 0.4.0 — first public release

The first version published to npm. Earlier version numbers were internal.

### Trace — the agent workspace

- **`oce trace`** opens the workspace in your browser; bare **`oce`** opens it
  full-screen in the terminal. Both render one event stream from one session,
  so they cannot disagree.
- **Evidence rail** — what is in the model's context window right now: ranked
  retrieved chunks with fusion scores, the graph edge that pulled each one in,
  and a token budget split into retrieval / files / history / system. Pinned
  chunks survive compaction; evicted chunks are removed from the next request
  by re-rendering the original tool result without them.
- **Checkpoints and rewind** — one checkpoint per turn on the audit hash chain.
  Rewinding restores both the conversation and the files the agent changed,
  and refuses to overwrite a file you edited by hand since.
- **Approvals** show the diff, a blast-radius score, and indexed caller count.
- **Sub-agent visibility** — delegated work streams into its own block.
- **Parallel sessions** — in a git repository each session runs in its own
  worktree and branch. Review a session's changes and land it (commit, then
  `--no-ff` merge); closing a session never discards uncommitted work.
- **Composer** — `@path` pins a file into context, `!command` runs a shell
  command through the approval flow, `/command` for the rest.
- **Reconnect-safe** — the event stream replays from a cursor, so a dropped
  connection or a second window never loses the session.
- **Desktop shell** (`desktop/`, build from source) — Electron wrapper with
  attention-only notifications, a menu, and `trace://` deep links.

### Getting started without paying

- **`oce setup`** lists every way to get a working model and records your
  choice. Presets for free providers: Ollama (local), Google Gemini, Groq,
  Cerebras, OpenRouter free models — `oce trace -p groq` just works with a key.
- **No embedding key required.** With no embedding provider configured, the
  engine runs keyword (BM25) search instead of failing. This fallback refuses
  to run if it would discard an existing vector index — one that actually
  holds chunks; an empty one left by a failed first index is rebuilt.
- A missing key now names the free options instead of dead-ending.

### Fixes

- `oce status` no longer wipes the index when run with a different embedding
  provider than the index was built with; it reports the mismatch instead.
- Switching to another embedding model of the same dimension (for example two
  768-dimension Ollama models) now rebuilds the index. Before, the old
  model's vectors stayed and queries from the new model ranked against them
  at random. The index records which model built it.
- Retrieval explanations (`retrieveDebug`) now describe the pipeline production
  actually runs — they previously skipped the score floor and the AST graph
  expander.
- Configuration errors print one readable line instead of a stack trace
  (`OCE_DEBUG=1` restores it).
- Running outside a git repository no longer prints git's "not a repository"
  error on every command.
- `oce --version` and the MCP handshake report the real version instead of
  `0.1.0`.
