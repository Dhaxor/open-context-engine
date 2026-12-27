import * as React from "react";
import { Check, Clock3, GitBranch, Repeat2 } from "lucide-react";
import type { RoutinePanel, RoutineAction, Routine, RoutineSpec } from "../routines";
import { Modal, type Job } from "./workbench";
import type { TraceTransport } from "./transport";
import "./routines.css";

const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
const intervals = { 1: "1 hour", 6: "6 hours", 24: "24 hours", 168: "7 days" };
type Control = Extract<RoutineAction, { id: string }>;
const labels = {
  pause: "Pause",
  resume: "Resume",
  run: "Run next now",
  cancel: "Cancel future runs",
  remove: "Remove routine",
};
const explain = {
  pause: "The current task can finish. Further runs will wait for you.",
  resume: "An overdue run starts immediately. Future runs use the latest commit on the reviewed branch.",
  run: "This uses the next numbered run immediately and moves the following interval.",
  cancel: "Existing tasks stay in the queue. Stop a running task there.",
  remove: "Past tasks and worktrees stay available in the queue.",
};

function RunStrip({ count, used, current }: { count: number; used: number; current?: boolean }) {
  return (
    <div className="routine-strip" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <i key={i} data-slot={i < used ? "used" : i === used && current ? "next" : undefined} />
      ))}
    </div>
  );
}
function Limits({ spec: s }: { spec: RoutineSpec }) {
  return (
    <span>
      {s.budget.toLocaleString()} tokens · {s.limit} {s.limit === 1 ? "repair" : "repairs"}
      {s.maxUSD ? " · $" + s.maxUSD : " · no dollar limit"} per run
    </span>
  );
}
function RoutineRow({
  r,
  jobs,
  open,
  ask,
  disabled,
}: {
  r: Routine;
  jobs: Job[];
  open: (id: string) => void;
  ask: (c: Control) => void;
  disabled: boolean;
}) {
  const s = r.spec;
  const ended = r.state === "complete" || r.state === "cancelled";
  const ops: Control["op"][] = ended
    ? ["remove"]
    : r.state === "waiting"
      ? ["pause", "run", "cancel"]
      : r.state === "running" && !r.hold
        ? ["pause", "cancel"]
        : r.state === "paused" && r.used < s.runs
          ? ["resume", "cancel"]
          : ["cancel"];
  return (
    <article className="routine-row" data-state={r.state}>
      <div className="routine-line">
        <h2>{s.name}</h2>
        <strong>{r.state}</strong>
      </div>
      <div className="routine-line">
        <code>
          <GitBranch size={14} /> {r.branch}
        </code>
        <span>
          {r.used} of {s.runs} issued
        </span>
      </div>
      <RunStrip count={s.runs} used={r.used} current={r.state === "waiting"} />
      {r.state === "waiting" && <b>Next run · {when(r.next)}</b>}
      <p>{r.detail}</p>
      <details>
        <summary>Instructions and runs</summary>
        <p className="routine-goal">{s.goal}</p>
        <small>
          {r.model} · {intervals[s.hours]} after checks pass ·{" "}
          {s.durable ? "Restart recovery on" : "This launch only"}
        </small>
        <small>
          <Limits spec={s} />
        </small>
        {jobs
          .filter((t) => t.routine?.id === r.id)
          .sort((a, b) => b.routine!.number - a.routine!.number)
          .map((t) => (
            <button
              key={t.id}
              className="wb-path routine-job"
              disabled={!t.attached}
              onClick={() => open(t.session)}
            >
              <GitBranch size={16} /> Run {t.routine!.number} <code>{t.routine!.base.slice(0, 8)}</code> ·{" "}
              {t.stage} {!t.attached && " · Reattach in queue"}
            </button>
          ))}
      </details>
      <div className="routine-buttons">
        {ops.map((op) => (
          <button
            key={op}
            className="btn"
            disabled={disabled}
            onClick={() => ask({ op, id: r.id, ticket: r.ticket })}
          >
            {op === "pause" && r.state === "running" ? "Pause after run" : labels[op]}
          </button>
        ))}
      </div>
    </article>
  );
}

