import * as React from "react";
import { ArrowRight, GitBranch, Pause, Plus, Radio, RefreshCw } from "lucide-react";
import { quantity } from "../format";
import { Modal, busy, type Job } from "./workbench";
import type { TraceTransport } from "./transport";
import {
  advisoryEvent,
  matchesEvent,
  needsPullInput,
  kinds,
  recipes,
  type EngineeringKind,
} from "../engineering-kinds";
import type { EngineeringAction, EngineeringPanel, EventSpec, Rule } from "../engineering";
import "./engineering.css";

function ReviewedPatch({ input }: { input: string }) {
  const root = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    root.current?.focus();
  }, [input]);
  const data = JSON.parse(input) as {
    base: string;
    head: string;
    number: number;
    checks: { name: string; status: string }[];
    files: { path: string; previous?: string; status: string; patch: string }[];
  };
  return (
    <div tabIndex={0} className="eng-changes" ref={root} aria-label="Patch sent for review" role="region">
      <header>
        #{data.number} · {data.files.length} {data.files.length === 1 ? "file" : "files"}
      </header>
      <code>
        {data.base.slice(0, 8)} → {data.head.slice(0, 8)}
      </code>
      {data.checks.map((check, i) => (
        <small key={i}>
          {check.name} · {check.status}
        </small>
      ))}
      {data.files.map((file, i) => (
        <div key={i}>
          <strong>
            {file.previous && file.previous + " → "}
            {file.path} · {file.status}
          </strong>
          <pre>
            {file.patch.split("\n").map((line, n) => (
              <span key={n} data-prefix={line[0]}>
                {line}
                {"\n"}
              </span>
            ))}
          </pre>
        </div>
      ))}
      <details>
        <summary>Raw input</summary>
        <pre>{input}</pre>
      </details>
    </div>
  );
}
export function Engineering({
  jobs,
  client,
  close,
  select,
  refresh,
}: {
  jobs: Job[];
  client: TraceTransport;
  close: () => void;
  select: (id: string) => void;
  refresh: () => Promise<void>;
}) {
  const [panel, show] = React.useState<EngineeringPanel>();
  const [pending, wait] = React.useState(false);
  const [delayed, lag] = React.useState(false);
  const [error, fail] = React.useState("");
  const [page, view] = React.useState<"events" | "edit" | "preview" | "deliver">("events");
  const [kind, choose] = React.useState<EngineeringKind>("ci");
  const [source, connect] = React.useState("local");
  const [draft, set] = React.useState<EventSpec>();
  const [testing, selectRule] = React.useState<Rule>();
  const [automatic, auto] = React.useState(false);
  const selected = panel?.sources.find((s) => s.id === source && s.kinds.includes(kind));
  const { context, proposal } = panel ?? {};
  const alive = React.useRef(true);
  async function act(change?: EngineeringAction) {
    if (pending) return;
    wait(true);
    fail("");
    try {
      const result = (await client.workspace!("engineering", { change })) as EngineeringPanel;
      if (!alive.current) return;
      show(result);
      lag(false);
      view(result.proposal ? "preview" : "events");
      if (change) void refresh();
    } catch (e) {
      fail(e instanceof Error ? e.message : "Engineering unavailable.");
    } finally {
      wait(false);
    }
  }
  React.useEffect(() => {
    alive.current = true;
    void act();
    return () => {
      alive.current = false;
    };
  }, [client]);
  // Follow the existing queue updates. Read the local journal only when
  // a dispatched task is no longer running. Never poll external trackers or
  // replace an in-progress patch review just to reconcile a task status.
  React.useEffect(() => {
    if (!panel || page !== "events" || pending) return;
    if (
      !panel.records.some(
        (entry) =>
          entry.stage === "issued" &&
          entry.session &&
          !busy(jobs.find((job) => job.session === entry.session)),
      )
    )
      return;
    const controller = new AbortController();
    const { signal } = controller;
    async function reconcile(previous: EngineeringPanel) {
      try {
        const current: EngineeringPanel = await client.workspace!("engineering", {}, signal, false);
        if (signal.aborted) return;
        const results = new Map(current.records.map((row) => [row.id, row]));
        let changed = false;
        const records = previous.records.map((row) => {
          if (row.stage !== "issued") return row;
          const next = results.get(row.id);
          if (!next || next.session !== row.session || (next.stage !== "ready" && next.stage !== "blocked"))
            return row;
          changed = true;
          return next;
        });
        if (changed) show((old) => (old === previous ? { ...previous, records } : old));
        lag(false);
      } catch {
        // The next queue update will retry. Keep the last confirmed result.
        if (!signal.aborted) lag(true);
      }
    }
    void reconcile(panel);
    return () => controller.abort();
  }, [client, jobs, page, panel, pending]);
  function edit(s?: EventSpec) {
    set(s);
    choose(s?.kind ?? "ci");
    connect(s?.source ?? "local");
    auto(s?.policy === "automatic");
    view("edit");
    fail("");
  }
  function propose(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const spec: EventSpec = {
      source: selected?.id ?? "local",
      kind,
      policy: automatic ? "automatic" : "review",
      goal: String(form.get("goal") || "").trim(),
      match: String(form.get("match") || "").trim() || undefined,
      runs: Number(form.get("runs")),
      budget: Number(form.get("budget")),
      limit: Number(form.get("limit")),
      maxUSD: form.get("maxUSD") ? Number(form.get("maxUSD")) : undefined,
      durable: form.has("durable"),
    };
    void act({ op: "preview", spec });
  }
  const sourceName = (id: string) => panel?.sources.find((s) => s.id === id)?.label ?? "Disconnected source";
  const rules = panel?.rules ?? [];
  const runDetails = (spec: EventSpec) => (
    <div className="run-details">
      <strong>{recipes[spec.kind].name}</strong>
      <small>
        {sourceName(spec.source)} ·{" "}
        {spec.policy === "automatic" ? "Preapproved local events" : "Review every event"}
      </small>
      {spec.match && (
        <p>
          Title or reference contains <strong>“{spec.match}”</strong>
        </p>
      )}
      <p>{recipes[spec.kind].goal}</p>
      {advisoryEvent(spec) && (
        <p>
          Run the approved checks on the local commit. One tool-free model request receives check outcomes and
          indexed evidence. Save the report before closing Studio.
        </p>
      )}
      {spec.goal && <p>{spec.goal}</p>}
      <p>
        {quantity(spec.runs, "run")} · {quantity(spec.budget, "token")} ·{" "}
        {advisoryEvent(spec) ? "Read-only report" : quantity(spec.limit, "repair")} ·{" "}
        {spec.maxUSD
          ? "$" + spec.maxUSD + " per run"
          : context?.localOnly
            ? "Local inference"
            : "No dollar cap"}
      </p>
    </div>
  );
  return (
    <Modal title="Engineering rules" close={close}>
      <div className="wb-form engineering">
        {context && (
          <div className="eng-project">
            <GitBranch />
            <strong>{context.branch}</strong>
            <code>{context.head.slice(0, 8)}</code>
            <small>
              {context.model} · {context.mode}
            </small>
          </div>
        )}
        {panel?.reason && <p role="alert">{panel.reason}</p>}
        {panel?.syncError && <p role="alert">{panel.syncError}</p>}
        {page === "events" && (
          <>
            <div className="eng-row">
              <button className="wb-primary" disabled={!context || pending} onClick={() => edit()}>
                <Plus />
                New rule
              </button>
              <button className="wb-path" disabled={pending} onClick={() => act({ op: "poll" })}>
                <RefreshCw />
                Refresh events
              </button>
            </div>
            {!rules.length && !pending && (
              <p>
                Choose a repository event and review the task it can start. Each run gets its own worktree.
                Publishing and merging remain separate decisions.
              </p>
            )}
            {rules.map((r) => {
              const valid = !!context && context.binding === r.binding && context.head === r.base;
              return (
                <section key={r.id}>
                  <div className="eng-row">
                    <Radio />
                    <strong>{recipes[r.spec.kind].name}</strong>
                    <small>
                      {!r.active
                        ? "Paused"
                        : !valid
                          ? "Revision changed"
                          : panel?.records.some((item) => item.rule === r.id && item.stage === "issued")
                            ? "Running"
                            : r.used >= r.spec.runs
                              ? "Run limit reached"
                              : "Watching"}{" "}
                      · {r.used}/{r.spec.runs}
                    </small>
                  </div>
                  <small>
                    {sourceName(r.spec.source)} · {r.branch}@{r.base.slice(0, 8)}
                  </small>
                  <details>
                    <summary>Review scope</summary>
                    {runDetails(r.spec)}
                  </details>
                  <div className="eng-row">
                    {r.active && valid && r.spec.source === "local" && r.used < r.spec.runs && (
                      <button
                        className="btn"
                        disabled={pending}
                        onClick={() => {
                          selectRule(r);
                          view("deliver");
                        }}
                      >
                        Record event
                      </button>
                    )}
                    {r.active ? (
                      <button
                        className="wb-path"
                        disabled={pending}
                        onClick={() => act({ op: "pause", id: r.id, ticket: r.ticket })}
                      >
                        <Pause />
                        Pause rule
                      </button>
                    ) : (
                      <>
                        <button className="btn" onClick={() => edit(r.spec)}>
                          Review new rule
                        </button>
                        <button
                          className="wb-path"
                          disabled={pending}
                          onClick={() => {
                            if (
                              window.confirm(
                                "Remove this paused rule and its event records? Tasks stay available.",
                              )
                            )
                              void act({ op: "remove", id: r.id, ticket: r.ticket });
                          }}
                        >
                          Remove rule
                        </button>
                      </>
                    )}
                  </div>
                </section>
              );
            })}
            {!!panel?.records.length && <h3>Event journal</h3>}
            {delayed && <p role="status">Waiting for the latest task result. Retrying…</p>}
            {panel?.records.map((item) => {
              const r = rules.find((rule) => rule.id === item.rule);
              const patch = r && needsPullInput(r.spec);
              const reviewed = panel.review?.id === item.id ? panel.review : undefined;
              const allowed =
                r?.active &&
                context?.head === r.base &&
                r.used < r.spec.runs &&
                r.binding === context.binding;
              return (
                <section key={item.id}>
                  <strong>
                    {item.event.ref} · {item.event.title}
                  </strong>
                  <small>
                    {recipes[item.event.kind].name} · {new Date(item.at).toLocaleString()} · {item.stage}
                  </small>
                  <p data-stage={item.stage} aria-live="polite">
                    {item.detail}
                  </p>
                  {item.stage === "pending" && r && (
                    <>
                      <details>
                        <summary>Run details</summary>
                        {runDetails(r.spec)}
                        <p>
                          {patch
                            ? "Inspect the exact patch and check summaries before sending them to the model. External code is never executed."
                            : "Only reviewed event metadata is provided. Issue descriptions stay on the tracker."}
                        </p>
                      </details>
                      {reviewed && (
                        <section aria-label="Reviewed pull request input" className="eng-evidence">
                          <strong>Share this patch with {context?.model}</strong>
                          <p>
                            Review code and check names for private data. Approval expires after two minutes.
                            Only the local base is tested.
                          </p>
                          <ReviewedPatch input={reviewed.input} />
                        </section>
                      )}
                      <div className="eng-row">
                        {patch && (
                          <button
                            className="wb-path"
                            disabled={pending || !allowed}
                            onClick={() => act({ op: "inspect", id: item.id, ticket: item.ticket })}
                          >
                            {reviewed ? "Refresh patch" : "Inspect patch"}
                          </button>
                        )}
                        {(!patch || reviewed) && (
                          <button
                            className="wb-primary"
                            disabled={pending || !allowed}
                            onClick={() =>
                              act({
                                op: "approve",
                                id: item.id,
                                ticket: item.ticket,
                                review: reviewed?.ticket,
                              })
                            }
                          >
                            {patch ? "Share and review" : "Approve run"}
                          </button>
                        )}
                        <button
                          className="wb-path"
                          disabled={pending}
                          onClick={() => act({ op: "ignore", id: item.id, ticket: item.ticket })}
                        >
                          Dismiss
                        </button>
                      </div>
                    </>
                  )}
                  {item.session && (
                    <button className="wb-path" onClick={() => select(item.session!)}>
                      Inspect task <ArrowRight />
                    </button>
                  )}
                </section>
              );
            })}
          </>
        )}
        {page === "edit" && context && (
          <form onSubmit={propose}>
            <label>
              Event
              <select
                value={kind}
                onChange={(e) => {
                  choose(e.target.value as EngineeringKind);
                  connect("local");
                  auto(false);
                }}
              >
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {recipes[k].name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Source
              <select
                value={selected?.id ?? "local"}
                onChange={(e) => {
                  connect(e.target.value);
                  auto(false);
                }}
              >
                {panel?.sources
                  .filter((s) => s.kinds.includes(kind))
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Title or reference contains
              <input
                name="match"
                maxLength={96}
                defaultValue={draft?.match}
                placeholder="Optional, e.g. billing or WEB-"
                aria-describedby="filter-hint"
              />
              <small id="filter-hint">
                Matches literal text, ignoring case. Leave blank for all events of this kind.
              </small>
            </label>
            <p>{recipes[kind].goal}</p>
            <label>
              Project instructions
              <textarea
                name="goal"
                maxLength={1500}
                rows={3}
                defaultValue={draft?.goal}
                placeholder="Optional limits or files to check"
              />
            </label>
            <div className="eng-inputs">
              <label>
                Maximum runs
                <input type="number" name="runs" min={1} max={30} required defaultValue={draft?.runs ?? 1} />
              </label>
              <label>
                Tokens per run
                <input
                  type="number"
                  name="budget"
                  min={1000}
                  max={500000}
                  required
                  defaultValue={draft?.budget ?? 20000}
                />
              </label>
              <label>
                Repairs per run
                <input
                  type="number"
                  name="limit"
                  key={advisoryEvent({ kind, source }) ? "advisory" : "work"}
                  min={0}
                  max={4}
                  required
                  disabled={advisoryEvent({ kind, source })}
                  defaultValue={advisoryEvent({ kind, source }) ? 0 : (draft?.limit ?? 1)}
                />
              </label>
              <label>
                USD per run
                <input
                  type="number"
                  min={0.01}
                  max={10000}
                  step={0.01}
                  name="maxUSD"
                  placeholder={context.localOnly ? "Local only" : "Optional"}
                  disabled={context.localOnly}
                  required={automatic && !context.localOnly}
                  defaultValue={draft?.maxUSD}
                />
              </label>
            </div>
            {source === "local" && (
              <label className="desk-dependency">
                <input type="checkbox" checked={automatic} onChange={(e) => auto(e.target.checked)} />
                Preapprove matching local events
              </label>
            )}
            {context.resume && (
              <label className="desk-dependency">
                <input type="checkbox" name="durable" defaultChecked={draft?.durable} />
                Resume after restart on this revision
              </label>
            )}
            <button disabled={pending} className="wb-primary">
              Review rule <ArrowRight />
            </button>
          </form>
        )}
        {page === "preview" && proposal && context && (
          <>
            {runDetails(proposal.spec)}
            <small>Revision · {context.head}</small>
            <h3>Commands for each run</h3>
            {[context.prepare, ...context.checks, ...context.plugins].filter(Boolean).map((s, i) => (
              <code key={i}>{s}</code>
            ))}
            <p>
              Runs use new worktrees. Shell approvals stay enabled. Approved preparation and check commands
              can run without a prompt. Each task needs separate review before merging.
            </p>
            <p>
              {proposal.spec.source === "local"
                ? "Only the authenticated local API and this panel can submit an event."
                : "Trace checks this source every 90 seconds while active. Review each event before sharing its title and reference with the model."}
            </p>
            {proposal.spec.policy === "automatic" && (
              <p role="alert">
                Matching events will start work immediately using only the reviewed instructions.
              </p>
            )}
            <div className="eng-row">
              <button
                className="wb-primary"
                disabled={pending}
                onClick={() => act({ op: "confirm", ticket: proposal.ticket })}
              >
                Enable rule
              </button>
              <button className="wb-path" disabled={pending} onClick={() => edit(proposal.spec)}>
                Edit rule
              </button>
            </div>
          </>
        )}
        {page === "deliver" && testing && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              const ref = String(data.get("ref"));
              if (!matchesEvent(testing.spec.match, { ref, title: String(data.get("title")) })) {
                fail("Use a reference or description that matches the rule.");
                return;
              }
              void act({
                op: "deliver",
                event: {
                  kind: testing.spec.kind,
                  id: ref,
                  ref,
                  title: String(data.get("title")),
                  head: testing.base,
                },
              });
            }}
          >
            {runDetails(testing.spec)}
            <label>
              Event reference
              <input required name="ref" maxLength={90} placeholder="CI-124" />
            </label>
            <label>
              Short description
              <input name="title" required maxLength={200} placeholder="No logs or private data" />
            </label>
            <button className="wb-primary" disabled={pending}>
              {testing.spec.policy === "automatic" ? "Record and run" : "Record for review"}
            </button>
          </form>
        )}
        {page !== "events" && (
          <button className="wb-path" disabled={pending} onClick={() => view("events")}>
            Back to journal
          </button>
        )}
        {pending && <p role="status">Checking project…</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </Modal>
  );
}
