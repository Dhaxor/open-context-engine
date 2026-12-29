import * as React from "react";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleAlert,
  CirclePause,
  CircleX,
  ClipboardCheck,
  GitBranch,
  Inbox,
  Loader,
  ShieldQuestion,
  X,
} from "lucide-react";
import { agentStats, runLabel, inboxGroups, type InboxItem, type InboxKind } from "../inbox";
import { Benchmarks } from "./benchmarks";
import type { TaskReport } from "../reports";
import { basename, modelUSD } from "../format";
import { Icon } from "./workbench";
import type { TraceTransport } from "./transport";

import { SpendRows, ToolPrices, ToolTotals } from "./spending";

function DailyBudget({ data }: { data: import("../spend").SpendStatus }) {
  const held = data.held ?? 0;
  const left = Math.max(0, data.limit - data.spent - held);
  const spentPct = Math.min(100, (data.spent / data.limit) * 100);
  const heldPct = Math.min(100 - spentPct, (held / data.limit) * 100);
  return (
    <section className="daily-budget" aria-label="Project task spending">
      <h2>
        Daily task spend <small>{data.day} UTC</small>
      </h2>
      <div className="daily-figures">
        <span>
          <strong>{modelUSD(data.spent)}</strong> of ${data.limit}
        </span>
        <span>{data.unknown ? "Balance unknown" : modelUSD(left) + " available"}</span>
      </div>
      <div className="daily-track" aria-hidden="true">
        <i style={{ width: spentPct + "%" }} />
        <i style={{ width: heldPct + "%" }} />
      </div>
      {data.perCall || held ? (
        <>
          <small>
            {modelUSD(held)} reserved
            {data.perCall
              ? " · $" + data.perCall + " per request" + (data.overrides?.length ? " by default" : "")
              : ""}
          </small>
          <SpendRows label="Outstanding reservations" rows={data.reservations} />
          {!!data.overrides?.length && (
            <details>
              <summary>
                <ChevronRight />
                Reservation overrides · {data.overrides.length}
              </summary>
              <small>Amount held before each new request</small>
              <SpendRows label="Reserved per request" rows={data.overrides} />
            </details>
          )}
          <small>
            Unanswered requests keep their reservation until 00:00 UTC. Actual charges can be higher.
          </small>
        </>
      ) : null}
      <ToolTotals rows={data.toolCharges} day/>
      {data.unknown ? (
        <p role="alert">Missing usage. Tasks are stopped until 00:00 UTC.</p>
      ) : data.spent >= data.limit ? (
        <p role="status">Daily threshold reached. Resets at 00:00 UTC.</p>
      ) : (
        left === 0 && <p role="status">Waiting for outstanding requests to settle.</p>
      )}
    </section>
  );
}

export const attention = (row: InboxItem) =>
  row.kind === "approval" || row.kind === "blocked" || row.kind === "review";
const glyph = {
  approval: ShieldQuestion,
  blocked: CircleAlert,
  paused: CirclePause,
  working: Loader,
  review: ClipboardCheck,
  cancelled: CircleX,
};
const order = Object.keys(inboxGroups) as InboxKind[];
const shortTime = (time: number) =>
  time < 1000
    ? Math.round(time) + " ms"
    : time < 60000
      ? (time / 1000).toFixed(1) + " s"
      : Math.floor(time / 60000) + "m " + Math.floor((time % 60000) / 1000) + "s";

