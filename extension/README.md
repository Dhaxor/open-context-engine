# Open Context Engine

An AI coding agent grounded in a local index of your code — with a plan you
can watch, approvals before it acts, a review of what it changed, and
checkpoints you can rewind.

Open Context Engine indexes your workspace into a SQLite store on your
machine: AST-aware chunks, a code graph of imports, calls and inheritance,
keyword (BM25) search, and — with an embedding provider — semantic vectors.
The agent searches that index as it works, so its answers and edits come from
the code you actually have, and it shows you which code it used.

![The agent sidebar: a live plan, a sub-agent at work, and an edit waiting for approval](media/screenshots/agent-approval.png)

## An agent you can follow

- **A live plan.** The model keeps its own checklist and ticks it off as it
  works.
- **Activity you can read.** Searches, file reads and commands fold into one
  line per run ("1 lookup · 1 sub-agent"); each line says what it touched.
  Expand a search to see every chunk it ranked, its score, and why it was
  retrieved (keyword, semantic, or a call/import edge).
- **Sub-agents.** A delegated investigation shows its own steps, nested,
  while it runs.

## Changes you control

![A finished turn: the files it changed, with Diff, Get review and Undo all](media/screenshots/agent-changes.png)

- **Approval modes** in the composer: **Ask first** (every edit and command),
  **Auto-edit** (edits apply, commands ask), or **Full auto**. An approval
  shows the diff, a blast-radius risk, and how many indexed callers the change
  reaches; answer with <kbd>y</kbd> / <kbd>a</kbd> / <kbd>n</kbd>.
- **A changes tray** after every turn that edits files: open them all in one
  diff editor, undo or reapply, or **Get review** — the agent reviews its own
  diff against the surrounding code, as a turn you can follow up on.
- **Checkpoints.** Rewind the conversation and the files to any earlier turn —
  after a window reload too.
- **A shell that checks its work.** The agent can run your tests and builds.
  By default, commands require macOS Seatbelt or Linux Bubblewrap. Commands
  are blocked on Windows and when the sandbox cannot start. You can opt into
  local commands in user settings if policy allows. Commands ask first unless
  you choose Full auto inside Seatbelt.

## Fix it from where it broke

- **Fix with Open Context agent** is in the light bulb on every error and
  warning: the agent gets the problem and the code around it, and the turn
  reads `Fix: …` in the transcript.
- **A failed command in the terminal** — right-click → **Fix Last Failed
  Command with Agent** hands over the command and its output (needs shell
  integration, on by default). Select some output and choose **Ask Agent to
  Fix This** for anything else.

## Grounded in your code

![The context window: what the model sees, ranked, with pin and evict](media/screenshots/agent-context.png)

- **The context window, visible.** A meter shows how much of the model's
  window is retrieval, files, history and memory. Open it to see every chunk
  in the window with its score and why it is there; pin what must survive,
  evict what shouldn't be there.
- **A repo map.** For broad questions the agent reads a compact outline of the
  codebase's structure first, instead of a dozen searches.
- **Memory you can read and correct.** What the agent learns about your
  codebase — and what you tell it — carries across sessions and shows in the
  context window when it is used. The bookmark button lists every memory:
  correct one, forget one, or add your own (**Remember this** on an answer or
  a selection, or `/remember` in the composer).
- **Your MCP servers.** Add the servers you already use (GitHub, Linear, a
  database…) to `openContext.agent.mcpServers` in your user settings and the
  agent can use their tools. Read-only tools run freely; anything else asks
  first, in every approval mode.
- **AST-aware chunking for 13 languages:** TypeScript, JavaScript, Python, Go,
  Rust, Java, C#, C, C++, Ruby, PHP, Kotlin and Swift. Other text files are
  chunked by lines. Files re-index on save.

## Parallel sessions

![Two sessions side by side, one working in its own git worktree](media/screenshots/agent-parallel.png)

In a git repository, start a second session in its own worktree and branch —
it works without touching your checkout. When it finishes a turn or needs an
approval while you are elsewhere, a notification says so (with **Review**) and
the Open Context icon shows a count. Review its diff (or have the agent review
it), then land it: commit, merge, and close in one step.

## Trace in an editor tab

![Trace in an editor tab: checkpoint timeline, transcript and evidence rail](media/screenshots/trace-studio.png)

**Open Context: Open Agent in Editor** opens Trace on the same sessions as
the sidebar. Use the five workspace modes to follow the active task, open a
cited file, review changes, explore related code or inspect pending work.

- In a trusted Git folder, choose a verification command and inspect its exact
  scope in the native confirmation. **Allow for this window** grants access to
  that command in this project's worktrees. A check runs local project code.
  Save editor changes before verifying or landing.
