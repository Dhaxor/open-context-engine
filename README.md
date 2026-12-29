# Open Context Engine

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-5.6+-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/SQLite-vec0-003B57?logo=sqlite&logoColor=white" alt="SQLite" />
  <img src="https://img.shields.io/badge/MCP-Compatible-1a1a1a?logo=protocols&logoColor=white" alt="MCP" />
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License" />
</p>

<p align="center">
  <b>Local. Semantic. Instant.</b><br/>
  Turn any codebase into a searchable knowledge base for AI.
</p>

---

Open Context Engine (OCE) indexes a repository and finds relevant code through keyword search, semantic search and the Model Context Protocol (MCP). **Trace** uses that index to plan, edit and verify changes.

Indexing and search can run entirely on your machine. Hosted embeddings and models receive the code selected for their requests. External agents, remote workers and sharing tools can also send data outside the checkout. See [local inference and offline mode](TRACE-6.md#models-accounts-and-privacy) before choosing a provider.

Whether you're building a coding assistant, automating PR reviews, or just want to ask natural-language questions about your own code—OCE gives your AI **ground truth**.

> 📘 **Docs, benchmarks & guides:** [opencontextengine.com](https://opencontextengine.com) — MCP setup for Claude Code & Cursor, the agentic-workflow guide, and measured retrieval benchmarks.

## ✨ What Makes It Special

| Feature | Description |
|---------|-------------|
| 🧠 **AST-Aware Chunking** | Uses Tree-sitter to split code along semantic boundaries (functions, classes, methods) rather than naive line counts. Understands TypeScript, JavaScript, Python, Go, Rust, Java, C#, C, C++, Ruby, PHP, Kotlin, and Swift. |
| 🔍 **Hybrid Search** | Fuses **dense vector similarity** (cosine) with **BM25 keyword search** via Reciprocal Rank Fusion for results that are both semantically relevant and lexically precise. |
| ⚡ **Local SQLite + Vectors** | Stores everything in a local SQLite database with `sqlite-vec`—no external vector DB, no network latency, no subscription fees. |
| 🏠 **Fully-Local Embeddings** | One optional npm package runs an ONNX embedding model in-process: no API key, no server, model cached on disk. Ollama works too, and Voyage gives the best code retrieval. |
| 🔗 **Symbol Expansion** | Automatically resolves identifiers in search results, pulling in definitions of functions, classes, and types referenced in snippets. |
| 🎯 **Optional Re-ranking** | Plug in Voyage or Cohere re-rankers to boost result quality for complex queries. |
| 🕸️ **Code Graph** | A tree-sitter AST pass extracts import/call/definition edges into a queryable graph; top search results are graph-expanded so callers and callees ride along (TypeScript, JavaScript and Python). |
| 🔭 **Trace** | The agent workspace in your browser, terminal, or desktop: an evidence rail showing what is in the model's context (ranked, pinnable, evictable), checkpoint rewind, approvals with a blast-radius score, watchable sub-agents, and parallel sessions in isolated git worktrees you can review and land. |
| 🤖 **Agent Harness** | A full tool-use agent with codebase retrieval, file editing, shell execution, and web search — plus parallel read-only tool execution, pre/post tool-call hooks, token-usage accounting, session export/import, model routing, and cross-session memory. |
| 🔌 **MCP Native** | Exposes retrieval, file, and symbol tools through the Model Context Protocol over stdio or **Streamable HTTP** (shared endpoint with bearer auth). Works with Claude Desktop, Cursor, and any MCP-compatible client. |
| 🧰 **VS Code Extension** | Sidebar chat grounded in the index, agent edits with per-file diff/undo/redo, live re-indexing on save, and an index-health panel. Ships per-platform; one Node-API SQLite binding runs on every VS Code from 1.103. |
| 🛡️ **Policy Controls** | Pin what the engine may do per workspace or org: disable shell/edits/web-search, pin command allowlists, force local-only embeddings, exclude paths. Org-signed policy locks cannot be loosened locally. |
| 🧾 **Tamper-Evident Audit Log** | Hash-chained JSONL of every agent run, tool call, and MCP invocation. `oce audit --verify` detects any alteration, deletion, or reordering. |
| 👥 **Team Index Sync** | Build the index once in CI, publish it as an artifact (S3/HTTP/shared drive), and teammates `oce pull-index` it — only their local diff re-embeds. A content-hash embedding cache means identical code never bills twice. |
| 🚀 **Parallel Indexing** | Worker-thread parse/chunk pool kicks in automatically on large repos; `oce bench` measures throughput on yours. |
| 🛟 **Degrades, Never Dies** | No embedding model, or no sqlite-vec build for your platform? The engine runs keyword-only (BM25) instead of crashing — indexing and search keep working, and every surface tells you which mode you're in. |
| 📏 **Measured, Not Guessed** | Retrieval quality is scored against committed gold sets — this repo's own, Flask and gin — in **both** search modes, with **adaptive fusion** that tilts BM25/semantic weights per query shape: with the free local model, **hybrid recall@10 1.000 on Flask and 0.962 on gin**. Ranking changes ship with before/after deltas. The coding agent itself is scored too: `oce eval-agent` runs end-to-end tasks graded by verification scripts. |

## 🚀 Quick Start

### 1. Install

```bash
npm install -g @dhaxor/open-context     # Node 22.12+
```

### 2. Pick a model — free options included

```bash
oce setup
```

`oce setup` checks what you already have (a running Ollama, keys in your
environment) and lists every way to get a working model, **free ones first**:

| `-p` | Cost | |
|---|---|---|
| `ollama` | free, local | Runs on your machine. No key, no quota, works offline. |
| `google` | free tier | Gemini, 1M-token window. Google may use free-tier prompts to improve its products. Key at aistudio.google.com/apikey |
| `openrouter` | free models | Models ending `:free` cost nothing: 50 requests a day, 1,000 after buying $10 of credit. Key at openrouter.ai/keys |
| `groq` | free tier | Very fast, but small: 100 requests a day, 8K tokens a minute. Key at console.groq.com/keys |
| `cerebras` | paid | $5 of trial credit for 30 days, needs a payment method. Key at cloud.cerebras.ai |
| `openai`, `anthropic` | paid | |

`oce setup -p google --global` records your choice for every project; without
`--global` it applies to the current folder only. After that `oce trace` just works.

**Search needs no key and no account.** The first `oce index` gives you keyword
search (BM25). To add semantic search on your own machine, run
`npm install -g @huggingface/transformers` (500 to 740 MB), then `oce index`
again: the embedding model runs in-process and nothing is sent anywhere. The
strongest code retrieval takes a Voyage key: `oce setup --embeddings voyage --global`.

### 3. Open Trace

On the development branch, see the [Trace 6 guide](TRACE-6.md) for Studio,
Autopilot, Intelligence and the full verification matrix. To try this branch
without replacing a global install, build it and run `node dist/cli/index.js trace`
from this checkout. Launch in a trusted repository. To limit inference to a
trusted local endpoint, add `--zero-cost`. Use `oce setup --zero-cost` to persist
that choice or `oce setup --allow-paid` to remove it. Reopen running clients
after changing the setting. Default local-only keyword search keeps your
existing vector index in place. With that policy saved, `oce status` shows
the separate keyword database and the original directory.

```bash
oce trace      # the workspace, in your browser
oce            # the same thing, in your terminal
```

Both index the current directory on start and keep one conversation going —
see [Trace](#-trace) below for what makes it different.

### 4. Or search from the command line

```bash
oce index                                        # full index (incremental afterwards: --incremental)
oce search "how does the auth middleware work?"
```

## 🔭 Trace

Trace is the agent workspace. Every coding agent shows you what it *did*; Trace
also shows you what it *knew* — because OCE owns the retrieval, not just the
chat loop.

- **Evidence rail.** What is in the model's context window right now: every
  retrieved chunk ranked by its fusion score, the graph edge that pulled it in
  ("called by search.ts"), and a budget meter split into retrieval / files /
  history / system. **Pin** a chunk and it survives compaction; **evict** one
  and it is genuinely removed from the next request.
- **Retrieval readout instead of a spinner** — `retrieved 5 · top 0.94 · graph +2 · 251ms`.
- **The spine.** A timeline of checkpoints, one per turn, on the same hash chain
  as the audit log. Click one to rewind: the conversation *and* the files the
  agent changed roll back — and a file you edited by hand since is left alone.
- **Approvals with a blast radius.** Every edit and shell command waits for
  `y` / `a`lways / `n`, showing the diff, a risk score, and how many indexed
  callers the file has.
- **Sub-agents you can watch.** Delegated research streams into its own
  collapsible block instead of going silent for minutes.
- **Parallel sessions.** In a git repository, each new session gets its own
  worktree and branch, so agents never edit the same checkout. Review a
  session's diff and **land** it (commit + `--no-ff` merge) when it's done —
  uncommitted work is never discarded when you close one.
- **The composer.** `@path` pins a file into context (fuzzy-matched against
  the index), `!command` runs a shell command through the same approval flow,
  and `/command` for everything else — the same in the browser and terminal.

`oce trace` binds to `127.0.0.1` only and mints a fresh access token each
launch. Useful flags: `--port`, `--no-open`, `--headless` (API only),
`--no-parallel`.

### Studio workspace

Use **Focus** for the next decision, **Build** for editing and preview,
**Review** for checks and the diff, **Explore** for the dependency graph and
**Fleet** for work across projects. Use Alt+1 through Alt+5 or the mode selector.
The execution timeline links the goal, evidence, work, checks and result.
Replay a turn without running it again. From an eligible checkpoint, review
the proposed branch and optionally carry over recorded agent edits.

Open related projects in one browser workspace. Repeat `--project` for up to
five additional trusted directories. Each project has its own sessions, index
and task queue. The same check commands apply to every project you open.

```bash
oce trace --project ../api --watch --auto-edit --check "npm test"
```

- **Inbox** groups approvals, blocked work and reviews across projects. Open
  the source session to inspect a request. Press Ctrl/⌘ K to find actions,
  files, tasks, symbols, decisions and conversations.
- **Workspace layout** saves panel widths, visibility and appearance in
  your browser or desktop profile. Reuse a stable port for browser storage.
  The desktop app keeps its layouts when its port changes.
  You can move the inspector or command console to a second window.
- With a command or file suggestion open, use the arrow keys to move,
  Tab to accept, Shift+Tab to focus the list and Escape to dismiss it.
- **Dictate a message** can draft a task with criteria, a project search or
  a message. Review the transcript and destination. Check speech processing
  before recording. Local-only mode requires on-device speech support.
- **Device sync** transfers selected layouts, profiles and approved memories
  using an encrypted file. Review each difference on the receiving device.
  Keep the passphrase separately. See [sync and alerts](TRACE-6.md#alerts-collaboration-and-device-sync).
- **History** searches conversation titles in the current checkout. Opening a
  conversation copies its messages into a new conversation. Files stay put
  and the old conversation's checkpoints cannot rewind the new one.
- **Files** opens indexed UTF-8 files up to 1 MiB in a locally bundled Monaco
  editor. Files over 512 KiB open read-only. Save checks the original revision
  and refreshes the index. If a file
  changed on disk, copy your edits and reopen it. Use `--watch` for external edits.
- **Impact** traces incoming references, dependencies, symbols and candidate
  tests. A name match is a suggestion. It cannot establish test coverage.
  Save decisions as source-linked notes. A task can reuse a note when its
  related file still matches that revision. Evidence shows what entered
  and left the context window during the latest turn.
- The **command console** keeps separate output tabs for one-shot shell
  commands. Each command starts at the checkout root with the same policy
  and approvals as `!command`. **Local preview** embeds a running loopback
  development server in a sandboxed frame. Some apps block embedding.
  With Playwright and Chromium installed, set `--inspect-app` to the trusted
  loopback app URL. Inspect mobile, tablet or desktop, select an element
  to draft a change, or set a baseline and capture again to compare.
  For a trusted static site, choose `--inspect-static web/index.html`
  instead. Studio captures the selected Git checkout without a dev server.
  Enter a button name under **Click before capture** to repeat an interaction.
  Compare the same viewport and action across two trees. Annotations carry
  the full Git tree ID. Static inspection uses a fresh offline browser and
  supports local scripts, styles, images and fonts below the entry directory.
  For a trusted app that needs a server, choose `--inspect-server "node app.cjs"`.
  The command must listen on `HOST` and `PORT` and stay in the foreground.
  Set `--inspect-build` for setup or compilation and `--inspect-path` for a
  page such as `/jobs`. In **Local preview**, select a viewport and enter
  up to five ordered steps. Each step can click a button by its exact
  accessible name, wait for visible text, or do both. For example, click
  **Refresh totals**, wait for **Complete**, then click **Show summary**.
  Leave both fields empty for a plain capture. **Review launch** shows
  the commands, Git tree and steps before you approve. A failed step
  stops the sequence. Only matching sequences share a comparison baseline.
  Trace runs them in a temporary copy as your user, with access to your
  machine and network. Review **Keep server running for 30 minutes** to reuse
  the same snapshot. Choose **Stop server** to discard the running copy.
  Keep secrets out of commands and source files.
  Console output and network paths may contain sensitive data. Captures
  are independent of Git verification.

#### Send reference files

Attach screenshots or use the [Figma export plugin](integrations/figma/README.md)
for an authorized frame. Inspect the image, proposed instructions and
destination before sending. For local applications, use **All sizes** for
responsive inspection or [visual baselines](TRACE-6.md#visual-development)
for repeatable screenshot comparisons.

In Studio, use the paperclip, drop files on the composer, paste a screenshot,
or choose **Attach capture** from Local preview. Review the model, endpoint,
filenames and prepared images. Select a thumbnail to inspect it at actual size.
Select **Send** to submit the message and files together. Closing the dialog
discards the staged files and keeps your message.

- Use a fixed native Trace model on a token-protected loopback server.
  Choose Trace in Agent hub and omit `--route`. Enter a regular message
  instead of a shell or slash command. File mentions remain plain text.
- Attach up to four files totaling 2 MiB, including up to 64 KiB of UTF-8 text.
  Supported visual formats are PNG, JPEG and WebP. Studio re-encodes images
  at up to 2,048 pixels per side. Supported models can receive entire PDFs,
  including metadata. Keep sensitive data out of files and filenames.
- Studio checks local Ollama capabilities when available. Other models use
  conservative model-name rules. A deployment can reject a supported format.
- Only the first model request includes the files. Automatic retries are
  disabled for that request. Trace stores the prompt
  and a file count. Replies, tool actions and logs may include quoted material.
  Normal provider retention practices still apply.

#### Universal Agent Hub

Use **Agent hub** to test an enabled assistant or give it the next turn.
For example, start with the native Ollama provider and enable installed agents
for handoff. The second example starts with Codex and enables a custom ACP server.

```bash
oce trace -p ollama --hub codex,claude,opencode,gemini,ollama --workers 2 --check "npm test"
oce trace --agent codex --acp /absolute/path/to/agent --check "npm test"
```

- Launch with `--accounts` for **Agent hub → Accounts**. Connect a configured
  provider, review where the conversation will go, then choose **Use**. You
  can also discover a loopback API model. See [model access and
  privacy](TRACE-6.md#models-accounts-and-privacy).
- Codex and Claude Code run non-interactively. OpenCode, Gemini CLI and
  `--acp` use Agent Client Protocol over stdio. Sign in to each program
  separately. **Local models** defaults to Ollama on `127.0.0.1:11434`. The native Trace
  provider remains available. With an external `--agent` it defaults to
  Ollama unless you supply `-p`.
- Handoff sends the new assistant the system prompt and conversation,
  including prior tool output. The connection test also makes a real request.
  Check provider terms, data sharing and cost before opting in.
- Trace requests tool calls through its own approval loop and denies ACP
  permission requests. Trace opts into ACP v1 per-call token reporting.
  Agents that send complete `token_usage` updates can use a fixed agent
  rate such as `--rates acp=1=3`. Set your own prices. A context window
  count or a legacy prompt total alone cannot establish the cost.
  External programs run with your user permissions and
  environment in a temporary directory. Only enable programs you trust.
- **Interactive terminal** requires `--terminal` and the optional native PTY
  package. This gives authenticated Studio clients direct shell access outside
  the agent approval flow. Closing the dialog detaches. **End shell** stops it.

#### Try a local model

Start [Ollama](https://ollama.com/download) on the Studio host. Use one
of these commands from the repository you want to work on.

```sh
oce trace -p ollama --hub ollama       # inspect and use installed models
oce trace -p ollama --manage-models    # also allow reviewed downloads and memory release
```

1. Open **Agent hub → Local models**. The hub requires a loopback
   address and can use the configured local Ollama endpoint.
   Choose an installed tag to see its capabilities and loaded memory.
2. With management enabled, you can also choose a Qwen3 model from the
   catalog, review its size and confirm a download from the Ollama registry.
   Trace suggests the largest catalog option that fits its RAM estimate
   (1.25 × model size plus 2 GB). Check disk space separately. Actual memory
   use varies with context length and concurrent work. Closing the dialog
   leaves the transfer running. Reopen it to check progress or cancel.
3. **Test model** requests a sample tool call and shows the elapsed time.
   **Try sample edit** asks the model to read a built-in file and propose
   an exact change. Trace verifies the result in memory. These checks send
   no project content and execute no tools. A successful sample covers one
   example. **Use model** switches this session and
   shares its conversation and tool output on the next turn. To set the
   native Trace model at launch, use `-p ollama --llm-model qwen3:4b`.
4. **Unload → Release memory** lets Ollama free memory while keeping the
   installed files. Other applications may have to reload the model.

#### Trace Intelligence

**Intelligence** searches indexed files, symbols, session titles and decisions
across open projects. The empty query shows project memory and lets you clear
check history. Task plans suggest related files and tests, flag outdated
decisions and show past failure fingerprints. The history stores check names,
file paths and fingerprints locally, without raw check output.

In **Impact → Project memory → Project conventions**, inspect the supporting
files for an indentation or line-ending pattern, then choose **Use in tasks**.
Trace samples up to 24 indexed files with the same extension. A rule needs
three supporting files and 80% agreement among samples with a detectable
pattern. Trace checks the evidence again in each task checkout. Rules pause
when support drops. For files inside an indexed nested package, switch to
**Package** to sample only files in the nearest matching package. Trace
recognizes `package.json` and gives language-specific files priority in the
same directory. Python uses `pyproject.toml`, `setup.cfg` or `setup.py`.
Rust, Go, PHP, Ruby and Swift use `Cargo.toml`, `go.mod`, `composer.json`,
`Gemfile` and `Package.swift` respectively. Java and Kotlin use
`build.gradle.kts`, `build.gradle` or `pom.xml`. C and C++ use `CMakeLists.txt`.
The repository root uses project defaults. Reindex after moving a boundary.
If the manifest changes kind, review the paused rule before replacing it.

Choose **Use in package** to override that formatting rule locally. A paused
override holds back the corresponding project default. **Forget rule**
removes the preference at the selected scope.

In **Intelligence → Verified repairs**, review the files and line ranges
Autopilot changed between a failed check and a passing run. Separate edits
in the same file keep their original line numbers from the failing checkout.
**Preview agent hint** shows the exact text a later repair would receive.
Select **Use in repairs** to allow reuse on the same failing Git tree, checks
and diagnostic. Trace still runs verification.

Trace can show up to 16 ranges across eight files. **Combined edits** marks
a wider range when a repair has too many separate edits to list. Trace
withholds hints when the failing diagnostic reaches the 8,000-character
report limit because the missing output could identify a different failure.
**Pause reuse** or **Forget** the hint at any time when the project is idle.
Rolling back the source task removes its repair hints. The local library holds
up to 100 summaries without storing source code or raw check output.

Choose **Explore architecture** to follow indexed connections between folders.
Each side of a link opens its source file. The target jumps to the matching
symbol when available. **Package links** shows inferred connections between
indexed package manifests, including other open repositories. These match a
declared dependency to a unique package name. They do not verify the installed
version or runtime traffic. A changed file must be indexed again before opening
its evidence. Refresh the map after indexing.

In **Symbol impact**, choose a referenced function or class and select
**Trace callers**. For JavaScript and TypeScript classes, filter by method
name or by **instance** or **static**. Choose a method to follow its calls.
`Cache.read` and `Cache.prototype.read` have separate paths. Select a type
or inheritance row to inspect the declaration that connects a call to its
destination. **Class methods** returns to your filtered list.

Trace follows up to five static calls through named JavaScript, TypeScript
and Python functions and JavaScript or TypeScript class methods. It can
follow `this`, `super`, simple constructors and some declared parameter,
field and factory types. For example, Trace can link `store.read()` to an
inherited method when another module exports `const store = new Store()`.
For `session.store.read()` or `this.session.store.read()`, select a
**declared type** row to check which class owns the method. Trace follows
up to four named fields on a typed parameter or `this`. It also recognizes
simple getters that return one field and picks such as
`const { store: cache } = session` followed by `cache.read()`.
For `const task = this.cache.build()`, Trace can use the declared return
type of `build` to resolve `task.load()`, even across modules. Runtime
overrides and dynamic properties may differ from those declarations. For JavaScript and TypeScript, Trace can follow
up to eight forwarding steps, including named, wildcard and namespace
re-exports. Select any source row to open its exact line and column.
Trace rechecks the files along the route first. If the scan hits its file,
byte, call or result limit, choose **Widen scan**. Trace keeps the selected
path when available and can show up to 250 paths. You can cancel the wider
search and keep your original results. Open **Why this scan is partial**
to see how many files could not be checked, how many calls had no confirmed
destination, or where Trace reached a fixed limit. Counts cover the scan.
An unresolved call may be unrelated to the selected symbol. If files
changed since indexing, update the index and choose **Refresh callers**.
A file reference can
exist without a matching call. Dynamic dispatch, nested callbacks and
ambiguous exports may be missing.

Choose **Service map → HTTP routes** for a local scan of indexed JavaScript,
TypeScript, Python and OpenAPI 3 JSON or YAML. Search by method, route,
file, operation, Python handler or schema name. Select an entry to jump
to its call, decorator or contract verb. Matches use literal path
patterns across open projects. For generated TypeScript clients that
extend `APIResource`, search by method such as `Batches.retrieve`. The
client row shows its own path spelling beside the matching contract and
handler. Trace recognizes literal paths and supported `path` templates
with one identifier per segment. Query strings, runtime URLs and external
schema references are omitted.

Trace combines literal Flask blueprint and FastAPI router prefixes with
routes declared in the same Python module. For example, `prefix="/jobs"`
and `@router.get("/{id}")` match `GET /jobs/{id}`. Dynamic prefixes,
catch-all converters and YAML aliases stay unresolved. Check any additional
mounts or gateway prefixes in the application configuration.

If **Scan limit reached** appears, **Widen scan** raises each project's
limits from 256 files, 4 MiB and 500 sites to 1,024 files, 16 MiB and
1,000 sites for the selected protocol. The 100-site limit per file still
applies. Cancel to keep the earlier results. Refresh uses the selected
scan size until you switch protocols or leave the map.

Choose **Service map → GraphQL** to match operations, schema fields and
resolvers across projects. Search by field, operation, fragment, file or type. Trace
reads indexed `.graphql` and `.gql` documents, static `gql`, `graphql`
and `typeDefs` templates and literal `resolvers` objects. For generated
JavaScript or TypeScript document objects, search by binding name such
as `ScheduleBatchDocument`. A **Document** row links to the underlying
field, even when the operation uses an alias.

For example, if `JobBoard` spreads `...Dashboard` and that fragment selects
`upcomingJobs`, search for `Dashboard`. Open the spread or the selected
field to inspect its source. Trace rechecks every linked file first.

Trace follows root-level inline and named spreads on Query, Mutation
and Subscription. Keep fragments in the same document or use a leading
`#import Dashboard from "./dashboard.gql"` in a GraphQL file. Only fresh,
indexed documents in that project can supply imports. Each imported file
must declare its own dependencies. Dynamic templates and re-exports are
unsupported. A partial scan can indicate an unresolved fragment, ambiguous
definition, incompatible root, cycle or traversal limit. Check service
ownership when different schemas use the same names. Trace runs no GraphQL
requests.

Open **Service map → gRPC** to compare a client call with its Protobuf
contract and server registration. Search by method, message type or file.
Check the stream direction on each side, then select a source line to
inspect a mismatch. Trace reads indexed `.proto` declarations, literal
low-level calls in JavaScript, TypeScript and Python, and static Python
handler maps. For CommonJS gRPC clients built with
`grpc.makeGenericClientConstructor`, search for a binding such as
`JobsClient.watch`. A **Client stub** row opens the method descriptor
and shows the streaming mode declared by the client. This is static
evidence. Trace never calls the service or fetches imported definitions.
Other generators, dynamic paths and runtime registrations may leave gaps.

Trace normally skips dependency and build directories. To inspect published
files directly, open the extracted source directory as a separate project.

For richer **Impact** results, put an LCOV report at `coverage/lcov.info` or
pass `--lsp /absolute/path/to/server` for an installed language server that
accepts `--stdio`. Definitions, implementations and references are filtered
to indexed files. An older coverage report is marked stale. Candidate tests
are suggestions. Only operator-supplied checks execute.

### Choose where commands run

**Run task** shows the verification environment above the setup and check commands.
By default the CLI runs these commands locally with your permissions. Use a
trusted checkout. To require isolation, start Studio with a command such as

```bash
oce trace --sandbox-shell --check "node --test"
```

The flag applies to the native agent's shell, `--prepare` and `--check`.
`OCE_SANDBOX=1` or a policy with `{"agent":{"shell":{"sandbox":true}}}`
also requires isolation. For a saved launch, use the explicit flag. Trace
checks that the sandbox can start in the task worktree before dispatching
the task. If required isolation fails, commands stay blocked.

- **Linux** requires a working `/usr/bin/bwrap` and permission to create
  namespaces. The checkout is writable at `/workspace`. The network, home
  and temporary storage are private. Existing top-level `.git` and
  `.open-context` entries are masked. Git-dependent checks, links to tools
  outside the checkout and package downloads may fail.
- **macOS** uses Seatbelt to deny network access and restrict writes to the
  checkout and a temporary directory. Other host files may still be readable.
- **Windows** has no supported sandbox here. Required isolation blocks execution.

The boundary covers these commands only. Git operations, edits, model calls,
external agents and MCP servers run separately. Files and sockets in the
checkout may still expose sensitive data. An allowlist filters the first
command and cannot establish that a project script is safe.

Pause or cancel to interrupt setup or verification and skip remaining checks.
Review changes already made to the checkout before retrying. If Trace exits
during a check, the interrupted task stays paused on restart.

**Background workers.** Run task shows the cleanup behavior for local checks.
On Linux with system Python 3 at `/usr/bin/python3` and kernel support for
child adoption, Trace cleans up descendants even when a build tool detaches
and exits. On Windows, Trace uses Windows PowerShell and a Job Object. It
stops these workers on command exit, cancellation, timeout or loss of the
Trace process. Start long-lived services separately from `--prepare` and
`--check`. Other hosts use best-effort process tree cleanup. If a selected
helper cannot start, the check fails without rerunning the command.

Cleanup does not restrict access to files or the network. Required sandboxes
keep their own process handling. These checks do not manage processes
started separately by an external service, editor terminal or other agent.

### Run an autonomous task

Open **Run task** to review success criteria, choose a baseline, or require a
new regression test to fail against the original code and pass on the patch.
Start with `--workers 2` and at least one trusted `--check` to compare two
eligible models on the same Git commit. Choose a result after reviewing the
evidence. [Autopilot](TRACE-6.md#autopilot-and-intelligence) also supports
event-driven engineering rules and [background workers](TRACE-6.md#workers-and-environments).

1. Launch Trace at a trusted Git repository with at least one `--check` command.
   Use `--auto-edit` to let the agent change files without prompting for each
   edit, or leave the default approvals on. Tasks refuse `--full-auto`.
2. Select **Run task**, edit the goal and plan, and inspect the proposed scope.
   With multiple agents enabled, **Task agent** can select a model by
   readiness, time, tokens or spend. Compare at least two agents with
   three finished tasks and two ready results each in the last 30 days.
   **Balance readiness, time and spend** weights readiness at 60% and
   median time and cost at 20% each. It requires at least two thirds ready
   and measured time and spend on successful runs. Check the comparison,
   pin an agent for this task, or approve sharing the session if the
   recommendation would switch agents.
   A task started from the primary session creates a separate worktree from
   the current commit. Uncommitted files and ignored dependencies do not
   follow it. Supply a trusted command such as `--prepare "npm ci"` to run
   once per task before the first attempt, or prepare the worktree manually.
   Choose **Execution → Plan and coordinate agents** to generate up to six
   steps from the goal and indexed evidence. Assign test and documentation
   steps to other configured agents if needed. The default runs steps in
   dependency order in the same conversation and checkout. The task agent
   handles unassigned roles, implementation and repairs.

   With `--workers 2` through `--workers 4`, select **Independent steps**
   to run several ready steps together. The plan shows the groups before
   approval. Each parallel worker gets its own temporary Git worktree and
   conversation, the goal, indexed evidence and a copy of the current task
   tree, including earlier edits. Ignored dependencies stay in the task
   checkout, where setup and final checks run. Workers share your machine's
   access and network. Review each shell request carefully.

   A group waits for all its workers. Trace compares recorded edits with Git,
   checks that the task checkout still matches and combines changes as one
   checkpoint. For edits to the same existing text file, Git attempts a
   three-way merge from the shared starting version. Trace compares the
   combined Git tree with the checkpoint before touching the task checkout.
   For overlapping text edits, open **Resolve edits** from the task or
   queue. Compare both versions with the original. For each conflict, keep
   A, B, both in order, or the original lines. Choose **Review result** to
   inspect the whole file, then **Use resolution**. Trace checks the
   worktrees again before applying the group. Closing the dialog leaves
   the decision pending for up to 15 minutes and holds the worker slots.

   Pausing, expiry, ambiguous merges and competing additions or deletions
   stop the group. Inspect the retained worktrees listed in the plan before
   clearing temporary files. A dependent step sees the integrated files.
   Concurrent responses can exceed a shared spending or token threshold.
   Use daily reservations to bound outstanding model calls.
   **Review plan before edits** is on by default in this mode. Open the plan
   from Inbox to inspect assignments and prerequisites. Revise the goal
   and generate a new plan, or **Approve and run**. Regeneration keeps prior
   edits and costs. A changed checkout or conversation requires fresh review.
3. Set up to five repairs and a token threshold. On a clean direct task,
   if the first reply used no tools or only inspected the workspace,
   Trace can spend **one** repair to request the edit again. This requires edit tools and the
   same checkout, settings and conversation. A denied tool call does
   not trigger this retry. Set repairs to zero to stop immediately.
   Before checks run on a retry, its checkpoint must account for the
   entire Git diff. Unrecorded edits, including changes from shell
   commands, stop the retry for manual review. The **Task reports** view
   shows the outcome separately from verification.

   For JavaScript and Python files up to 131,072 UTF-16 code units,
   Trace can flag the line of a new syntax error after an edit. The local
   parser never runs the file. The edit stays in the checkpoint so the
   agent can correct it. This hint requires a supported grammar and a
   previously parseable file or a new file. Your checks still decide
   whether the task passes.

   Trace estimates missing
   token counts (marked ~). With `--rates trace=1=3,ollama=0=0` you can also
   set a dollar threshold using your own input and output prices per million
   tokens. The threshold covers planning, specialist turns, primary responses, summaries, delegated
   research and optional reviews. Configure rates for every participating
   agent. An exact tag rate such as `ollama:qwen3:4b=0=0` overrides the
   `ollama` rate for models selected in Agent hub. For the native agent,
   use `trace:<provider>:<model>` to override the `trace` rate. When
   `--route` is enabled, the actual tier chosen for each turn or plan
   determines the rate. A metered request without a price stops before
   contacting the model.
   Missing, incomplete or inconsistent usage stops metered work. A partial
   count can raise the token estimate, but Trace never prices an estimate.
   Task spending uses the configured input and output rates, including for
   reported cache and reasoning tokens. Provider discounts, hidden calls
   and variable fees can make the actual charge differ.
   Add `--daily-usd 2` for a shared
   project task threshold that resets at midnight UTC. Recorded charges
   survive restarts and dismissal. Add `--reserve-usd 0.25` to set aside
   $0.25 of the remaining daily allowance before each model attempt.
   `--reserve-models` sets exceptions by exact model or agent. For example,
   the following illustrative rates reserve $0.50 for one native model
   and $0.25 for every other tier. Substitute your own prices and checks.

   ```sh
   oce trace -p openai --route --check "npm test" \
     --rates trace=1=3,trace:openai:gpt-5=2=7 \
     --daily-usd 2 --reserve-usd 0.25 --reserve-models trace:openai:gpt-5=0.50
   ```

   **Task reports** shows outstanding reservations by model. Open a run to
   see model charges and the roles responsible. Each response replaces its
   own reservation with the cost calculated from reported usage. Unanswered
   requests keep their reservation until midnight UTC, even across restarts.
   Actual charges can exceed a reservation and the daily threshold.

   **Tool prices** in Run task shows fixed USD estimates per dispatch.
   For example, add the following option to the command above when the
   project provides a docs MCP server.

   ```sh
   --tool-rates mcp__docs__lookup=0.08,mcp__docs__list=0,run-command=0.01
   ```

   Use exact tool names and up to 64 prices. With a task or daily limit
   or any tool prices configured, an unpriced MCP tool or `web-search`
   stops the task before the call. Set an explicit zero for a free tool.
   Pricing `run-command` is optional. Trace records one charge after
   approval, immediately before dispatch. A denied call costs nothing.
   An attempted call still counts if the tool fails. Task and daily reports
   show totals and call counts. These estimates exclude embeddings, chat,
   setup, verification, and operations performed inside external agents or
   shell commands.

   The default is one worker per project. Use `--workers 2` through
   `--workers 4` for parallel tasks. Overlapping predicted files hold work
   in the queue. Select prerequisites to wait for their verified snapshots.
   Branches remain separate. An optional second agent receives the goal and
   patch after checks pass for advisory review. **Start after** schedules
   work in local time while the server is running. A changed Git snapshot
   blocks scheduled work until you review and resume. **After checks pass**
   can hold the task for 1–30 extra verification runs, spaced 1, 6, 24 or 168
   hours from the previous completion. These run only the trusted checks
   on the same revision. A failure or changed checkout stops monitoring.
   Review or cancel the task before making additional changes.

   For recurring edits, open **Task queue → Routines** in local Studio.
   Use the native Trace agent in suggest or auto-edit mode and supply a trusted
   `--check`. Choose a start time, 2–30 runs and a wait of 1, 6, 24 or 168
   hours after each success. Review the instructions, branch, limits and local
   commands before scheduling. Each run starts in a fresh worktree at the
   latest committed revision of the approved branch. Commands can execute code
   from future commits, so use only a trusted branch. You review and merge
   each change yourself.

   Keep Trace running. To recover waiting runs, use `--resume-scheduled`
   at launch and opt in for that routine. Overdue runs never stack. A failed
   or interrupted attempt uses its slot and pauses the series. Close sessions
   when the project reaches its session limit, then resume. Cancelling future
   runs keeps existing worktrees. Stop an active task separately in the queue.
4. Trace runs the supplied checks after edits. The checks can execute code
   from the working tree on your machine. Failed output (up to 4,000 characters)
   can go to the model. Choose trusted checks that keep secrets out of logs.
   Repeated identical failures, a changed snapshot and exhausted limits stop
   the task. Pause or cancel requests interrupt the agent. An in-flight check
   can finish before the stop takes effect.
   After checks pass in a fresh isolated session, use **Review rollback**
   to inspect the files you can restore. Trace compares the verified
   checkout with the recorded edits and refuses staged or unrelated changes.
   After restarting Trace, choose **Saved tasks → Reattach worktree**.
   If the task, original target branch and Git contents still match the
   local record, the paused task offers a fresh rollback review without
   running the agent or the checks again.
   **Roll back task** reverses the patch, verifies the original Git tree and
   cancels the task. The conversation, report and costs stay available.
5. By default, reattach and resume manually after restart. To let unstarted
   schedules recover, launch with `--resume-scheduled` and at least one trusted
   `--check`, then choose **Recover after server restart** for each schedule.
   Keep the same command, workspace, worktree, model and conversation.
   Overdue tasks can start immediately. Pausing revokes recovery. Interrupted
   work always needs review. With `--resume-scheduled`, Trace places new
   worktrees under `~/.open-context/worktrees`. Keep existing checkouts in
   their original locations. If a checkout goes missing, moves, switches
   branches or loses its Git registration, Trace pauses recovery and
   revokes restart permission. A separate clone at the same commit does
   not qualify. Choose **Review worktree** for the saved branch and path.
   Restore the original checkout there, then choose **Reattach** to inspect
   it. Resume only after reviewing your changes. Trace checks the checkout
   at recovery and again before starting work. It does not lock the filesystem.
   A project can have only one task writer at a time.

   Use `oce trace --background --resume-scheduled --check "npm test" --auto-edit`
   to keep a trusted project running after closing the terminal. The local
   supervisor retries up to three crashes in five minutes. It does not install
   a system service or launch at login. From the first workspace, run
   `oce trace --service status`, `oce trace --service url` or
   `oce trace --service stop`. Keep the returned URL private. Stop the service
   before updating Trace. Background runs require shell approvals and reject
   inline API keys. Only use trusted projects, tools and preparation commands.

   **Optional desktop sign-in** starts the supervisor for one trusted workspace
   when you log in. From that workspace, register the launch options you
   intend to use. Stop any existing instance before trying the saved profile.

   ```sh
   oce trace --service enable-login -p ollama --no-mcp --resume-scheduled --check "npm test" --auto-edit
   oce trace --service start
   oce trace --service status
   ```

   Registration alone runs nothing. Only schedules you explicitly marked
   recoverable can resume. Keep the same model, permissions, checks and
   budget settings. A changed or missing checkout needs manual review.
   The supervisor needs Node, Git, the model provider and any check tools
   available in the desktop session. Shell-only environment variables may
   be missing at sign-in. The saved profile includes the check commands
   **in plain text** under `~/.open-context/studio/<project>/service/login.json`.
   Keep credentials out of commands and model names. Trace rejects inline
   keys, endpoint overrides, `--full-auto`, extra projects and terminal access.

   To remove the sign-in entry, use `oce trace --service disable-login`.
   To end the current run as well, use `oce trace --service stop`. Both
   accept `-w` with the original absolute workspace path after a move.
   Disable and register again if the installation path or options change.
   See [platform details](TRACE-5.md#desktop-sign-in).

   Trace stores goals, task progress
   and project notes under `~/.open-context/studio`. Dismissing a task removes
   its journal and keeps the checkout. **Task reports** retains up to 200
   task summaries with per-role charges and recent verification revisions.
   Use **Review** to compare the diff inline
   or side by side, inspect the impact summary, then decide whether to land.

#### Start with an issue

In **Run task → Import issue**, choose a local UTF-8 JSON file up to 1 MiB
with up to 200 issues from one workspace. Trace accepts a single record,
an array or one response page in the following formats.

| Source | Fields to include |
| --- | --- |
| [GitLab](https://docs.gitlab.com/api/issues/) | `project_id`, `iid`, `title`, optional `description` |
| [Linear](https://linear.app/developers/graphql) | `data.issues.nodes` or `data.issue` with `identifier`, `title` and optional `description` |
| [Jira](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) | `issues` with `key`, `fields.summary` and optional `fields.description` as text or a simple Jira document |
| GitHub.com | `html_url`, `number`, `title`, optional `body`. Pull requests are excluded. |

Filter by ID or title, select one issue and inspect **Text to add**. Descriptions
are optional. Some rich text, sensitive-looking content and descriptions over
6,000 characters are omitted. Review for private details and malicious instructions
even if the filters passed. The file is read in this tab. **Add to goal** appends
the displayed excerpt to your existing text, which Trace receives for scope
estimation. Edit before starting. A started task saves its goal and shares it with
assigned agents. This import neither contacts the tracker nor updates issue status.

#### Read open issues in Studio

From a trusted Git project, launch the browser version of Studio with a
verification command and one or more sources. For example, to browse a public
GitLab.com project without signing in, use its numeric project ID.

```sh
oce trace --gitlab-issues 278964 --check "npm test"
```

| Launch option | Access in the launch environment |
| --- | --- |
| [GitLab.com](https://docs.gitlab.com/api/issues/) `--gitlab-issues PROJECT_ID` | Public projects work anonymously. Optional OAuth access via `OCE_GITLAB_ACCESS_TOKEN`. |
| [Linear](https://linear.app/developers/graphql) `--linear-issues TEAM_UUID` | OAuth access via `OCE_LINEAR_ACCESS_TOKEN`. |
| [Jira Cloud](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/) `--jira-issues CLOUD_UUID/PROJECT_KEY` | OAuth access via `OCE_JIRA_ACCESS_TOKEN`. |

Use read access and keep credentials out of project files and prompts.
Live sources require authenticated Studio on loopback with one Git project and
worktrees enabled. Anyone with full Studio access can read these sources.
Use a separate launch for each account. Import is read-only. An enabled
engineering rule can also poll its connected source. To draft and post a
reviewed issue comment, enable `--issue-comments` with the appropriate
tracker permissions. Verify the destination and text before confirming.
See [events and tracker updates](TRACE-6.md#events-and-tracker-updates).

In **Run task → Import issue**, select a source. Trace requests the 30 most
recently updated open issues, subject to a 1 MiB response limit. Search filters
this page. Confidential GitLab issues are skipped. Review the quote, opt in to
the description if needed and choose **Add to goal**. You can link up to six
issues. Only include text you're comfortable sharing with the assigned agents.

Studio checks the latest page at addition and submission. For a changed issue,
choose **Review** to compare the quotes. A closed or missing issue blocks
submission until you remove the quote or unlink an edited excerpt. Unlinking
preserves your draft. [Jira search](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/)
may lag recent edits. After submission, the task keeps the goal text. Scheduled
runs use that text without another tracker check.

#### Reuse an agent profile

In **Run task**, choose the agents, execution mode and limits you want to reuse.
Open **Profiles and skills → New profile**. Give it a name and add text
instructions, load a Markdown file such as `SKILL.md`, or copy a skill from
another saved profile. A copy is independent of its source.

**Include in** controls when Trace adds the skill to a new prompt. Existing
skills use **All stages**. Choose one or more of **Plan**, **Implement**,
**Tests**, **Docs** and **Repair** to narrow delivery. Direct tasks offer
implementation and any enabled repairs. Reviewed plans use the role of
each step, even when one model handles several roles. A docs-only skill
stays unused on plans with no docs step. A repair receives repair and
all-stage skills. The independent reviewer receives the goal and diff.

**Add reference** attaches a snapshot of a Markdown, text or JSON file to
that skill. Expand the filename to check its contents. Changes to the original
file never update a saved reference. Remove it and attach the new version to
replace it. Each project supports 40 profiles with six skills each and up to
three references per skill. Instructions and reference contents share the
8,000-character limit per skill and 12,000-character limit per profile.
Reusable plans require review before edits.

**Save profile** stores this setup on the Studio host under the current
project. **Use profile** applies it to one task. Check the recipients, limits
and instructions, then enter the goal and start the task separately.
**Clear profile** returns to the manual setup. Stage choices control prompt
assembly. Earlier turns, generated plans, replies and edits can carry
information across stages. Never include credentials, confidential material
or untrusted text. Trace sends references as data and installs no scripts.

**Export JSON** includes settings, stage choices, skill text and reference contents. Goals,
schedules, approvals, check commands and local model bindings stay behind.
On another project, use **Import profile** to review the local recipients
and the complete text before installation. An agent ID can point to a
different local setup. Verify it before using the profile.

Finish or cancel outstanding tasks before editing or removing their
profile. A changed version or model blocks reuse until reviewed. In
**Task reports**, choose **Profile version** to inspect checks, costs,
repairs and rollbacks together. Reports keep the profile version and
skill names after profile removal. Automatic task routing excludes
profile-assisted runs from its single-agent comparison.

#### Compare two agent runs

[Trace 6 measurements](eval/agent/results/trace6/README.md) include importable
reports, tool access, failures, context estimates and Studio timings.

Save two `oce eval-agent --json` reports and open **Task reports → Compare
benchmarks**. Choose the same model and task suite. Studio pairs the tasks
by ID and separates timeouts, agent errors and failed checks. Totals cover
every attempt. Time and token differences cover only tasks both agents
passed. For a loopback Ollama server, see the [paired OpenCode
walkthrough](eval/agent/README.md#compare-trace-and-opencode-locally).

To check what a harness can do unattended, open **Inspect tool access**
and choose a [local permission report](eval/agent/README.md#check-unattended-tool-access).
Studio distinguishes tools that ran, waited for approval, were absent from
the request or went untested. Loading a report never enables a tool.

#### Add verification plugins

Open **Plugins** in authenticated loopback Studio in a Git project with parallel sessions enabled. Choose a bundled check
for change size, companion tests, debug statements, schema notes or source syntax. To
offer additional checks, pass a local JSON file at launch. For example,
from the Trace checkout:

```bash
oce trace --plugin-catalog examples/trace-plugins.json --check "npm run typecheck"
```

Review the source, version, rules and permissions. **Install and enable**
pins a copy on the Studio host for this project. A missing catalog leaves
installed rules active. Use **Refresh catalog** to review updates. Increase
the integer version when modifying a rule. Updating enables the new version
after fresh approval. Disable a check to keep its settings, or remove it
to delete the installed copy. Changing the plugin set clears existing
verification results. Finish or cancel running and scheduled tasks first.

The [sample catalog](examples/trace-plugins.json) shows how to combine rules.
Trace evaluates these rules locally on the same Git snapshot as Review.
Renames count as a deletion and an addition. Binary files count toward the
file limit and contribute no text lines.

| Rule | Reads | When it blocks a change |
| --- | --- | --- |
| `limit` | File and line counts | The chosen metric exceeds `max`. Use `files`, `added`, `deleted` or `churn` (added + deleted). |
| `companion` | Changed paths and deletion status | A file with a `when` suffix changes and no file with a `require` suffix is added or edited. A companion file cannot trigger its own requirement. |
| `avoid` | Added text lines | A line contains any listed case-sensitive literal, including in a comment. |
| `syntax` | Paths and full contents of changed JavaScript, TypeScript and Python sources | Tree-sitter reports a parse error. The rule takes no parameters. |

Enable **Source syntax** to check the exact Git blobs under review, including
new files. Trace reports the first error line per file for up to eight files
and a count of any others. It parses the entire changed file, so an existing
error can block a new edit. Deleted files and other languages are skipped.
This check runs locally without executing source code. Keep your build and
tests enabled to catch type errors and incorrect behavior.

The parser accepts up to 64 regular UTF-8 source files, 128 KiB each and
2 MiB total. Missing grammars, oversized inputs and symlinks stop verification.
Checks needing source access stop at protected or excluded paths.
Plugin results contain counts, rule outcomes and any syntax error locations. A failed rule stops
Autopilot for review before another model call. Launch-time commands
are still required for tasks.

Catalogs contain data only. Trace accepts up to 64 entries in a regular
UTF-8 file up to 256 KiB, six rules per entry and 16 installed checks per
project. It rejects unsupported fields, scripts and duplicate IDs. The
digest identifies the reviewed content and source type. It cannot establish
who authored the catalog. Review files from trusted sources.

### Review and verify in Studio

In a Git repository, launch Studio with the checks you require for this project.
For example, in a Node project with dependencies installed in the checkout:

```bash
oce trace --check "npm run typecheck" --check "npm test"
```

- Select a task starter or **Revise in composer** on an existing plan. The
  composer keeps a separate draft for each session while the page is open.
- Open **Review** to see the working tree, including new files and commits
  made on a parallel branch. Only verified Trace branches can land.
- **Run checks** runs Git's whitespace and conflict-marker check plus the
  commands supplied at launch, in order, in that session's checkout.
  Enabled project plugins follow. Without plugins or `--check` flags
  only Git runs. Commands can execute project code.
  Use trusted repositories and prepare dependencies in each worktree.
- Expand each result to see its output. **Land changes** requires a passing
  result for the exact Git snapshot. If files or the target commit change,
  refresh and repeat verification. Update a branch that is behind the target
  before landing. Only Git-visible files are checked for changes.

- For live feedback from up to four reviewers, start Studio with `--review-port`.
  See [Review a diff together](#review-a-diff-together) for pairing and access.
- To request independent feedback, choose **Review → Peer review** in
  authenticated local Studio. Select the exact lines to include, preview
  them, then save the review JSON. Check the paths and text for sensitive
  data. The filters do not catch everything. Use a trusted channel to share
  the file. Keep your Studio URL and session credentials private.
- A reviewer can use **Save offline viewer** in their own copy of Studio
  under **Peer review → Feedback**. Open the saved HTML in a browser and
  choose the review JSON. Select lines to annotate, enter a display name,
  review the notes and save the feedback JSON. Unsaved notes live in that
  tab. Only open viewer software from a trusted installation.
- Back in **Peer review → Feedback**, open the returned JSON file, verify
  the sender independently and preview the comments before importing.
  Display names are self-reported. Feedback cannot approve, run or land
  changes. New replies require the original checkout, revision and selection.
  **Forget** removes local feedback and disables future imports for that
  selection. It cannot revoke copies you already shared.
- In inline review, comment on an added or removed line to draft feedback.
  Revert a text hunk on an isolated branch after confirmation. The server
  checks the patch revision and the file contents, then invalidates checks.
- Add `--git` for **Source control** in trusted repositories. Git hooks and
  checkout filters can run on your machine. The panel is unavailable under
  shell restrictions, required sandboxing or disabled edits. Switch to an
  existing local branch by opening a separate worktree. The current draft,
  index and working files stay in place. Closing this session keeps the branch.
  Branches checked out outside Trace stay with their existing checkout.
- Stage and unstage files or individual text hunks. In a merge conflict,
  choose current, incoming or both for each block, inspect the result and
  explicitly stage the resolution. Resolve binary conflicts, deleted files and
  rebases in a terminal. Protected paths require local review. The commit
  action covers the staged index. **Undo local commit** is for the most recent
  unpublished, single-parent commit made from this panel in this session.
  It preserves staged and working changes. Trace checks remote-tracking refs
  locally, so verify publication status yourself first.
- Trace compares each local commit with the staged tree and expected parents.
  If a hook changes the commit or leaves other changes staged, inspect
  `git show` and `git status`. Trace disables Undo for that commit.
  Verified landing also checks both branches, the merge parents, the resulting
  tree and both checkouts. If Git already merged and a check fails, Trace
  keeps the session open. Inspect both checkouts before any further merge.
  These checks detect changes after Git runs. They cannot prevent hook side
  effects or undo changes to local history.
- `--github OWNER/REPO` enables a single project's GitHub panel through a
  previously authenticated `gh`. Issues and PR feedback become editable
  drafts. Publishing requires explicit confirmation. It pushes a new branch
  with a snapshot commit to that repo and opens a draft PR. Check the diff
  for sensitive files first.
- In GitHub, expand a pull request and choose **Review pull request**.
  Review changed lines, add inline comments and choose an outcome. Before
  submitting, confirm the repository, PR, revision and summary. Comments
  and the decision go to GitHub under your signed-in account. Trace disables
  approval for draft or partial diffs, checks for changes before sending and
  pins the review to a commit. A remote update can still race submission.
  Check GitHub if the outcome is unclear. Unsent feedback lives in this dialog.

#### Watch a pull request

Expand the PR in GitHub and select **Watch CI**. The default watch only
reads check results. Trace polls every 45 seconds for up to 30 minutes.
A changed head or base, a closed PR, an inconclusive result or a read error
stops the watch. Up to four watches run while the server is open.

For a trusted PR from the same repository, start Trace on its exact base
branch and commit with `--git --github OWNER/REPO --check "npm test"`.
Choose a check that exercises the failing code. Enable **Repair a failure
locally**, inspect setup and check commands, set the attempt and token
limits and type the displayed eight characters of the head commit. This
authorizes running code on your machine. A worktree separates files but
the commands can still access your account's files, environment and network.
Local check output can reach the configured model.

Once checks finish with a failure, Trace can fetch the missing commit and
open one repair task on a new branch at the reviewed head. Trace runs your
local checks before calling a model. A passing local run stops the task.
A local failure may have a different cause than the remote failure. Inspect
the local evidence and rerun results before using any patch. Trace rechecks
GitHub between stages. Changes during a command or model call can take
effect before Trace notices them. Use **Stop watch** before dispatch and
task controls afterward. Restarting Trace ends the watch and its repair
authorization. The CI workflow leaves the patch for local review without
pushing, merging or posting to GitHub.

#### Inspect a running application

Install the optional Playwright peer alongside Trace and run
`npx playwright install chromium`. Use a trusted, running loopback app.

```bash
oce trace --inspect-app http://127.0.0.1:3000
oce trace --inspect-static web/index.html
oce trace --inspect-server "node app.cjs" --inspect-build "node build.cjs" --inspect-path /jobs
oce browser-test http://127.0.0.1:3000 --mobile --click "Save" --expect "Saved"
```

In **Local preview**, inspect a fresh desktop or mobile capture and select
a marked element to draft a comment. The inspected URL is fixed at launch.
The smoke test supports repeated button clicks by accessible name and fails
on missing expected text, load errors, page exceptions or horizontal overflow.
These checks use a fresh browser context and block cross-origin HTTP requests.
They test the server at that URL, which may differ from a task's worktree.

Developers can exercise the full browser flow after `npm run build` with
`node scripts/check-studio.cjs` (requires Playwright and Chromium). It uses
a temporary Git repository and a local streaming model fixture.

### Bring in a conversation from another agent

In authenticated loopback Studio, open **History → Imported conversations**,
or find **Import conversations from other agents** in the command palette.

1. Choose a local OpenCode session export (JSON), Codex rollout (JSONL
   with display events) or Claude Code transcript (JSONL with user and
   assistant messages). Trace only reads the file you choose.
2. Search the preview and select the messages to keep. Review the entire
   selection, including messages outside the current search. **Save import**
   sends only the chosen messages, positions, roles, source label and title
   to the project journal. Search saved imports by title, source or message.
3. To use an excerpt, open the saved copy, select messages and inspect the
   exact quote. **Add to draft** appends to an unsent prompt. Trace replaces
   `@` with `[at]` to prevent file mentions. Edit or discard before sending.

Treat the content and its author labels as untrusted. Imports exclude tool
records and reasoning blocks and filter common secret patterns. Private
text and misleading instructions can still appear. Check each message
before saving it and before sending a quote to a model. Imported records
stay separate from native sessions and have no tools or checkpoints.
Removing an import leaves existing copies in drafts or conversations.

Files must be UTF-8 and at most 16 MiB, with up to 50,000 records and
2,000 readable messages. The project can hold 50 imports. Each can contain
up to 200 messages and 256 KiB. The draft quote limit is 12,000 characters.

### Review a diff together

In a Git project, start Studio with a separate port for live review.
For two browser profiles on one machine, run

```sh
oce trace --review-port 4872
```

For a remote reviewer, use a trusted private forward to the same loopback
port or add `--review-origin https://review.example.net` with your own dedicated
HTTPS origin. Forward only that origin to `127.0.0.1:4872`, keeping the browser's
Origin and Authorization headers. Keep caching and request logging off. The
proxy can see the code and discussion. Trace does not set up a tunnel.
Keep Studio, phone access and live review on separate ports and origins.
Never share your Studio URL.

1. In **Review → Peer review**, select lines and choose **Preview selection**.
   Inspect every path and line. **Invite reviewer** opens a private review.
   To share one discussion with several people, check **Group review** first
   and select **Start group review**. Everyone you admit, including later
   arrivals, can see the selected excerpts, reviewer names and earlier messages.
   Private reviews cannot be converted to group reviews.
2. Share the single-use link privately. The reviewer enters a display name.
   Get the six digits from them through a trusted channel. Enter the digits
   in Studio within two minutes and choose **Share for 15 minutes**. This
   confirms the browser. Names are self-reported. Decline unexpected requests.
3. In a group, expand **Reviewers** and choose **Invite another**. Each person
   needs a new link and separate confirmation. Up to four browsers can join
   over the life of the room. Reviewer numbers and names stay attached to
   their comments after they leave. Choose **Remove** to revoke one browser.
4. Select a line to comment or reply. Use **Next open** to move between
   threads. The author can resolve and reopen them. Live comments stay in
   the author's local review history and never enter the agent's prompt.
   Each discussion allows 60 messages of up to 1,000 characters each.
5. Choose **End review** to revoke everyone’s access. Keep the tabs open.
   Rooms expire 15 minutes after the first approval. Inviting others never
   extends the deadline. After 20 seconds offline, a reviewer loses access.
   The author going offline ends the room, as does a private reviewer leaving.
   A changed checkout, changed excerpt selection or busy session ends access
   on revalidation. Saved copies remain with recipients.

Open **Peer review → Feedback** to read saved comments, resolve an open
thread or forget the discussion. Earlier revisions show comments without
pulling in new source text. Starting a new room creates a separate discussion.

### Follow a session from your phone

Use a browser or the [native Android and iOS companions](mobile/README.md). The native apps can request private background alerts with a separate progress-only grant in Studio.

Phone access is off by default. Use a trusted private connection to a
**separate loopback port**. Never forward the Studio port or share its URL.

```sh
oce trace --phone-port 4871 --phone-origin https://trace-phone.example.net
```

Replace the example origin with your own private HTTPS reverse proxy
origin. Forward only that origin to `127.0.0.1:4871` on the Studio host,
preserving the browser's Origin and Authorization headers. Use a dedicated
origin without other apps, request logging or caching of private data.
The proxy handles sensitive data, including file excerpts if enabled.
Trace does not provision the proxy, publish a tunnel or listen on the LAN.
If you already forward the same loopback port from your phone to the
Studio host, omit `--phone-origin` and use the phone's `127.0.0.1:4871`.

1. In the session to follow, choose **Phone access → Create invitation**.
   Scan the one-use QR within 90 seconds. Give the device a name.
2. Compare both six-digit codes. Decline an unexpected request even when
   the device name looks familiar. Confirm in Studio within 60 seconds.
3. Choose 5, 15 or 60 minutes. The default shares the current phase,
   turn, activity labels and counts. Prior messages are never replayed.
   You can separately share new model responses or review one-time edits.
   Either can expose private information. Filtering is best effort.
4. For an eligible replacement, compare the old and new text, tap
   **Allow once**, then **Confirm edit**. An edit expires on the phone after
   60 seconds. Changed files, ambiguous replacements, shell commands,
   deletions, new files and task approvals need desktop review.

One phone can connect to one session at a time. Use **Phone connected →
Revoke phone** in Studio or **Disconnect** on the phone. Access also ends
on reset, mode change, rewind or session removal. Normal connections expire
after 25 seconds without a phone update. Keep the tab visible. A separate
progress-only grant lets the phone reconnect until expiry and blocks both
model responses and edit approvals. After expiry or reload, pair again.

### Share live metrics with a local tool

Open **SDK access → Start pairing** in the session you want to share.
Run the displayed `oce observe` command on the Studio host within 60 seconds,
or pass the one-use port to the TypeScript SDK below. The client connects
to a separate listener on `127.0.0.1`. It never needs the Studio control
token.

```ts
import { observeTrace } from "@dhaxor/open-context";

async function monitor(port: number, signal: AbortSignal) {
  const feed = observeTrace({
    port,
    signal,
    name: "Build dashboard",
    scopes: ["usage", "retrieval"],
  });
  for await (const item of feed) {
    switch (item.type) {
      case "pending": console.log("Compare in Studio", item.code); break;
      case "connected": console.log("Approved metrics", item.scopes); break;
      case "status": console.log("Turn", item.turn, item.phase); break;
      case "usage": console.log("Output tokens", item.outputTokens); break;
      case "retrieval": console.log("Search hits", item.hits); break;
      case "closed": console.log("Disconnected", item.reason); break;
    }
  }
}
```

Compare the six digits shown by your local tool and Studio. The client
supplies its own name. Decline unexpected requests or mismatches.
Select the metrics you want to share and a duration of 5, 15 or 60 minutes.
After approval the client gets the current phase and turn number, then live
updates. All optional permissions start unchecked.

| SDK scope | CLI flag | Extra data |
| --- | --- | --- |
| `usage` | `--usage` | Input and output token counts when reported |
| `tools` | `--tools` | Tool success and duration when available |
| `retrieval` | `--retrieval` | Search latency and counts of hits, graph additions and dropped chunks |
| `checkpoints` | `--checkpoints` | Checkpoint turn, number of files touched and rewind availability |

`oce observe` writes one JSON object per line to stdout and comparison
instructions to stderr. A tool can request a subset or omit every flag.
Check the `connected` event for the granted subset. This feed has no
history, paths, prompts, file contents, tool names or tool output. It
cannot approve actions or control the agent. One observer can connect
per project at a time.

Closing the dialog keeps the connection open. Choose **Manage → Revoke
access** to stop future updates. Already received data may be retained.
Clearing or replacing the session, stopping Studio, expiry or disconnect
also ends the feed. Pair again to reconnect. A lost connection can throw
instead of producing a final `closed` event.

### Follow a local session from TypeScript

Use `TraceObserver` to show activity in a trusted local tool. Provide the port
and the running Trace server's token through your own process configuration.
The observer only issues GET requests to 127.0.0.1 and refuses redirects.
The token itself can control the agent. Keep it private. Events and checkpoint
labels can contain source code and prompts.

```ts
import { TraceObserver } from "@dhaxor/open-context";

async function watch(port: number, token: string, signal: AbortSignal) {
  const trace = new TraceObserver({ port, token, project: 0 });
  const { sessions } = await trace.overview(signal);
  const active = sessions.find(s => s.active);
  if (!active) return;
  const { cursor } = await trace.session(active.id, signal);
  for await (const { seq, event } of trace.events(active.id, { since: cursor, signal })) {
    console.log(seq, event.type);
  }
}
```

Omit `since` for a snapshot at sequence 0 followed by retained events.
For a reconnect, pass the last processed sequence to `events` or poll
`since(id, cursor)`. If history expired, catch `TraceCursorError`, refresh
`session(id)` and `checkpoints(id)`, and restart from the new cursor.
Keep cursors scoped to the same server process, project and session.
Break out of the loop or abort the signal to disconnect.

### Troubleshoot local setup

Run `oce doctor` or `oce doctor --json` for an offline check of the runtime,
SQLite, vector support, Git, the index, provider settings and MCP configuration.
It does not contact a model or start MCP servers. Use `oce status` for
index coverage and `oce index --incremental` to retry missing files.

When a populated store needs a different model or search mode, the one-shot
`oce index` command builds a temporary replacement before copying it into
the live database in a SQLite transaction. Allow disk space for both indexes.
A failed build leaves the old index available under its previous settings.
This staging behavior does not apply to long-running watchers or the extension.

### In the terminal

Bare `oce` opens the same workspace full-screen in your terminal: the same
evidence rail (from 100 columns wide, or <kbd>Ctrl</kbd>+<kbd>R</kbd>), the same
checkpoint gutter, the same approvals. <kbd>Esc</kbd> or <kbd>Ctrl</kbd>+<kbd>C</kbd>
interrupts a run; <kbd>Ctrl</kbd>+<kbd>C</kbd> twice or `/exit` quits. Pipes,
`--print`, and dumb terminals fall back to the classic line-by-line REPL, which
you can also ask for with `oce --classic`.

### As a desktop app

`desktop/` wraps Trace in an Electron shell with private desktop alerts,
an application menu and `trace://` deep links. Configure interruption
preferences, quiet hours and reminders in **Inbox → Alerts**. From the
repository root, run `npm ci`, `npm --prefix desktop ci --ignore-scripts`,
`node desktop/node_modules/electron/install.js`, `npm run build` and
`npm run desktop`. Select a trusted Git project. In **Run
task**, choose a verification command and review it before starting a task.
See [desktop setup and packaging](desktop/README.md) for requirements,
custom checks, portable builds, signed installer workflows and verified updates.

### The classic REPL

`oce --classic` streams styled output, shows each tool call with a live spinner and timing, and — before any file edit or shell command — prints a **diff/command preview and asks for approval** (`y` / `a`lways / `n`). Ctrl+C interrupts the current run without quitting the session.

**Approval modes** (as in the other leading coding CLIs):

- default (`suggest`) — every edit and shell command asks first
- `--auto-edit` — file edits apply automatically; shell still asks
- `--full-auto` — nothing asks (for containers / CI)

Switch mid-session with `/mode`. Interactive sessions have the edit and shell tools available behind approvals; the non-interactive `--print` path keeps them opt-in via `--allow-edits` / `--allow-shell`.

**Slash commands:** `/help` `/reset` `/compact` `/plan` `/diff` `/usage` `/tools` `/mode` `/sessions` `/resume` `/exit`.

**Sessions persist automatically** to `.open-context/sessions/`. `oce --continue` resumes the last conversation in the workspace; `oce --resume <id>` restores a specific one (list them with `/sessions`).

**Harness features:**

- **Plan tracking** — the agent maintains a live step checklist for multi-step work, rendered as you watch.
- **Sub-agent delegation** — broad explorations run in a scoped read-only child agent, so their large intermediate output never floods the main context.
- **Summarizing compaction** — when history gets long, older turns are condensed into a context note *by the model* rather than dropped, so decisions and file paths survive; force it with `/compact`.
- **Environment awareness** — platform, git branch/status, date, and index stats are injected into the system prompt.
- **Cost + parallelism** — every turn ends with a stats line (steps, tool calls, token usage, wall time); read-only tool calls in a turn run in parallel, while any turn with an edit or shell call stays strictly ordered.
- `--route` sends each query to a cost-appropriate model tier; `--memory` remembers codebase insights across sessions; `--audit` logs runs to the tamper-evident audit log.

Non-interactive use for scripts and CI:

```bash
oce --print "where is the auth middleware defined?"           # one answer, then exit
oce --print "list the exported symbols in src/core" --json     # {answer, stats, toolCalls}
```

The programmatic API mirrors all of this: `defaultAgentTools({ context })` stays read-only unless you pass `includeEdits`/`shell`/`plan`/`delegate`, and `ContextAgent` accepts `hooks` (a `PermissionManager` composes in here), `compaction`, and `environmentProvider`.

### 5. Connect to Claude / Cursor via MCP

One command writes the config your client reads, merged into the servers already there:

```bash
oce mcp install claude-code      # .mcp.json in this project (--scope user: every project)
oce mcp install cursor           # .cursor/mcp.json
oce mcp install vscode           # .vscode/mcp.json (Copilot agent mode)
oce mcp install windsurf         # ~/.codeium/windsurf/mcp_config.json
oce mcp install claude-desktop   # claude_desktop_config.json
oce mcp install                  # list them; --print previews, --remove undoes
```

Or run the server yourself:

```bash
oce mcp --workspace ./my-project

# Or serve a shared HTTP endpoint (e.g. one index for the whole team):
oce mcp --workspace ./my-project --http --port 8940 --auth-token "$TOKEN"
```

The MCP server indexes the workspace on startup and then **watches for changes**, so the index stays live without a manual re-index. You can run `oce index` beside it: the server moves to the new index when that is finished. Pass `--no-watch` to disable the watcher. If the OS runs out of native file watches, Trace switches to polling. Polling can cost more CPU on large trees. If the switch happens during an active session, run `oce index` to catch changes made during the switch. (The MCP handshake is established before indexing begins, so the first index of a large repo won't block your client from connecting.)

In HTTP mode the server speaks MCP's Streamable HTTP transport, binds to loopback by default, answers `GET /health`, and — when `--auth-token` (or `OCE_MCP_AUTH_TOKEN`) is set — requires `Authorization: Bearer <token>` on every request.

Then add to your MCP config:

```json
{
  "mcpServers": {
    "open-context": {
      "command": "oce",
      "args": ["mcp", "--workspace", "/path/to/project"]
    }
  }
}
```

### 6. Or use the VS Code extension

The `extension/` folder ships a full VS Code experience on top of the same
engine: a sidebar **chat** grounded in your index (streaming, markdown,
code-block copy/insert/apply), **agent edits** with per-file diff /
undo / redo and a per-turn "undo all", **quick search**
(<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd>), auto-indexing on save, and an
**index health panel** for debugging retrieval. Each platform package carries
one Node-API SQLite binding, which runs on every VS Code from 1.103 and on
remote hosts (SSH, WSL, Codespaces) — see
[`extension/PUBLISHING.md`](extension/PUBLISHING.md) for the support matrix,
or build your own VSIX:

```bash
cd extension && npm ci --ignore-scripts
npm run package -- linux-x64   # → ../artifacts/open-context-engine-linux-x64-<version>.vsix
```

## 📖 Usage Guide

### CLI Reference

```bash
oce <command> [options]

Commands:
  index [workspace]      Index a codebase (default: the current folder)
  search <query>         Search the indexed codebase
  watch [workspace]      Index, then keep the index live as files change
  status                 Show index health, search mode, policy and license
  clean                  Delete the index (sessions, memories and audit logs stay)
  setup                  List free models and save your choice
  map                    Print an outline of the codebase for any LLM
  mcp                    Start MCP server (stdio, or --http for a shared endpoint)
  agent                  Start interactive agent (auto-indexes on startup)
  trace                  Open the agent workspace in your browser
  review                 Review a diff with the agent, for CI
  memory                 Show and manage what the agent remembers
  eval                   Score retrieval quality against a labeled query set
  eval-agent             Score the coding agent against labeled tasks
  multi-search <query>   Search several repositories at once (Team)
  push-index <dest>      Publish the index as a team artifact (Team)
  pull-index <src>       Install a team index, re-embed only local changes (Team)
  bench                  Benchmark parse/chunk throughput on this workspace
  policy                 Show the effective policy (user + workspace + org lock)
  audit                  Inspect / verify the tamper-evident audit log
  activate <key>         Activate a Team/Enterprise license
  license / deactivate   Show or remove the active license

Options:
  -w, --workspace <path>   Project root, an existing folder (default: cwd)
  -p, --provider <name>    Embedding provider: voyage | openai | ollama | local | none (keyword search)
  -m, --model <model>      Embedding model name
  --api-key <key>          API key (falls back to env vars)
  --store-path <path>      Custom store directory (default: .open-context/)
  --max-file-size <bytes>  Skip files larger than this
  --chunk-size <lines>     Lines per chunk (default: 80)
  --chunk-overlap <lines>  Overlap between chunks (default: 15)
```

### Programmatic API

```typescript
import { OpenContext, ContextAgent, defaultAgentTools } from "@dhaxor/open-context";

// 1. Create and index
const ctx = await OpenContext.create({
  workspaceRoot: "./my-project",
  embedding: {
    provider: "voyage",
    model: "voyage-code-3",
    dimension: 1024,
    apiKey: process.env.VOYAGE_API_KEY,
    batchSize: 32,
  },
});

await ctx.indexWorkspace();

// 2. Search
const results = await ctx.search("authentication middleware flow");
console.log(results);

// 3. Agent with tools
const agent = new ContextAgent({
  provider: "openai",
  model: "gpt-5.4",
  apiKey: process.env.OPENAI_API_KEY,
  tools: defaultAgentTools({ context: ctx, includeEdits: true }),
  // Optional harness features:
  maxParallelTools: 4,                       // read-only tool calls fan out concurrently
  hooks: {
    preToolCall: (tc) => tc.name === "remove-file"
      ? { behavior: "deny", reason: "deletions are reviewed manually" }
      : { behavior: "allow" },
    postToolCall: (_tc, result) => result.replaceAll(process.env.HOME!, "~"),
  },
});

const answer = await agent.run("How does the auth middleware work?");
console.log(answer);
console.log(agent.getLastRunStats());        // steps, tool calls, token usage, duration
const saved = agent.exportSession();          // persist; importSession(saved) restores

// 4. Cleanup
ctx.close();
```

Start your program with `node --liftoff-only` if it indexes TypeScript,
JavaScript, C++, Ruby, Kotlin or Swift. Without it, Node spends seconds to
minutes optimizing the parser, and Node 24 can run out of memory on Swift. The
CLI does this for itself; the library leaves your process's V8 flags alone.

### MCP Server Integration

```typescript
import { runMCPServer } from "@dhaxor/open-context";

await runMCPServer({
  workspaceRoot: "./my-project",
  embedding: { provider: "voyage", model: "voyage-code-3", dimension: 1024, batchSize: 32 },
});
```

Exposed MCP tools:
- `codebase-retrieval` — Natural language search over code
- `list-files` — Browse indexed files with filters
- `read-file` — Read file contents with optional line ranges
- `find-symbol-definition` — Exact-name lookup of where a function, class, type, constant or class field is defined
- `find-symbol-references` — Every indexed usage site of an identifier
- `repo-map` — Compact map of the codebase: files with the symbols they declare
- `index-status` — Whether the index is complete (and which files failed, and why), chunk and file count, search mode, embedding model
- `memory_remember`, `memory_recall`, `memory_forget` — Notes that survive across sessions

## 🏗️ Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                        Open Context Engine                   │
├─────────────────────────────────────────────────────────────┤
│  CLI / API / MCP / Agent                                     │
├─────────────────────────────────────────────────────────────┤
│  HybridRetriever                                             │
│  ├── Vector Search (sqlite-vec)                              │
│  ├── BM25 Search (SQLite FTS5, porter-stemmed)               │
│  ├── Reciprocal Rank Fusion + symbol/editor/recency boosts   │
│  ├── Optional Re-ranking (Voyage / Cohere)                   │
│  └── Graph Expansion (callers/callees via code graph)        │
├─────────────────────────────────────────────────────────────┤
│  AstChunker + CodeChunker                                    │
│  ├── Tree-sitter parsers (TS, JS, Py, Go, Rust, Java, C#)   │
│  └── Boundary-aware fallback chunking                        │
├─────────────────────────────────────────────────────────────┤
│  Embedding Providers                                         │
│  ├── Voyage Code-3 (recommended)                             │
│  ├── OpenAI text-embedding-3-*                               │
│  ├── Ollama (local, nomic-embed-text)                        │
│  └── Local (in-process ONNX, optional package)               │
├─────────────────────────────────────────────────────────────┤
│  SqliteStore                                                 │
│  ├── chunks (metadata)                                       │
│  ├── chunks_vec (vector index — skipped in keyword-only)     │
│  ├── chunks_fts (full-text index)                            │
│  ├── graph_edges (import/call/definition graph)              │
│  └── files (index state)                                     │
└─────────────────────────────────────────────────────────────┘
```

## ⚙️ Configuration

### Embedding Models

| Provider | Model | Dimension | Best For |
|----------|-------|-----------|----------|
| **Voyage** | `voyage-code-3` | 1024 | ⭐ Code retrieval (recommended) |
| OpenAI | `text-embedding-3-large` | 3072 | General purpose |
| OpenAI | `text-embedding-3-small` | 1536 | Speed + cost |
| Ollama | `nomic-embed-text` | 768 | 100% local via an Ollama server |
| Local | `jina-embeddings-v2-base-code` | 768 | 100% local, in-process, code-tuned — no key, no server |
| Local | `all-MiniLM-L6-v2` | 384 | 100% local, in-process, smallest/fastest |

The `local` provider needs the optional `@huggingface/transformers` package (`npm install -g @huggingface/transformers`), and is the default once that is installed. Models download once into `~/.open-context/models` (override with `OCE_MODEL_DIR`) and run offline afterwards.

### Agent LLMs

`openai`, `anthropic`, `google` (Gemini, streaming + tools), `ollama` (fully local — `oce -p ollama --llm-model qwen2.5-coder:7b` needs no API key), and `custom` (any OpenAI-compatible endpoint via `--llm-base-url`, or `llm.baseUrl` in your own config file). With `-p ollama` for the LLM, `--embedding-provider local` for embeddings, and `reranker: { provider: "local" }`, the **entire stack runs offline** — index, search, rerank, and agent.

### Config file

Persistent settings live in `~/.open-context/config.json` (user) and `<workspace>/.open-context/config.json` (project — commit it). Flags and env vars always win. API keys are deliberately rejected in config files; use env vars. `oce setup` writes the project file, `oce setup --global` the user file. OCE also writes `.open-context/.gitignore`, so that git is offered only that file, `config.json` and the policy files, not the index.

```jsonc
{
  "embedding": { "provider": "local", "model": "jina-embeddings-v2-base-code" },
  "llm": { "provider": "ollama", "model": "qwen2.5-coder:7b" },
  "search": { "topK": 20, "minScore": 0.15 },
  "chunkSize": 80
}
```

A project's file can only point requests at the provider's own address, or, for `ollama` and `custom`, at a server on this machine. Your key and code would go wherever it says, and a cloned repository brings its own file. To let projects use another address, such as your team's proxy, list it in your own `~/.open-context/config.json`, or set `OCE_TRUSTED_BASE_URLS` (comma separated) in CI:

```json
{ "trustedBaseUrls": ["https://llm.example.com/v1"] }
```

Without that, `oce` stops and names the address before it sends anything. An address in your own file, a flag or an environment variable needs no permission.

A saved model and address count only for the `provider` named next to them, so one provider's key never goes to another's server. If `llm` names no provider, they are used for `openai` and `custom`, unless the address is another provider's own, such as Groq's. An `embedding` address needs its provider next to it; without one, `oce` asks for it instead of guessing.

#### Your MCP servers, in the agent

`mcpServers` in the **user** file gives `oce agent`, `oce trace`, and the VS Code agent the tools of the MCP servers you already use, in the shape every client uses:

```jsonc
{
  "mcpServers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "${env:GITHUB_TOKEN}" } },
    "linear": { "url": "https://mcp.linear.app/mcp", "headers": { "Authorization": "Bearer ${env:LINEAR_TOKEN}" } },
    "postgres": { "command": "pg-mcp", "args": ["${workspaceFolder}/.env"], "autoApprove": ["query"] }
  }
}
```

The agent sees them as `mcp__<server>__<tool>`. A tool the server marks read-only runs freely; any other tool **asks before it runs in every approval mode, full-auto included**, until you answer "always" or list it in `autoApprove` (or set `"autoApprove": true`). Servers are read from `~/.open-context/config.json` only — a project's `.open-context/config.json` cannot add one, because a server is a program the agent starts and a cloned repo must not be able to start programs. `--no-mcp` skips them for a run.

### Search Configuration

```typescript
{
  search: {
    topK: 15,              // Final results returned
    candidateK: 60,        // Candidates before fusion/rerank
    maxOutputLength: 80000,// Max chars in formatted output
    minScore: 0.0,         // Score floor
    bm25Weight: 1.0,       // Keyword search weight
    vectorWeight: 1.0,     // Semantic search weight
    rerank: true,          // Enable reranking if configured
    expandSymbols: true,   // Pull in referenced definitions
  }
}
```

### Re-ranking

```typescript
{
  reranker: {
    provider: "voyage",    // or "cohere"
    model: "rerank-2",     // optional
    apiKey: "your-key",
  }
}
```

## 👥 Team Index Sync (Team)

Index once — in CI or on a lead's machine — and let the whole team pull the result instead of each paying to embed the same monorepo:

```bash
# CI / lead machine: refresh the index and publish it (any file path or
# HTTP(S) PUT endpoint — S3/GCS presigned URLs work as-is)
oce push-index https://artifacts.example.com/oce/main.db.gz --token "$TOKEN"

# Each teammate: install it, then only their local diff gets embedded
oce pull-index https://artifacts.example.com/oce/main.db.gz --token "$TOKEN"
# → Installed team index: 12,481 chunks, 1,904 files, built ... at commit ab12cd34
# → Reconciled: 3 file(s) re-embedded locally, 1,901 reused from the artifact
```

The artifact is the store itself (vectors + FTS + code graph + file hashes) gzipped, so reconciliation is a plain incremental index: only files whose hashes differ from the artifact re-embed. No OCE cloud service is involved — artifacts go to storage **you** control: a path or an `https://` address. `s3://` and `gs://` addresses are refused, so use a presigned URL. If files failed to embed, `push-index` publishes nothing and exits with code 1. Run it again, or add `--no-index` to publish the index as it is.

Everyone needs the embedding provider and model the artifact was built with. An index built with provider `none` can be shared too, among teammates who also search by keyword only. Without `--provider none`, `push-index` stops when it cannot make embeddings, so a CI job does not replace the team's index with a lesser one. `pull-index` refuses an artifact your machine could not use and leaves your index as it is; the index it replaces is kept as `context.db.pre-pull`.

On top of that, a machine-wide **embedding cache** (`~/.open-context/embed-cache.db`, on by default in the CLI and extension) keys vectors by content hash: identical code never embeds twice, across repos, branches, and store rebuilds. Disable with `--no-embed-cache` or `openContext.embedding.cache.enabled`.

## 🛡️ Policy Controls

Commit a policy file and every OCE surface (CLI, extension, library) enforces it — a `--allow-shell` flag can't override it, and the merge is always most-restrictive-wins:

```jsonc
// <workspace>/.open-context/policy.json (or ~/.open-context/policy.json for user-wide)
{
  "agent": {
    "shell": { "enabled": false },                  // or pin: { "allowlist": ["git", "npm"] }
    "edits": { "enabled": true },
    "webSearch": { "enabled": false }
  },
  "embedding": { "localOnly": true },               // only ollama/local providers may run
  "ignore": ["secrets/**", "*.pem"],                // never indexed, on top of .contextignore
  "audit": { "required": true }                     // force audit logging on
}
```

`oce policy` prints the effective merge and where each rule came from. Orgs on a Team+ plan can additionally ship an **Ed25519-signed `policy.lock`** (issued with `scripts/license-tool.mjs sign-policy`) that developers cannot loosen or delete their way out of.

## 🧾 Audit Log

`oce agent --audit` (or the `openContext.agent.audit.enabled` setting) appends every run, tool call, and MCP invocation to `.open-context/audit/audit.jsonl`. Each record is SHA-256 hash-chained to the previous one, so edits, deletions, and reordering are detectable:

```bash
oce audit                 # recent events
oce audit --type tool-call --since 2026-07-01
oce audit --verify        # ✓ chain intact — or exactly where it was tampered
```

Audit logging is an Enterprise feature; a workspace/org policy with `"audit": { "required": true }` also switches it on.

## 🛠️ Development

```bash
git clone https://github.com/Dhaxor/open-context-engine.git
cd open-context-engine
npm install
npm run build
npm test
```

### Project Structure

```
src/
├── core/
│   ├── context.ts          # Main OpenContext class
│   ├── ast-chunker.ts      # Tree-sitter chunking
│   ├── chunker.ts          # Fallback line chunking
│   ├── embedder.ts         # Embedding providers
│   ├── retriever.ts        # Hybrid search + RRF + boosts
│   ├── reranker.ts         # Re-ranking providers
│   ├── sqlite-store.ts     # SQLite persistence (vec + FTS5 + graph)
│   ├── code-graph.ts       # Import/call/definition edge queries
│   ├── ast-graph-extractor.ts # Single-DFS AST edge extraction
│   ├── graph-expander.ts   # Graph-aware result expansion
│   ├── chunk-pool.ts       # Worker-thread parse/chunk pool (auto on big repos)
│   ├── policy.ts           # Workspace/org policy loading + enforcement
│   ├── audit.ts            # Tamper-evident (hash-chained) audit log
│   ├── license.ts          # Offline Ed25519 license gate
│   ├── search.ts           # Output formatting
│   ├── file-filter.ts      # Gitignore-aware file collection
│   └── file-watcher.ts     # Watch for changes
├── agent/
│   ├── agent.ts            # ContextAgent + tools
│   ├── providers.ts        # LLM callers (OpenAI, Anthropic)
│   ├── model-router.ts     # Cost-appropriate tier per query
│   ├── session-memory.ts   # Cross-session insight memory
│   ├── edit-tools.ts       # File editing tools
│   └── extra-tools.ts      # Shell + web search
├── eval/
│   └── runner.ts           # Retrieval-quality scoring (oce eval)
├── mcp/
│   └── server.ts           # MCP server implementation
└── cli/
    └── index.ts            # oce CLI entrypoint
extension/                  # VS Code extension (chat, edit review, health)
```

## 🧪 How Search Works

1. **Chunking**: Your code is parsed by Tree-sitter into semantic units (functions, classes, methods, constants). The code and comments between them are kept too. Unsupported files fall back to boundary-aware line chunking.
2. **Embedding** (optional): Each chunk is embedded using your chosen provider. Voyage Code-3 is optimized for code and gives the best retrieval quality.
3. **Indexing**: Vectors go into `sqlite-vec`, text into FTS5, metadata into SQLite tables. All local.
4. **Query**: Your natural language query is embedded and searched simultaneously via vector similarity and BM25.
5. **Fusion**: Results are fused with Reciprocal Rank Fusion, then boosted by symbol-name matches, your editor context (active file, open tabs), and git recency.
6. **Re-ranking** (optional): Top candidates are re-scored by a dedicated re-ranker for higher precision.
7. **Graph Expansion**: Top results are expanded along the code graph — callers, callees, and referenced definitions ride along so the LLM sees the full picture. It follows relative imports in TypeScript and JavaScript and the project's own modules in Python, also through an `index.ts` or `__init__.py` that passes them on, but not path aliases (`@/lib/x`), default exports without a name, or other languages yet.

Without an embedding provider, or if `sqlite-vec` can't load on your platform, steps 2 and 4's vector half are skipped and the engine runs **keyword-only (BM25)** — weaker on conceptual matches, but everything keeps working and `getStatus()` / the CLI / the extension all surface the mode.

## 📏 Measuring Retrieval Quality

`oce eval` scores the engine against a labeled query set — so ranking changes are measured, not guessed:

```bash
# Score the engine against the bundled gold set for this repo
oce eval --cases eval/oce.eval.json

# Save a baseline, change a ranking knob, then compare
oce eval --cases eval/oce.eval.json --out baseline.json
# ...tweak weights / expansion / reranker...
oce eval --cases eval/oce.eval.json --baseline baseline.json

# Measure what symbol/graph expansion contributes
oce eval --cases eval/oce.eval.json --no-expand --baseline baseline.json
```

Reports **recall@k**, **MRR**, **nDCG@k**, **hit-rate**, and per-query latency, plus per-case deltas (improved / regressed) against a saved baseline. Metrics are file-granular: a case passes when the gold file ranks in the top-k unique files returned.

The committed baselines, with the free local model for hybrid search:

| gold set, recall@10 / MRR / nDCG@10 | keyword-only (BM25) | hybrid (local MiniLM) |
|---|---|---|
| [Flask 3.1.2](eval/external/flask.eval.json), 27 cases | 0.963 / 0.901 / 0.917 | **1.000 / 0.907 / 0.932** |
| [gin 1.10.0](eval/external/gin.eval.json), 26 cases | 0.962 / 0.672 / 0.741 | **0.962 / 0.697 / 0.762** |
| [this repo](eval/oce.eval.json), 44 cases | 0.864 / 0.668 / 0.700 | **0.920 / 0.636 / 0.692** |

How to read them:

- **gin is the cleanest test.** The fusion weights were tuned partly on Flask, before the gin set existed.
- **The scores on this repo move with its code.** Every change to the source or the website changes what is searched, so compare runs of the same commit. Search also prefers files that changed lately, so measure in a copy without history, as the baselines were: `git clone --depth 1`.
- **Fusion adapts to the query.** Identifier spellings, quoted code and file paths lean on BM25; paraphrases lean on the vectors (`src/core/query-profile.ts`). `oce eval --no-adaptive-fusion` scores the old equal weighting.

Reports record which search mode produced them (`hybrid` vs `keyword-only`), and baseline comparisons warn loudly on a mode mismatch.

**Cross-repo validation:** a gold set for this repository only proves retrieval on this repository. A ranking change that wins on `eval/oce.eval.json` should also hold on Flask and gin before it counts as progress; [`eval/external/`](eval/external/) has both, their baselines, and how to add another.

A case file is a JSON array (or `{ cases: [...] }`):

```json
{ "id": "rrf-fusion", "query": "where is reciprocal rank fusion implemented", "expectedPaths": ["src/core/retriever.ts"] }
```

Keep your eval sets out of the index by listing their directory in `.contextignore` — a gold set maps queries to answers, so indexing it contaminates the rankings it measures.

## 📦 Requirements

- Node.js 22.12 or newer (22 and 24 LTS install without a compiler; Node 20 is end-of-life and the SQLite binding no longer ships prebuilt binaries for it)
- A chat model — `oce setup` lists free options (Ollama locally, or a free-tier key from Google, OpenRouter, or Groq)
- Embeddings are optional: without them, search runs keyword-only (BM25). For semantic ranking use [Ollama](https://ollama.com) (`nomic-embed-text`, free and local), the optional `@huggingface/transformers` package (`--provider local`), or a Voyage / OpenAI key
- Platforms without a [sqlite-vec](https://github.com/asg017/sqlite-vec) build (e.g. win32-arm64, Alpine) also run keyword-only

## 📄 License

MIT © [Gain](https://github.com/dhaxor)

---

<p align="center">
  Built for developers who want their AI to <i>actually understand</i> their code.
</p>
