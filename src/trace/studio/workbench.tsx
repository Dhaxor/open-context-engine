import { ToolPrices } from "./spending";
import { desktopChecks } from "../desktop/checks";
import { IssuePicker, IssueReview, verifyIssues, type LinkedIssue } from "./issues";
import { issuePosition } from "../issue-intake";
import {ProfileLibrary,Recipients,SkillSummary} from "./profiles";
import {checkBindings, type Profile, type InstalledProfile} from "../profile";
import { WorkerReview } from "./worker-review";
import {fromCapture} from "./references";
import {ServerCapture} from "./server-capture";
import { describePreview, stepsOf } from "../preview-steps";
import * as React from "react";
import { Undo2, ArrowDownRight, ArrowUpLeft, BookMarked, Ticket, Check, ChevronsUpDown, FileCode2, Pencil, ListTree,
  PanelsTopLeft, Smartphone, Radio, Puzzle, Inbox, ChartNoAxesColumn, Bot, Layers3, Github, FolderGit2, GitBranch, History, Network, PanelLeftClose, Pause, Play, Plus, RotateCw,
  Search, Square, Terminal, TestTubeDiagonal, X } from "lucide-react";
import type { HubData } from "./desk";
import type { LensHit } from "../language";
import type { WorkspaceTools } from "../intelligence";
import type { Task } from "../tasks";
import type { Impact, DocumentView, ChangeImpact } from "../intelligence";
import type { SessionMeta } from "../../agent/session-store";
import type { SessionSummary } from "./components";
import type { EvidenceAnchor, TraceTransport } from "./transport";
import { policies, routeTask, type Preference } from "../routing";
import { basename, modelUSD } from "../format";
import { ProjectRules } from "./project-rules";

export type Job = Task & { conflict?:import("../worker-resolution").ConflictNotice; slots?:number; ciRearm?: boolean; rollbackTicket?: string; restoreTree?: string; restore?: import("../rollback").RestoreFile[]; attached?: boolean; stopping?: string; waiting?: string };
type Client = TraceTransport;
type Open = (file: string, line?: number) => void;
const message = (e: unknown) => e instanceof Error ? e.message : "Operation failed";
export const busy = (job?: Job) => !!job && ["working","checking","repairing","queued"].includes(job.stage);

export function Icon({ label, children, onClick, disabled }: {
  label: string; children: React.ReactNode; onClick: () => void; disabled?: boolean;
}) {
  return <button type="button" className="wb-icon" title={label} aria-label={label} onClick={onClick} disabled={disabled}>{children}</button>;
}

export function Modal({ title, close, children, wide }: {
  title: string; close: () => void; children: React.ReactNode; wide?: boolean;
}) {
  const ref = React.useRef<HTMLDialogElement>(null);
  // Close before React detaches the node so native focus restoration can run.
  React.useLayoutEffect(() => { const el = ref.current!; el.showModal(); return () => el.close(); }, []);
  return <dialog className="wb-modal" data-wide={wide} aria-label={title} ref={ref}
    onCancel={e => { e.preventDefault(); close(); }}>
    <header><strong>{title}</strong><Icon label="Close" onClick={close}><X/></Icon></header>
    {children}
  </dialog>;
}

export function WorktreeRecovery({ job, client, close, attached, refresh }: {
  job: Job; client: TraceTransport; close: () => void; attached: () => void; refresh: () => Promise<void>;
}) {
  const [pending, wait] = React.useState(false);
  const [failure, fail] = React.useState(false);
  const [copy, copied] = React.useState<"done" | "failed">();
  const open = React.useRef(true);
  React.useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  const retry = async () => {
    wait(true);
    fail(false);
    try {
      await client.task!("recover", job.id, {}, false);
      if (open.current) attached();
    } catch {
      if (open.current) fail(true);
    } finally {
      if (open.current) {
        wait(false);
        void refresh();
      }
    }
  };
  return <Modal title="Worktree recovery" close={close}>
    <section className="checkout-help">
      <div>
        <small>Paused · Restart recovery off</small>
        <h2>{job.title}</h2>
        <p>{job.detail}</p>
      </div>
      <dl>
        <dt>Saved branch</dt>
        <dd><code>{job.branch}</code></dd>
        <dt>Original worktree</dt>
        <dd><code>{job.workspace}</code></dd>
      </dl>
      <p>Reattaching opens the checkout for review. The task stays paused until you resume it.</p>
      {failure && <p role="alert">Still detached. Check the saved location and retry.</p>}
      {copy === "failed" && <p role="status">Select the path above to copy it manually.</p>}
    </section>
    <footer>
      <button className="btn" onClick={async () => {
        try { await navigator.clipboard.writeText(job.workspace); copied("done"); }
        catch { copied("failed"); }
      }}>{copy === "done" ? "Path copied" : "Copy path"}</button>
      <button className="wb-primary" disabled={pending} onClick={retry}>
        <RotateCw/>{pending ? "Checking…" : "Reattach"}
      </button>
    </footer>
  </Modal>;
}

export function Navigator({ view, attention, projects, project, switchProject, sessions, jobs, select, create, close, collapse,
  recover, history, palette, go, board, git, github, plugins, observers, phone, children }: {
  view: string; attention: number;
  go: (action:string)=>void; board:boolean; git:boolean; github?:string; plugins:boolean; observers:boolean; phone?:boolean;
  projects: string[]; project: number; switchProject: (n: number) => void;
  sessions: SessionSummary[]; jobs: Job[]; select: (id: string) => void;
  create?: () => void; close: (id: string) => void; collapse: () => void;
  recover: (job: Job, dismiss?: boolean) => void; history: () => void; palette: () => void;
  children: React.ReactNode;
}) {
  return <aside className="wb-nav" aria-label="Projects and sessions">
    <header><strong className="brand"><svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2 5h20M2 12h14M2 19h8" fill="none" stroke="currentColor" strokeWidth="3.5"/></svg>Trace</strong>
      <div className="nav-tools"><Icon label="Workspace layout" onClick={()=>go("layout")}><PanelsTopLeft/></Icon>
      <Icon label="Hide navigation" onClick={collapse}><PanelLeftClose/></Icon></div></header>
    <label className="wb-project" title={projects[project]}><FolderGit2/>
      <select aria-label="Project" value={project} onChange={e => switchProject(+e.target.value)}>
        {projects.map((p,i) => <option key={p} value={i}>{projects.some(q => q !== p && basename(p) === basename(q)) ? (i+1)+" · "+basename(p)+" ("+p+")" : basename(p)}</option>)}
      </select><ChevronsUpDown/></label>
    <button aria-pressed={view==="inbox"} onClick={()=>go("inbox")}><Inbox/> Inbox {attention>0&&<kbd className="needs-attention">{attention}</kbd>}</button>
    <button onClick={()=>go("agents")}><Bot/> Agent hub</button>
    {phone && <button onClick={()=>go("phone")}><Smartphone/> Phone access</button>}
    {observers && <button onClick={()=>go("observer")}><Radio/> SDK access</button>}
    {plugins && <button onClick={()=>go("plugins")}><Puzzle/> Plugins</button>}
    <button aria-pressed={board} onClick={()=>go("board")}><Layers3/> Task queue <kbd>{jobs.filter(busy).length} live</kbd></button>
    <button onClick={()=>go("find")}><Network/> Intelligence</button>
    <button aria-pressed={view==="reports"} onClick={()=>go("reports")}><ChartNoAxesColumn/> Task reports</button>
    {git && <button onClick={()=>go("git")}><GitBranch/> Source control</button>}
    {github && <button onClick={()=>go("github")}><Github/> GitHub</button>}
    <button onClick={palette}><Search/> Commands <kbd>Ctrl K</kbd></button>
    <button onClick={history}><History/> History</button>
    <div className="wb-label">Sessions {create && <Icon label="New parallel session" onClick={create}><Plus/></Icon>}</div>
    {sessions.map((s,i) => {
      const task = jobs.find(t => t.session === s.id);
      return <div className="wb-session" key={s.id} data-selected={s.active}>
        <button disabled={s.status !== "ready"} title={s.error || s.title} onClick={() => select(s.id)}>
          <GitBranch/><span>{s.title || s.branch || "Workspace"}<small data-approval={s.needsApproval}>{s.needsApproval ? "Needs approval" : task?.stage ?? (s.running ? "working" : s.branch && s.branch !== s.title ? s.branch : i === 0 ? "Primary checkout" : s.status)}
            {s.changedFiles > 0 && " · " + s.changedFiles + " changed"}</small></span>
        </button>
        {i > 0 && <Icon label={"Close " + s.title} disabled={s.running || busy(task)} onClick={() => close(s.id)}><X/></Icon>}
      </div>;
    })}
    {jobs.some(t => !t.attached) && <div className="wb-label">Saved tasks</div>}
    {jobs.filter(t => !t.attached).map(t => <div key={t.id} className="wb-session">
      <button onClick={() => recover(t)}><RotateCw/><span>{t.title}<small data-issue={!!t.recoveryIssue}>{t.recoveryIssue?"Review worktree":"Reattach worktree"}</small></span></button>
      <Icon label="Dismiss saved task" onClick={() => recover(t,true)}><X/></Icon>
    </div>)}
    {children}
  </aside>;
}

