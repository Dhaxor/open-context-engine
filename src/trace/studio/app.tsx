/**
 * Studio — the workspace shell.
 *
 * Hosts without HTTP workspace operations retain the compact spine. Studio
 * and Electron put checkpoints below the session list in project navigation.
 */

import * as React from "react";
import { createRoot } from "react-dom/client";
import type { ApprovalMode } from "../protocol";
import { parseComposer } from "../composer";
import { TraceClient } from "./client";
import { browserHost, type StudioHost, type TraceTransport, type TraceTransportHandlers } from "./transport";
import { initialState, railEntries, reduce, type ViewState } from "../view-model";
import {
  Composer, EvidenceRail, Notices, ReviewPanel, SessionSwitcher, Spine, StatusBar, Transcript,
  type SessionReview, type SessionSummary,
} from "./components";
import { AppWindow, PanelLeft, PanelRight, Play, SquareTerminal } from "lucide-react";
import { Console, EditorDialog, HistoryDialog, Icon, Inspector, Navigator, Preview, TaskDialog, TaskStrip, busy, type Job } from "./workbench";
import { CommandPalette, type PaletteAction } from "./palette";

const MODES: ApprovalMode[] = ["suggest", "auto-edit", "full-auto"];

export interface StudioOptions {
  /** Build the transport. Default: the HTTP/EventSource client for `oce trace`. */
  transport?: (handlers: TraceTransportHandlers) => TraceTransport;
  host?: Partial<StudioHost>;
}

