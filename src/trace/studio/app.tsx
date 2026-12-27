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
import { browserHost, type EvidenceAnchor, type StudioHost, type TraceTransport, type TraceTransportHandlers } from "./transport";
import { initialState, railEntries, reduce, type ViewState } from "../view-model";
import {
  Composer, EvidenceRail, Notices, ReviewPanel, SessionSwitcher, Spine, StatusBar, Transcript,
  type SessionReview, type SessionSummary,
} from "./components";
import { ProjectMap, Delivery, Finder, HubDialog, TaskBoard, type HubData } from "./desk";
import { ImportDialog } from "./imports";
import { PeerReview } from "./peer";
import { RoutineDialog } from "./routines";
import { PhoneDialog, PhoneIndicator } from "./phone-access";
import { ObserverPanel, ObserverStatus } from "./observer-panel";
import { PluginMarket } from "./plugins";
import { SourceControl } from "./source-control";
import { ReferenceDialog } from "./references";
import { Dictation } from "./dictation";
import { LayoutDialog, Pane, useLayout } from "./layout";
import { Activity, attention, Reports } from "./inbox";
import type { InboxItem } from "../inbox";
import { TerminalDialog } from "./terminal";
import { Bot, Mic, ChevronsUpDown, Layers3, Terminal, AppWindow, PanelLeft, PanelRight, Play, SquareTerminal } from "lucide-react";
import { Console, EditorDialog, HistoryDialog, Icon, Inspector, Modal, Navigator, WorktreeRecovery, Preview, TaskDialog, TaskStrip, busy, type Job } from "./workbench";
import { CommandPalette, type PaletteAction } from "./palette";

const MODES: ApprovalMode[] = ["suggest", "auto-edit", "full-auto"];

export interface StudioOptions {
  /** Build the transport. Default: the HTTP/EventSource client for `oce trace`. */
  transport?: (handlers: TraceTransportHandlers) => TraceTransport;
  host?: Partial<StudioHost>;
}

// Electron has no window.prompt. Reuse Studio's modal so a nested review
// keeps its current hunk and keyboard focus when the question closes.
function useDesktopQuestion() {
  type Question = { label: string; initial: string; resolve: (answer: string | null) => void };
  const pending = React.useRef<Question | null>(null);
  const [question, show] = React.useState<Question | null>(null);
  const ask = React.useCallback((label: string, initial = "") =>
    new Promise<string | null>(resolve => {
      if (pending.current) return resolve(null);
      pending.current = {label, initial, resolve};
      show(pending.current);
    }), []);
  React.useEffect(() => () => { pending.current?.resolve(null); pending.current = null; }, []);
  function finish(value: string | null) {
    pending.current?.resolve(value);
    pending.current = null;
    show(null);
  }
  const session = question?.label === sessionQuestion;
  const formId = React.useId();
  const dialog = question && <Modal title={session ? "New parallel session" : "Review comment"} close={()=>finish(null)}>
    <form id={formId} className="wb-form" onSubmit={e=>{e.preventDefault();finish(String(new FormData(e.currentTarget).get("answer") ?? ""));}}>
        <label>{question.label}
          {session ? <input name="answer" autoFocus maxLength={120} required placeholder="Session name"/> :
            <textarea name="answer" autoFocus rows={5} defaultValue={question.initial}/>}
        </label>
        {session && <small>Trace creates a separate branch and Git worktree. Your current conversation stays open.</small>}
    </form>
    <footer className="task-submit">
      <button className="wb-path" type="button" onClick={()=>finish(null)}>Cancel</button>
      <button className="wb-primary" form={formId} type="submit">{session ? "Create session" : "Save comment"}</button>
    </footer>
  </Modal>;
  return { ask, dialog };
}
const sessionQuestion = "What is this session for?";