export function HistoryDialog({ client, close, imports, initial="" }: { imports?:()=>void; client: Client; close: () => void; initial?:string }) {
  const [query, search] = React.useState(initial);
  const [list, set] = React.useState<SessionMeta[]>();
  const [error, fail] = React.useState("");
  const [waiting, wait] = React.useState(false);
  React.useEffect(() => { client.workspace!("history").then(set).catch(e => fail(message(e))); }, [client]);
  const matches = list?.filter(s => s.title.toLowerCase().includes(query.toLowerCase()));
  return <Modal title="Conversation history" close={close}>
    <div className="wb-form">
      {imports && <button className="imports-link" onClick={imports}><BookMarked/>Imported conversations<ArrowDownRight/></button>}
      <input autoFocus type="search" placeholder="Search by title" aria-label="Search history" value={query} onChange={e => search(e.target.value)}/>
      <small>Open a copy in this checkout. Files and checkpoints stay in their original session.</small>
      {error && <div role="alert">{error}</div>}
      {!list && !error && "Loading…"}
      {matches?.length === 0 && "No conversations found in this workspace."}
      {matches?.map(s => <button className="wb-path" key={s.id} disabled={waiting} onClick={async () => {
        wait(true);
        try { await client.workspace!("resume", { id: s.id }); close(); }
        catch (err) { fail(message(err)); wait(false); }
      }}><History/><span>{s.title}<small>{new Date(s.updatedAt).toLocaleString()} · {s.turns} turns</small></span></button>)}
    </div>
  </Modal>;
}

let loading: Promise<typeof import("./editor")> | undefined;
function loadEditor() {
  return loading ??= new Promise<typeof import("./editor")>((resolve, reject) => {
    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.href = "/editor.css";
    const script = document.createElement("script");
    script.src = "/editor.js";
    script.onload = () => resolve((window as any).TraceEditor);
    script.onerror = () => { loading = undefined; reject(Error("Could not load the editor.")); };
    document.head.append(style, script);
  });
}

export function EditorDialog({ client, file, line, anchor, close, saved }: {
  anchor?: EvidenceAnchor;
  client: Client; file: string; line: number; close: () => void; saved: () => void;
}) {
  const container = React.useRef<HTMLDivElement>(null);
  const source = React.useRef<ReturnType<typeof import("./editor").open> | null>(null);
  const [doc, set] = React.useState<DocumentView>();
  const [error, fail] = React.useState("");
  const [saving, wait] = React.useState(false);
  const saveButton = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    let alive = true;
    Promise.all([client.workspace!("document", { file }), loadEditor()]).then(([data, editor]) => {
      if (!alive) return;
      if (anchor && anchor.revision !== data.revision) throw Error("Source changed. Refresh the index and reopen the evidence.");
      source.current = editor.open(container.current!, data, line, () => saveButton.current?.click(), anchor?.column);
      set(data);
    }).catch(e => fail(message(e)));
    return () => { alive = false; source.current?.dispose(); };
  }, [client, file, line, anchor]);
  const discard = () => {
    if (!saving && (!doc || source.current?.text() === doc.text || window.confirm("Discard unsaved changes?"))) close();
  };
  async function save() {
    if (!doc || saving) return;
    wait(true);
    try {
      const next = await client.workspace!("save", { file, revision: doc.revision, text: source.current!.text() });
      set(next);
      fail(next.warning || "");
      saved();
    } catch (e) { fail(message(e)); } finally { wait(false); }
  }
  return <Modal title={file} wide close={discard}>
    <div ref={container} className="wb-editor"/>
    <footer>{error ? <span role="alert">{error}</span> : !doc ? "Opening…" : doc.editable ? "UTF-8 · Ctrl / ⌘ S to save" : "Read only"}
      <button className="btn" disabled={!doc?.editable || saving} ref={saveButton} onClick={save}>{saving ? "Saving…" : "Save file"}</button>
    </footer>
  </Modal>;
}

export function Inspector({ width,size,client, opened, close, cite, insert, version, children }: {
  width:number; size:(width:number)=>void;
  client: Client; opened: boolean; close: () => void; cite: Open; insert: (s: string) => void;
  version: string; children: React.ReactNode;
}) {
  const [page, tab] = React.useState("Evidence");
  const [paths, set] = React.useState<string[]>();
  const [file, focus] = React.useState("");
  const [query, search] = React.useState("");
  const [error, fail] = React.useState("");
  React.useEffect(() => {
    let alive = true;
    if (page !== "Evidence") {
      fail("");
      client.workspace!("paths").then(p => { if (alive) set(p); }).catch(e => { if (alive) fail(message(e)); });
    }
    return () => { alive = false; };
  }, [page, client, version]);
  function resize(n: number) {
    const w = Math.max(292, Math.min(480, n));
    size(w);
  }
  const visible = paths?.filter(p => p.toLowerCase().includes(query.toLowerCase()));
  return <aside className="wb-inspector" data-open={opened} style={{ width }} aria-label="Inspector">
    <div className="wb-resize" role="separator" aria-label="Inspector width" aria-orientation="vertical"
      aria-valuemin={292} aria-valuemax={480} aria-valuenow={width} tabIndex={0}
      onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(window.innerWidth - e.clientX); }}
      onKeyDown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") resize(width + (e.key === "ArrowLeft" ? 16 : -16)); }}/>
    <header>{["Evidence","Impact","Files"].map(n =>
      <button key={n} aria-pressed={page === n} onClick={() => tab(n)}>{n}</button>)}
      <span className="rail-toggle"><Icon label="Close inspector" onClick={close}><X/></Icon></span>
    </header>
    {page === "Evidence" ? children : page === "Impact" && file ?
      <ImpactMap key={file + version} client={client} file={file} cite={cite} insert={insert} focus={focus}/> :
      <div className="wb-filter">
        <input type="search" value={query} onChange={e => search(e.target.value)} aria-label="Filter files" placeholder="Find an indexed file…"/>
        <small>{page === "Impact" ? "Choose a file to trace its connections." : "Open source or trace a file’s impact."}</small>
        <div className="wb-list">
          {error || (!visible ? "Loading…" : !paths?.length ? "No indexed files. Run oce index." : !visible.length ? "No matching files." : "")}
          {visible?.slice(0,150).map(p => <div className="wb-file" key={p}>
            <button className="wb-path" title={p} onClick={() => page === "Files" ? cite(p) : focus(p)}>
              <FileCode2/><span>{basename(p)}<small>{p.slice(0,-basename(p).length) || "/"}</small></span>
            </button>
            {page === "Files" && <Icon label={"Trace impact of " + p} onClick={() => { focus(p); tab("Impact"); }}><Network/></Icon>}
          </div>)}
          {visible && visible.length > 150 && <small>Showing 150 of {visible.length}. Refine your search.</small>}
        </div>
      </div>}
  </aside>;
}