export function RoutineDialog({
  client,
  jobs,
  close,
  refresh,
  open,
}: {
  client: TraceTransport;
  jobs: Job[];
  close: () => void;
  refresh: () => Promise<void>;
  open: (id: string) => void;
}) {
  const [data, set] = React.useState<RoutinePanel>();
  const [step, go] = React.useState<"list" | "form" | "review">("list");
  const [pending, ask] = React.useState<Control>();
  const [draft, edit] = React.useState({
    name: "",
    goal: "",
    hours: "24",
    runs: "3",
    first: "",
    budget: "25000",
    limit: "1",
    maxUSD: "",
    durable: false,
  });
  const [error, fail] = React.useState("");
  const [busy, wait] = React.useState(false);
  const [trusted, trust] = React.useState(false);
  const active = React.useRef<AbortController | undefined>(undefined);
  const body = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    body.current?.scrollTo(0, 0);
    trust(false);
  }, [step, pending]);
  const request = React.useCallback(
    async (change?: RoutineAction, first = false) => {
      active.current?.abort();
      const ctrl = (active.current = new AbortController());
      if (change) wait(true);
      try {
        const result: RoutinePanel = await client.workspace!("routines", { change }, ctrl.signal);
        if (ctrl.signal.aborted) return;
        set(result);
        fail("");
        if (change) {
          ask(undefined);
          go(result.proposal ? "review" : "list");
          void refresh();
        } else if (first && result.context && !result.rows.length) go("form");
      } catch (e) {
        if (!ctrl.signal.aborted) {
          fail(e instanceof Error ? e.message : "Cannot load routines.");
          ask(undefined);
          if (change?.op === "confirm") go("form");
        }
      } finally {
        if (active.current === ctrl) active.current = undefined;
        if (!ctrl.signal.aborted) wait(false);
      }
    },
    [client, refresh],
  );
  React.useEffect(() => {
    void request(undefined, true);
    return () => active.current?.abort();
  }, [request]);
  React.useEffect(() => {
    if (step !== "list" || pending || busy) return;
    const timer = setInterval(() => {
      if (!active.current) void request();
    }, 1800);
    return () => clearInterval(timer);
  }, [step, pending, busy, request]);
  const move = (s: typeof step) => {
    active.current?.abort();
    ask(undefined);
    fail("");
    go(s);
  };
  const ctx = data?.context;
  const proposal = data?.proposal;
  const row = data?.rows.find((r) => r.id === pending?.id);
  const field = (name: Exclude<keyof typeof draft, "durable">) => ({
    value: draft[name],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
      edit({ ...draft, [name]: e.target.value }),
  });
  const preview = (e: React.FormEvent) => {
    e.preventDefault();
    void request({
      op: "preview",
      spec: {
        ...draft,
        hours: Number(draft.hours) as RoutineSpec["hours"],
        runs: Number(draft.runs),
        budget: Number(draft.budget),
        limit: Number(draft.limit),
        maxUSD: draft.maxUSD ? Number(draft.maxUSD) : undefined,
        first: draft.first ? new Date(draft.first).getTime() : undefined,
      },
    });
  };
  return (
    <Modal
      title={
        pending
          ? labels[pending.op]
          : step === "form"
            ? "New routine"
            : step === "review"
              ? "Review schedule"
              : "Routines"
      }
      close={close}
    >
      <div className="routine-body" ref={body}>
        {!data && !error && <p role="status">Loading schedules…</p>}
        {data?.unavailable && <p role="alert">{data.unavailable}</p>}
        {pending && row ? (
          <>
            <h2>{row.spec.name}</h2>
            <code>
              {row.branch} · {row.model}
            </code>
            <p className="routine-goal">{row.spec.goal}</p>
            <Limits spec={row.spec} />
            <p>{explain[pending.op]}</p>
          </>
        ) : step === "list" ? (
          <>
            {data?.rows.length === 0 && (
              <p>No routines yet. Schedule a series of tasks in fresh worktrees.</p>
            )}
            {data?.rows.map((r) => (
              <RoutineRow
                key={r.id}
                r={r}
                jobs={jobs}
                open={open}
                ask={(c) => {
                  active.current?.abort();
                  ask(c);
                }}
                disabled={busy}
              />
            ))}
          </>
        ) : step === "form" ? (
          <form className="wb-form" id="routine-form" onSubmit={preview}>
            <p>
              Start from the latest commit on <code>{ctx?.branch}</code>. Each run gets its own worktree and
              waits for review before merging.
            </p>
            <label>
              Name
              <input required maxLength={56} placeholder="Weekly dependency review" {...field("name")} />
            </label>
            <label>
              Instructions
              <textarea
                required
                maxLength={12000}
                placeholder="Describe the change and how to verify it…"
                rows={3}
                {...field("goal")}
              />
            </label>
            <div className="wb-fields">
              <label>
                Wait after success
                <select {...field("hours")}>
                  {Object.entries(intervals).map(([key, title]) => (
                    <option key={key} value={key}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Total runs
                <input type="number" min={2} max={30} required {...field("runs")} />
              </label>
            </div>
            <label>
              First start · leave blank to run now
              <input type="datetime-local" {...field("first")} />
            </label>
            <div className="wb-fields">
              <label>
                Tokens per run
                <input type="number" required min={1000} max={500000} {...field("budget")} />
              </label>
              <label>
                Repair attempts
                <input type="number" required min={0} max={5} {...field("limit")} />
                <small>One repair can retry a turn that only inspected files or used no tools.</small>
              </label>
              {ctx?.priced && (
                <label>
                  USD per run
                  <input
                    type="number"
                    min={0.000001}
                    step="any"
                    max={100000}
                    placeholder="Optional"
                    {...field("maxUSD")}
                  />
                </label>
              )}
            </div>
            {ctx?.resume ? (
              <label className="routine-trust">
                <input
                  type="checkbox"
                  checked={draft.durable}
                  onChange={(e) => edit({ ...draft, durable: e.target.checked })}
                />
                Resume waiting runs after a matching restart
              </label>
            ) : (
              <small>
                Launch with <code>--resume-scheduled</code> to allow recovery after restarts.
              </small>
            )}
          </form>
        ) : (
          ctx && proposal && <Review spec={proposal.spec} ctx={ctx} trusted={trusted} trust={trust} />
        )}
      </div>
      {error && (
        <div role="alert" className="routine-error">
          {error}
        </div>
      )}
      <footer className="routine-footer">
        {pending ? (
          <>
            <button className="btn" disabled={busy} onClick={() => move("list")}>
              Back
            </button>
            <button className="wb-primary" disabled={busy} onClick={() => request(pending)}>
              {labels[pending.op]}
            </button>
          </>
        ) : step === "list" ? (
          <>
            <button className="btn" onClick={close}>
              Done
            </button>
            {ctx && (
              <button className="wb-primary" disabled={busy} onClick={() => move("form")}>
                <Repeat2 size={16} />
                New routine
              </button>
            )}
          </>
        ) : (
          <>
            <button className="btn" disabled={busy} onClick={() => move(step === "review" ? "form" : "list")}>
              Back
            </button>
            {step === "form" ? (
              <button disabled={busy} className="wb-primary" type="submit" form="routine-form">
                Review schedule
              </button>
            ) : (
              proposal && (
                <button
                  className="wb-primary"
                  disabled={busy || !trusted}
                  onClick={() => request({ op: "confirm", ticket: proposal.ticket })}
                >
                  Schedule routine
                </button>
              )
            )}
          </>
        )}
      </footer>
    </Modal>
  );
}
function Review({
  spec: s,
  ctx,
  trusted,
  trust,
}: {
  spec: RoutineSpec;
  ctx: NonNullable<RoutinePanel["context"]>;
  trusted: boolean;
  trust: (v: boolean) => void;
}) {
  return (
    <>
      <div className="routine-line">
        <h2>{s.name}</h2>
        <code>
          <GitBranch size={15} /> {ctx.branch}
        </code>
      </div>
      <div className="routine-timing">
        <div className="routine-line">
          <b>
            <Clock3 size={16} /> {s.first ? when(s.first) : "Start now"}
          </b>
          <span>{s.runs} runs</span>
        </div>
        <RunStrip count={s.runs} used={0} current />
        <div className="routine-line">
          <span>
            <Check size={16} /> Checks pass
          </span>
          <span>
            <Repeat2 size={16} /> Wait {intervals[s.hours]}
          </span>
          <span>
            <GitBranch size={16} /> Fresh worktree
          </span>
        </div>
      </div>
      <p className="routine-goal">{s.goal}</p>
      <div className="routine-terms">
        <small>Agent and limits</small>
        <b>
          Trace · {ctx.model} · {ctx.mode}
        </b>
        <Limits spec={s} />
        <p>
          {(s.budget * s.runs).toLocaleString()} tokens across {s.runs} runs
          {ctx.dailyUSD ? " · $" + ctx.dailyUSD + " daily project limit" : ""}. Calls can exceed limits before
          usage is reported.
        </p>
        <small>Local execution</small>
        {ctx.prepare && <code>Prepare · {ctx.prepare}</code>}
        {ctx.checks.map((c, i) => (
          <code key={i}>{c}</code>
        ))}
        {ctx.plugins.map((p, i) => (
          <code key={i}>Plugin · {p}</code>
        ))}
      </div>
      <p>
        {s.durable ? "Waiting runs can resume after a matching restart." : "Keep Trace running."} Missed
        intervals don’t stack. Failed or interrupted attempts use a run and pause the routine. Review and
        merge each change yourself.
      </p>
      <label className="routine-trust">
        <input type="checkbox" checked={trusted} onChange={(e) => trust(e.target.checked)} />I trust these
        commands and future commits on {ctx.branch} for unattended runs.
      </label>
    </>
  );
}
