import { buildSession } from "../session";
import { runRepl } from "../repl";
import { resolveConfig, withStoreOptions } from "../config";
import { CliIo } from "../io";
import { Diagnostics } from "../../core/diagnostics";

export function registerAgentCommands(program: import("commander").Command, io: CliIo): void {
  const { text, progress } = io;

  withStoreOptions(program.command("agent", { isDefault: true }).description("Interactive coding agent (default command — bare `oce` starts it)")
    .allowExcessArguments(true) // answered below: as the default command this also gets every mistyped one
    .option("-w, --workspace <path>", "Workspace", process.cwd())
    .option("-p, --provider <provider>", "LLM provider: openai | anthropic | google | ollama | custom")
    .option("--llm-model <model>", "LLM model (default: provider-appropriate)")
    .option("--llm-base-url <url>", "LLM endpoint override (custom/ollama — e.g. an LM Studio or remote Ollama URL)")
    .option("--embedding-provider <provider>", "Embedding provider, separate from the LLM provider (default: the one 'oce index' would use)")
    .option("--embedding-model <model>", "Embedding model")
    .option("--api-key <key>", "LLM API key"))
    .option("--print <query>", "Non-interactive: answer one query and exit")
    .option("--json", "With --print: emit {answer, stats, toolCalls} as JSON")
    .option("--allow-edits", "(--print only) enable file-edit tools; interactive sessions have them behind approvals")
    .option("--allow-shell", "(--print only) enable the run-command tool; interactive sessions have it behind approvals")
    .option("--auto-edit", "Approval mode: file edits run without asking, shell still asks")
    .option("--full-auto", "Approval mode: nothing asks (containers/CI)")
    .option("--continue", "Resume the most recent session in this workspace")
    .option("--resume <id>", "Resume a specific saved session (see /sessions)")
    .option("--no-plan", "Disable the agent's update-plan tool")
    .option("--no-delegate", "Disable the sub-agent delegate tool")
    .option("--no-env", "Do not inject platform/git/index facts into the system prompt")
    .option("--no-index", "Skip the startup index (use the existing index as-is)")
    .option("--no-mcp", "Do not connect the MCP servers listed in ~/.open-context/config.json")
    .option("--watch", "Keep the index live as files change during the session")
    .option("--route", "Route each query to a cost-appropriate model tier (fast/standard/reasoning)")
    .option("--memory", "Remember codebase insights across sessions (.open-context/memories.json)")
    .option("--audit", "Append runs and tool calls to the tamper-evident audit log (.open-context/audit/)")
    .option("--no-embed-cache", "Disable the shared embedding cache")
    .option("--classic", "Use the line-printer REPL instead of the full-screen Trace interface")
    .action(async (opts, command) => {
    if (command.args.length) {
      io.fatal(
        `Did not understand "${command.args.join(" ")}". Run 'oce --help' for the commands. ` +
        `To ask the agent one question, put it in quotes: oce --print "where is the login code?"`,
      );
    }
    const interactive = !opts.print;
    const diag = io.diagnosticsFor(opts);
    // The full-screen interface needs a real terminal and the retrieval
    // telemetry; --print, a pipe, or a dumb terminal falls back to the REPL,
    // which stays a first class path rather than a legacy one.
    const useTui = interactive && !opts.classic && !!process.stdout.isTTY && process.env.TERM !== "dumb";
    const built = await buildSession({
      opts, diag, interactive, traced: useTui,
      resolveConfig: (o) => resolveConfig(o, io),
      fatal: io.fatal,
    });
    const { ctx, config, agent, plan, permissions, sessionStore, sessionId, editLog, audit, memory, model, provider, close } = built;

    if (opts.print) {
      const toolCallLog: { name: string; ok: boolean }[] = [];
      const stream = (ev: any) => {
        if (opts.json) {
          if (ev.type === "tool_result") toolCallLog.push({ name: ev.toolResult.name, ok: !ev.toolResult.error });
          return; // JSON mode: stdout carries exactly one JSON document
        }
        if (ev.type === "text") process.stdout.write(ev.text);
        else if (ev.type === "model_selected") progress(`[routed: ${ev.tier.name} → ${ev.tier.model}]\n`);
        else if (ev.type === "tool_call") progress(`[tool ${ev.toolCall.name}] ${JSON.stringify(ev.toolCall.arguments)}\n`);
        else if (ev.type === "tool_result") progress(`[tool ${ev.toolResult.name} result: ${ev.toolResult.result.length} chars]\n`);
        else if (ev.type === "retry") progress(`[retry attempt ${ev.retryAttempt} in ${ev.retryDelayMs}ms: ${ev.retryReason}]\n`);
        else if (ev.type === "history_compacted") progress(`[compacted ${ev.droppedMessages} messages]\n`);
        else if (ev.type === "run_end" && ev.stats) {
          const s = ev.stats;
          const tokens = s.usage.inputTokens || s.usage.outputTokens ? `, ${s.usage.inputTokens} in / ${s.usage.outputTokens} out tokens` : "";
          progress(`\n[${s.steps} step${s.steps === 1 ? "" : "s"}, ${s.toolCalls} tool call${s.toolCalls === 1 ? "" : "s"}${s.toolErrors ? ` (${s.toolErrors} errored)` : ""}${tokens}, ${(s.durationMs / 1000).toFixed(1)}s]\n`);
        }
      };
      const answer = await agent.run(opts.print, { onStream: stream }).catch(async (err) => { await close(); throw err; });
      if (opts.json) {
        io.json({ answer, stats: agent.getLastRunStats(), toolCalls: toolCallLog });
      } else {
        process.stdout.write("\n");
      }
      try { sessionStore.save(sessionId, opts.print, agent.exportSession(), 1); } catch {}
      await close();
      return;
    }

    if (useTui && built.trace) {
      // Lazy: `oce index`, `search`, and `mcp` never load the renderer.
      const { runTui } = await import("../../trace/tui");
      await runTui({ session: built.trace });
      await close();
      return;
    }

    await runRepl({
      agent,
      plan,
      permissions,
      sessionStore,
      sessionId,
      editLog,
      banner: {
        model,
        provider,
        workspace: config.workspaceRoot,
        index: `${ctx.getChunkCount().toLocaleString()} chunks · ${ctx.getStatus().searchMode}`,
        mode: permissions.getMode(),
        extras: [
          ...(opts.route ? ["model routing on"] : []),
          ...(memory ? [`memory on (${memory.getAll().length} entries)`] : []),
          ...(audit ? ["audit on"] : []),
        ],
      },
    });
    await close();
  });

  program.command("browser-test").description("Smoke-test a trusted local app in fresh Chromium (optional Playwright)")
    .argument("<url>").option("--click <button>", "Click a button by accessible name in order", (value:string,prior:string[])=>[...prior,value],[] as string[])
    .option("--expect <text>", "Wait for visible text").option("--mobile","Use a narrow viewport")
    .action(async (url,opts)=>{
      const {inspectApp}=await import("../../trace/browser");
      const result=await inspectApp(url,!!opts.mobile,opts.expect,opts.click);
      if(result.problems.length)io.fatal(result.problems.join("\n"));
      io.diagnosticsFor(opts).progress("Browser passed · "+result.width+"×"+result.height+" · "+result.targets.length+" elements\n");
    });

  withStoreOptions(program.command("trace").description("Open Trace — the agent workspace: watch retrieval, inspect the context window, review and rewind")
    .option("-w, --workspace <path>", "Workspace", process.cwd())
    .option("-p, --provider <provider>", "LLM provider: openai | anthropic | google | ollama | custom")
    .option("--llm-model <model>", "LLM model (default: provider-appropriate)")
    .option("--llm-base-url <url>", "LLM endpoint override (custom/ollama)")
    .option("--embedding-provider <provider>", "Embedding provider (separate from the LLM provider)")
    .option("--embedding-model <model>", "Embedding model")
    .option("--api-key <key>", "LLM API key"))
    .option("--project <directory>", "Additional trusted workspace (repeatable)", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option("--port <n>", "Port to listen on (default: an open one)")
    .option("--host <host>", "Interface to bind (default 127.0.0.1 — loopback only)")
    .option("--no-open", "Do not open a browser")
    .option("--headless", "Serve the API only; do not serve Studio or open a browser")
    .option("--check <command>", "Required review command (repeatable, runs only on request)", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option("--workers <count>", "Concurrent isolated tasks per project (1–4)", "1")
    .option("--prepare <command>", "Trusted worktree setup command, run before the first task")
    .option("--agent <id>", "Initial agent (codex, claude, gemini, opencode, acp or trace)")
    .option("--hub <agents>", "Enable trusted assistants by name, comma-separated, including local ollama")
    .option("--inspect-app <url>", "Enable element annotation for a trusted loopback app (optional Playwright)")
    .option("--terminal", "Allow interactive local shell access from authenticated Studio (trusted hosts only)")
    .option("--github <owner/repo>", "Enable GitHub issues, PRs and checks for a single project via gh")
    .option("--lsp <path>", "Absolute path to a trusted language server supporting --stdio")
    .option("--acp <path>", "Trusted ACP executable (absolute path, no arguments)")
    .option("--rates <values>", "USD per million tokens, e.g. trace=1=3,ollama=0=0")
    .option("--no-parallel", "Single session only; do not offer git-worktree-isolated parallel sessions")
    .option("--auto-edit", "Approval mode: file edits run without asking, shell still asks")
    .option("--full-auto", "Approval mode: nothing asks (containers/CI)")
    .option("--continue", "Resume the most recent session in this workspace")
    .option("--resume <id>", "Resume a specific saved session")
    .option("--no-plan", "Disable the agent's update-plan tool")
    .option("--no-delegate", "Disable the sub-agent delegate tool")
    .option("--no-env", "Do not inject platform/git/index facts into the system prompt")
    .option("--no-index", "Skip the startup index (use the existing index as-is)")
    .option("--no-mcp", "Do not connect the MCP servers listed in ~/.open-context/config.json")
    .option("--watch", "Keep the index live as files change during the session")
    .option("--route", "Route each query to a cost-appropriate model tier")
    .option("--memory", "Remember codebase insights across sessions")
    .option("--audit", "Append runs and tool calls to the tamper-evident audit log")
    .option("--no-embed-cache", "Disable the shared embedding cache")
    .action(async (opts) => {
    const diag = io.diagnosticsFor(opts);

    const pathMod = await import("path");
    const { realpathSync } = await import("fs");
    const { openStudioProject } = await import("../studio-project");
    const projects = [...new Set<string>([opts.workspace, ...opts.project].map(p => realpathSync(p)))];
    if (projects.length > 6 || (projects.length > 1 && opts.storePath)) io.fatal("Use up to six projects with separate default stores.");
    if(opts.inspectApp) {
      const {previewAddress}=await import("../../trace/browser");
      opts.inspectApp=previewAddress(opts.inspectApp).href;
    }
    if (opts.github && (projects.length !== 1 || !/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/.test(opts.github)))
      io.fatal("Use --github owner/repo with one project.");
    if (opts.lsp && !pathMod.isAbsolute(opts.lsp)) io.fatal("--lsp requires an absolute path.");
    if (!/^[1-4]$/.test(opts.workers)) io.fatal("Choose --workers 1 to 4.");
    if (opts.agent && opts.agent !== "trace" && !opts.provider) opts.provider = "ollama";
    const openProject = (workspace: string, first: boolean) => openStudioProject({
      opts: { ...opts, workspace, ...(first ? {} : { resume: undefined, continue: false }) },
      diag, resolveConfig: (o) => resolveConfig(o, io), fatal: io.fatal,
    });
    const opened: Awaited<ReturnType<typeof openProject>>[] = [];
    try {
      for (const workspace of projects) opened.push(await openProject(workspace, !opened.length));
    } catch (error) { await Promise.all(opened.map(p => p.close())); throw error; }
    const { startTraceServer } = await import("../../trace/server");
    const { built } = opened[0];

    // Assets sit beside the compiled server (dist/trace/studio). Absent until
    // `npm run build:studio` has run — the API still serves, and the static
    // handler says so rather than 404ing blankly.
    const staticDir = pathMod.join(__dirname, "..", "..", "trace", "studio");
    const server = await startTraceServer({
      inspectApp: opts.inspectApp,
      session: opened[0].session, registry: opened[0].registry, projects: opened,
      port: opts.port ? Number(opts.port) : 0,
      host: opts.host,
      ...(opts.headless ? {} : { staticDir }),
      onLog: (m) => diag.progress(m + "\n"),
    });

    text(`\n  Trace  ${server.url}\n  ${built.provider}/${built.model} · ${built.ctx.getChunkCount().toLocaleString()} chunks · ${built.permissions.getMode()}\n  Ctrl+C to stop.\n`);
    if (opts.open !== false && !opts.headless) await openBrowser(server.url, diag);

    // The server owns the process from here; Ctrl+C unwinds both it and the index.
    await new Promise<void>(resolve => {
      const stop = () => { process.off("SIGINT", stop); resolve(); };
      process.on("SIGINT", stop);
    });
    await server.close();
    await Promise.all(opened.map(p => p.close()));
  });
}

/** Best-effort browser launch. A failure is a hint, not an error — the URL is
 *  already on screen and remains usable. */
async function openBrowser(url: string, diag: Diagnostics): Promise<void> {
  const { spawn } = await import("child_process");
  const command = process.platform === "darwin" ? "open"
    : process.platform === "win32" ? process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe"
    : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    spawn(command, args, { stdio: "ignore", detached: true }).unref();
  } catch {
    diag.progress("Could not open a browser — copy the URL above.\n");
  }
}