function ImpactMap({ client, file, cite, insert, focus }: {
  client: Client; file: string; cite: Open; insert: (s: string) => void; focus: (s: string) => void;
}) {
  const [map, set] = React.useState<Impact & {language?:boolean;coverage?:ReturnType<WorkspaceTools["coverage"]>[number]}>();
  const [references,display]=React.useState<LensHit[]>();
  const [pending,checking]=React.useState(false);
  const [state, remember] = React.useState<ReturnType<WorkspaceTools["decisions"]>>();
  const [replacing, replace] = React.useState<string>();
  const [noteError, noteFailed] = React.useState("");
  const [revision, refresh] = React.useReducer((n:number)=>n+1,0);
  const [text, edit] = React.useState("");
  const [error, fail] = React.useState("");
  const [saving, wait] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    client.workspace!("impact", { file }).then(value=>{if(live)set(value);}).catch(e => {if(live)fail(message(e));});
    return ()=>{ live=false; };
  }, [client, file]);
  React.useEffect(() => {
    let live = true;
    remember(undefined);
    noteFailed("");
    client.workspace!("decisions",{file}).then(value=>{if(live)remember(value);}).catch(e => {if(live)noteFailed(message(e));});
    return ()=>{live=false;};
  }, [client,file,revision]);
  async function change(remove?: string) {
    if (!state || saving) return;
    wait(true);
    noteFailed("");
    try {
      remember(await client.workspace!("note", { file, text, remove, replace:replacing, version:state.version }));
      if (!remove) { edit(""); replace(undefined); }
    } catch (e) { noteFailed(message(e)); } finally { wait(false); }
  }
  return <div className="wb-map">
    <button className="wb-path" onClick={() => focus("")}><Search/> Choose another file</button>
    {error && <div role="alert">{error}</div>}
    {!map && !error && "Tracing connections…"}
    {map && <>
      <button className="wb-path wb-root" onClick={() => cite(file)}><Network/><span>{file}<small>Open source</small></span></button>
      {map.coverage && <details className="lens-coverage"><summary>LCOV · {map.coverage.hit}/{map.coverage.total} lines {map.coverage.stale?" · Outdated":""}</summary>
        <small>{new Date(map.coverage.generated).toLocaleString()} · local report</small>
        {map.coverage.missed.map(line=><button className="wb-path" key={line} onClick={()=>cite(file,line)}>Uncovered · L{line}</button>)}
      </details>}
      {(["incoming","outgoing","tests"] as const).map(side => <section key={side}>
        <div className="wb-label">{side === "incoming" ? <ArrowUpLeft/> : side === "tests" ? <TestTubeDiagonal/> : <ArrowDownRight/>}
          {{ incoming:"Referenced by", outgoing:"Depends on", tests:"Candidate tests" }[side]} · {map[side].length}</div>
        {map[side].map(p => <div className="wb-edge" key={p.path}>
          <button title={p.path} className="wb-path" onClick={() => focus(p.path)}><span>{p.path}<small>{p.via} {p.symbol}</small></span></button>
          <Icon label={"Open " + p.path} onClick={() => cite(p.path)}><FileCode2/></Icon>
        </div>)}
      </section>)}
      <small>Indexed links only. Test matches don’t establish coverage.{map.truncated && " Showing up to 40 links per group."}</small>
      <button className="btn" onClick={() => insert("Analyze the impact on @" + file + ". Check these references and candidate tests:\n" +
        [...map.incoming,...map.outgoing,...map.tests].slice(0,12).map(r => r.path).join("\n"))}>Draft impact review</button>
      {!!map.symbols.length && <details><summary>Symbols · {map.symbols.length}</summary>
        {map.symbols.map((s,i) => <div className="wb-file" key={i}><button className="wb-path" onClick={() => cite(file,s.line)}>{s.name} · L{s.line}</button>
          {map.language&&<Icon label={"Find references to "+s.name} disabled={pending} onClick={async()=>{
            checking(true);fail("");
            try{display(await client.workspace!("references",{file,line:s.line,symbol:s.name}));}
            catch(e){fail(message(e));}finally{checking(false);}
          }}><Network/></Icon>}</div>)}
        {pending?"Querying language server…":references?.length===0?"No indexed references.":references?.map((r,i)=>
          <button className="wb-path" key={i} onClick={()=>cite(r.path,r.line)}>{r.kind} · {r.path}:{r.line}</button>)}</details>}
      <div className="wb-label"><BookMarked/> Project memory
        <Icon label="Refresh project notes" disabled={saving} onClick={()=>refresh()}><RotateCw/></Icon>
      </div>
      {state?.projectExtension && <ProjectRules key={file} client={client} file={file} open={cite} extension={state.projectExtension}/>}
      {noteError && <div role="alert">{noteError}</div>}
      {!state && !noteError && <small>Reading decisions…</small>}
      {state?.notes.map(n => <div className="wb-file" key={n.id}>
        <span>{n.text}<small>{state.revision===n.revision?"Current":"Outdated"} · {n.revision.slice(0,8)}</small></span>
        <Icon label="Edit note" disabled={saving || !!text || !!replacing} onClick={()=>{edit(n.text);replace(n.id);}}><Pencil/></Icon>
        <Icon label="Delete note" disabled={saving || !!replacing} onClick={() => void change(n.id)}><X/></Icon>
      </div>)}
      {!!state?.suggestions.length && !state.notes.some(n=>n.text===state.suggestions.join(" ") && n.revision===state.revision) &&
        <details><summary>Suggested file conventions</summary>
          <small>{state.suggestions.join(" ")}</small>
          <button className="btn" disabled={saving || !!replacing || !!text} onClick={()=>edit(state.suggestions.join(" "))}>Use as draft</button>
        </details>}
      <textarea value={text} maxLength={1600} placeholder="Remember a decision about this file…" aria-label="Project note" onChange={e => edit(e.target.value)}/>
      <small>Tasks use notes only while the matching file is unchanged.</small>
      {replacing && <small>Review the current file first. Saving attaches this decision to its latest loaded revision.</small>}
      <button className="btn" disabled={!text.trim() || saving || !state} onClick={() => void change()}>{replacing?"Update note":"Save note"}</button>
      {replacing && <button className="btn" disabled={saving} onClick={()=>{replace(undefined);edit("");}}>Cancel edit</button>}
    </>}
  </div>;
}

function TaskScope({ client, goal }: { client: Client; goal: string }) {
  const [scope, set] = React.useState<ChangeImpact & ReturnType<WorkspaceTools["forecast"]>>();
  React.useEffect(() => {
    let live = true;
    set(undefined);
    const timer = setTimeout(() => {
      client.workspace!("scope", { goal }).then(result => { if (live) set(result); }).catch(() => {});
    }, 350);
    return () => { live = false; clearTimeout(timer); };
  }, [client, goal]);
  if (!scope?.files.length) return null;
  return <details className="wb-scope">
    <summary><Network/> Likely scope · {scope.files.length} {scope.files.length === 1 ? "file" : "files"} · {scope.tests.length} candidate {scope.tests.length === 1 ? "test" : "tests"}</summary>
    <small>From this checkout’s index. The task can edit other files.</small>
    {scope.files.filter(file => !scope.tests.some(t => t.path === file)).map(file => <div key={file}>{file}</div>)}
    {scope.memory.map(n=><small key={n.id}>Decision · {n.text}</small>)}
    {scope.likely.map(p=><small key={p}>Connected · {p}</small>)}
    {scope.coverage.map(c=><small key={c.path}>LCOV · {c.path} · {c.hit}/{c.total} lines {c.stale?"· outdated":""}</small>)}
    {scope.tests.map(test => <div key={test.path}><TestTubeDiagonal/> {test.path} · {test.via}
      <small>{test.sources.join(", ")}{test.reasons.map(r=>" · "+r)}</small>
    </div>)}
  </details>;
}

