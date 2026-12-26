import * as React from "react";
import { ArrowDownRight, ArrowUpLeft, BookMarked, Check, ChevronsUpDown, FileCode2,
  Bot, Layers3, Github, FolderGit2, GitBranch, History, Network, PanelLeftClose, Pause, Play, Plus, RotateCw,
  Search, Square, Terminal, TestTubeDiagonal, X } from "lucide-react";
import type { HubData } from "./desk";
import type { LensHit } from "../language";
import type { WorkspaceTools } from "../intelligence";
import type { Task } from "../tasks";
import type { Impact, Note, DocumentView, ChangeImpact } from "../intelligence";
import type { SessionMeta } from "../../agent/session-store";
import type { SessionSummary } from "./components";
import type { TraceTransport } from "./transport";
import { basename } from "../format";

export type Job = Task & { attached?: boolean; stopping?: string; waiting?: string };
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
  React.useEffect(() => { const el = ref.current!; el.showModal(); return () => el.close(); }, []);
  return <dialog className="wb-modal" data-wide={wide} aria-label={title} ref={ref}
    onCancel={e => { e.preventDefault(); close(); }}>
    <header><strong>{title}</strong><Icon label="Close" onClick={close}><X/></Icon></header>
    {children}
  </dialog>;
}

export function Navigator({ projects, project, switchProject, sessions, jobs, select, create, close, collapse,
  recover, history, palette, go, board, github, children }: {
  go: (action:string)=>void; board:boolean; github?:string;
  projects: string[]; project: number; switchProject: (n: number) => void;
  sessions: SessionSummary[]; jobs: Job[]; select: (id: string) => void;
  create?: () => void; close: (id: string) => void; collapse: () => void;
  recover: (job: Job, dismiss?: boolean) => void; history: () => void; palette: () => void;
  children: React.ReactNode;
}) {
  return <aside className="wb-nav" aria-label="Projects and sessions">
    <header><strong className="brand"><svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2 5h20M2 12h14M2 19h8" fill="none" stroke="currentColor" strokeWidth="3.5"/></svg>Trace</strong>
      <Icon label="Hide navigation" onClick={collapse}><PanelLeftClose/></Icon></header>
    <label className="wb-project" title={projects[project]}><FolderGit2/>
      <select aria-label="Project" value={project} onChange={e => switchProject(+e.target.value)}>
        {projects.map((p,i) => <option key={p} value={i}>{projects.some(q => q !== p && basename(p) === basename(q)) ? (i+1)+" · "+basename(p)+" ("+p+")" : basename(p)}</option>)}
      </select><ChevronsUpDown/></label>
    <button onClick={()=>go("agents")}><Bot/> Agent hub</button>
    <button aria-pressed={board} onClick={()=>go("board")}><Layers3/> Task queue <kbd>{jobs.filter(busy).length} live</kbd></button>
    <button onClick={()=>go("find")}><Network/> Intelligence</button>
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
      <button onClick={() => recover(t)}><RotateCw/><span>{t.title}<small>Reattach worktree</small></span></button>
      <Icon label="Dismiss saved task" onClick={() => recover(t,true)}><X/></Icon>
    </div>)}
    {children}
  </aside>;
}

export function HistoryDialog({ client, close }: { client: Client; close: () => void }) {
  const [query, search] = React.useState("");
  const [list, set] = React.useState<SessionMeta[]>();
  const [error, fail] = React.useState("");
  const [waiting, wait] = React.useState(false);
  React.useEffect(() => { client.workspace!("history").then(set).catch(e => fail(message(e))); }, [client]);
  const matches = list?.filter(s => s.title.toLowerCase().includes(query.toLowerCase()));
  return <Modal title="Conversation history" close={close}>
    <div className="wb-form">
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

export function EditorDialog({ client, file, line, close, saved }: {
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
      source.current = editor.open(container.current!, data, line, () => saveButton.current?.click());
      set(data);
    }).catch(e => fail(message(e)));
    return () => { alive = false; source.current?.dispose(); };
  }, [client, file, line]);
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