- Review the task criteria and the recorded revision before accepting an
  exception. Failed project checks block landing. Use the execution timeline
  to inspect a turn without replaying the model request.
- Open a loopback application through VS Code's built-in preview. For full
  browser diagnostics, external agent administration, multi-project sessions
  and remote workers, use the matching CLI build in a trusted repository.
  The editor integration runs inside VS Code without a Studio HTTP server.

## Search from anywhere

Quick Search (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd>, or
<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd> on macOS), Find Similar Code, and
Explain with Context from the editor. The Index Health panel shows what is
indexed, and Debug Retrieval shows why a query ranked what it did.

## Getting started

1. Open a folder. The extension indexes it on startup; with no embedding key,
   search runs on keyword ranking and works straight away.
2. Connect a model: pick a provider — OpenAI, Anthropic, Google, Ollama, or any
   OpenAI-compatible endpoint via `custom` — in **Open Context Settings**, or
   run **Open Context: Set LLM API Key**. Ollama needs no key.
3. Optional, for semantic search: set `openContext.embedding.provider` to
   `ollama` for free embeddings on your machine (with Ollama running, `ollama
   pull nomic-embed-text`), or to `voyage` (the default) or `openai` and run
   **Open Context: Set Embedding API Key**. `local` runs them inside the
   extension, but needs a package the extension does not include: run `npm
   install @huggingface/transformers` in your home folder (several hundred MB)
   and reload the window. Until the provider you choose is ready, search works
   by keyword; if Ollama is ready only later, run **Open Context: Index
   Workspace** then.

Keys are kept in VS Code's SecretStorage, one for each provider.

## Requirements

- VS Code 1.103 or newer.
- Windows x64, macOS (Intel and Apple Silicon), or Linux x64/arm64 with glibc
  2.34 or newer (Ubuntu 22.04, Debian 12, RHEL 9 and later). Remote hosts —
  SSH, WSL, Dev Containers, Codespaces — work on the same platforms. Alpine
  (musl) is not supported.

## Privacy

Indexing, the store, and keyword search run on your machine. Code leaves it
only for the embedding and LLM providers you configure. Use Ollama for both to
stay fully offline; with no embedding provider, search is by keyword and
nothing is sent. There is no telemetry.

## Settings

| Setting | Default | |
|---|---|---|
| `openContext.llm.provider` | `openai` | `openai`, `anthropic`, `google`, `ollama`, or `custom` |
| `openContext.embedding.provider` | `voyage` | `voyage`, `openai`, `ollama`, or `local`. Search works by keyword until it is set up |
| `openContext.llm.baseUrl` | | Full address of the `custom` endpoint, such as `http://localhost:1234/v1`, or of a proxy for another provider: the agent asks once whether that provider uses it. User settings only: if a folder names a different one, the agent stops and says so |
| `openContext.agent.approvalMode` | `auto-edit` | `suggest` (ask first), `auto-edit`, or `full-auto`. Picking a mode in the composer overrides this for the open folder. A folder's settings can only make it stricter |
| `openContext.agent.allowEdits` | `true` | Lets the agent edit, create and delete files. A folder's settings can turn this off, not on |
| `openContext.agent.shell.enabled` | `true` | Lets the agent run commands (they ask first outside Full auto). A folder's settings can turn this off, not on |
| `openContext.agent.shell.sandbox` | `true` | Runs agent commands under the OS sandbox. A folder's settings can turn this on, not off |
| `openContext.agent.memory.enabled` | `true` | Remembers codebase insights across sessions |
| `openContext.agent.mcpServers` | `{}` | MCP servers whose tools the agent can use (user settings only) |
| `openContext.agent.notifications.enabled` | `true` | Tells you when a session you are not watching finishes or needs you |
| `openContext.agent.quickFix.enabled` | `true` | Offers **Fix with Open Context agent** on errors and warnings |
| `openContext.autoIndex` | `true` | Re-indexes files as they change |

## The same engine elsewhere

Open Context Engine also runs as a CLI and an MCP server for Claude Code,
Cursor and other MCP clients — `npm install -g @dhaxor/open-context` (the
unscoped `open-context-engine` on npm is an unrelated package) — and as Trace,
an agent workspace for the terminal and the browser. **Open Context: Set Up MCP
for Another Tool…** (or `oce mcp install <client>`) adds this project's server
to Claude Code, Cursor, VS Code, Windsurf, or Claude Desktop. See
[opencontextengine.com](https://opencontextengine.com).

## License

MIT. Paid plans add team features; see
[pricing](https://opencontextengine.com/pricing). Issues and source:
[github.com/Dhaxor/open-context-engine](https://github.com/Dhaxor/open-context-engine).