function DesktopCheck({ choose, refresh }: { choose: (command:string)=>Promise<boolean>; refresh:()=>Promise<void> }) {
  const [command, select] = React.useState("");
  const [pending, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  async function review() {
    wait(true);
    fail("");
    try {
      if (await choose(command)) await refresh();
      else fail("Check not enabled. Review again to use it.");
    } catch { fail("Could not open the check prompt. Try the main Trace window."); }
    finally { wait(false); }
  }
  return <section className="desktop-check" aria-label="Task verification">
    <label>Verification command
      <select value={command} disabled={pending} onChange={e=>{select(e.target.value); fail("");}}>
        <option value="">Choose a project check…</option>
        {desktopChecks.map(item=><option key={item}>{item}</option>)}
      </select>
    </label>
    <button className="wb-path" type="button" onClick={review} disabled={pending || !command}>{pending?"Waiting…":"Review check"}</button>
    <small>Tasks run this command locally in their worktree. Approve it once for this workspace until Trace quits.</small>
    {error && <small role="status">{error}</small>}
  </section>;
}

export function TaskDialog({ checkMode, checkCleanup, refresh, workers, resumeScheduled, client, jobs, commands, initial, start, close, parallel, isolated, hub, prepare }: {
  client: Client;
  refresh: () => Promise<void>; jobs: Job[]; commands: string[]; initial: string; close: () => void; parallel: boolean; isolated: boolean;
  checkCleanup?:ReturnType<typeof import("../../agent/command-runner").checkCleanup>;
  checkMode:import("../verification").CheckMode; workers:number; hub?:HubData; prepare?:string; resumeScheduled:boolean;
  start: (goal: string, limit: number, budget: number, requires: string[], reviewer?:string, maxUSD?:number, scheduledAt?:number, agent?:string, durable?:boolean, repeat?:Job['repeat'], planning?:Job['planning'], profile?:import('../profile').ProfileRef) => Promise<void>;
}) {
  const [goal, edit] = React.useState(initial);
  const [waiting, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  const [schedule, scheduleFor] = React.useState("");
  const [interval, repeatEvery] = React.useState(0);
  const [mode,setMode]=React.useState("direct");
  const [width,setWidth]=React.useState(1);
  const [reviewPlan,requireReview]=React.useState(true);
  const [profile,applyProfile]=React.useState<InstalledProfile>();
  const [library,openLibrary]=React.useState(false);
  const [issues,importIssue]=React.useState(false);
  const [links,link]=React.useState<LinkedIssue[]>([]);
  const [reviewing,reviewIssue]=React.useState<LinkedIssue>();
  const pendingIssueCheck=React.useRef<AbortController | undefined>(undefined);
  React.useEffect(()=>()=>pendingIssueCheck.current?.abort(),[client]);
  const form=React.useRef<HTMLFormElement>(null);
  const [team,assign]=React.useState<{tests?:string;docs?:string}>({});
  const formId=React.useId();
  const [route, changeRoute] = React.useState("");
  const [approvedRoute, approveRoute] = React.useState("");
  const [history, reports] = React.useState<import("../reports").TaskReport[]>();
  const [historyError, historyFailed] = React.useState(false);
  const [plugins, setPlugins] = React.useState<string[]>([]);
  const checkCount = commands.length + plugins.length;
  const checksBlocked = checkMode === "unavailable" || checkMode === "blocked";
  const cleanupNote = checkCleanup === "job" || checkCleanup === "subreaper"
    ? "Trace stops background workers when each command ends, even if Trace closes unexpectedly."
    : "Detached workers may keep running after a command stops.";
  const execution = {
    host: ["Local shell", "Setup and checks run with your permissions. " + cleanupNote],
    bwrap: ["Linux · Bubblewrap", "Setup and check commands get a private network and temporary folder. They can write to the checkout at /workspace."],
    seatbelt: ["macOS · Seatbelt", "Setup and check commands run without network access. Writes are limited to the checkout and temporary folder."],
    unavailable: ["Sandbox unavailable", "This project requires Bubblewrap on Linux or Seatbelt on macOS. Trace won’t run commands without it."],
    blocked: ["Checks blocked", "The project’s shell policy prevents verification. Review the policy before starting a task."],
  }[checkMode];
  const [unpricedTools,setUnpricedTools] = React.useState<string[]>();
  const [toolRates,setToolRates] = React.useState<import("../spend").ModelReserve[]>();
  const [daily, setDaily] = React.useState<import("../spend").SpendStatus>();
  React.useEffect(()=>{
    let live=true;
    client.workspace?.("reports").then(data=>{
      if(live){reports(data.reports); setDaily(data.spending); setToolRates(data.toolRates); setUnpricedTools(data.unpricedTools); setPlugins(data.plugins ?? []);}
    }).catch(()=>{if(live)historyFailed(true);});
    return ()=>{live=false;};
  },[client]);
  const agents=hub?.engines.filter(e=>e.enabled && e.available)??[];
  const policy=route.startsWith("by:") ? route.slice(3) as Preference : undefined;
  const winner=policy && history ? routeTask(agents, history, policy) : undefined;
  const selected=winner?.id ?? (route.startsWith("use:") ? route.slice(4) : hub?.selected);
  const engine=agents.find(e=>e.id===selected);
  const consentKey = winner && winner.id !== hub?.selected && engine ? JSON.stringify([route,hub?.selected,engine.id,engine.digest,engine.label]) : "";
  const pendingSwitch=!!consentKey && approvedRoute!==consentKey;
  const reviewers=agents.filter(e=>e.id!=="trace"&&e.id!==selected && (mode!=="plan" || !Object.values(team).includes(e.id)));
  React.useEffect(()=>{assign({});},[selected]);
  const candidates = jobs.filter(t => t.stage !== "cancelled" && t.stage !== "ready");
  const setup=():Profile=>{
    if((hub&&!engine) || (policy&&!winner) || pendingSwitch)throw Error("Choose and confirm a task agent first.");
    const data=new FormData(form.current!);
    return {
      format:"trace.profile/1", name:"", agent:engine?.id??"trace",
      limit:Number(data.get("limit")),budget:Number(data.get("budget")),
      maxUSD:data.get("price")?Number(data.get("price")):undefined,
      reviewer:String(data.get("reviewer")||"")||undefined,skills:[],
      planning:mode==="plan"?{review:reviewPlan,width:width>1?width:undefined,tests:team.tests||undefined,docs:team.docs||undefined}:undefined
    };
  };
  const active=profile?.body;
  const primary=active ? agents.find(e=>e.id===active.agent) : engine;
  const invalidRoute=!active && (pendingSwitch || (!!policy&&!winner) || (!!route&&!engine));
  const locked=!!active;
  const reviewed=active?!!active.planning:mode==="plan"&&reviewPlan;
  return <><Modal title="Run a task" close={() => { if (!waiting) close(); }}>
    <form className="wb-form" ref={form} id={formId} onSubmit={async e => {
      e.preventDefault();
      if (waiting || checksBlocked || invalidRoute || !parallel || !commands.length) return;
      const data = new FormData(e.currentTarget);
      wait(true);
      try {
        const at=schedule ? Date.parse(schedule) : undefined;
        if (at!==undefined && (!Number.isFinite(at) || at <= Date.now())) throw Error("Choose a future local time.");
        if(profile){
          checkBindings(profile,agents,workers);
          const rows:InstalledProfile[]=await client.workspace!("profiles",{},new AbortController().signal);
          if(!rows.some(row=>row.id===profile.id&&row.version===profile.version))
            throw Error("This profile changed. Review the current version.");
        }
        if(links.length) {
          const controller = new AbortController();
          pendingIssueCheck.current=controller;
          await verifyIssues(client,links.map(l=>l.receipt),controller.signal);
          if(controller.signal.aborted)return;
        }
        const settings=active??setup();
        await start(goal.trim(),settings.limit,settings.budget,data.getAll("after").map(String),settings.reviewer,settings.maxUSD,at,settings.agent,data.get("durable")==="on",
          interval ? { hours: interval, remaining: Number(data.get("remaining")) } : undefined,
          settings.planning,profile?{id:profile.id,version:profile.version}:undefined);
        close();
      } catch (err) { fail(message(err)); wait(false); }
    }}>
      <label>Goal and plan<textarea required autoFocus readOnly={waiting} rows={5} maxLength={12000} value={goal} onChange={e => edit(e.target.value)} placeholder="What should change, and what should stay the same?"/></label>
      {parallel && !commands.length && window.traceDesktop?.chooseCheck &&
        <DesktopCheck choose={window.traceDesktop.chooseCheck} refresh={refresh}/>}
      {links.length>0&&<section aria-label="Linked issues" className="issue-links">
        <small>Rechecked on submission{schedule?", not at the scheduled time":""}. Edited quotes stay in the draft when unlinked.</small>
        {links.map(l=>{
          const at=issuePosition(goal,l.text);
          const action=at<0?"Unlink":"Remove quote";
          return <div key={l.receipt.version}>
            <code>{l.tracker} · {l.receipt.ref}</code>
            {at>=0&&<button type="button" className="btn" disabled={waiting} aria-label={"Review quote "+l.receipt.ref} onClick={()=>reviewIssue(l)}>Review</button>}
            <button className="btn" type="button" disabled={waiting} aria-label={action+" "+l.receipt.ref} onClick={()=>{
              if(at>=0)edit(goal.slice(0,goal.slice(0,at).endsWith("\n\n")?at-2:at)+goal.slice(at+l.text.length));
              link(links.filter(other=>other!==l));fail("");
            }}><X/>{action}</button>
          </div>;
        })}
      </section>}
      {goal.trim() && <TaskScope client={client} goal={goal}/>}
      <div className="profile-trigger">
        <button className="wb-path" type="button" disabled={waiting} onClick={()=>importIssue(true)}><Ticket/>Import issue</button>
        {hub&&client.workspace&&<button className="wb-path" type="button" disabled={waiting} onClick={()=>openLibrary(true)}><BookMarked/>Profiles and skills</button>}
        {active&&<button type="button" className="btn" onClick={()=>{applyProfile(undefined);fail("");}}>Clear profile</button>}
      </div>
      {active&&<section className="profile-in-use">
        <strong>{active.name}</strong>
        <Recipients body={active} engines={agents}/>
        <SkillSummary skills={active.skills}/>
        <small>Each stage receives its selected skills and references. Later steps may see earlier messages and tool output. {active.reviewer?"The reviewer receives the goal and diff.":""}</small>
      </section>}
      <fieldset className="profile-fields" hidden={locked} disabled={locked}>
      {agents.length>1 && <label>Task agent<select name="agent" value={route} onChange={e=>{approveRoute("");changeRoute(e.target.value)}}>
        <option value="">Current · {agents.find(e=>e.id===hub?.selected)?.label}</option>
        <optgroup label="Route from 30 days of project history">{Object.entries(policies).map(([value,name])=>
          <option key={value} value={"by:"+value}>{name}</option>)}</optgroup>
        <optgroup label="Choose an agent">{agents.map(e=><option key={e.id} value={"use:"+e.id}>{e.label} · {e.protocol}</option>)}</optgroup>
      </select>
      {policy && <small>{winner ? engine?.label+" · "+winner.reason :
        historyError ? "History unavailable. Choose an agent manually." :
        !history ? "Reading project history…" :
        "Need two eligible agents with at least three finished tasks and two ready results each. Choose an agent manually."}</small>}
      {selected && selected!==hub?.selected && <small>Starting hands this session and its tool output to {engine?.label}.</small>}
      </label>}
      {winner && <section className="route-compare" aria-label="Routing evidence">
        <small>Median time and spend on ready tasks · last 30 days</small>
        {winner.comparison.map(row=><div key={row.id} data-best={row.id===winner.id}>
          <span><strong>{row.label}</strong><small>{row.protocol} · {row.ready}/{row.runs} ready</small></span>
          <code>{row.ms ? (row.ms/1000).toFixed(1)+"s" : "—"} · {row.cost===undefined?"unpriced":modelUSD(row.cost)}</code>
          <button type="button" className="btn" aria-label={"Pin "+row.label} onClick={()=>{approveRoute("");changeRoute("use:"+row.id)}}>Pin</button>
        </div>)}
        {policy==="balanced"&&<small>Time and cost are relative to the slowest and highest-priced eligible medians. Missing measurements are excluded.</small>}
        {consentKey&&<label className="desk-dependency"><input type="checkbox" checked={!pendingSwitch} onChange={e=>approveRoute(e.target.checked?consentKey:"")}/>Share this session with {engine?.label} for this task</label>}
      </section>}
      <label>Execution<select name="planning" value={mode} onChange={e=>setMode(e.target.value)}>
        <option value="direct">Direct task</option>
        <option value="plan">Plan and coordinate agents</option>
      </select></label>
      {mode==="plan" && <div className="plan-options">
        <small>{engine?.label??"Trace"} will use the goal and indexed evidence to plan up to six steps. Planning counts toward the task budget.</small>
        {workers>1 ? <label>Independent steps
          <select name="width" value={width} onChange={e=>setWidth(Number(e.target.value))}>
            <option value="1">One at a time · shared checkout</option>
            {Array.from({length:workers-1},(_,i)=><option key={i} value={i+2}>Up to {i+2} at once · separate worktrees</option>)}
          </select>
        </label> : <small>Launch with <code>--workers 2</code> to run independent steps together.</small>}
        {width>1 && <small>Each group shares a starting tree and task budget. Workers run in fresh conversations without local dependencies. Concurrent responses can exceed spending thresholds. Overlapping edits stop the group for review.</small>}
        <label className="desk-dependency"><input type="checkbox" name="reviewPlan" checked={reviewPlan} onChange={e=>requireReview(e.target.checked)}/>Review plan before edits</label>
        {!reviewPlan && <small>Execution starts as soon as the plan is ready. Existing tool approvals still apply.</small>}
        {agents.length>1 && <>
          <div className="wb-fields" key={selected}>
            {(["tests","docs"] as const).map(role=><label key={role}>{role==="tests"?"Test agent":"Docs agent"}
              <select name={role} value={team[role]??""} onChange={e=>assign(prev=>({...prev,[role]:e.target.value}))}>
                <option value="">Task agent</option>
                {agents.filter(e=>e.id!==selected).map(e=><option key={e.id} value={e.id}>{e.label}</option>)}
              </select>
            </label>)}
          </div>
          <small>{width>1?"Parallel agents receive the goal, prior step titles and indexed evidence. Single steps use this conversation.":"Assigned agents receive this session’s conversation, tool output and prior edits for their steps."}</small>
        </>}
      </div>}
      </fieldset>
      <ToolPrices rates={toolRates} missing={unpricedTools}/>
      {daily && <small>Daily task spend · {modelUSD(daily.spent)} of ${daily.limit}{daily.perCall ? " · "+modelUSD(daily.held??0)+" reserved ($"+daily.perCall+(daily.overrides?.length ? " default · "+daily.overrides.length+(daily.overrides.length===1?" override)":" overrides)") : " per request)") : ""} · resets 00:00 UTC{daily.unknown ? " · missing usage" : ""}</small>}
      <fieldset className="profile-fields" hidden={locked} disabled={locked}>
      <div className="wb-fields"><label>Repair attempts<input name="limit" type="number" min="0" max="5" required defaultValue="2"/></label>
        <label>Token threshold<input name="budget" type="number" min="1000" max="500000" required defaultValue="50000"/></label></div>
      {engine?.priced&&<label>Task spend threshold in USD (optional)<input name="price" type="number" min="0.001" step="0.001"/>
        <small>Includes all model responses and priced tool calls. MCP tools need an explicit rate. A model response can exceed this limit.</small></label>}
      </fieldset>
      {!(active ? active.planning : mode==="plan") && <small>On a clean checkout, one repair can retry a turn that only inspected files or used no tools. Set repairs to zero to stop immediately.</small>}
      <label>Start after (optional)<input type="datetime-local" name="schedule" value={schedule} onChange={e=>{scheduleFor(e.target.value);fail("");}}/>
        <small>{schedule ? "Earliest start · "+new Date(schedule).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"long"})+"." + (resumeScheduled ? "" : " Keep the server running. Restarted tasks need confirmation.") : "Leave blank to queue now. Uses local time."}</small></label>
      <div className="wb-fields">
        <label>After checks pass<select name="interval" value={interval} onChange={e=>repeatEvery(Number(e.target.value))}>
          <option value={0}>Ready for review</option>
          <option value={1}>Recheck every hour</option>
          <option value={6}>Recheck every 6 hours</option>
          <option value={24}>Recheck every 24 hours</option>
          <option value={168}>Recheck every 7 days</option>
        </select></label>
        {interval > 0 && <label>Extra checks<input name="remaining" type="number" min="1" max="30" required defaultValue="2"/></label>}
      </div>
      {interval > 0 && <small>Hold this branch until all checks pass. Each repeat runs the same commands on the verified revision without calling the agent. A failure or changed checkout stops the schedule.</small>}
      {schedule && resumeScheduled && <div>
        <label className="desk-dependency"><input type="checkbox" name="durable"/>Recover after server restart</label>
        <small>Start even if overdue on the next matching launch. Changed checkouts and interrupted work need review. Pausing turns recovery off.</small>
      </div>}
      {!!candidates.length && <fieldset><legend>Wait for checks on these tasks</legend>
        {candidates.map(t => <label className="desk-dependency" key={t.id}><input type="checkbox" name="after" value={t.id}/>{t.title}</label>)}
        <small>Orders work without merging branches.</small></fieldset>}
      <fieldset className="profile-fields" hidden={locked} disabled={locked}>
      {!!reviewers.length && <label>Independent reviewer<select key={selected} name="reviewer"><option value="">Human review only</option>
        {reviewers.map(e=><option key={e.id} value={e.id}>{e.label}</option>)}</select>
        <small>Shares the goal and diff after checks pass. The review is advisory.</small></label>}
      </fieldset>
      {prepare&&<small>First run executes <code>{prepare}</code> in this checkout.</small>}
      <small>{isolated ? "Uses this isolated branch." : "Creates a separate Git worktree."} Runs while the server is open. Approval prompts may pause progress. Token totals are checked after each model response. ~ indicates estimated usage.</small>
      {!parallel ? "Open a Git project with parallel sessions enabled." : !commands.length ?
        window.traceDesktop?.chooseCheck ? null : <p>Start Trace with a trusted check, for example <code>oce trace --check "npm test"</code>.</p> :
        <><section className="check-boundary" data-blocked={checksBlocked} aria-label="Verification environment">
          <div><strong>Checks run on the worktree</strong><span>{execution[0]}</span></div>
          <code>{["git diff --check", ...commands].join("\n")}</code>
          <small>{execution[1]}</small>
        </section>
        {plugins.length>0 && <><strong>Project plugins</strong><code>{plugins.join("\n")}</code>
        <small>Failed plugin checks pause work for review without a model repair.</small></>}
        <small>Failed command output can go to the model. You review before merging.</small></>}
    </form>
    <footer className="task-submit">
      {error || checksBlocked ? <span role="alert">{error || execution[0]}</span> :
        <span title={primary?.label}>{primary?.label ?? "Trace"}<small>{checkCount} required {checkCount===1?"check":"checks"} + Git</small></span>}
      <button className="wb-primary" type="submit" form={formId} disabled={!goal.trim() || waiting || checksBlocked || invalidRoute || !parallel || !commands.length}><Play/>{waiting ? "Starting…" : schedule ? "Schedule task" : reviewed ? "Create plan" : "Start task"}</button>
    </footer>
  </Modal>
  {reviewing && <IssueReview client={client} prior={reviewing} goal={goal} close={()=>reviewIssue(undefined)} replace={(next,updated)=>{
    edit(next);link(links.map(l=>l===reviewing?updated:l));reviewIssue(undefined);fail("");
    requestAnimationFrame(()=>form.current?.querySelector("textarea")?.focus());
  }}/>}
  {issues && <IssuePicker client={client} links={links} goal={goal} close={()=>importIssue(false)} apply={(next,linked)=>{
    if(linked)link([...links,linked]);
    edit(next);importIssue(false);fail("");
    requestAnimationFrame(()=>{const field=form.current?.querySelector("textarea");field?.focus();field?.setSelectionRange(next.length,next.length);});
  }}/>}
  {library && <ProfileLibrary client={client} engines={agents} workers={workers} active={profile}
      current={()=>active??setup()} choose={p=>{applyProfile(p);fail("");}} close={()=>openLibrary(false)}/>}
  </>;
}

