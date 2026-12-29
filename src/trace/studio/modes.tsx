import * as React from "react";
import {
  ArrowRight,
  ArrowUpRight,
  Boxes,
  Bot,
  Braces,
  Bug,
  Check,
  ChevronRight,
  CircleDot,
  CirclePlay,
  CodeXml,
  Compass,
  FileCheck2,
  FileCode2,
  FileDiff,
  Fingerprint,
  GitBranch,
  GitCompare,
  HardDrive,
  History,
  ListChecks,
  MessageCircle,
  Milestone,
  Network,
  PanelsTopLeft,
  Play,
  Radar,
  RotateCw,
  Settings2,
  SquareTerminal,
  Telescope,
  TestTubeDiagonal,
  Waypoints,
  X,
} from "lucide-react";
import type { TraceTransport, EvidenceAnchor } from "./transport";
import type { HubData } from "./desk";
import { basename, modelSize, quantity } from "../format";
import { Icon, Modal, type Job } from "./workbench";
import type { ViewState } from "../view-model";
import type { ProjectDiscovery } from "../discovery";
import { BuildSource } from "./build-source";
import type { BuildFiles } from "../build-files";
import { ArchitectureView } from "./architecture";
import { inboxGroups, type InboxItem } from "../inbox";
import type { SessionSummary } from "./components";
import { CriteriaButton } from "./acceptance";
import { turnMoments } from "../timeline";

export const modes = [
  { id: "session", name: "Focus", icon: CircleDot },
  { id: "build", name: "Build", icon: CodeXml },
  { id: "review", name: "Review", icon: GitCompare },
  { id: "explore", name: "Explore", icon: Compass },
  { id: "fleet", name: "Fleet", icon: Radar },
] as const;
export type Mode = (typeof modes)[number]["id"];
export type Page = Mode | "inbox" | "reports" | "board";
export function ModeBar({
  page,
  select,
  dirty,
}: {
  dirty?: boolean;
  page: Page;
  select: (id: Mode) => void;
}) {
  const active = page === "inbox" || page === "reports" || page === "board" ? "fleet" : page;
  return (
    <>
      <nav className="mode-bar" aria-label="Workspace modes">
        {modes.map(({ id, name, icon: Glyph }, n) => (
          <button
            key={id}
            aria-pressed={active === id}
            aria-label={name + " mode"}
            data-unsaved={(id === "build" && dirty) || undefined}
            aria-description={id === "build" && dirty ? "Unsaved edits" : undefined}
            onClick={() => select(id)}
            title={name + " · Alt " + (n + 1)}
          >
            <Glyph />
            <span>{name}</span>
          </button>
        ))}
      </nav>
      <select
        className="mode-pick"
        aria-label="Workspace mode"
        value={active}
        onChange={(e) => select(e.target.value as Mode)}
      >
        {modes.map((m) => (
          <option value={m.id} key={m.id}>
            {m.name}
          </option>
        ))}
      </select>
    </>
  );
}
type DiscoveryStatus = { data?: ProjectDiscovery; error?: string; refresh: () => void };
export function useDiscovery(client: TraceTransport, project: string, enabled: boolean): DiscoveryStatus {
  const [reload, refresh] = React.useReducer((n) => n + 1, 0);
  const [loaded, set] = React.useState<{ id: string; data?: ProjectDiscovery; error?: string }>();
  React.useEffect(() => {
    if (!client.workspace || !enabled) return;
    const ctrl = new AbortController();
    set(undefined);
    client
      .workspace("discovery", {}, ctrl.signal)
      .then((data) => {
        if (!ctrl.signal.aborted) set({ id: project, data });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) set({ id: project, error: "Project discovery is unavailable." });
      });
    return () => ctrl.abort();
  }, [client, enabled, project, reload]);
  return { ...(loaded?.id === project ? loaded : undefined), refresh };
}