export function Inspector({ client, opened, close, cite, insert, version, children }: {
  client: Client; opened: boolean; close: () => void; cite: Open; insert: (s: string) => void;
  version: string; children: React.ReactNode;
}) {
  const [page, tab] = React.useState("Evidence");
  const [paths, set] = React.useState<string[]>();
  const [file, focus] = React.useState("");
  const [query, search] = React.useState("");
  const [error, fail] = React.useState("");
  const [width, size] = React.useState(Number(localStorage.getItem("trace.panel")) || 332);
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
    localStorage.setItem("trace.panel", String(w));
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
  const [notes, remember] = React.useState<Note[]>([]);
  const [text, edit] = React.useState("");
  const [error, fail] = React.useState("");
  const [saving, wait] = React.useState(false);
  React.useEffect(() => {
    client.workspace!("impact", { file }).then(set).catch(e => fail(message(e)));
    client.workspace!("notes").then(remember).catch(e => fail(message(e)));
  }, [client, file]);
  async function change(remove?: string) {
    wait(true);
    try {
      remember(await client.workspace!("note", { file, text, remove }));
      if (!remove) edit("");
    } catch (e) { fail(message(e)); } finally { wait(false); }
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
      <div className="wb-label"><BookMarked/> Project memory</div>
      {notes.filter(n => n.path === file).map(n => <div className="wb-file" key={n.id}>
        <span>{n.text}<small>Source · {n.revision.slice(0,8)}</small></span>
        <Icon label="Delete note" disabled={saving} onClick={() => void change(n.id)}><X/></Icon>
      </div>)}
      <textarea value={text} maxLength={1600} placeholder="Remember a decision about this file…" aria-label="Project note" onChange={e => edit(e.target.value)}/>
      <small>Tasks use notes only while the matching file is unchanged.</small>
      <button className="btn" disabled={!text.trim() || saving} onClick={() => void change()}>Save note</button>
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
    {scope.tests.map(test => <div key={test.path}><TestTubeDiagonal/> {test.path} · {test.via}</div>)}
  </details>;
}

export function TaskDialog({ client, jobs, commands, initial, start, close, parallel, isolated, hub, prepare }: {
  client: Client;
  jobs: Job[]; commands: string[]; initial: string; close: () => void; parallel: boolean; isolated: boolean;
  hub?:HubData; prepare?:string;
  start: (goal: string, limit: number, budget: number, requires: string[], reviewer?:string, maxUSD?:number) => Promise<void>;
}) {
  const [goal, edit] = React.useState(initial);
  const [waiting, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  const reviewers=hub?.engines.filter(e=>e.enabled&&e.available&&e.id!=="trace"&&e.id!==hub.selected)??[];
  const candidates = jobs.filter(t => t.stage !== "cancelled" && t.stage !== "ready");
  return <Modal title="Run a task" close={() => { if (!waiting) close(); }}>
    <form className="wb-form" onSubmit={async e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      wait(true);
      try {
        await start(goal.trim(), Number(data.get("limit")), Number(data.get("budget")), data.getAll("after").map(String), String(data.get("reviewer")||"")||undefined, data.get("price")?Number(data.get("price")):undefined);
        close();
      } catch (err) { fail(message(err)); wait(false); }
    }}>
      <label>Goal and plan<textarea required autoFocus rows={5} maxLength={12000} value={goal} onChange={e => edit(e.target.value)} placeholder="What should change, and what should stay the same?"/></label>
      {goal.trim() && <TaskScope client={client} goal={goal}/>}
      <div className="wb-fields"><label>Repair attempts<input name="limit" type="number" min="0" max="5" required defaultValue="2"/></label>
        <label>Token threshold<input name="budget" type="number" min="1000" max="500000" required defaultValue="50000"/></label></div>
      {hub?.engines.find(e=>e.id===hub.selected)?.priced&&<label>Model spend threshold in USD (optional)<input name="price" type="number" min="0.001" step="0.001"/>
        <small>Primary model only. Stops after a reported response and may overshoot. Requires human review only.</small></label>}
      {!!candidates.length && <fieldset><legend>Wait for checks on these tasks</legend>
        {candidates.map(t => <label className="desk-dependency" key={t.id}><input type="checkbox" name="after" value={t.id}/>{t.title}</label>)}
        <small>Orders work without merging branches.</small></fieldset>}
      {!!reviewers.length && <label>Independent reviewer<select name="reviewer"><option value="">Human review only</option>
        {reviewers.map(e=><option key={e.id} value={e.id}>{e.label}</option>)}</select>
        <small>Shares the goal and diff after checks pass. The review is advisory.</small></label>}
      {prepare&&<small>First run executes <code>{prepare}</code> in this checkout.</small>}
      <small>{isolated ? "Uses this isolated branch." : "Creates a separate Git worktree."} Runs while the server is open. Approval prompts may pause progress. Token totals are checked after each model response. ~ indicates estimated usage.</small>
      {!parallel ? "Open a Git project with parallel sessions enabled." : !commands.length ?
        <p>Start Trace with a trusted check, for example <code>oce trace --check "npm test"</code>.</p> :
        <><strong>Checks run on the worktree</strong><code>{["git diff --check", ...commands].join("\n")}</code>
        <small>Task code runs locally. Failed check output can go to the model. You review before merging.</small></>}
      {error && <span role="alert">{error}</span>}
      <button className="wb-primary" disabled={!goal.trim() || waiting || !parallel || !commands.length}><Play/>{waiting ? "Starting…" : "Start task"}</button>
    </form>
  </Modal>;
}

export function TaskStrip({ job, control }: { job: Job; control: (action: string, goal?: string) => void }) {
  const [goal, edit] = React.useState(job.goal);
  return <section className="wb-task">
    <div><details><summary><b>{job.stage}</b> · {job.waiting??job.detail}</summary>
      <small>{job.goal}</small>
      {!!job.repeated?.length&&<small>Previously repaired failure · {job.repeated.join(", ")}</small>}
      {job.assessment&&<pre>{job.reviewer} · Advisory review{"\n"}{job.assessment}</pre>}
      {!!job.sources?.length && <small>Related files · {job.sources.join(", ")}</small>}
      {job.log.map((l,i) => <small key={i}>{new Date(l.time).toLocaleTimeString()} · {l.stage} · {l.detail}</small>)}
      {["paused","blocked"].includes(job.stage) && <>
        <textarea aria-label="Revise task" value={goal} onChange={e => edit(e.target.value)}/>
        <button className="btn" disabled={!goal.trim()} onClick={() => control("resume",goal)}>Resume with edits</button></>}
    </details><small>Repairs {job.retries}/{job.limit} · {job.estimated?"~":""}{job.tokens.toLocaleString()}/{job.budget.toLocaleString()} tokens</small></div>
    {job.stopping ? "Stopping…" : busy(job) ? <>
      <Icon label="Pause task" onClick={() => control("pause")}><Pause/></Icon>
      <Icon label="Cancel task" onClick={() => control("cancel")}><Square/></Icon>
    </> : <>
      {["paused","blocked"].includes(job.stage) && <Icon label="Resume task" onClick={() => control("resume")}><Play/></Icon>}
      {job.stage === "ready" && <Check className="ok"/>}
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
      <input autoFocus aria-label="Shell command" placeholder={waiting ? "Running or waiting for permission…" : "Run command…"} value={tab.value} onChange={e => update({ value:e.target.value })}/>
      <button className="btn" disabled={disabled || waiting || !tab.value.trim()}>Run</button>
    </form>
  </section>;
}

export function Preview({ close, address, inspect, annotate }: {
  close: () => void;
  address?: string;
  inspect: (mobile:boolean) => Promise<import("../browser").Inspection>;
  annotate: (label:string) => void;
}) {
  const [capture, setCapture] = React.useState<import("../browser").Inspection>();
  const [pending, wait] = React.useState(false);
  async function snapshot(mobile:boolean) {
    wait(true);
    fail("");
    try { setCapture(await inspect(mobile)); }
    catch(e) { fail(e instanceof Error?e.message:"Cannot capture app."); }
    finally { wait(false); }
  }
  const [src, open] = React.useState("");
  const [error, fail] = React.useState("");
  return <Modal title="Local preview" wide close={close}>
    <form className="wb-preview" onSubmit={e => {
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
    }}><input aria-label="Local URL" name="url" defaultValue={address} placeholder="http://localhost:3000" required/><button className="btn">Preview</button></form>
    {error && <span role="alert">{error}</span>}
    {address && <div className="desk-capture">
      <button className="btn" disabled={pending} onClick={()=>snapshot(false)}>Inspect desktop</button>
      <button className="btn" disabled={pending} onClick={()=>snapshot(true)}>Inspect mobile</button>
      <small role="status">{pending?"Capturing…":capture?"Choose an element to comment":"Capture "+address}</small>
    </div>}
    {capture ? <section className="desk-snapshot">
      {capture.problems.map((p,i)=><p role="alert" key={i}>{p}</p>)}
      <div style={{maxWidth:capture.width}}>
        <img alt="App snapshot" src={"data:image/jpeg;base64,"+capture.image}/>
        {capture.targets.map((target,i)=><button key={i} title={target.description} aria-label={"Annotate "+target.description}
          onClick={()=>annotate(capture.width+"×"+capture.height+" · "+target.description)}
          style={{left:100*target.left/capture.width+"%",top:100*target.top/capture.height+"%",
            width:100*target.width/capture.width+"%",height:100*target.height/capture.height+"%"}}/>)}
      </div>
    </section> : src ? <iframe title="Local app" sandbox="allow-scripts" referrerPolicy="no-referrer" src={src}/> :
      <p>Enter a running localhost URL. The isolated preview blocks popups and form submissions. Apps that need storage may require a browser tab.</p>}
  </Modal>;
}