export function PlanButton({job,control}: {job:Job; control:(action:string,goal?:string)=>void}) {
  const [opened,show]=React.useState(false);
  const [goal,edit]=React.useState(job.goal);
  const plan=job.plan;
  if (!plan || !job.planning) return null;
  const waiting=plan.awaiting && job.stage==="paused";
  const groups=plan.batches??[plan.steps.length];
  const concurrent=plan.batches?.some(n=>n>1);
  const editable=job.attached && !job.monitoring && ["paused","blocked"].includes(job.stage);
  const go=(action:string)=>{
    show(false);
    control(action,action==="replan" ? goal.trim() : undefined);
  };
  return <>
    <button className={waiting?"wb-primary plan-link":"btn plan-link"} onClick={()=>show(true)}>
      <ListTree/>{waiting?"Review plan":"Plan · "+plan.completed+"/"+plan.steps.length}
    </button>
    {opened && <Modal title={waiting?"Review plan":"Task plan"} close={()=>show(false)}>
      <div className="wb-form plan-body">
        <small className="plan-branch">{job.branch} · tree {(plan.revision.split(":")[1] || plan.revision).slice(0,8)}</small>
        <strong>{job.goal}</strong>
        {groups.map((count,index)=>{
          const first=groups.slice(0,index).reduce((sum,n)=>sum+n,0);
          const together=!!plan.batches && count>1;
          return <div key={first} className={together?"plan-batch":undefined}>
          {together && <small className="batch-title"><ListTree/>Parallel · {count} workers</small>}
          <ol className="plan-steps" start={first+1}>
          {plan.steps.slice(first,first+count).map((step,j)=>{
            const i=first+j;
            const agent=step.role==="implementation"?job.agent:job.planning?.[step.role]??job.agent;
            const active=(together?first:i)===plan.completed && job.stage==="working";
            const finished=i<plan.completed;
            return <li key={step.id} data-state={finished?"done":active?"active":"pending"} aria-current={active?"step":undefined}>
              <span aria-label={finished?"Step complete":"Step "+(i+1)}>{finished?<Check/>:i+1}</span>
              <div>
                <strong>{step.title}</strong>
                <small>{step.role} · {agent??"trace"}{step.needs.length>0 && " · after "+step.needs.map(id=>plan.steps.findIndex(s=>s.id===id)+1).join(", ")}</small>
                <p>{step.instruction}</p>
              </div>
            </li>;
          })}
          </ol>
          {together && <small className="batch-end">Combine separate files before continuing</small>}
          </div>;
        })}
        {job.retained?.map(dir=><small key={dir}>Check for remaining edits · <code>{dir}</code></small>)}
        <small>{concurrent?"Parallel steps use private worktrees. Trace stops if workers touch the same file.":"Steps share this conversation and checkout."} Trace verifies the combined changes after the last step. Landing requires separate review.</small>
        {editable && <details className="plan-revise">
          <summary>Revise goal or regenerate plan</summary>
          <label>Revised goal<textarea maxLength={12000} rows={3} value={goal} onChange={e=>edit(e.target.value)}/></label>
          <small>Preserves existing edits and usage. The new plan needs review.</small>
          <button className="btn" disabled={!goal.trim()} onClick={()=>go("replan")}>Generate new plan</button>
        </details>}
      </div>
      <footer className="task-submit">
        <span>{job.estimated?"~":""}{job.tokens.toLocaleString()} / {job.budget.toLocaleString()} tokens
          <small>{job.maxUSD!==undefined?"$"+job.maxUSD+" limit · ":""}{job.retries}/{job.limit} repairs</small></span>
        {waiting && editable ? <button className="wb-primary" disabled={goal!==job.goal} onClick={()=>go("approve-plan")}><Play/>Approve and run</button> :
          <button className="btn" onClick={()=>show(false)}>Done</button>}
      </footer>
    </Modal>}
  </>;
}

