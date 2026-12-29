import * as React from "react";
import { quantity } from "../format";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  Circle,
  FileDiff,
  GitBranch,
  GitCompare,
  GitCommitHorizontal,
  MessageSquare,
  Microscope,
  Milestone,
  Pause,
  Play,
  RotateCcw,
  ShieldCheck,
  Terminal,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";
import type { ViewState } from "../view-model";
import type { BranchPreview, TimelineDiff } from "../checkpoint-branch";
import { currentRoute, frameAt, taskMoments, timeline, type Moment } from "../timeline";
import { Modal, type Job } from "./workbench";
import type { TraceTransport } from "./transport";

const icon = {
  goal: Milestone,
  evidence: Microscope,
  action: Terminal,
  edit: FileDiff,
  decision: ShieldCheck,
  checkpoint: GitCommitHorizontal,
  check: Check,
  repair: Wrench,
  result: MessageSquare,
};
const stageTitles = ["Goal", "Evidence", "Work", "Checks", "Result"] as const;
export function RouteStrip({
  state,
  job,
  open,
}: {
  state: ViewState;
  job?: Job;
  open: (key?: string) => void;
}) {
  const log = React.useMemo(() => taskMoments(job), [job]);
  const { steps, active, verified, attention } = currentRoute(state.turns.at(-1), job, log);
  return (
    <nav className="route-strip" aria-label="Task timeline">
      {stageTitles.map((label) => {
        const key = label.toLowerCase() as Lowercase<typeof label>;
        const step = steps[key];
        const hasError = step?.status === "error";
        const note = key === "checks" ? attention : undefined;
        return (
          <button
            key={label}
            aria-label={"Inspect " + label.toLowerCase()}
            title={note ?? step?.title ?? "No " + label.toLowerCase() + " recorded"}
            data-active={active === key}
            aria-current={active === key ? "step" : undefined}
            aria-description={
              note ??
              (hasError ? "Needs attention" : key === "checks" && verified ? "Checks passed" : step?.title)
            }
            data-problem={hasError}
            disabled={!step}
            onClick={() => open(step?.key)}
          >
            {hasError ? (
              <X />
            ) : note ? (
              <TriangleAlert />
            ) : key === "checks" && verified ? (
              <Check />
            ) : (
              <Circle />
            )}
            <span>{label}</span>
          </button>
        );
      })}
      <button aria-label="Open timeline" onClick={() => open()} title="Open timeline">
        <ChevronDown />
      </button>
    </nav>
  );
}

function Diff({ diff }: { diff: string }) {
  return (
    <pre className="trace-delta">
      {diff.split("\n").map((l, i) => (
        <span key={i} data-change={l[0]}>
          {l + "\n"}
        </span>
      ))}
    </pre>
  );
}