export function Activity({
  alerts,
  rows,
  projects,
  open,
  offline,
  close,
}: {
  alerts?: React.ReactNode;
  rows: InboxItem[];
  projects: string[];
  open: (row: InboxItem) => void;
  offline: boolean;
  close: () => void;
}) {
  const [filter, set] = React.useState<"All" | "Action needed" | "Running">("All");
  const [query, search] = React.useState("");
  const matches = rows.filter(
    (row) =>
      (filter === "All" || (filter === "Running" ? row.kind === "working" : attention(row))) &&
      [row.title, row.branch, projects[row.project], row.detail, row.agent]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  return (
    <section className="focus-view" aria-label="Project inbox">
      <header>
        <div>
          <small>
            {projects.length} open project{projects.length === 1 ? "" : "s"}
          </small>
          <h1>Inbox</h1>
        </div>
        {alerts}
        <Icon label="Close inbox" onClick={close}>
          <X />
        </Icon>
      </header>
      <div className="inbox-tools">
        {(["All", "Action needed", "Running"] as const).map((name) => (
          <button key={name} aria-pressed={filter === name} onClick={() => set(name)}>
            {name}
          </button>
        ))}
        <input
          aria-label="Filter inbox"
          type="search"
          value={query}
          onChange={(e) => search(e.target.value)}
          placeholder="Project, task or branch"
        />
      </div>
      {offline && <p role="alert">Updates paused. Reconnecting to Studio…</p>}
      {!matches.length && (
        <div className="inbox-empty">
          <Inbox />
          <h2>{rows.length ? "No matching activity" : "You're caught up"}</h2>
          <p>
            {rows.length
              ? "Change the filter to see more work."
              : "Approvals, running sessions and tasks from every open project appear here."}
          </p>
        </div>
      )}
      {order.map((kind) => {
        const group = matches.filter((r) => r.kind === kind);
        const Glyph = glyph[kind];
        return (
          !!group.length && (
            <div className="inbox-group" key={kind} data-kind={kind}>
              <h2>
                <Glyph />
                {inboxGroups[kind]} <small>{group.length}</small>
              </h2>
              {group.map((row) => {
                const root = projects[row.project];
                const label = basename(root);
                const prefix =
                  projects.filter((p) => basename(p) === label).length > 1 ? row.project + 1 + " · " : "";
                return (
                  <button
                    className="inbox-row"
                    key={row.project + ":" + (row.task ?? row.session)}
                    disabled={offline}
                    onClick={() => open(row)}
                  >
                    <span>
                      <small title={root}>
                        {prefix}
                        {label} {row.branch && <> / {row.branch}</>}
                      </small>
                      <strong>{row.title}</strong>
                      <span>{!row.attached && row.task ? "Reattach from saved tasks" : row.detail}</span>
                    </span>
                    <span className="inbox-trace">
                      {row.revision && (
                        <code>
                          <GitBranch /> {row.revision.split(":")[1]?.slice(0, 8) ?? row.revision.slice(0, 8)}
                        </code>
                      )}
                      {row.failed + row.passed > 0 && (
                        <small>
                          {row.passed} passed{row.failed ? " · " + row.failed + " failed" : ""}
                        </small>
                      )}
                    </span>
                    <ArrowUpRight />
                  </button>
                );
              })}
            </div>
          )
        );
      })}
    </section>
  );
}

export function Reports({
  client,
  close,
  project,
  version,
}: {
  client: TraceTransport;
  close: () => void;
  project: string;
  version: string;
}) {
  const [data, set] = React.useState<{
    reports: TaskReport[];
    warning?: string;
    spending?: import("../spend").SpendStatus;
    unpricedTools?: string[];
    toolRates?: import("../spend").ModelReserve[];
  }>();
  const [error, fail] = React.useState("");
  const [refresh, reload] = React.useReducer((n) => n + 1, 0);
  const [agent, filter] = React.useState("");
  const [selectedProfile, selectProfile] = React.useState("");
  React.useEffect(() => {
    let live = true;
    fail("");
    client.workspace!("reports")
      .then((d) => {
        if (live) set(d);
      })
      .catch(() => {
        if (live) fail("Could not load task reports.");
      });
    return () => {
      live = false;
    };
  }, [client, project, version, refresh]);
  const history = data?.reports ?? [];
  const profiles = new Map(history.flatMap(r=>r.profile?[[r.profile.version,r.profile] as const]:[]));
  const selected = profiles.get(selectedProfile);
  const rows = selected ? history.filter(r=>r.profile?.version===selected.version) : history;
  const stats = agentStats(rows);
  return (
    <section className="focus-view" aria-label="Task reports">
      <header>
        <div>
          <small>{basename(project)} / Autopilot</small>
          <h1>Task reports</h1>
        </div>
        <Icon label="Close reports" onClick={close}>
          <X />
        </Icon>
      </header>
      <Benchmarks/>
      {data?.spending && <DailyBudget data={data.spending}/>}
      <ToolPrices rates={data?.toolRates} missing={data?.unpricedTools}/>
      {(data?.warning || error) && (
        <p role="alert">
          {error || data?.warning}{" "}
          <button className="btn" onClick={reload}>
            Retry
          </button>
        </p>
      )}
      {!data && !error && <p role="status">Loading recent runs…</p>}
      {!!profiles.size && <div className="report-profile">
        <label>Profile version
          <select aria-label="Profile version" value={selected?.version??""} onChange={e=>{selectProfile(e.target.value);filter("");}}>
            <option value="">All runs</option>
            {[...profiles.values()].map(p=><option key={p.version} value={p.version}>{p.name} · {p.version.slice(0,8)}</option>)}
          </select>
        </label>
        {selected&&<div><strong>{rows.length} {rows.length===1?"task":"tasks"} · {rows.filter(r=>r.rolledBackAt).length} rolled back</strong>
          <small>{selected.skills.length?"Skills · "+selected.skills.join(" · "):"No skills"}</small></div>}
      </div>}
      {data && !rows.length && (
        <div className="inbox-empty">
          <ClipboardCheck />
          <h2>No completed runs yet</h2>
          <p>Run a task to compare agent performance and inspect the revision behind each check.</p>
        </div>
      )}
      {!!stats.length && (
        <>
          <h2>Agent performance</h2>
          <p>
            Readiness at completion includes later rollbacks. Recommendations exclude rolled-back, planned and profile-assisted runs. Times and repairs are averages. Spend covers
            model responses and tool calls at configured rates.
          </p>
          <div className="agent-stats">
            {stats.map((s) => (
              <button
                key={s.agent}
                aria-pressed={s.agent === agent}
                onClick={() => filter(s.agent === agent ? "" : s.agent)}
              >
                <strong>{s.agent}</strong>
                <span>
                  {s.ready}/{s.runs} ready
                  <meter min={0} max={s.runs} value={s.ready} aria-label={s.agent + " ready for review"} />
                </span>
                <span>
                  {shortTime(s.time / s.runs)}
                  <small>{(s.repairs / s.runs).toFixed(1)} repairs</small>
                </span>
                <span>
                  {s.estimated ? "~" : ""}
                  {s.tokens.toLocaleString()} tokens
                  <small>
                    {s.priced
                      ? modelUSD(s.cost) + " · " + s.priced + "/" + s.runs + " priced"
                      : "Cost unknown"}
                  </small>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
      {!!rows.length && (
        <>
          <h2>Verification history</h2>
          <p>
            Latest run per task, up to 200 tasks. Reports describe past snapshots. Open Review for current
            checks.
          </p>
          {agent && (
            <button className="btn" onClick={() => filter("")}>
              Clear agent filter
            </button>
          )}
          {rows
            .filter((r) => !agent || agent === runLabel(r))
            .map((r) => (
              <details className="run-report" key={r.id}>
                <summary>
                  <ChevronRight />
                  <strong>{runLabel(r)}</strong>
                  <span>{r.rolledBackAt ? "Rolled back" : r.result === "ready" ? "Ready for review" : r.result}</span>
                  <small>{new Date(r.finished).toLocaleString()}</small>
                </summary>
                <p>
                  Task {r.id.slice(0, 8)} · {shortTime(r.elapsedMs)} · {r.repairs}{" "}
                  {r.repairs === 1 ? "repair" : "repairs"} · {r.estimated ? "~" : ""}
                  {r.tokens.toLocaleString()} tokens{" "}
                  {r.cost === undefined ? "· cost unknown" : "· " + modelUSD(r.cost)}
                </p>
                {r.profile&&<p>Profile · {r.profile.name} · <code>{r.profile.version.slice(0,8)}</code></p>}
                {r.textOnly && (
                  <div className="turn-recovery">
                    <span>{r.inspectionOnly ? "Only inspected files" : "No tools called"}</span>
                    <ArrowUpRight aria-hidden="true"/>
                    <strong>{r.textOnly === "changed" ? "Retry produced changes"
                      : r.textOnly === "unchanged" ? "No edit confirmed after retry"
                      : r.textOnly === "retried" ? "Retry started" : "Stopped for review"}</strong>
                  </div>
                )}
                <SpendRows label="Spend by model" rows={r.models}/>
                <ToolTotals rows={r.toolCharges}/>
                {Object.entries(r.charges ?? {}).map(
                  ([role, bill]) =>
                    bill && (
                      <p key={role}>
                        {role} · {bill.calls} {bill.calls === 1 ? "call" : "calls"} ·{" "}
                        {bill.unknown === bill.calls
                          ? "Cost unknown"
                          : modelUSD(bill.usd) +
                            (bill.unknown ? " + " + bill.unknown + " unpriced" : "")}
                      </p>
                    ),
                )}
                {r.rolledBackAt && <p>Original Git tree restored and verified · {new Date(r.rolledBackAt).toLocaleString()}</p>}
                {r.reviewedBy && <p>Advisory review by {r.reviewedBy}</p>}
                {!r.attempts.length && <p>No completed verification.</p>}
                {r.attempts.map((a, i) => (
                  <div className="report-attempt" key={i}>
                    <strong>
                      {a.passed ? "Checks passed" : "Checks failed"} · {a.files} changed{" "}
                      {a.files === 1 ? "file" : "files"}
                    </strong>
                    <code title={a.revision}>
                      {a.revision
                        .split(":")
                        .map(
                          (hash, i) => (["Head", "Tree", "Target"][i] ?? "Revision") + " " + hash.slice(0, 9),
                        )
                        .join(" · ")}
                    </code>
                    {a.checks.map((c, j) => (
                      <div key={j} data-pass={c.passed}>
                        {c.passed ? <Check aria-label="Passed" /> : <X aria-label="Failed" />}
                        {j === 0 && c.name === "Git" ? "Git diff --check" : "Check " + j + " · " + c.name}
                        <small>{shortTime(c.duration)}</small>
                      </div>
                    ))}
                    <details>
                      <summary>Full revision</summary>
                      <code>{a.revision}</code>
                    </details>
                  </div>
                ))}
              </details>
            ))}
        </>
      )}
    </section>
  );
}