function RollbackButton({ job, restore }: { job: Job; restore: () => Promise<void> }) {
  const [opened, show] = React.useState(false);
  const [pending, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  if (!job.restore?.length || !job.revision) return null;
  const close = () => { if (!pending) { show(false); fail(""); } };
  const confirm = async () => {
    wait(true);
    try { await restore(); show(false); }
    catch (e) { fail(message(e)); }
    finally { wait(false); }
  };
  return <>
    <Icon label="Review rollback" onClick={() => show(true)}><Undo2/></Icon>
    {opened && <Modal title="Roll back task changes" close={close}>
      <div className="wb-form plan-body">
        <small className="plan-branch">{job.branch} · tree {job.revision.split(":")[1]?.slice(0,8)}</small>
        {job.rollbackTicket && <small className="plan-branch">Recovered after restart · to {job.restoreTree?.slice(0,8)}</small>}
        <strong>{job.goal}</strong>
        <ul className="rollback-files">
          {job.restore.map(({file, action}) =>
            <li key={file}><span data-action={action}>{action}</span><code>{file}</code></li>)}
        </ul>
        <small>Trace will check each file against the recorded edits, restore the original Git tree and cancel this task. Its conversation and run report will stay available.</small>
        {error && <p role="alert">{error}</p>}
      </div>
      <footer className="task-submit restore-actions">
        <button className="btn" disabled={pending} onClick={close}>Keep changes</button>
        <button className="btn" data-variant="danger" disabled={pending} onClick={confirm}>
          <Undo2/>{pending ? "Restoring…" : "Roll back task"}
        </button>
      </footer>
    </Modal>}
  </>;
}

export function TaskStrip({ job, control, restore, client }: { client:Client; job: Job; control: (action: string, goal?: string) => void; restore: () => Promise<void> }) {
  const [goal, edit] = React.useState(job.goal);
  return <section className="wb-task">
    <div><details><summary><b>{job.stage}</b> · {job.stage==="queued" && job.scheduledAt && job.scheduledAt>Date.now() ? (job.monitoring ? "Next check · " : "Scheduled · ")+new Date(job.scheduledAt).toLocaleString() : job.waiting??job.detail}</summary>
      <small>{job.goal}</small>
      {job.profile&&<small>Profile · {job.profile.name} · {job.profile.version.slice(0,8)}{job.profile.skills.length?" · "+job.profile.skills.join(", "):""}</small>}
      {job.repeat && job.stage!=="cancelled" && <small>Follow-up checks · {job.repeat.remaining} left · every {job.repeat.hours===1?"hour":job.repeat.hours+" hours"}</small>}
      {job.durable && job.stage==="queued" && <small>Restart recovery enabled · pause to turn off</small>}
      {job.ci && <small>CI · {job.ci.repo}#{job.ci.number} · {job.ci.head.slice(0,8)} · local review only</small>}
      {job.repairHint && <small>Used approved repair · {job.repairHint.slice(0,8)}</small>}
      {!!job.repeated?.length&&<small>Previously repaired failure · {job.repeated.join(", ")}</small>}
      {job.assessment&&<pre>{job.reviewer} · Advisory review{"\n"}{job.assessment}</pre>}
      {!!job.sources?.length && <small>Related files · {job.sources.join(", ")}</small>}
      {job.log.map((l,i) => <small key={i}>{new Date(l.time).toLocaleTimeString()} · {l.stage} · {l.detail}</small>)}
      {job.ciRearm && ["paused","blocked"].includes(job.stage) && <small>Open GitHub and review the PR again to authorize a new repair.</small>}
      {!job.ci && !job.monitoring && !job.plan?.awaiting && ["paused","blocked"].includes(job.stage) && <>
        <textarea aria-label="Revise task" value={goal} onChange={e => edit(e.target.value)}/>
        <button className="btn" disabled={!goal.trim()} onClick={() => control("resume",goal)}>Resume with edits</button></>}
    </details><small>Repairs {job.retries}/{job.limit} · {job.estimated?"~":""}{job.tokens.toLocaleString()}/{job.budget.toLocaleString()} tokens</small></div>
    {job.conflict ? <WorkerReview key={job.conflict.ticket} client={client} job={job}/> : job.plan && <PlanButton key={job.plan.ticket} job={job} control={control}/>}
    {job.stopping ? "Stopping…" : busy(job) ? <>
      <Icon label="Pause task" onClick={() => control("pause")}><Pause/></Icon>
      <Icon label="Cancel task" onClick={() => control("cancel")}><Square/></Icon>
    </> : <>
      {!job.ciRearm && !job.plan?.awaiting && ["paused","blocked"].includes(job.stage) && <Icon label="Resume task" onClick={() => control("resume")}><Play/></Icon>}
      {job.stage === "ready" && <Check className="ok"/>}
      <RollbackButton key={job.rollbackTicket ?? job.revision} job={job} restore={restore}/>
      <Icon label="Dismiss task" onClick={() => control("dismiss")}><X/></Icon>
    </>}
  </section>;
}

type ConsoleTab = { id: number; lines: string[]; value: string };
export function Console({ client, disabled, close }: { client: Client; disabled: boolean; close: () => void }) {
  const [tabs, set] = React.useState<ConsoleTab[]>([{ id: 1, lines: [], value: "" }]);
  const [active, switchTo] = React.useState(1);
  const [waiting, run] = React.useState(false);
  const tab = tabs.find(t => t.id === active)!;
  function update(changes: Partial<ConsoleTab>) {
    set(prev => prev.map(t => t.id === active ? { ...t, ...changes } : t));
  }
  async function execute() {
    const command = tab.value.trim();
    if (!command || waiting || disabled) return;
    run(true);
    const lines = [...tab.lines.slice(-38), "$ " + command];
    update({ value: "", lines });
    try {
      const result = await client.shell(command, true);
      update({ lines: [...lines, result.output || "(no output)"] });
    } catch (e) { update({ lines: [...lines, message(e)] }); }
    finally { run(false); }
  }
  const output = React.useRef<HTMLPreElement>(null);
  React.useEffect(() => { output.current!.scrollTop = output.current!.scrollHeight; }, [tab.lines]);
  return <section className="wb-console">
    <header>{tabs.map(t => <button key={t.id} onClick={() => switchTo(t.id)} aria-pressed={t.id === active}><Terminal/> {t.id}</button>)}
      <Icon label="Add command tab" disabled={tabs.length >= 6} onClick={() => {
        const id = tabs.length + 1;
        set([...tabs, { id, lines: [], value: "" }]); switchTo(id);
      }}><Plus/></Icon>
      <Icon label="Hide console" onClick={close}><X/></Icon>
    </header>
    <pre ref={output}>{tab.lines.join("\n") || "Each command runs in a fresh shell at the workspace root."}</pre>
    <form onSubmit={e => { e.preventDefault(); void execute(); }}>
      <input aria-label="Shell command" placeholder={waiting ? "Running or waiting for permission…" : "Run command…"} value={tab.value} onChange={e => update({ value:e.target.value })}/>
      <button className="btn" disabled={disabled || waiting || !tab.value.trim()}>Run</button>
    </form>
  </section>;
}

type Viewport="desktop"|"tablet"|"mobile";
export function Preview({ attach, close, address, staticEntry, serverEntry, client, inspect, annotate, baselines,session }: {
  client: Client;
  attach: (files:File[])=>void;
  serverEntry?: string;
  staticEntry?: string;
  baselines:Map<string, import("../browser").Inspection>;
  session:string;
  close: () => void;
  address?: string;
  inspect: (viewport:Viewport,click?:string) => Promise<import("../browser").Inspection>;
  annotate: (label:string) => void;
}) {
  const [capture, setCapture] = React.useState<import("../browser").Inspection>();
  const [pending, wait] = React.useState(false);
  const [split,move]=React.useState(50);
  const [comparing,compare]=React.useState(false);
  const [,refresh]=React.useReducer(n=>n+1,0);
  const [click, setClick] = React.useState("");
  const key=JSON.stringify([session,address,staticEntry,serverEntry,capture?.snapshot && stepsOf(capture.snapshot),capture?.width]);
  const baseline=baselines.get(key);
  const overlay=comparing&&baseline&&baseline!==capture?baseline:null;
  async function snapshot(viewport:Viewport) {
    wait(true);
    fail("");
    try { setCapture(await inspect(viewport,click.trim()));compare(false); }
    catch(e) { fail(e instanceof Error?e.message:"Cannot capture app."); }
    finally { wait(false); }
  }
  const [src, open] = React.useState("");
  const [error, fail] = React.useState("");
  return <Modal title="Local preview" wide close={close}>
    {serverEntry ? <ServerCapture route={serverEntry} client={client} capture={capture} show={value=>{setCapture(value);compare(false);fail("");}}/> : staticEntry ? <div className="wb-preview static-preview">
      <div><b>Git snapshot</b><small>{staticEntry}</small></div>
      <label>Click before capture
        <input aria-label="Click before capture" placeholder="Button name (optional)" maxLength={100}
          value={click} disabled={pending} onChange={e=>{setClick(e.target.value);setCapture(undefined);compare(false);fail("");}}/>
      </label>
    </div> : <form className="wb-preview" onSubmit={e => {
      e.preventDefault();
      try {
        const url = new URL(String(new FormData(e.currentTarget).get("url")));
        if (url.username || url.password) throw Error();
        if (!["http:", "https:"].includes(url.protocol)) throw Error();
        if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw Error();
        if (url.port === location.port) throw Error();
        setCapture(undefined);
        open(url.href);
        fail("");
      } catch { fail("Use a local development server on a different port."); }
    }}><input aria-label="Local URL" name="url" defaultValue={address} placeholder="http://localhost:3000" required/><button className="btn">Preview</button></form>}
    {error && <span role="alert">{error}</span>}
    {(address||staticEntry) && <div className="desk-capture">
      {(["desktop","tablet","mobile"] as const).map(v=><button key={v} className="btn" disabled={pending} onClick={()=>snapshot(v)}>Inspect {v}</button>)}
      <small role="status">{pending?"Capturing…":staticEntry?(capture?.snapshot?"Tree "+capture.snapshot.tree.slice(0,8):"Selected checkout · offline"):"Inspection source · "+address} {capture&&" · "+capture.width+"×"+capture.height}</small>
    </div>}
    {capture&&<div className="capture-review">
     <div>
     <button className="btn" disabled={pending} onClick={()=>{
       if(baseline)baselines.delete(key);
       else {
        if(baselines.size>=12)baselines.delete(baselines.keys().next().value!);
        baselines.set(key,capture);
       }
       compare(false);refresh();
     }}>{baseline?"Clear baseline":"Set baseline"}</button>
     <button className="btn" onClick={()=>attach([fromCapture(capture.image,"capture-"+(capture.snapshot?.tree.slice(0,8)??capture.capturedAt)+"-"+capture.width)])}>Attach capture</button>
     {baseline&&baseline!==capture?<button className="btn" onClick={()=>compare(!overlay)}>{overlay?"Finish comparison":"Compare captures"}</button>:
       <small>{baseline?"Inspect this size again after editing to compare.":"Select an outlined element to draft an edit. Captures are independent of Git verification."}</small>}
     {overlay&&<label>Before {overlay.snapshot?.tree.slice(0,8)??new Date(overlay.capturedAt).toLocaleTimeString()}<input aria-label="Compare before and after" type="range" min={0} max={100} value={split} onChange={e=>move(+e.target.value)}/>After {capture.snapshot?.tree.slice(0,8)??new Date(capture.capturedAt).toLocaleTimeString()}</label>}
     </div>
     <details><summary>Console · {capture.console.length} warnings and errors</summary>
       {capture.console.length===0&&<small>No console warnings or errors captured.</small>}
       {capture.console.map((log,i)=><code key={i}>{log.type} · {log.text}</code>)}</details>
     <details><summary>Network · {capture.requests.length} same-origin requests</summary>
       {capture.requests.map((req,i)=><code key={i}>{req.status} · {req.method} {req.path} · {req.resource}</code>)}</details>
    </div>}
    {capture ? <section className="desk-snapshot">
      {capture.problems.map((p,i)=><p role="alert" key={i}>{p}</p>)}
      <div style={{maxWidth:capture.width}}>
        <img alt="App snapshot" src={"data:image/jpeg;base64,"+capture.image}/>
        {overlay?<><img alt="Before changes" className="before-image" src={"data:image/jpeg;base64,"+overlay.image} style={{clipPath:"inset(0 "+(100-split)+"% 0 0)"}}/>
          <span className="split-line" style={{left:split+"%"}}/></>:capture.targets.map((target,i)=><button key={i} title={target.description} aria-label={"Annotate "+target.description}
          onClick={()=>annotate((capture.snapshot?describePreview(capture.snapshot):"")+capture.width+"×"+capture.height+" · "+target.description+"\nSelector: "+target.selector)}
          style={{left:100*target.left/capture.width+"%",top:100*target.top/capture.height+"%",
            width:100*target.width/capture.width+"%",height:100*target.height/capture.height+"%"}}/>)}
      </div>
    </section> : src ? <iframe title="Local app" sandbox="allow-scripts" referrerPolicy="no-referrer" src={src}/> :
      serverEntry ? null : staticEntry ? <p>Choose a viewport to capture the current files from Git, including uncommitted changes. Each capture runs in a fresh offline browser. Enter a button’s exact name to test the same interaction on both snapshots.</p> :
      <p>Enter a running localhost URL. The isolated preview blocks popups and form submissions. Apps that need storage may require a browser tab.</p>}
  </Modal>;
}