function Studio({ options }: { options: StudioOptions }) {
  const [state, dispatch] = React.useReducer(reduce, initialState);
  const host = React.useMemo<StudioHost>(() => ({ ...browserHost, ...options.host }), [options.host]);
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [railOpen, setRailOpen] = React.useState(false);
  const [projects, roots] = React.useState<string[]>([]);
  const [project, choose] = React.useState(0);
  const [jobs, tasks] = React.useState<Job[]>([]);
  const [commands, checks] = React.useState<string[]>([]);
  const [nav, showNav] = React.useState(() => window.innerWidth > 900);
  React.useEffect(() => {
    const wide = matchMedia("(min-width: 901px)");
    const update = () => showNav(wide.matches);
    wide.addEventListener("change", update);
    return () => wide.removeEventListener("change", update);
  }, []);
  const [modal, show] = React.useState("");
  const [editor, openFile] = React.useState<{ file: string; line: number }>();
  const [revision, refresh] = React.useReducer(n => n + 1, 0);
  const [consoleOpen, toggleConsole] = React.useState(false);
  const request = React.useRef(0);
  const enhanced = projects.length > 0;
  const [parallel, setParallel] = React.useState(false);
  const [sessions, setSessions] = React.useState<SessionSummary[]>([]);
  /** Which session THIS client is looking at, which is not the same as the
   *  server's active session — another window may be viewing a different one. */
  const [viewedId, setViewedId] = React.useState<string | null>(null);
  const [reviewing, setReviewing] = React.useState<{ id: string; title: string; review: SessionReview | null } | null>(null);
  const [checking, setChecking] = React.useState(false);
  const [reviewError, setReviewError] = React.useState("");
  const [drafts, setDrafts] = React.useState<Record<string, string>>({});
  const [landing, setLanding] = React.useState(false);

  const client = React.useMemo<TraceTransport>(() => {
    const handlers: TraceTransportHandlers = {
      onEvent: envelope => dispatch({ type: "event", envelope }),
      onConnectionChange: connected => dispatch({ type: "connection", connected }),
      // Surfaces in the same notice strip as server-side problems, but through
      // its own action — a fake envelope would move the stream cursor.
      onError: message => dispatch({ type: "local-error", message }),
      onReset: () => dispatch({ type: "switch-session" }),
    };
    return options.transport ? options.transport(handlers) : new TraceClient(TraceClient.tokenFromLocation(), handlers);
  }, [options]);

  React.useEffect(() => {
    client.connect();
    return () => client.stop();
  }, [client]);

  const running = state.phase !== "idle" && state.phase !== "interrupted";
  const currentTurn = state.turns[state.turns.length - 1]?.turn ?? 0;

  // The registry has no push channel — a session's own stream carries its
  // events, not the roster. Poll more frequently during background tasks.
  const refreshSessions = React.useCallback(async () => {
    try {
      const ticket = ++request.current;
      const list = await client.sessions();
      if (ticket !== request.current) return;
      roots(list.projects ?? []);
      tasks(list.tasks ?? []);
      checks(list.commands ?? []);
      setParallel(list.parallel);
      setSessions(list.sessions);
    } catch { /* offline */ }
  }, [client]);

  React.useEffect(() => {
    void refreshSessions();
    if (sessions.length <= 1 && !enhanced) return;
    const timer = setInterval(refreshSessions, jobs.some(busy) ? 1000 : 3000);
    return () => clearInterval(timer);
  }, [refreshSessions, sessions.length, enhanced, jobs.some(busy)]);

  const selectSession = React.useCallback((id: string) => {
    if (window.innerWidth <= 900) showNav(false);
    if (id === viewedId) return;
    setRailOpen(false);
    // Clear first: the new session has its own sequence, and keeping the old
    // transcript would splice two conversations into one.
    dispatch({ type: "switch-session" });
    setViewedId(id);
    client.switchTo(id);
    void refreshSessions();
  }, [client, refreshSessions, viewedId]);

  const createSession = React.useCallback(async (preset?: string) => {
    const title = preset ?? await host.ask("What is this session for?");
    if (title === null) return;
    try {
      const created = await client.createSession(title.trim() || "Untitled session");
      await refreshSessions();
      if (created?.id) selectSession(created.id);
    } catch { /* surfaced as a notice by the client */ }
  }, [client, host, refreshSessions, selectSession]);

  // The highlighted chip is what this window shows, not what the server calls
  // active — two windows can watch different sessions at the same time.
  const viewedSessions = React.useMemo(
    () => (viewedId ? sessions.map(s => ({ ...s, active: s.id === viewedId })) : sessions),
    [sessions, viewedId],
  );

  const current = viewedSessions.find(s => s.active);
  const currentId = current?.id ?? viewedId ?? state.meta?.id;
  const draftId = project + ":" + (currentId ?? "initial");
  const job = jobs.find(t => t.session === currentId);
  const locked = busy(job);
  const switchProject = (n: number) => {
    choose(n);
    setViewedId(null);
    setSessions([]);
    tasks([]);
    checks([]);
    client.switchProject!(n);
    void refreshSessions();
    if (window.innerWidth <= 900) showNav(false);
  };
  const control = async (t: Job, action: string, goal?: string) => {
    try {
      if (action === "dismiss" && !await host.confirm("Remove this task record? Worktree files are kept.")) return;
      await client.task!(action,t.id,{ goal });
      if (action === "recover") selectSession(t.session);
    } catch { /* client posts a notice */ }
    await refreshSessions();
  };
  const startTask = async (goal: string, limit: number, budget: number, after?: string) => {
    let id = currentId;
    if (!id || id === sessions[0]?.id) {
      const created = await client.createSession(goal.split("\n")[0].slice(0,64));
      if (created.status !== "ready") throw Error(created.error || "Could not create worktree.");
      id = created.id;
      selectSession(created.id);
    }
    try {
      await client.task!("start",id!,{ goal, limit, budget, after });
      edit("");
    } finally { await refreshSessions(); }
  };
  const draft = drafts[draftId] ?? "";
  const edit = (text: string) => setDrafts(old => ({ ...old, [draftId]: text }));
  const insert = (text: string) => {
    edit(draft ? draft + "\n" + text : text);
    setRailOpen(false);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus());
  };

  const openReview = React.useCallback(async (id: string) => {
    setReviewError("");
    setReviewing({ id, title: sessions.find(s => s.id === id)?.title ?? "session", review: null });
    try {
      const review = await client.reviewSession(id);
      setReviewing(r => (r && r.id === id ? { ...r, review } : r));
    } catch {
      setReviewing(null);
    }
  }, [client, sessions]);

  const verify = async () => {
    const revision = reviewing?.review?.revision;
    if (!reviewing || !revision || !client.verifySession) return;
    setChecking(true);
    setReviewError("");
    try {
      const verification = await client.verifySession(reviewing.id, revision);
      setReviewing(r => r?.review?.revision === revision && r?.id === reviewing.id
        ? { ...r, review: { ...r.review!, verification } } : r);
    } catch (err) {
      setReviewError(err instanceof Error ? err.message : "Verification failed.");
    } finally { setChecking(false); }
  };

  const landSession = React.useCallback(async () => {
    if (!reviewing) return;
    setLanding(true);
    try {
      await client.landSession(reviewing.id, reviewing.review?.revision);
      setReviewing(null);
      // The landed session is gone; fall back to whatever the server now
      // considers active rather than streaming from a closed one.
      if (viewedId === reviewing.id) { dispatch({ type: "switch-session" }); setViewedId(null); client.switchTo(null); }
      await refreshSessions();
    } catch (err) { setReviewError(err instanceof Error ? err.message : "Landing failed."); } finally {
      setLanding(false);
    }
  }, [client, refreshSessions, reviewing, viewedId]);

  const closeSession = React.useCallback(async (id: string) => {
    // Uncommitted work in a session's worktree is kept unless it is explicitly
    // discarded; the confirm says which is about to happen.
    const target = sessions.find(s => s.id === id);
    const changed = target?.changedFiles ?? 0;
    const message = changed
      ? `Close "${target?.title}"? Its ${changed} changed file${changed === 1 ? "" : "s"} stay in the worktree.`
      : `Close "${target?.title}"?`;
    if (!await host.confirm(message)) return;
    try {
      await client.closeSession(id);
      if (viewedId === id) {
        dispatch({ type: "switch-session" });
        setViewedId(null);
        client.switchTo(null);
      }
    } catch { /* surfaced as a notice */ }
    await refreshSessions();
  }, [client, host, refreshSessions, sessions, viewedId]);

  const rewind = React.useCallback((hash: string) => {
    const target = state.checkpoints.find(c => c.hash === hash);
    const turns = state.turns.filter(t => target && t.turn > target.turn).length;
    const message = turns
      ? `Rewind to ${target!.short}? This undoes ${turns} turn${turns === 1 ? "" : "s"} and the file changes they made.`
      : `Rewind to ${target?.short}?`;
    // Rewinding rewrites files. It is reversible in principle and alarming in
    // practice, so it asks — the one destructive action in the UI that does.
    void host.confirm(message).then(ok => { if (ok) void client.rewind(hash).catch(() => {}); });
  }, [client, host, state.checkpoints, state.turns]);

  const cite = React.useCallback((file: string, line = 1) => {
    if (enhanced) openFile({ file, line });
    else host.openFile(file, line);
  }, [enhanced, host]);

  const cycleMode = React.useCallback(() => {
    const current = state.meta?.mode ?? "suggest";
    const next = MODES[(MODES.indexOf(current) + 1) % MODES.length];
    void client.setMode(next).catch(() => {});
  }, [client, state.meta]);

  const actions = React.useMemo<PaletteAction[]>(() => [
    ...(enhanced ? [
      { id: "history", label: "Search conversation history", run: () => show("history") },
      { id: "console", label: "Toggle command console", run: () => toggleConsole(o => !o) },
      { id: "preview", label: "Preview a local app", run: () => show("preview") },
      ...(!job && !running ? [{ id: "task", label: "Run a task in a worktree", run: () => show("task") }] : []),
    ] : []),
    { id: "interrupt", label: "Interrupt the current turn", hint: "esc", run: () => void client.interrupt() },
    { id: "compact", label: "Compact the conversation", keywords: "context shrink summarize", run: () => void client.compact() },
    { id: "reset", label: "Clear the conversation", keywords: "new reset", run: () => { void host.confirm("Clear this conversation?").then(ok => { if (ok) void client.reset(); }); } },
    ...MODES.map(mode => ({
      id: `mode-${mode}`,
      label: `Approval mode: ${mode}`,
      keywords: "permissions approve",
      run: () => void client.setMode(mode),
    })),
    { id: "rail", label: "Toggle the evidence rail", run: () => setRailOpen(o => !o) },
    ...(parallel ? [{ id: "new-parallel", label: "New parallel session", keywords: "worktree branch fork", run: () => void createSession() }] : []),
    ...(parallel && currentId ? [{
      id: "review",
      label: "Review this session's changes",
      keywords: "diff merge land worktree",
      run: () => void openReview(currentId),
    }] : []),
    ...viewedSessions.filter(s => !s.active).map(s => ({
      id: `switch-${s.id}`,
      label: `Switch to: ${s.title}`,
      keywords: `session ${s.branch ?? ""}`,
      run: () => selectSession(s.id),
    })),
  ], [client, enhanced, job, running, createSession, host, parallel, openReview, selectSession, currentId, viewedSessions]);

  /**
   * One entry point for everything typed into the composer.
   *
   * The parser decides what it was; this only dispatches. Both surfaces route
   * through the same `parseComposer`, so `!npm test` and `/mode full-auto` mean
   * the same thing in the browser and the terminal.
   */
  const submitComposer = React.useCallback((text: string) => {
    const intent = parseComposer(text);
    switch (intent.kind) {
      case "empty":
        return;
      case "shell":
        void client.shell(intent.command).catch(() => {});
        return;
      case "prompt":
        void client.prompt(intent.text).catch(() => {});
        return;
      case "command": {
        const { name, args } = intent;
        if (name === "compact") { void client.compact().catch(() => {}); return; }
        if (name === "reset") { void client.reset().catch(() => {}); return; }
        if (name === "rail") { setRailOpen(o => !o); return; }
        if (name === "sessions") { void refreshSessions(); setPaletteOpen(true); return; }
        if (name === "review" || name === "land") {
          if (currentId) void openReview(currentId);
          else dispatch({ type: "local-error", message: "Switch to a parallel session first." });
          return;
        }
        if (name === "new") { void createSession(args); return; }
        if (name === "mode") {
          const mode = MODES.includes(args as ApprovalMode) ? (args as ApprovalMode) : null;
          if (mode) void client.setMode(mode).catch(() => {});
          else cycleMode();
          return;
        }
        if (name === "rewind") {
          const target = args
            ? state.checkpoints.find(c => c.hash.startsWith(args))
            : state.checkpoints[state.checkpoints.length - 2];
          if (target) rewind(target.hash);
          return;
        }
        if (name === "exit") {
          const id = viewedId;
          if (id) void closeSession(id);
          return;
        }
        dispatch({ type: "local-error", message: `Unknown command /${name}` });
      }
    }
  }, [client, createSession, closeSession, cycleMode, refreshSessions, rewind, currentId, openReview, state.checkpoints, viewedId]);

  // Desktop menu and deep-link actions arrive as ordinary DOM events (see
  // desktop/preload.js). In a browser they simply never fire, so Studio needs
  // no notion of whether it is running inside a shell.
  React.useEffect(() => {
    const handlers: Record<string, (e: Event) => void> = {
      "trace:command-palette": () => setPaletteOpen(o => !o),
      "trace:toggle-rail": () => setRailOpen(o => !o),
      "trace:interrupt": () => void client.interrupt().catch(() => {}),
      "trace:new-session": () => void client.reset().catch(() => {}),
      "trace:rewind": (e) => {
        const hash = (e as CustomEvent<string>).detail;
        if (hash) void client.rewind(hash).catch(() => {});
      },
    };
    for (const [channel, fn] of Object.entries(handlers)) window.addEventListener(channel, fn);
    return () => {
      for (const [channel, fn] of Object.entries(handlers)) window.removeEventListener(channel, fn);
    };
  }, [client]);

  // Global keys. Approval shortcuts only bind while an approval is pending, so
  // y/a/n never steal a keystroke from the composer.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      const typing = e.target instanceof HTMLElement
        && (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT");

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(o => !o);
        return;
      }
      if (e.key === "Escape" && !paletteOpen && (railOpen || (nav && window.innerWidth <= 900))) {
        setRailOpen(false);
        if (window.innerWidth <= 900) showNav(false);
        return;
      }
      if (e.key === "Escape" && running && !paletteOpen) {
        e.preventDefault();
        if (locked && job) void control(job, "pause");
        else void client.interrupt().catch(() => {});
        return;
      }
      if (state.approval && !typing && !paletteOpen) {
        const decision = { y: "allow", a: "always", n: "deny" }[e.key.toLowerCase()];
        if (decision && !(decision === "always" && state.approval.onceOnly)) {
          e.preventDefault();
          void client.approve(state.approval.id, decision as "allow" | "always" | "deny");
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [client, running, nav, railOpen, state.approval, paletteOpen, job, locked]);

  const evidence = <EvidenceRail
        open={railOpen}
        context={state.context}
        beforeTurn={state.beforeTurn}
        entries={railEntries(state)}
        plan={state.plan}
        onEditPlan={() => insert("Follow this revised plan and update progress as you go:\n" +
          state.plan.map(s => "- [" + (s.status === "completed" ? "x" : " ") + "] " + s.step).join("\n"))}
        onDismiss={() => setRailOpen(false)}
        onContext={(action, id) => void client.context(action, id).catch(() => {})}
        onCite={cite}
      />;
  return (
    <div className={enhanced ? "shell workbench" : "shell"} data-nav={nav}>
      {enhanced ? nav && <Navigator projects={projects} project={project} switchProject={switchProject}
        sessions={viewedSessions} jobs={jobs} select={selectSession} create={parallel ? () => void createSession() : undefined}
        close={id => void closeSession(id)} collapse={() => showNav(false)}
        history={() => show("history")} palette={() => setPaletteOpen(true)}
        recover={(t, dismiss) => void control(t,dismiss ? "dismiss" : "recover")}>
        {!!state.checkpoints.length && <><div className="wb-label">Checkpoints</div>
          <Spine checkpoints={state.checkpoints} currentTurn={currentTurn} onRewind={rewind}/></>}
      </Navigator> : <Spine checkpoints={state.checkpoints} currentTurn={currentTurn} onRewind={rewind}>
        {parallel && <SessionSwitcher
          sessions={viewedSessions}
          onSelect={selectSession}
          onCreate={() => void createSession()}
          onClose={id => void closeSession(id)}
        />}
      </Spine>}

      <div className="main">
        <header className="taskbar">
          {enhanced ? <Icon label="Toggle navigation" onClick={() => { showNav(n => !n); setRailOpen(false); }}><PanelLeft/></Icon> :
          <strong className="brand"><svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 6h18M3 12h12M3 18h6" fill="none" stroke="currentColor" strokeWidth="3"/>
          </svg>Trace</strong>}
          <span className="taskname" title={state.meta?.workspace}>{current?.title ?? state.meta?.title ?? "Workspace"}</span>
          {enhanced ? <>
            <Icon label="Local preview" onClick={() => show("preview")}><AppWindow/></Icon>
            <Icon label="Toggle command console" onClick={() => toggleConsole(n => !n)}><SquareTerminal/></Icon>
            <span className="rail-toggle"><Icon label="Open inspector" onClick={() => { setRailOpen(true); showNav(false); }}><PanelRight/></Icon></span>
          </> : <button className="btn" type="button" onClick={() => setPaletteOpen(true)} aria-label="Commands">⌘ K</button>}
          {parallel && <button className="btn" type="button" disabled={!currentId || running || locked} onClick={() => currentId && void openReview(currentId)}>
            Review{current?.changedFiles ? " · " + current.changedFiles : ""}
          </button>}
        </header>
        {!state.connected && <div className="reconnecting">Reconnecting — the session is intact and will resume where it left off.</div>}
        {job && <TaskStrip key={job.id} job={job} control={(action,goal) => void control(job,action,goal)}/>}
        <Transcript
          onDraft={insert}
          state={state}
          onCite={cite}
          onApprove={(id, decision) => void client.approve(id, decision).catch(() => {})}
        />
        {enhanced && <>
          <div hidden={!consoleOpen || !!state.approval}><Console key={draftId} client={client} disabled={running || locked} close={() => toggleConsole(false)}/></div>
          {!job && <div className="wb-run"><button onClick={() => show("task")} disabled={running}><Play/> Run task</button>
            <small>Isolated worktree · verified before review</small></div>}
        </>}
        <Composer
          key={draftId}
          value={draft} setValue={edit}
          running={running && !locked}
          disabled={running || locked}
          onSubmit={submitComposer}
          onInterrupt={() => void client.interrupt()}
          onLookupFiles={q => client.files(q)}
        />
      </div>

      {enhanced ? <Inspector key={draftId} client={client} opened={railOpen} close={() => setRailOpen(false)}
        cite={cite} insert={insert} version={[revision,currentTurn,running].join(":")}>{evidence}</Inspector> : evidence}
      {editor && <EditorDialog client={client} {...editor} close={() => openFile(undefined)} saved={() => { refresh(); void refreshSessions(); }}/>}
      {modal === "history" && <HistoryDialog client={client} close={() => show("")}/>}
      {modal === "preview" && <Preview close={() => show("")}/>}
      {modal === "task" && <TaskDialog client={client} initial={draft} jobs={jobs} commands={commands} start={startTask} parallel={parallel}
        isolated={currentId !== sessions[0]?.id} close={() => show("")}/>}

      <StatusBar
        state={state}
        onCycleMode={cycleMode}
        onOpenPalette={() => setPaletteOpen(true)}
        onToggleRail={() => setRailOpen(o => !o)}
      />
      {reviewing && (
        <ReviewPanel
          title={reviewing.title}
          review={reviewing.review}
          busy={landing}
          checking={checking}
          error={reviewError}
          onRefresh={() => void openReview(reviewing.id)}
          onVerify={() => void verify()}
          onLand={() => void landSession()}
          onClose={() => setReviewing(null)}
        />
      )}
      <Notices notices={state.notices} onDismiss={id => dispatch({ type: "dismiss-notice", id })} />
      <CommandPalette open={paletteOpen} actions={actions} onClose={() => setPaletteOpen(false)} />
    </div>
  );
}

export function mount(container: HTMLElement, options: StudioOptions = {}): void {
  createRoot(container).render(<Studio options={options} />);
}

export type { ViewState };