type TimelineProps = {
  state: ViewState;
  client: TraceTransport;
  job?: Job;
  initial?: string;
  canBranch: boolean;
  busy: boolean;
  close: () => void;
  select: (id: string) => void;
  rewind: (hash: string) => void;
  cite: (file: string, line: number) => void;
};
export function TimelineDialog(p: TimelineProps) {
  const { state, client, job } = p;
  // Freeze the replay while reading it. No model calls and no event writes.
  const [items] = React.useState(() => timeline(state, job));
  const [index, pick] = React.useState(() =>
    p.initial
      ? Math.max(
          0,
          items.findIndex(
            (m) => m.key === p.initial || (m.kind === "checkpoint" && m.turn + "-checkpoint" === p.initial),
          ),
        )
      : Math.max(0, items.length - 1),
  );
  const [playing, play] = React.useState(false);
  const [from, start] = React.useState("");
  const [mode, view] = React.useState<"detail" | "compare" | "branch">("detail");
  const [include, change] = React.useState(false);
  const [result, set] = React.useState<BranchPreview | TimelineDiff>();
  const [problem, fail] = React.useState("");
  const [pending, wait] = React.useState(false);
  const active = React.useRef<HTMLButtonElement>(null);
  const event = items[index];
  const frame = React.useMemo(() => frameAt(items, index), [items, index]);
  const checkpointIndex = frame.after ?? frame.before;
  const recordedFiles = Array.from(frame.edits).reverse();
  const background = Array.from(frame.sources).reverse();
  const target = event?.checkpoint;
  const seq = React.useRef(0);
  const latest = React.useRef(true);
  React.useEffect(() => {
    latest.current = true;
    return () => {
      latest.current = false;
    };
  }, []);
  const choose = (i: number) => {
    if (!pending) {
      pick(i);
      play(false);
      view("detail");
      start("");
      change(false);
      set(undefined);
      fail("");
    }
  };
  React.useLayoutEffect(() => {
    const item = active.current;
    if (!item?.parentElement) return;
    // On rotation the rail becomes a short list above the diff. Keep the
    // checkpoint in sight without taking focus away from the review controls.
    const reveal = () => item.scrollIntoView({ block: "nearest", inline: "nearest" });
    const observer = new ResizeObserver(reveal);
    observer.observe(item.parentElement);
    reveal();
    return () => observer.disconnect();
  }, [event?.key]);
  React.useEffect(() => {
    if (!playing) return;
    if (index >= items.length - 1) {
      play(false);
      return;
    }
    const id = setTimeout(() => pick((i) => i + 1), 1800);
    return () => clearTimeout(id);
  }, [playing, index, items]);
  async function load(op: "diff" | "preview" | "branch", base = from, copy = include) {
    if (pending || !target) return;
    const number = ++seq.current;
    wait(true);
    play(false);
    fail("");
    const revision = result && "revision" in result ? result.revision : undefined;
    if (op !== "branch") set(undefined);
    view(op === "diff" ? "compare" : "branch");
    try {
      const data = await client.workspace!("timeline", {
        op,
        from: base || undefined,
        to: target,
        withEdits: copy,
        revision,
      });
      if (!latest.current || seq.current !== number) return;
      if (op === "branch") {
        p.close();
        p.select(data.id);
      } else set(data);
    } catch (e) {
      if (latest.current) {
        fail(e instanceof Error ? e.message : "Timeline unavailable.");
        set(undefined);
      }
    } finally {
      if (latest.current) wait(false);
    }
  }
  const display = (m: Moment, idx: number) => {
    const Symbol = icon[m.kind];
    return (
      <button
        key={m.key}
        ref={m === event ? active : undefined}
        aria-current={m === event ? "step" : undefined}
        data-status={m.status}
        disabled={pending}
        onClick={() => choose(idx)}
      >
        <Symbol />
        <span>
          <small>
            {m.turn ? "Turn " + m.turn : "Task"} · {m.kind}
          </small>
          {m.title}
        </span>
      </button>
    );
  };
  const prior = state.checkpoints.filter((c) => c.turn < (event?.turn ?? 0));
  return (
    <Modal title="Execution timeline" wide close={p.close}>
      {!event ? (
        <p className="trace-none">Recorded events will appear here after the first turn.</p>
      ) : (
        <>
          <div className="timeline-grid">
            <nav aria-label="Recorded events">{items.map(display)}</nav>
            <section aria-label="Event details" className="timeline-inspect" key={event.key + mode}>
              <small>
                {event.turn ? "Turn " + event.turn : "Task"} · {event.kind}{" "}
                {event.status === "error"
                  ? "· Failed"
                  : event.status === "ok"
                    ? "· Passed"
                    : event.status === "live"
                      ? "· Pending"
                      : ""}
                {event.replayed
                  ? " · Saved history"
                  : Number.isFinite(event.at)
                    ? " · " + new Date(event.at!).toLocaleTimeString()
                    : ""}
              </small>
              <h2>{event.title}</h2>
              {mode === "detail" && (
                <>
                  {event.revision && (
                    <code title={event.revision}>Revision {event.revision.slice(0, 12)}</code>
                  )}
                  {event.description && event.description !== event.title && (
                    <p className="event-summary">{event.description}</p>
                  )}
                  {event.diff && <Diff diff={event.diff} />}
                  {event.links?.map((l, i) => (
                    <button className="wb-path" key={i} onClick={() => p.cite(l.file, l.line)}>
                      <ArrowUpRight />
                      {l.file}:{l.line}
                      {l.why && <small>{l.why}</small>}
                    </button>
                  ))}
                  {!target && checkpointIndex !== undefined && (
                    <button className="wb-path" onClick={() => choose(checkpointIndex)}>
                      <GitCommitHorizontal />
                      {checkpointIndex > index ? "End of this turn" : "Previous checkpoint"} ·{" "}
                      {items[checkpointIndex].title}
                    </button>
                  )}
                  {target && (
                    <div className="timeline-controls">
                      {p.canBranch && (
                        <>
                          <button className="wb-path" disabled={p.busy} onClick={() => load("diff")}>
                            <GitCompare />
                            Compare changes
                          </button>
                          <button className="wb-path" disabled={p.busy} onClick={() => load("preview")}>
                            <GitBranch />
                            Branch from here
                          </button>
                        </>
                      )}
                      <button
                        className="wb-path"
                        disabled={p.busy || state.checkpoints.at(-1)?.hash === target}
                        onClick={() => {
                          p.close();
                          p.rewind(target);
                        }}
                      >
                        <RotateCcw />
                        Rewind here
                      </button>
                    </div>
                  )}
                  {(recordedFiles.length > 0 || background.length > 0) && (
                    <details className="event-frame">
                      <summary>
                        At this point · {recordedFiles.length} edited · {background.length} investigated
                      </summary>
                      <small>
                        Recorded agent activity through this event. Shell changes and unrelated edits may be
                        absent. Select a file to revisit the observation.
                      </small>
                      {[...recordedFiles, ...background].map(([name, idx], i) => (
                        <button
                          className="wb-path"
                          key={i}
                          aria-current={idx === index ? "step" : undefined}
                          onClick={() => choose(idx)}
                        >
                          {i < recordedFiles.length ? <FileDiff /> : <Microscope />}
                          {name}
                          <span>{items[idx].turn ? "Turn " + items[idx].turn : "Task"}</span>
                        </button>
                      ))}
                    </details>
                  )}
                </>
              )}
              {mode !== "detail" && (
                <>
                  <button className="wb-path" disabled={pending} onClick={() => choose(index)}>
                    <ArrowLeft />
                    Checkpoint
                  </button>
                  {mode === "compare" ? (
                    <label>
                      Compare with{" "}
                      <select
                        disabled={pending}
                        value={from}
                        onChange={(e) => {
                          start(e.target.value);
                          void load("diff", e.target.value);
                        }}
                      >
                        <option value="">Start of session</option>
                        {prior.map((c) => (
                          <option key={c.hash} value={c.hash}>
                            Turn {c.turn} · {c.short}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <>
                      <p>
                        Copy messages through turn {event.turn} into a separate worktree at{" "}
                        {result && "head" in result ? (
                          <code>{result.head.slice(0, 10)}</code>
                        ) : (
                          "the reviewed Git commit"
                        )}
                        . Shell changes and unrelated local edits stay here. Checkpoints belong to their
                        original branch.
                      </p>
                      <label>
                        <input
                          disabled={pending}
                          type="checkbox"
                          checked={include}
                          onChange={(e) => {
                            change(e.target.checked);
                            void load("preview", "", e.target.checked);
                          }}
                        />{" "}
                        Replay recorded agent edits
                      </label>
                    </>
                  )}
                  {pending && <p role="status">Preparing checkpoint…</p>}
                  {problem && <p role="alert">{problem}</p>}
                  {result && (
                    <>
                      <p>{quantity(result.files.length, "recorded file change")}</p>
                      {result.files.map((f) => (
                        <details open key={f.path}>
                          <summary>
                            {f.kind} · {f.path}
                          </summary>
                          <Diff diff={f.diff} />
                        </details>
                      ))}
                    </>
                  )}
                  {mode === "branch" && (
                    <button
                      className="wb-primary"
                      disabled={pending || !result || p.busy}
                      onClick={() => load("branch")}
                    >
                      <GitBranch />
                      Create branch
                    </button>
                  )}
                </>
              )}
            </section>
          </div>
          <footer className="timeline-player">
            <button
              className="wb-icon"
              aria-label="Previous event"
              disabled={index === 0 || pending}
              onClick={() => choose(index - 1)}
            >
              <ArrowLeft />
            </button>
            <button
              className="wb-path"
              disabled={pending || items.length < 2}
              onClick={() => {
                if (index === items.length - 1) choose(0);
                else view("detail");
                play(!playing);
              }}
            >
              {playing ? (
                <>
                  <Pause />
                  Pause
                </>
              ) : (
                <>
                  <Play />
                  Replay
                </>
              )}
            </button>
            <button
              className="wb-icon"
              aria-label="Next event"
              disabled={pending || index === items.length - 1}
              onClick={() => choose(index + 1)}
            >
              <ArrowRight />
            </button>
            <input
              type="range"
              aria-label="Event position"
              aria-valuetext={`${index + 1} of ${items.length} · ${event.title}`}
              disabled={pending}
              min={0}
              max={items.length - 1}
              value={index}
              onChange={(e) => choose(+e.target.value)}
            />
            <small>
              {index + 1} / {items.length}
            </small>
          </footer>
        </>
      )}
    </Modal>
  );
}