function RouteGlyph() {
  return (
    <svg aria-hidden="true" viewBox="0 0 210 64" fill="none">
      <path
        d="M5 32H205 M29 32C49 32 41 8 63 8H114C134 8 126 32 146 32 M61 32C81 32 73 56 95 56H147C169 56 159 32 183 32"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      {[
        [5, 32],
        [29, 32],
        [63, 8],
        [102, 32],
        [114, 8],
        [146, 32],
        [95, 56],
        [147, 56],
        [183, 32],
        [205, 32],
      ].map(([cx, cy]) => (
        <circle key={cx} cx={cx} cy={cy} r={4} strokeWidth="1.5" stroke="currentColor" fill="var(--void)" />
      ))}
      <circle cx="102" cy="32" r="8" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="102" cy="32" r="4" fill="currentColor" />
    </svg>
  );
}

export function WorkspaceConnection({ denied, retrying }: { denied: boolean; retrying: boolean }) {
  const [slow, setSlow] = React.useState(false);
  React.useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 5000);
    // Reopening the original link in this tab can be a same-document
    // navigation: the fragment is the only part of the URL that changed.
    const reopen = () => {
      if (denied && /(?:^|[#&])token=[^&]+/.test(window.location.hash)) window.location.reload();
    };
    window.addEventListener("hashchange", reopen);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("hashchange", reopen);
    };
  }, [denied]);
  return (
    <main className="workspace-connection">
      <section className="trace-home" aria-live="polite">
        <RouteGlyph />
        <h1>
          {denied ? "Open the Studio link again" : retrying ? "Waiting for the workspace" : "Opening Trace…"}
        </h1>
        {denied ? (
          <p>
            Use the full link from the terminal running <code>oce trace</code> or your worker. Trace removes
            the access key from the address bar when it opens.
          </p>
        ) : (
          (retrying || slow) && (
            <p>
              Trace will retry automatically. Check that the worker is running and the connection is
              available.
            </p>
          )
        )}
      </section>
    </main>
  );
}