function Studio({ options }: { options: StudioOptions }) {
  const [state, dispatch] = React.useReducer(reduce, initialState);
  const { ask, dialog: desktopQuestion } = useDesktopQuestion();
  const host = React.useMemo<StudioHost>(() => ({
    ...browserHost, ...(window.traceDesktop ? { ask } : {}), ...options.host,
  }), [options.host, ask]);
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [railOpen, setRailOpen] = React.useState(false);
  const [projects, roots] = React.useState<string[]>([]);
  const [project, choose] = React.useState(0);
  const [jobs, tasks] = React.useState<Job[]>([]);
  const [recoveryId, reviewRecovery] = React.useState<string>();
  const recoveryTask = jobs.find(t => t.id === recoveryId && !t.attached && t.recoveryIssue);
  const [resumeScheduled, enableRecovery] = React.useState(false);
  const [workers, capacity] = React.useState(1);
  const [view, setView] = React.useState<"board"|"inbox"|"reports"|"session">("session");
  const board = view === "board";
  const dashboard = (enabled: boolean) => setView(enabled?"board":"session");
  const [inbox, updateInbox] = React.useState<InboxItem[]>([]);
  const [offline, setOffline] = React.useState(false);
  const baselines = React.useRef(new Map<string, import("../browser").Inspection>());
  const [appAddress, setAppAddress] = React.useState<string>();
  const [serverEntry, setServerEntry] = React.useState<string>();
  const [staticEntry, setStaticEntry] = React.useState<string>();
  const [terminal, enableTerminal] = React.useState(false);
  const [prepare, setup] = React.useState<string>();
  const [localGit, allowGit] = React.useState(false);
  const [github, repo] = React.useState<string>();
  const [hub, roster] = React.useState<HubData>();
  const [checkCleanup, setCheckCleanup] = React.useState<ReturnType<typeof import("../../agent/command-runner").checkCleanup>>();
  const [checkMode, setCheckMode] = React.useState<import("../verification").CheckMode>("host");
  const [commands, checks] = React.useState<string[]>([]);
  const layout = useLayout();
  const { prefs, detached, dock } = layout;
  const [nav, showNav] = React.useState(() => window.innerWidth > 900 && prefs.navigation);
  React.useEffect(() => {
    const wide = matchMedia("(min-width: 901px)");
    const update = () => showNav(wide.matches && prefs.navigation);
    wide.addEventListener("change", update);
    return () => wide.removeEventListener("change", update);
  }, [prefs.navigation]);
  const [modal, show] = React.useState("");
  const [historyTerm, setHistoryTerm] = React.useState("");
  React.useEffect(()=>{if(modal!=="history")setHistoryTerm("")},[modal]);
  const [editor, openFile] = React.useState<{ file: string; line: number; anchor?: EvidenceAnchor }>();
  const [revision, refresh] = React.useReducer(n => n + 1, 0);
  const [consoleOpen, toggleConsole] = React.useState(prefs.console);
  const request = React.useRef(0);
  const enhanced = projects.length > 0;
  const [liveReview,allowLiveReview] = React.useState(false);
  const [phone,phoneStatus] = React.useState<import("../phone").PhonePanel["state"]>();
  const [observerStates, observers] = React.useState<import("../observer-access").AccessPanel["state"][]>([]);
  const [canImport,allowImport] = React.useState(false);
  const [canReview,allowReview] = React.useState(false);
  const [sharing,share] = React.useState(false);
  const [canManageRoutines,allowRoutines] = React.useState(false);
  const [canManagePlugins, allowPlugins] = React.useState(false);
  const [parallel, setParallel] = React.useState(false);
  const [sessions, setSessions] = React.useState<SessionSummary[]>([]);
  /** Which session THIS client is looking at, which is not the same as the
   *  server's active session — another window may be viewing a different one. */
  const [viewedId, setViewedId] = React.useState<string | null>(null);
  const [reviewing, setReviewing] = React.useState<{ id: string; title: string; review: SessionReview | null; needsRefresh?: boolean } | null>(null);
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
    const ticket = ++request.current;
    try {
      const list = await client.sessions();
      if (ticket !== request.current) return;
      roots(list.projects ?? []);
      updateInbox(list.inbox ?? []);
      setOffline(false);
      tasks(list.tasks ?? []);
      checks(list.commands ?? []);
      setCheckMode(list.checkMode ?? "host");
      setCheckCleanup(list.checkCleanup);
      enableRecovery(list.resumeScheduled===true);
      allowGit(!!list.localGit && list.parallel);
      capacity(list.workers??1); setup(list.prepare); repo(list.github); enableTerminal(!!list.terminal); setAppAddress(list.inspectApp); setStaticEntry(list.inspectStatic); setServerEntry(list.inspectServer);
      observers(list.observerStates??[]);
      phoneStatus(list.phoneState?.state);
      allowPlugins(list.canManagePlugins === true);
      allowRoutines(list.canManageRoutines === true);
      allowReview(list.peerReview===true);
      allowLiveReview(list.liveReview===true);
      allowImport(list.canImportHistory===true);
      setParallel(list.parallel);
      setSessions(list.sessions);
    } catch { if(ticket===request.current)setOffline(true); }
  }, [client]);

  React.useEffect(() => {
    void refreshSessions();
    if (sessions.length <= 1 && !enhanced) return;
    const timer = setInterval(refreshSessions, jobs.some(busy) ? 1000 : 3000);
    return () => clearInterval(timer);
  }, [refreshSessions, sessions.length, enhanced, jobs.some(busy)]);

  const selectSession = React.useCallback((id: string) => {
    dashboard(false);
    if (window.innerWidth <= 900) showNav(false);
    if (id === viewedId || !parallel) return;
    setRailOpen(false);
    // Clear first: the new session has its own sequence, and keeping the old
    // transcript would splice two conversations into one.
    dispatch({ type: "switch-session" });
    setViewedId(id);
    client.switchTo(id);
    void refreshSessions();
  }, [client, refreshSessions, viewedId, parallel]);

  const createSession = React.useCallback(async (preset?: string) => {
    const title = preset ?? await host.ask(sessionQuestion);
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
  const lookupFiles = React.useCallback((query: string) => client.files(query), [client]);
  React.useEffect(()=>{
    let alive=true;
    if (enhanced) client.workspace!("agents").then(v=>{if(alive)roster(v);}).catch(()=>{});
    return ()=>{alive=false;};
  },[client,enhanced,draftId,running,modal]);
  const go=(action:string)=>{
    if(window.innerWidth<=900)showNav(false);
    if(action==="board"||action==="inbox"||action==="reports")setView(old=>old===action?"session":action);
    else show(action);
  };
  const job = jobs.find(t => t.session === currentId);
  const locked = busy(job);
  const switchProject = (n: number, session: string|null = null) => {
    reviewRecovery(undefined);
    choose(n);dashboard(false);roster(undefined);
    setViewedId(session);
    setSessions([]);
    tasks([]);
    checks([]);
    client.switchProject!(n,session);
    void refreshSessions();
    if (window.innerWidth <= 900) showNav(false);
  };
  const openInbox = (item: InboxItem) => {
    if (item.project!==project) switchProject(item.project,item.attached?item.session:null);
    else if (item.attached) selectSession(item.session);
    if (!item.attached) {
      setView(item.task?"board":"session");
      showNav(true);
    }
  };
  const control = async (t: Job, action: string, goal?: string) => {
    if (action === "recover" && t.recoveryIssue) {
      reviewRecovery(t.id);
      return;
    }
    try {
      if (action === "dismiss" && !await host.confirm("Remove this task record? Worktree files are kept.")) return;
      await client.task!(action,t.id,{ goal, planTicket:t.plan?.ticket });
      if (action === "recover") selectSession(t.session);
    } catch { if (action === "recover") reviewRecovery(t.id); }
    await refreshSessions();
  };
  const startTask = async (goal: string, limit: number, budget: number, requires: string[], reviewer?:string, maxUSD?:number, scheduledAt?:number, agent=hub?.selected, durable=false, repeat?:Job['repeat'], planning?:Job['planning'], profile?:import('../profile').ProfileRef) => {
    let id = currentId;
    if (board || current?.existingBranch || !id || id === sessions[0]?.id) {
      const created = await client.createSession(goal.split("\n")[0].slice(0,64));
      if (created.status !== "ready") throw Error(created.error || "Could not create worktree.");
      id = created.id;
      selectSession(created.id);
    }
    try {
      await client.task!("start",id!,{ goal, limit, budget, requires, reviewer, maxUSD, scheduledAt, agent, durable, repeat, planning, profile });
      if(!board)edit("");
    } finally { await refreshSessions(); }
  };
  const [incoming,stage]=React.useState<{id:string;files:File[]}>();
  const attach=(files:File[])=>{stage({id:draftId,files});show("references");};
  React.useEffect(()=>{if(modal!=="references"||incoming?.id!==draftId)stage(undefined);},[modal,draftId]);
  const draft = drafts[draftId] ?? "";
  const edit = (text: string) => setDrafts(old => ({ ...old, [draftId]: text }));
  const insert = (text: string) => {
    setView("session");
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
    } catch (err) {
      setReviewing(r => r?.id === reviewing.id && r.review
        ? { ...r, needsRefresh: true, review: { ...r.review, verification: undefined } } : r);
      setReviewError(err instanceof Error ? err.message : "Landing failed.");
    } finally {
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
      ...(phone?[{id:"phone",label:"Phone access · pair a device",run:()=>go("phone")}]:[]),
      ...(observerStates.length ? [{ id: "observer", label: "SDK access · share live metrics",run:()=>show("observer") }] : []),
      ...(canManagePlugins ? [{ id: "plugins", label: "Plugin marketplace · verification checks",run:()=>show("plugins") }] : []),
      { id: "agents", label: "Agent hub · connect or hand off",run:()=>show("agents") },
      ...projects.map((name,index)=>({id:"project:"+index,label:"Open project · "+name,run:()=>switchProject(index)})),
      ...inbox.map(row=>({id:"activity:"+row.project+":"+(row.task??row.session),label:"Inbox · "+row.title,
        hint:row.kind,keywords:row.branch, run:()=>openInbox(row)})),
      ...(!running&&!locked&&!/^[!/]/.test(draft.trim())?[{id:"voice",label:"Dictate a message",keywords:"voice microphone",run:()=>show("voice")}]:[]),
      { id:"layout",label:"Workspace layout · panels and theme",keywords:"appearance dark light system detach",run:()=>go("layout") },
      { id:"inbox",label:"Inbox · all projects",keywords:"approvals failures",run:()=>go("inbox") },
      { id:"reports",label:"Task reports · agent performance",keywords:"verification history cost",run:()=>go("reports") },
      ...(canManageRoutines ? [{ id:"routines",label:"Routines · recurring tasks", run:()=>go("routines") }] : []),
      { id: "board",label:"Task queue · parallel workers",run:()=>go("board") },
      ...(localGit?[{id:"git",label:"Source control · branches, conflicts and commits",keywords:"git switch stage hunk",run:()=>go("git")}]:[]),
      { id: "find",label:"Intelligence · search all projects",run:()=>show("find") },
      ...(canImport?[{id:"imports", label:"Import conversations from other agents", keywords:"history claude codex opencode jsonl",run:()=>show("imports")}]:[]),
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
  ], [client, enhanced, localGit, canImport, canManagePlugins, canManageRoutines, phone, observerStates.length, job, running, createSession, host, parallel, openReview, selectSession, currentId, viewedSessions, inbox, projects, project, draft, locked]);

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
      "trace:new-session": () => {
        if (document.querySelector("dialog[open]")) return;
        if (parallel) void createSession();
        else void host.confirm("Clear this conversation and start again?").then(ok => {
          if (ok) void client.reset().catch(() => {});
        });
      },
      "trace:session": (e) => {
        if (document.querySelector("dialog[open]") || state.approval) return;
        const id = (e as CustomEvent<string>).detail;
        if (sessions.some(session => session.id === id && session.status === "ready")) selectSession(id);
      },
      "trace:rewind": (e) => {
        const hash = (e as CustomEvent<string>).detail;
        const match = state.checkpoints.filter(c => c.hash === hash || c.short === hash);
        if (match.length === 1) rewind(match[0].hash);
      },
    };
    for (const [channel, fn] of Object.entries(handlers)) window.addEventListener(channel, fn);
    return () => {
      for (const [channel, fn] of Object.entries(handlers)) window.removeEventListener(channel, fn);
    };
  }, [client, rewind, state.checkpoints, state.approval, sessions, selectSession, createSession, parallel, host]);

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
      if (e.key === "Escape" && view!=="session") {dashboard(false);return;}
      if (enhanced && (e.metaKey||e.ctrlKey) && e.shiftKey && e.key.toLowerCase()==="f"){e.preventDefault();show("find");return;}
      if (e.key === "Escape" && running && !paletteOpen) {
        e.preventDefault();
        if (locked && job) void control(job, "pause");
        else void client.interrupt().catch(() => {});
        return;
      }
      if (state.approval && !typing && !paletteOpen && (view==="session"||board)) {
        const decision = { y: "allow", a: "always", n: "deny" }[e.key.toLowerCase()];
        if (decision && !(decision === "always" && state.approval.onceOnly)) {
          e.preventDefault();
          void client.approve(state.approval.id, decision as "allow" | "always" | "deny");
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [client, running, nav, railOpen, state.approval, paletteOpen, job, locked, enhanced,view]);

  const evidence = <EvidenceRail prompt={state.turns.at(-1)?.prompt}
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
      >{enhanced && <ProjectMap key={draftId+":"+revision} client={client} open={cite} draft={insert} search={()=>show("find")}/>}</EvidenceRail>;
  return (
    <div className={enhanced ? "shell workbench" : "shell"} data-nav={nav} style={{"--nav-width":prefs.left+"px"} as React.CSSProperties}>
      {recoveryTask && <WorktreeRecovery key={recoveryTask.id} job={recoveryTask} client={client} refresh={refreshSessions}
        close={() => reviewRecovery(undefined)}
        attached={() => { reviewRecovery(undefined); setView("session"); selectSession(recoveryTask.session); }}/>}
      {enhanced ? nav && <Navigator phone={!!phone} observers={!!observerStates.length} plugins={canManagePlugins} git={localGit} go={go} board={board} view={view} attention={inbox.filter(attention).length} github={github} projects={projects} project={project} switchProject={switchProject}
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
            {terminal&&<Icon label="Interactive terminal" disabled={running||locked} onClick={()=>show("terminal")}><Terminal/></Icon>}
            <Icon label="Local preview" onClick={() => show("preview")}><AppWindow/></Icon>
            <Icon label="Toggle command console" onClick={() => {
              if(detached.console) detached.console.focus();
              else if(view!=="session") { setView("session"); toggleConsole(true); }
              else toggleConsole(n=>!n);
            }}><SquareTerminal/></Icon>
            <span className="rail-toggle"><Icon label="Open inspector" onClick={() => { if(detached.inspector){detached.inspector.focus();return} layout.update({inspector:true});setRailOpen(true); showNav(false); }}><PanelRight/></Icon></span>
          </> : <button className="btn" type="button" onClick={() => setPaletteOpen(true)} aria-label="Commands">⌘ K</button>}
          {parallel && <button className="btn" type="button" disabled={!currentId || running || locked} onClick={() => currentId && void openReview(currentId)}>
            Review{current?.changedFiles ? " · " + current.changedFiles : ""}
          </button>}
        </header>
        {phone&&<PhoneIndicator state={phone} open={()=>go("phone")}/>}
        {enhanced && <ObserverStatus states={observerStates} project={project} open={index=>{if(index!==project)switchProject(index);go("observer")}}/>}
        {!state.connected && <div className="reconnecting">Reconnecting — the session is intact and will resume where it left off.</div>}
        {view==="inbox" ? <Activity rows={inbox} projects={projects} offline={offline} open={openInbox} close={()=>dashboard(false)}/> :
         view==="reports" ? <Reports key={project} project={projects[project]} client={client} close={()=>dashboard(false)}
          version={jobs.map(j=>j.id+j.stage).join("/")}/> :
         board && !state.approval ? <TaskBoard routines={canManageRoutines ? ()=>show("routines") : undefined} client={client} jobs={jobs} workers={workers} inspect={(session,file)=>{selectSession(session);cite(file);}} open={selectSession} newTask={()=>show("task")}
          control={(t,a,g)=>void control(t,a,g)} close={()=>dashboard(false)} /> : <>
        {job && <TaskStrip client={client} key={job.id} job={job} control={(action,goal) => void control(job,action,goal)} restore={async () => {
          await client.task!("rollback",job.id,{rollbackRevision:job.revision,rollbackTicket:job.rollbackTicket});
          await refreshSessions();
        }}/> }
        <Transcript
          onDraft={insert}
          state={state}
          onCite={cite}
          onApprove={(id, decision) => void client.approve(id, decision).catch(() => {})}
        />
        </>}
        {enhanced && <Pane target={detached.console} dock={()=>dock("console")}>
          <div hidden={!consoleOpen || !!state.approval || (view!=="session" && !detached.console)}>
            <Console key={draftId} client={client} disabled={running || locked || !!state.approval} close={() => {dock("console"); toggleConsole(false)}}/>
          </div>
        </Pane>}
        {(view==="session" || (board && state.approval)) && <>
        {enhanced && <>
          <div className="wb-run">
            {hub && <button className="agent-button" aria-label="Select agent" onClick={()=>show("agents")}><Bot/><span>{hub.engines.find(e=>e.id===hub.selected)?.label}</span><ChevronsUpDown/></button>}
            <Icon label="Dictate a message" disabled={running||locked||/^[!/]/.test(draft.trim())} onClick={()=>show("voice")}><Mic/></Icon>
            {!job && <button onClick={() => show("task")} disabled={running}><Play/> Run task</button>}
            {!!jobs.length && <button aria-label="View task queue" onClick={()=>dashboard(true)}><Layers3/>{jobs.filter(busy).length} live</button>}
          </div>
        </>}
        <Composer
          key={draftId}
          value={draft} setValue={edit}
          running={running && !locked}
          disabled={running || locked}
          attach={enhanced && client.workspace ? attach : undefined}
          onSubmit={submitComposer}
          onInterrupt={() => void client.interrupt()}
          onLookupFiles={lookupFiles}
        />
        </>}
      </div>

      {modal==="references" && incoming?.id===draftId && <ReferenceDialog key={draftId} client={client} initial={incoming.files} message={draft} edit={edit}
        close={()=>show("")} sent={()=>{edit("");show("");setView("session");}}/>}
      {modal==="voice" && <Dictation close={()=>show("")} insert={insert}/>}
      {modal==="layout" && <LayoutDialog layout={layout} nav={window.innerWidth>900?nav:prefs.navigation} consoleOpen={consoleOpen} close={()=>show("")}
        apply={next=>{layout.update(next);showNav(next.navigation && window.innerWidth>900);toggleConsole(next.console);}}/>}
      {enhanced ? prefs.inspector && <Pane target={detached.inspector} dock={()=>dock("inspector")}>
       <Inspector width={prefs.right} size={right=>layout.update({right})} key={"inspector:"+draftId} client={client} opened={railOpen} close={() => setRailOpen(false)}
        cite={cite} insert={insert} version={[revision,currentTurn,running].join(":")}>{evidence}</Inspector></Pane> : evidence}
      {editor && <EditorDialog client={client} {...editor} close={() => openFile(undefined)} saved={() => { refresh(); void refreshSessions(); }}/>}
      {modal==="terminal" && <TerminalDialog key={"terminal:"+draftId} client={client} close={()=>show("")}/>}
      {modal==="phone"&&phone&&<PhoneDialog key={draftId} client={client} project={project} id={currentId??""} title={current?.title||state.meta?.title||"Current session"} close={()=>show("")} refresh={refreshSessions}/>}
      {modal==="observer" && <ObserverPanel key={draftId} client={client} id={currentId??""} title={current?.title || state.meta?.title || "Current session"} refresh={refreshSessions} close={()=>show("")}/>}
      {modal==="routines" && canManageRoutines && <RoutineDialog key={project} client={client} jobs={jobs} close={()=>show("")} refresh={refreshSessions} open={id=>{show("");dashboard(false);selectSession(id);}}/>}
      {modal==="plugins" && canManagePlugins && <PluginMarket key={project} client={client} close={()=>show("")}/>}
      {modal==="agents" && hub && <HubDialog client={client} hub={hub} set={roster} close={()=>show("")} disabled={running||locked}/>}
      {modal==="find" && <Finder client={client} initial="" close={()=>show("")} open={(index,file,line,anchor)=>{
        show(""); if(index>=0&&index!==project)switchProject(index);
        if(file)openFile({file,line:line??1,anchor});else show("history");
      }}/>}
      {modal==="git" && localGit && currentId && <SourceControl key={draftId} client={client} host={host} id={currentId}
        close={()=>show("")} select={id=>{show("");selectSession(id);}}
        changed={()=>{refresh();void refreshSessions();}}/>}
      {modal==="github" && github && <Delivery openTask={id=>{show("");dashboard(false);selectSession(id);void refreshSessions();}} host={host} client={client} repo={github} close={()=>show("")} draft={text=>{show("");dashboard(false);insert(text);}}/>}
      {modal==="imports" && canImport && <ImportDialog key={draftId} project={projects[project]??"project"} client={client} insert={text=>{dashboard(false);insert(text)}} blocked={running||locked||!!state.approval||/^[!/]/.test(draft.trim())} close={()=>show("")}/>}
      {modal === "history" && <HistoryDialog imports={canImport?()=>show("imports"):undefined} client={client} initial={historyTerm} close={() => show("")}/>}
      {modal === "preview" && <Preview key={draftId} attach={attach} close={() => show("")} address={appAddress} staticEntry={staticEntry} serverEntry={serverEntry} client={client}
        baselines={baselines.current} session={draftId}
        inspect={(viewport,click)=>client.workspace!("inspect",{mobile:viewport==="mobile",viewport,click})} annotate={async label=>{
          const text=await host.ask("Comment on "+label);
          if(text?.trim()){show("");dashboard(false);insert("Local preview · "+label+"\n"+text.trim());}
        }}/>}
      {desktopQuestion}
      {modal === "task" && <TaskDialog checkCleanup={checkCleanup} checkMode={checkMode} refresh={refreshSessions} workers={workers} resumeScheduled={resumeScheduled} client={client} initial={board?"":draft} hub={hub} prepare={prepare} jobs={jobs} commands={commands} start={startTask} parallel={parallel}
        isolated={!board && !current?.existingBranch && currentId !== sessions[0]?.id} close={() => show("")}/>}

      <StatusBar
        state={state}
        onCycleMode={cycleMode}
        onOpenPalette={() => setPaletteOpen(true)}
        onToggleRail={() => setRailOpen(o => !o)}
      />
      {reviewing && (
        <ReviewPanel
          needsRefresh={reviewing.needsRefresh}
          peer={canReview&&!reviewing.needsRefresh?()=>share(true):undefined}
          revert={client.revertHunk&&!reviewing.needsRefresh?async index=>{
            const hash=reviewing.review?.revision;
            if(!hash || !await host.confirm("Revert this hunk in the worktree? This discards the selected changes and invalidates checks."))return;
            setChecking(true);
            try {await client.revertHunk!(reviewing.id,hash,index);refresh();await openReview(reviewing.id);}
            catch(e){setReviewError(e instanceof Error?e.message:"Revert failed.");}
            finally{setChecking(false);}
          }:undefined}
          annotate={enhanced&&!reviewing.needsRefresh?async line=>{
            const note=await host.ask("Comment on this line for the agent");
            if(note?.trim()){setReviewing(null);dashboard(false);insert("Review this diff:\n"+line+"\n"+note.trim());}
          }:undefined}
          publish={github?async()=>{
            if(!await host.confirm("Push the verified snapshot to a new branch on "+github+" and open a draft pull request?"))return;
            setLanding(true);
            try {
              const result=await client.workspace!("github",{control:"draft",confirm:github,revision:reviewing.review?.revision});
              setReviewError("Draft opened · "+result.url);
            }catch(e){setReviewError(e instanceof Error?e.message:"Publishing failed.");}
            finally{setLanding(false);}
          }:undefined}
          title={reviewing.title}
          review={reviewing.review}
          busy={landing}
          checking={checking}
          error={reviewError}
          onRefresh={() => void openReview(reviewing.id)}
          onVerify={() => void verify()}
          onLand={() => void landSession()}
          onClose={() => {share(false);setReviewing(null);}}
        />
      )}
      {sharing && canReview && reviewing?.review?.revision && <PeerReview live={liveReview} client={client} id={reviewing.id} revision={reviewing.review.revision} close={()=>share(false)}/>}
      <Notices notices={state.notices} onDismiss={id => dispatch({ type: "dismiss-notice", id })} />
      <CommandPalette open={paletteOpen} actions={actions} onClose={() => setPaletteOpen(false)}
        client={enhanced?client:undefined} jump={(index,file,line,title)=>{
          if(index!==project)switchProject(index);
          if(file) cite(file,line); else {setHistoryTerm(title??""); show("history");}
        }}/>
    </div>
  );
}

export function mount(container: HTMLElement, options: StudioOptions = {}): void {
  createRoot(container).render(<Studio options={options} />);
}

export type { ViewState };
