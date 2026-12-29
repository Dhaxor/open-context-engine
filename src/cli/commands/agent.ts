import { sandboxRequested, SANDBOX_ENV } from "../../agent/sandbox";
import { offlineOptions } from "../studio-start";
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
    .option("--zero-cost", "Use only a trusted local model with no hosted inference or paid fallback")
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

  program.command("observe").description("Request a live read-only feed from Studio’s SDK access dialog")
    .argument("<port>", "One-use pairing port shown in Studio")
    .option("--usage", "Request input and output token counts")
    .option("--tools", "Request tool outcomes and durations")
    .option("--retrieval", "Request retrieval counts and timing")
    .option("--checkpoints", "Request checkpoint file counts and rewind availability")
    .action(async (port, opts) => {
      const { observeTrace, optionalScopes } = await import("../../trace/scoped-observer");
      const scopes = optionalScopes.filter(scope => opts[scope]);
      for await (const frame of observeTrace({ port: Number(port), name: "oce observe", scopes })) {
        if (frame.type === "pending") io.diagnosticsFor({json:true}).progress("Compare " + frame.code + " in Studio before approving.\n");
        text(JSON.stringify(frame));
        if (frame.type === "closed" && frame.reason === "declined") io.fail("Studio declined the request.");
      }
    });

  program.command("browser-test").description("Smoke-test a trusted local app in fresh Chromium (optional Playwright)")
    .argument("<url>").option("--click <button>", "Click a button by accessible name in order", (value:string,prior:string[])=>[...prior,value],[] as string[])
    .option("--expect <text>", "Wait for visible text").option("--mobile","Use a narrow viewport")
    .option("--tablet","Use a tablet viewport")
    .option("--record-visual <file>","Create a private visual baseline (never overwrite)")
    .option("--compare-visual <file>","Fail if the screenshot changes beyond tolerance")
    .option("--max-change <percent>","Allowed changed pixels, 0–100 percent", "0.5")
    .option("--audit-ui","Fail on potential layout or accessibility issues")
    .action(async (url,opts)=>{
      const {inspectApp}=await import("../../trace/browser");
      if(opts.tablet&&opts.mobile)io.fatal("Select one viewport at a time.");
      if(opts.recordVisual&&opts.compareVisual)io.fatal("Record and compare in separate runs.");
      const tolerance=Number(opts.maxChange);
      if(!Number.isFinite(tolerance)||tolerance<0||tolerance>100)io.fatal("Visual tolerance must be between 0 and 100 percent.");
      const {scenario,readBaseline,saveBaseline,visualDifference}=await import("../../trace/visual-baseline");
      const key=scenario(url,opts.click,opts.expect);
      const before=opts.compareVisual?readBaseline(opts.compareVisual,key):undefined;
      const result=await inspectApp(url,opts.tablet?"tablet":!!opts.mobile,opts.expect,opts.click);
      if(opts.auditUi)result.problems.push(...(result.diagnostics??[]).map(d=>[d.description,d.selector].filter(Boolean).join(" · ")));
      if(before){
        const delta=await visualDifference(before,result);
        io.diagnosticsFor(opts).progress("Visual change · "+delta.percent.toFixed(3)+"% · "+delta.pixels+" pixels\n");
        if(delta.percent>tolerance)result.problems.push("Visual change exceeded "+tolerance+"%.");
      }
      if(opts.recordVisual&&!result.problems.length)saveBaseline(opts.recordVisual,result,key);
      if(result.problems.length)io.fatal(result.problems.join("\n"));
      io.diagnosticsFor(opts).progress("Browser passed · "+result.width+"×"+result.height+" · "+result.targets.length+" elements\n");
    });

  withStoreOptions(program.command("trace").description("Open Trace — the agent workspace: watch retrieval, inspect the context window, review and rewind")
    .option("-w, --workspace <path>", "Workspace", process.cwd())
    .option("-p, --provider <provider>", "LLM provider: openai | anthropic | google | ollama | custom")
    .option("--zero-cost", "Use only a trusted local model with no hosted inference or paid fallback")
    .option("--offline", "Require local inference and isolated checks, with remote integrations off")
    .option("--llm-model <model>", "LLM model (default: provider-appropriate)")
    .option("--llm-base-url <url>", "LLM endpoint override (custom/ollama)")
    .option("--embedding-provider <provider>", "Embedding provider (separate from the LLM provider)")
    .option("--embedding-model <model>", "Embedding model")
    .option("--api-key <key>", "LLM API key"))
    .option("--project <directory>", "Additional trusted workspace (repeatable)", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option("--port <n>", "Port to listen on (default: an open one)")
    .option("--host <host>", "Interface to bind (default 127.0.0.1 — loopback only)")
    .option("--no-open", "Do not open a browser")
    .option("--review-port <n>", "Serve live peer reviews on a dedicated loopback port")
    .option("--review-origin <url>", "Private HTTPS origin forwarding only to the review port")
    .option("--phone-port <n>", "Start a separate loopback companion for paired phones")
    .option("--phone-origin <url>", "Private HTTPS origin forwarding only to the phone port")
    .option("--headless", "Serve the API only; do not serve Studio or open a browser")
    .option("--sandbox-shell", "Require an OS sandbox for native shell tools, worktree setup and checks (Linux or macOS)")
    .option("--check <command>", "Required review command (repeatable, runs only on request)", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option("--workers <count>", "Concurrent isolated tasks per project (1–4)", "1")
    .option("--require-org-policy", "Require an active signed policy lock and no policy warnings for Studio or task startup")
    .option("--environment <file>", "Require a matching oce environment record before starting Studio and new tasks")
    .option("--prepare <command>", "Trusted worktree setup command, run before the first task")
    .option("--agent <id>", "Initial agent (codex, claude, gemini, opencode, acp or trace)")
    .option("--plugin-catalog <file>", "Offer additional declarative verification plugins from a local JSON catalog")
    .option("--accounts", "Allow reviewed connections to configured provider accounts in loopback Studio")
    .option("--manage-models", "Allow reviewed downloads of supported models into loopback Ollama")
    .option("--hub <agents>", "Enable trusted assistants by name, comma-separated, including local ollama")
    .option("--inspect-server <command>", "Launch a trusted server on HOST and PORT in a temporary Git snapshot after approval")
    .option("--inspect-build <command>", "Optional trusted setup and build before each --inspect-server capture")
    .option("--inspect-path <path>", "Page path for --inspect-server (default /)")
    .option("--inspect-static <html>", "Inspect a trusted static HTML file from the selected Git tree with Playwright")
    .option("--inspect-app <url>", "Enable element annotation for a trusted loopback app (optional Playwright)")
    .option("--terminal", "Allow interactive local shell access from authenticated Studio (trusted hosts only)")
    .option("--issue-comments", "Allow separately reviewed issue comments in authenticated loopback Studio")
    .option("--gitlab-issues <id>", "Read open issues from a GitLab.com project ID in loopback Studio")
    .option("--linear-issues <uuid>", "Read open issues from a Linear team UUID in loopback Studio")
    .option("--jira-issues <uuid/key>", "Read open Jira Cloud issues from one cloud ID and project key")
    .option("--github <owner/repo>", "Enable GitHub issues, PRs and checks for a single project via gh")
    .option("--lsp <path>", "Absolute path to a trusted language server supporting --stdio")
    .option("--acp <path>", "Trusted ACP executable (absolute path, no arguments)")
    .option("--git", "Enable local staging, worktree checkouts and commits (trusted repositories only)")
    .option("--background", "Run Trace under a local supervisor until stopped or signed out")
    .option("--service <action>", "Manage Trace: status, url, stop, start, enable-login or disable-login")
    .addHelpText("after", "\nSign-in launch saves one workspace, provider/model, checks, pricing, workers and approval settings in your home folder. Keep secrets out of checks. Use --service enable-login, then --service start to try it now. Only --resume-scheduled can recover approved schedules.")
    .option("--resume-scheduled", "Recover explicitly authorized, unstarted schedules after restart (same settings and checkout)")
    .option("--reserve-models <values>", "Override --reserve-usd by model, e.g. trace:openai:gpt-5=0.50,ollama=0.01")
    .option("--reserve-usd <amount>", "Reserve this much daily allowance before each model request (requires --daily-usd)")
    .option("--daily-usd <amount>", "Stop project tasks after this daily USD threshold (UTC, requires --rates, in-flight requests can exceed it)")
    .option("--tool-rates <values>", "USD per task tool dispatch, e.g. mcp__docs__lookup=0.01,run-command=0 (0 means free)")
    .option("--rates <values>", "USD per million tokens, e.g. trace=1=3,trace:openai:gpt-5=2=7,ollama=0=0 or ollama:qwen3:4b=0=0")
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
    .action(async (opts, command: import("commander").Command) => {
    const diag = io.diagnosticsFor(opts);

    const pathMod = await import("path");
    const { realpathSync } = await import("fs");
    if(opts.reserveUsd!==undefined && opts.dailyUsd===undefined)io.fatal("Use --reserve-usd with --daily-usd.");
    offlineOptions(opts);
    if (opts.sandboxShell) process.env[SANDBOX_ENV] = "1";
    let loginArgs: string[] | undefined;
    if (opts.service !== undefined) {
      if(opts.background)io.fatal("Choose --background or --service.");
      const login = await import("../trace-login");
      const selected = Object.fromEntries(Object.entries(opts).filter(([key]) =>
        key !== "workspace" && key !== "service" && command.getOptionValueSource(key)==="cli"));
      if(opts.service==="enable-login") {
        if (sandboxRequested()) selected.sandboxShell = true;
        loginArgs = login.loginOptions(selected);
      } else {
        if(Object.keys(selected).length) io.fatal("Set launch options when enabling sign-in, not on a management command.");
        let root: string;
        try { root=realpathSync(opts.workspace); }
        catch (error) {
          // An absolute original path can still address its service after a move.
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !pathMod.isAbsolute(opts.workspace)
            || !["status","stop","disable-login"].includes(opts.service)) throw error;
          root=pathMod.resolve(opts.workspace);
        }
        if(opts.service==="disable-login"){
          login.disableLogin(root);
          text("Sign-in launch is off. Use --service stop to end a running server.\n");
        } else if(opts.service==="start"){
          const ready=await login.startLogin(root);
          text("Trace started from the sign-in profile (PID "+ready.pid+"). Use --service url to open it.\n");
        } else {
          const {serviceCommand}=await import("../trace-service");
          text(await serviceCommand(root,opts.service)+"\n");
          if(opts.service==="status")text(login.loginStatus(root)+"\n");
        }
        return;
      }
    }
    let liveReview;
    if(opts.reviewPort!==undefined || opts.reviewOrigin!==undefined){
      if(opts.headless||!["127.0.0.1","localhost","::1"].includes(opts.host??"127.0.0.1"))
        io.fatal("Live review requires loopback Studio.");
      const {companionConfig}=await import("../../trace/companion");
      liveReview=companionConfig("review",opts.reviewPort,opts.reviewOrigin);
      if(liveReview.port===Number(opts.port))io.fatal("Use a separate port for live review.");
    }
    let phone;
    if(opts.phoneOrigin!==undefined||opts.phonePort!==undefined){
      if(opts.headless||!["127.0.0.1","localhost","::1"].includes(opts.host??"127.0.0.1"))
        io.fatal("Phone pairing requires loopback Studio.");
      const {phoneConfig}=await import("../../trace/phone");
      phone=phoneConfig(opts.phonePort,opts.phoneOrigin);
      if(phone.port===Number(opts.port))io.fatal("Use a separate port for the phone companion.");
    }
    if(opts.accounts && (opts.headless||!["127.0.0.1","localhost","::1"].includes(opts.host??"127.0.0.1")))
      io.fatal("Account management requires authenticated loopback Studio.");
    if (opts.manageModels) {
      if (!["127.0.0.1","localhost","::1"].includes(opts.host ?? "127.0.0.1")) io.fatal("--manage-models requires a loopback host.");
      opts.hub = [...new Set([...(opts.hub ? String(opts.hub).split(",") : []), "ollama"])].join(",");
    }
    const { openStudioProject } = await import("../studio-project");
    const projects = [...new Set<string>([opts.workspace, ...opts.project].map(p => realpathSync(p)))];
    if (projects.length > 6 || (projects.length > 1 && opts.storePath)) io.fatal("Use up to six projects with separate default stores.");
    if ((opts.issueComments || [opts.gitlabIssues, opts.linearIssues, opts.jiraIssues].some(x=>x!==undefined)) &&
        (projects.length!==1 || opts.parallel===false || opts.headless || !["127.0.0.1","localhost","::1"].includes(opts.host??"127.0.0.1")))
      io.fatal("Issue feeds require loopback Studio and one project with parallel sessions enabled.");
    let inspectServer;
    if(opts.inspectServer!==undefined){
      if(projects.length!==1 || opts.inspectApp || opts.inspectStatic || opts.parallel===false ||
        !["127.0.0.1","localhost","::1"].includes(opts.host??"127.0.0.1"))
        io.fatal("Server preview requires one Git project, one inspection source and a loopback host.");
      const {previewCommands}=await import("../../trace/server-preview");
      inspectServer=previewCommands(opts.inspectServer,opts.inspectBuild,opts.inspectPath);
    }else if(opts.inspectBuild!==undefined || opts.inspectPath!==undefined)io.fatal("Use --inspect-server with --inspect-build or --inspect-path.");
    if(opts.inspectStatic) {
      if(projects.length!==1 || opts.inspectApp || opts.parallel===false)io.fatal("Choose one Git project and one inspection source.");
      const {staticEntry}=await import("../../trace/static-preview");
      staticEntry(opts.inspectStatic);
    }
    if(opts.inspectApp) {
      const {previewAddress}=await import("../../trace/browser");
      opts.inspectApp=previewAddress(opts.inspectApp).href;
    }
    if (opts.github && (projects.length !== 1 || !/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/.test(opts.github)))
      io.fatal("Use --github owner/repo with one project.");
    if (opts.lsp && !pathMod.isAbsolute(opts.lsp)) io.fatal("--lsp requires an absolute path.");
    if (!/^[1-4]$/.test(opts.workers)) io.fatal("Choose --workers 1 to 4.");
    if (opts.resumeScheduled && (!opts.check.length || opts.fullAuto || opts.parallel === false))
      io.fatal("--resume-scheduled requires a check command, parallel sessions and shell approvals.");
    const clearTrackerAccess = () => {
      for (const name of ["GITLAB","LINEAR","JIRA"]) delete process.env["OCE_"+name+"_ACCESS_TOKEN"];
    };
    if (loginArgs) {
      const { AgentHub } = await import("../../trace/hub");
      const { parseToolRates, parseReserves } = await import("../../trace/spend");
      const {enableLogin} = await import("../trace-login");
      const daily = opts.dailyUsd === undefined ? undefined : Number(opts.dailyUsd);
      const reserve = opts.reserveUsd === undefined ? undefined : Number(opts.reserveUsd);
      if (daily !== undefined && !(Number.isFinite(daily) && daily > 0)) io.fatal("Choose a positive --daily-usd.");
      if (reserve !== undefined && !(Number.isFinite(reserve) && reserve > 0 && daily && reserve <= daily))
        io.fatal("Choose a positive --reserve-usd within --daily-usd.");
      if (opts.port !== undefined && (!/^\d+$/.test(opts.port) || Number(opts.port)>65535))
        io.fatal("Choose a valid port.");
      parseReserves(opts.reserveModels,reserve,daily);
      parseToolRates(opts.toolRates);
      new AgentHub(opts, "Trace");
      enableLogin(projects[0],loginArgs);
      text("Registered Trace for your next desktop sign-in. Use --service start to test now or --service disable-login to remove it.\n");
      return;
    }
    if (opts.background) {
      if(opts.apiKey || opts.fullAuto)io.fatal("Background runs require shell approvals and cannot accept --api-key.");
      const {startBackground}=await import("../trace-service");
      const started=await startBackground(projects[0],process.argv.slice(2));
      clearTrackerAccess();
      text("Trace is running in the background (PID "+started.pid+"). Use oce trace --service status, url or stop.\n");
      if(opts.open!==false && !opts.headless)await openBrowser(started.url,diag);
      return;
    }
    // Keep tracker access out of agent, terminal, model and check subprocesses.
    const {issueFeeds} = await import("../../trace/issue-feeds");
    const feeds=issueFeeds(opts);
    if(opts.issueComments && !opts.github && !feeds?.commentChannels().length)
      io.fatal("--issue-comments requires --github or a connected tracker with write access.");
    clearTrackerAccess();
    const supervised=!!process.send && process.env.OCE_TRACE_SUPERVISED==="1";
    if(supervised)delete process.env.OCE_TRACE_SUPERVISED;
    if (opts.agent && opts.agent !== "trace" && !opts.provider) opts.provider = "ollama";
    const openProject = (workspace: string, first: boolean) => openStudioProject({
      opts: { ...opts, workspace, ...(first ? {} : { resume: undefined, continue: false }) },
      diag, resolveConfig: (o) => resolveConfig(o, io), fatal: io.fatal,
    });
    const opened: Awaited<ReturnType<typeof openProject>>[] = [];
    try {
      for (const workspace of projects) opened.push(await openProject(workspace, !opened.length));
      if(inspectServer && (!opened[0].registry || !opened[0].session.workspaceTools?.gitAllowed()))
        throw Error("Server preview requires a Git project and permission to run local commands.");
    } catch (error) { await Promise.all(opened.map(p => p.close())); throw error; }
    const { startTraceServer } = await import("../../trace/server");
    const { built } = opened[0];

    // Assets sit beside the compiled server (dist/trace/studio). Absent until
    // `npm run build:studio` has run — the API still serves, and the static
    // handler says so rather than 404ing blankly.
    const staticDir = pathMod.join(__dirname, "..", "..", "trace", "studio");
    const server = await startTraceServer({
      phone,liveReview,
      issueFeeds: feeds,
      issueComments:opts.issueComments,
      manageModels: opts.manageModels,
      inspectApp: opts.inspectApp,
      inspectStatic: opts.inspectStatic,
      inspectServer,
      session: opened[0].session, registry: opened[0].registry, projects: opened,
      port: opts.port ? Number(opts.port) : 0,
      host: opts.host,
      ...(opts.headless ? {} : { staticDir }),
      onLog: (m) => diag.progress(m + "\n"),
    }).catch(async error=>{await Promise.all(opened.map(p=>p.close()));throw error});

    let stopped = false;
    const stopping = new Promise<void>(resolve => {
      const stop = () => {
        stopped = true;
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      if(supervised){
        process.once("disconnect",stop);
        process.on("message",message=>{if(message==="stop")stop();});
        if(!process.connected)stop();
      }
    });
    try {
      if (opts.resumeScheduled) {
        for (const project of opened) {
          if (stopped) break;
          const restored = await project.registry?.restoreSchedules();
          if (restored) diag.progress(`Restored ${restored} scheduled task(s).\n`);
        }
      }
      if (stopped) return;
      if(supervised)process.send?.({url:server.url});
      else text(`\n  Trace  ${server.url}\n  ${built.provider}/${built.model} · ${built.ctx.getChunkCount().toLocaleString()} chunks · ${built.permissions.getMode()}\n  Ctrl+C to stop.\n`);
      if (opts.open !== false && !opts.headless) await openBrowser(server.url, diag);

      await stopping;
    } finally {
      await server.close();
      await Promise.all(opened.map(p => p.close()));
      if(supervised && process.connected)process.disconnect?.();
    }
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