function StudioRoute({ open }: { open: () => void }) {
  return (
    <button
      type="button"
      aria-label="Inspect the project architecture"
      className="start-route"
      onClick={open}
      title="Explore the project graph"
    >
      <RouteGlyph />
    </button>
  );
}
type OpenFile = (path: string, line?: number) => void;
type Base = {
  client: TraceTransport;
  state: ViewState;
  job?: Job;
  go: (target: string) => void;
  discovery: DiscoveryStatus;
  open: OpenFile;
  draft: (text: string) => void;
  hub?: HubData;
  commands: string[];
};
function LocalStart({ hub, go }: { hub: HubData; go: Base["go"] }) {
  const status = hub.firstModel;
  if (!status || hub.selected !== "trace") return null;
  const ready = status.state === "ready";
  const ram = status.state === "memory" && status.memory;
  const copy = {
    offline: "Ollama could not be reached.",
    missing: "No local model installed.",
    memory: !ram
      ? "Check available memory before choosing a model."
      : ram.smallestEstimate
        ? `${modelSize(ram.free)} free at launch · about ${modelSize(ram.smallestEstimate)} needed`
        : "Local model sizes unavailable.",
    incompatible: "No local model with tool support was verified.",
    ready: "Local model · " + status.model,
  };
  return (
    <section className="trace-local-start" aria-label="Local model recommendation">
      <div>
        <Bot />
        <p>{copy[status.state]}</p>
        {ready && (
          <button type="button" className="wb-path" onClick={() => go("local-models")}>
            Check edit support <ArrowUpRight />
          </button>
        )}
      </div>
      {!ready && (
        <p>
          {ram
            ? ram.smallestEstimate
              ? "Free up RAM or choose a smaller model."
              : "Check memory requirements before choosing a model."
            : "Explore the code now or connect an agent to ask questions and make changes."}
        </p>
      )}
      {!ready && (
        <div>
          <button className="wb-path" onClick={() => go("explore")}>
            <Network />
            Explore without AI
          </button>
          <button className="wb-path" onClick={() => go("agents")}>
            Connect agent <ArrowUpRight />
          </button>
          <button type="button" className="wb-path" onClick={() => go("local-models")}>
            Find local models <ArrowUpRight />
          </button>
        </div>
      )}
    </section>
  );
}
export function Launchpad({ discovery: { data, error, refresh }, state, go, draft, open, hub }: Base) {
  const meta = state.meta;
  const Glyphs = [Network, ListChecks, Bug];
  const info = [...(data?.languages.slice(0, 1) ?? []), ...(data?.frameworks.slice(0, 2) ?? [])].join(" · ");
  return (
    <section className="trace-home">
      <div className="route-mark">
        <StudioRoute open={() => go("explore")} />
        <button className="wb-path" onClick={() => go("setup")}>
          <Settings2 />
          Project setup
        </button>
      </div>
      <div className="route-tag">
        <GitBranch />
        {meta?.branch || "Local workspace"}
        <span>/</span>
        {quantity(meta?.indexedChunks ?? 0, "chunk")}
        {data?.zeroCost && <strong>{hub?.offline ? "Offline" : "$0 mode"}</strong>}
      </div>
      <h1>Work in {meta ? basename(meta.workspace) : "this workspace"}</h1>
      <p>
        {info ? info + " · " : ""}
        {data ? quantity(data.files, "indexed file") : error || "Reading the project"}
      </p>
      {error && (
        <button className="wb-path" onClick={refresh}>
          <RotateCw />
          Retry discovery
        </button>
      )}
      {data?.entry && (
        <div className="entry-path">
          <button onClick={() => open(data.entry!)} title={data.entry}>
            <FileCode2 />
            <span>{data.entry}</span>
            <ArrowUpRight />
          </button>
          {data.test && (
            <>
              <span className="entry-join" />
              <button onClick={() => open(data.test!)} title={data.test}>
                <TestTubeDiagonal />
                <span>{data.test}</span>
                <ArrowUpRight />
              </button>
            </>
          )}
        </div>
      )}
      {data && !data.files && (
        <p>
          Run <code>oce index</code> in this project to add code search.
        </p>
      )}
      {hub && <LocalStart hub={hub} go={go} />}
      <div className="start-actions">
        {(data?.examples ?? []).map((s, i) => {
          const Glyph = Glyphs[i];
          return (
            <button key={s.label} onClick={() => draft(s.prompt)}>
              <Glyph />
              {s.label}
              <ArrowRight />
            </button>
          );
        })}
      </div>
    </section>
  );
}
export function Setup({
  state,
  discovery: { data, refresh, error },
  hub,
  commands,
  go,
  draft,
  controls,
  close,
}: Base & { close: () => void; controls: boolean }) {
  return (
    <Modal title="Project setup" close={close}>
      <div className="wb-form trace-setup">
        <div className="mode-header">
          <div>
            <small>Branch · {state.meta?.branch ?? "local"}</small>
            <h2>{state.meta ? basename(state.meta.workspace) : "Workspace"}</h2>
          </div>
          <Icon label="Refresh detection" onClick={refresh}>
            <RotateCw />
          </Icon>
        </div>
        {!data ? (
          error ? (
            <p role="alert">{error}</p>
          ) : (
            <p role="status">Reading project settings…</p>
          )
        ) : (
          <>
            <p>
              {[
                ...data.languages,
                ...data.frameworks,
                ...(data.packageManager ? [data.packageManager] : []),
              ].join(" · ") || "No framework marker detected"}
            </p>
            <div className="trace-group">
              <h3>
                <Bot />
                Agent connections
              </h3>
              <p>
                {hub?.offline
                  ? "Offline · local inference and isolated checks"
                  : data.zeroCost
                    ? "Zero-cost mode · local inference only"
                    : hub?.selected === "trace" && hub.firstModel && hub.firstModel.state !== "ready"
                      ? "Search only"
                      : "Current model · " + (state.meta?.model || "Choosing model")}
              </p>
              {hub?.firstModel && <LocalStart hub={hub} go={go} />}
              {hub?.engines
                .filter((e) => e.enabled || e.available)
                .map((e) => (
                  <button key={e.id} className="wb-path" onClick={() => go("agents")}>
                    <CircleDot />
                    {e.label}
                    <small>{!e.enabled ? "Detected" : e.available ? "Available" : "Unavailable"}</small>
                    <ChevronRight />
                  </button>
                ))}
              <button className="wb-path" onClick={() => go("agents")}>
                <HardDrive />
                Check local models and memory <ArrowUpRight />
              </button>
            </div>
            <div className="trace-group">
              <h3>
                <SquareTerminal />
                Project commands
              </h3>
              {data.commands.length ? (
                data.commands.map((c) => (
                  <div key={c.from + c.command}>
                    <code>{c.command}</code>
                    <small>
                      {c.label} · {c.from}
                    </small>
                  </div>
                ))
              ) : (
                <p>No standard commands detected.</p>
              )}
              <p>
                {commands.length
                  ? "Configured checks · " + commands.join(" · ")
                  : "No checks configured. Start with a read-only question or restart with a trusted --check command."}
              </p>
            </div>
            <div className="trace-group">
              <h3>
                <Boxes />
                Environment
              </h3>
              {data.environments.length ? (
                data.environments.map((e) => (
                  <div key={e.file}>
                    <span>{e.name}</span>
                    <code>{e.file}</code>
                  </div>
                ))
              ) : (
                <p>Local checkout · no environment manifest detected.</p>
              )}
              {controls && (
                <button className="wb-path" onClick={() => go("controls")}>
                  <Fingerprint />
                  Workspace controls
                  <ArrowRight />
                </button>
              )}
            </div>
            <div className="trace-group">
              <h3>
                <Milestone />
                Suggested first task
              </h3>
              <p>
                {data.entry
                  ? "Follow " + data.entry + " to its callers and tests."
                  : "Identify a starting point and the nearest test."}{" "}
                Review the draft before sending.
              </p>
              <button
                className="wb-primary"
                onClick={() => {
                  close();
                  draft(
                    data.examples[0].prompt +
                      " Include the nearest test. Do not edit files or execute commands.",
                  );
                }}
              >
                Draft first question <ArrowRight />
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
export function Build({
  buffer,
  files,
  saved,
  client,
  blocked,
  state,
  go,
  open,
  discovery: { data },
  job,
  draft,
  terminal,
  preview,
}: Base & {
  terminal: boolean;
  preview?: string;
  files: BuildFiles;
  buffer: import("./build-editor").BuildEditor;
  saved: () => void;
  blocked: boolean;
}) {
  React.useSyncExternalStore(files.subscribe, files.snapshot);
  const active = files.current()?.file;
  const [version, refresh] = React.useReducer((n) => n + 1, 0);
  const moments = state.turns
    .slice(-4)
    .flatMap(turnMoments)
    .filter((m) => ["action", "edit", "evidence"].includes(m.kind))
    .reverse();
  const paths = [
    ...new Set(
      [
        active,
        ...files.keys(),
        ...(job?.changed ?? []),
        ...moments.flatMap((m) => m.links?.map((l) => l.file) ?? []),
        data?.entry,
        data?.test,
      ].filter((p): p is string => !!p),
    ),
  ].slice(0, 16 + files.keys().length);
  React.useEffect(() => {
    if (!client.editor && !files.current() && paths[0]) files.select(paths[0]);
  }, [files, client, paths[0]]);
  const selected = active ?? paths[0];
  return (
    <section className="mode-page build-mode" aria-label="Build workspace">
      <div className="mode-header">
        <div>
          <small>{state.meta?.branch ?? "Local checkout"}</small>
          <h1>Build</h1>
        </div>
        {terminal && (
          <button className="btn" onClick={() => go("terminal")}>
            <SquareTerminal />
            Terminal
          </button>
        )}
        <button className="wb-primary" onClick={() => go("preview")}>
          <PanelsTopLeft />
          Inspect app
        </button>
      </div>
      <div className="build-grid">
        {!client.editor && <BuildSource {...{ files, paths, saved, client, blocked, buffer }} />}
        {preview && (
          <div className="build-frame">
            <div>
              <code>{preview}</code>
              <Icon label="Reload preview" onClick={refresh}>
                <RotateCw />
              </Icon>
            </div>
            {version > 0 ? (
              <iframe
                title="Running application"
                key={version}
                src={preview}
                referrerPolicy="no-referrer"
                sandbox="allow-scripts"
              />
            ) : (
              <button className="wb-path" onClick={refresh}>
                <Play />
                Load local app
              </button>
            )}
          </div>
        )}
      </div>
      <div className="build-details">
        <div className="trace-group">
          <h2>
            <Braces />
            Working files
          </h2>
          {paths.length === 0 && <p>Choose a file in the inspector or search the project.</p>}
          {paths.map((f) => (
            <button
              className="wb-path"
              key={f}
              aria-current={!client.editor && selected === f ? "true" : undefined}
              onClick={() => open(f)}
            >
              <FileCode2 />
              <span>{f}</span>
              {files.get(f) ? <small>Unsaved</small> : client.editor ? <ArrowUpRight /> : <ChevronRight />}
            </button>
          ))}
          <button className="wb-path" onClick={() => go("find")}>
            <Telescope />
            Find more files
          </button>
        </div>
        <div className="trace-group">
          <h2>
            <Bot />
            Agent activity
          </h2>
          {!moments.length ? (
            <p>Tool activity will appear as the agent works.</p>
          ) : (
            moments.slice(0, 8).map((m) => (
              <button
                className="wb-path"
                key={m.key}
                onClick={() => (m.links?.length ? open(m.links[0].file, m.links[0].line) : go("timeline"))}
              >
                <Waypoints />
                <span>{m.title}</span>
                {m.status === "ok" ? <Check /> : m.status === "error" ? <X /> : null}
              </button>
            ))
          )}
          <button
            className="wb-path"
            onClick={() =>
              draft(
                "Run the relevant checks for this change and summarize any failure. Ask before running shell commands.",
              )
            }
          >
            <MessageCircle />
            Draft verification request
          </button>
        </div>
      </div>
    </section>
  );
}
export function Review({
  client,
  state,
  job,
  go,
  review,
  disabled,
  open,
  current,
  git,
}: Base & { review?: () => void; disabled: boolean; current?: SessionSummary; git: boolean }) {
  const files = [
    ...new Set(
      job?.changed ??
        state.turns.flatMap((t) => t.blocks.flatMap((b) => (b.kind === "edit" ? [b.edit.path] : []))),
    ),
  ];
  return (
    <section className="mode-page" aria-label="Review workspace">
      <div className="mode-header">
        <div>
          <small>{current?.branch || state.meta?.branch || "Local checkout"}</small>
          <h1>Review</h1>
        </div>
        {git && (
          <button className="btn" onClick={() => go("git")}>
            <GitBranch />
            Git
          </button>
        )}
        {review && (
          <button className="wb-primary" disabled={disabled} onClick={review}>
            <FileDiff />
            Inspect diff
          </button>
        )}
      </div>
      <div className="trace-group">
        <h2>
          <FileCheck2 />
          Verification
        </h2>
        <p>
          {job?.detail ||
            (disabled
              ? "Wait for the active operation to finish."
              : "Open the diff to verify the current checkout.")}
        </p>
        {job?.revision && (
          <code>
            {job.revision
              .split(":")
              .map((t) => t.slice(0, 8))
              .join(" · ")}
          </code>
        )}
        {job?.checks?.map((check, i) => (
          <div key={i}>
            <span>{check.name}</span>
            <small data-state={check.passed ? "ok" : "error"}>
              {check.passed ? "Passed" : "Failed"} · {check.duration} ms
            </small>
          </div>
        ))}
        {job?.acceptance && <CriteriaButton job={job} client={client} />}
      </div>
      <div className="trace-group">
        <h2>
          <FileDiff />
          Recorded changes <small>{files.length}</small>
        </h2>
        {files.length === 0 && (
          <p>No agent file edits recorded. The Git diff also includes manual changes.</p>
        )}
        {files.map((f) => (
          <button className="wb-path" key={f} onClick={() => open(f)}>
            <FileCode2 />
            <span>{f}</span>
            <ArrowUpRight />
          </button>
        ))}
      </div>
      <div className="trace-group">
        <h2>
          <History />
          Checkpoints
        </h2>
        <button className="wb-path" disabled={!state.turns.length && !job} onClick={() => go("timeline")}>
          <CirclePlay />
          Replay execution <ChevronRight />
        </button>
        {state.checkpoints
          .slice(-8)
          .reverse()
          .map((c) => (
            <button key={c.hash} className="wb-path" onClick={() => go("timeline:" + c.hash)}>
              <code>{c.short}</code>
              <span>{c.label}</span>
              <small>{quantity(c.filesTouched, "file")}</small>
            </button>
          ))}
      </div>
    </section>
  );
}
export function Explore({
  client,
  open,
  back,
  search,
}: {
  client: TraceTransport;
  open: (project: number, path: string, line: number, anchor?: EvidenceAnchor) => void;
  back: () => void;
  search: () => void;
}) {
  return (
    <section className="mode-page mode-architecture" aria-label="Explore workspace">
      <div className="mode-header">
        <h1>Explore</h1>
        <button className="wb-primary" onClick={search}>
          <Telescope />
          Ask the repository
        </button>
      </div>
      <ArchitectureView client={client} open={open} back={back} />
    </section>
  );
}
export function Fleet({
  projects,
  rows,
  open,
  go,
  current,
  select,
  agents,
  workers,
  offline,
  canComment,
  canCollaborate,
  routines,
}: {
  projects: string[];
  rows: InboxItem[];
  open: (item: InboxItem) => void;
  go: (action: string) => void;
  current: number;
  select: (i: number) => void;
  agents?: HubData;
  workers: number;
  offline: boolean;
  canComment: boolean;
  canCollaborate: boolean;
  routines: boolean;
}) {
  const active = rows.filter((r) => r.kind === "working").length;
  return (
    <section className="mode-page" aria-label="Fleet workspace">
      <div className="mode-header">
        <div>
          <small>
            {projects.length} {projects.length === 1 ? "project" : "projects"} · {active} active
          </small>
          <h1>Fleet</h1>
        </div>
        <button className="btn" onClick={() => go("board")}>
          <ListChecks />
          Queue
        </button>
        <button className="wb-primary" onClick={() => go("task")}>
          <Play />
          Create task
        </button>
      </div>
      {offline && <p role="alert">Disconnected. Status may be out of date.</p>}
      <div className="fleet-tools">
        <button className="wb-path" onClick={() => go("agents")}>
          <Bot />
          {agents?.engines.filter((e) => e.enabled && e.available).length ?? 0} available
        </button>
        <button className="wb-path" onClick={() => go("board")}>
          <Boxes />
          {quantity(workers, "slot")} here
        </button>
        {canCollaborate && (
          <button className="wb-path" onClick={() => go("collaborate")}>
            <MessageCircle />
            Collaborate
          </button>
        )}
        {canComment && (
          <button className="wb-path" onClick={() => go("comment")}>
            <MessageCircle />
            Issue comment
          </button>
        )}
        {routines && (
          <button className="wb-path" onClick={() => go("engineering")}>
            <Radar />
            Engineering rules
          </button>
        )}
        {routines && (
          <button className="wb-path" onClick={() => go("routines")}>
            <RotateCw />
            Routines
          </button>
        )}
      </div>
      {projects.map((root, i) => {
        const list = rows.filter((r) => r.project === i);
        return (
          <div className="trace-group" key={i}>
            <button className="wb-path fleet-root" title={root} onClick={() => select(i)}>
              <GitBranch />
              {basename(root)}
              {current === i && <small>Current</small>}
              <ChevronRight />
            </button>
            {!list.length ? (
              <p>No pending tasks or approvals.</p>
            ) : (
              list.map((item) => (
                <button className="wb-path" key={item.session + ":" + item.task} onClick={() => open(item)}>
                  <CircleDot />
                  <span>
                    {item.title}
                    <small>
                      {item.agent ?? item.branch} · {item.detail}
                    </small>
                  </span>
                  <small
                    data-state={item.kind === "blocked" ? "error" : item.kind === "approval" ? "warn" : ""}
                  >
                    {inboxGroups[item.kind]}
                  </small>
                </button>
              ))
            )}
          </div>
        );
      })}
    </section>
  );
}
