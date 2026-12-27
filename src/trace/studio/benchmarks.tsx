import * as React from "react";
import "./benchmarks.css";
import { compareBenchmarks, readBenchmark, type Benchmark } from "../benchmark";

import { readPermissionCheck, type ToolOutcome } from "../permission-check";

function PickReport<T>({
  label,
  change,
  read,
}: {
  label: string;
  change: (value?: T) => void;
  read: (text: string) => T;
}) {
  const [error, fail] = React.useState("");
  const ticket = React.useRef(0);
  const choose = async (file?: File) => {
    const id = ++ticket.current;
    change();
    fail("");
    if (!file) return;
    try {
      if (file.size > 2 * 1024 * 1024) throw Error("Choose a report under 2 MB.");
      const contents = await file.text();
      if (ticket.current === id) change(read(contents));
    } catch (e) {
      if (ticket.current === id) fail(e instanceof Error ? e.message : "Cannot read this report.");
    }
  };
  return (
    <label className="bench-file">
      {label}
      <input type="file" accept="application/json,.json" onChange={(e) => void choose(e.target.files?.[0])} />
      {error && <small role="alert">{error}</small>}
    </label>
  );
}

function PickRun({ label, change }: { label: string; change: (value?: Benchmark) => void }) {
  return <PickReport label={label} change={change} read={readBenchmark} />;
}

const outcomes: Record<ToolOutcome, string> = {
  ran: "Ran",
  waiting: "Waiting",
  "not-offered": "Absent",
  "not-tested": "Untested",
};
function ToolCheck() {
  const [report, set] = React.useState<ReturnType<typeof readPermissionCheck>>();
  return (
    <details className="bench-policy">
      <summary>Inspect tool access{report && <small>5 configurations</small>}</summary>
      <p>
        Load the local <code>check-harness-permissions.cjs</code> report to see which actions ran unattended.
        This separate check uses scripted replies and temporary projects.
      </p>
      <PickReport label="Tool access report" change={set} read={readPermissionCheck} />
      {report && (
        <>
          <table>
            <caption>
              OpenCode {report.opencode} · T3 Code {report.t3} with OpenCode · self-reported
            </caption>
            <thead>
              <tr>
                <th scope="col">Mode</th>
                <th scope="col">Edit</th>
                <th scope="col">Shell</th>
                <th scope="col">Web</th>
              </tr>
            </thead>
            <tbody>
              {report.rows.map((row) => (
                <tr key={row.label + row.mode}>
                  <th scope="row">
                    {row.label}
                    <small>{row.mode}</small>
                  </th>
                  {[row.edit, row.shell, row.web].map((v, i) => (
                    <td key={i} data-outcome={v}>
                      {outcomes[v]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p role="status">
            All six trials read the file. Shell and web approvals were tested in separate threads.{" "}
            <b>Absent</b> means the tool was missing from the model request. <b>Waiting</b> means the thread
            stopped for approval. Web used a local server.
          </p>
        </>
      )}
    </details>
  );
}
// Reports stay in the modal. Never promote a local report into routing history.
export function ModelGrades({ name, digest }: { name: string; digest: string }) {
  const [report, set] = React.useState<Benchmark>();
  const match = report && report.model === name && report.modelDigest === digest;
  const passed = report?.results.filter((task) => task.ok).length ?? 0;
  const counts = [
    ["timeout", "timed out"],
    ["verification", "failed verification"],
    ["agent", "stopped by errors"],
    [undefined, "unsuccessful"],
  ].flatMap(([reason, label]) => {
    const n = report?.results.filter((task) => !task.ok && task.failure === reason).length;
    return n ? [n + " " + label] : [];
  });
  return (
    <details className="model-grades">
      <summary>
        Coding task results
        {match && (
          <span>
            {" "}
            · {passed}/{report.results.length} passed
          </span>
        )}
      </summary>
      <small>
        Load trace.json or opencode.json from a paired run to check actual edits. Results stay in this view.
      </small>
      <PickRun label="Task report" change={set} />
      {report &&
        (match ? (
          <div role="status">
            <strong>
              {passed} of {report.results.length} passed
            </strong>
            <small>{[report.harness, ...counts].join(" · ")}</small>
            <small>
              Self-reported · model {digest.slice(0, 8)} · suite {report.suite.slice(0, 8)}
            </small>
          </div>
        ) : (
          <small role="alert">
            {report.modelDigest
              ? "Choose a report for this exact model tag and digest."
              : "Model digest missing. Use a report from the paired runner."}
          </small>
        ))}
    </details>
  );
}

function Delta({ value }: { value: number | null }) {
  if (value === null) return <>Unknown</>;
  if (!value) return <>No change</>;
  const percent = Math.abs(value) * 100;
  return (
    <>
      {percent < 0.1 ? "<0.1" : Number(percent.toFixed(1))}% {value < 0 ? "less" : "more"}
    </>
  );
}
type Pair = ReturnType<typeof compareBenchmarks>;
function Matched({ data }: { data: Pair }) {
  const [filter, select] = React.useState("all");
  const [order, sort] = React.useState("original");
  const choices = [
    ["all", "All tasks", data.tasks.length],
    ["diff", "Different results", data.different],
    ["passed", "Both passed", data.shared],
    ["failed", "Both failed", data.tasks.length - data.shared - data.different],
  ] as const;
  const timeGap = (row: Pair["tasks"][number]) =>
    Math.abs(row.results[0].durationMs - row.results[1].durationMs);
  const rows = data.tasks.filter(
    ({ outcomes: [left, right] }) =>
      filter === "all" ||
      (filter === "diff" ? left !== right : filter === "passed" ? left && right : !left && !right),
  );
  if (order === "time") rows.sort((a, b) => timeGap(b) - timeGap(a));
  if (order === "id") rows.sort((a, b) => a.id.localeCompare(b.id));
  return (
    <section className="bench-pairs">
      <h2>Task comparison</h2>
      <section className="bench-shared">
        <div>
          <b>
            {data.shared} of {data.tasks.length}
          </b>
          <span>passed both runs</span>
        </div>
        {data.shared > 0 ? (
          <>
            <div>
              <b>
                <Delta value={data.timeChange} />
              </b>
              <span>elapsed time</span>
            </div>
            <div>
              <b>
                <Delta value={data.tokenChange} />
              </b>
              <span>token usage</span>
            </div>
          </>
        ) : (
          <span>Efficiency needs at least one task that passed in both runs.</span>
        )}
      </section>
      {data.shared > 0 && (
        <p>Changes compare A with B on shared passes only. Totals above include every attempt.</p>
      )}
      <div className="bench-controls">
        <label>
          Show
          <select value={filter} onChange={(e) => select(e.target.value)}>
            {choices.map(([id, title, n]) => (
              <option key={id} value={id}>
                {title} ({n})
              </option>
            ))}
          </select>
        </label>
        <label>
          Sort by
          <select value={order} onChange={(e) => sort(e.target.value)}>
            <option value="original">Suite order</option>
            <option value="time">Largest time gap</option>
            <option value="id">Task name</option>
          </select>
        </label>
      </div>
      {rows.length === 0 ? (
        <p role="status">No tasks match this filter.</p>
      ) : (
        <table aria-label="Matched tasks">
          <thead>
            <tr>
              <th scope="col">Task</th>
              {data.runs.map((run, i) => (
                <th key={i} scope="col">
                  {i ? "B" : "A"} · {run.harness}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <th scope="row" className="mono">
                  {row.id}
                </th>
                {row.results.map((r, i) => (
                  <td key={i}>
                    <b data-success={r.ok}>
                      {r.ok
                        ? "Passed"
                        : r.failure === "timeout"
                          ? "Timed out"
                          : r.failure === "agent"
                            ? "Agent error"
                            : r.failure === "verification"
                              ? "Check failed"
                              : "Failed"}
                    </b>
                    <small>{(r.durationMs / 1000).toFixed(2)} s</small>
                    <small>
                      {r.reportedTokens && !r.estimatedTokens ? r.reportedTokens.toLocaleString() : "Unknown"}{" "}
                      tokens
                    </small>
                    {r.toolCalls !== undefined && (
                      <small>
                        {r.toolCalls} tool {r.toolCalls === 1 ? "call" : "calls"}
                      </small>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Results({ first, second }: { first: Benchmark; second: Benchmark }) {
  let comparison;
  try {
    comparison = compareBenchmarks(first, second);
  } catch (e) {
    return <p role="alert">{e instanceof Error ? e.message : "Incompatible reports."}</p>;
  }
  const { tasks, runs, model } = comparison;
  return (
    <>
      <table>
        <caption>
          {model}
          {first.modelDigest ? " · " + first.modelDigest.slice(0, 12) : ""} · {tasks.length} matched{" "}
          {tasks.length === 1 ? "task" : "tasks"} · self-reported
        </caption>
        <thead>
          <tr>
            <th>Run</th>
            {runs.map((run, i) => (
              <th key={i} scope="col">
                {i ? "B" : "A"} · {run.harness}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Verified</th>
            {runs.map((run, i) => (
              <td key={i}>
                {run.passed}/{tasks.length} · {Math.round((100 * run.passed) / tasks.length)}%
              </td>
            ))}
          </tr>
          <tr>
            <th scope="row">First pass</th>
            {runs.map((run, i) => (
              <td key={i}>{run.firstPass === null ? "Unknown" : run.firstPass + "/" + tasks.length}</td>
            ))}
          </tr>
          <tr>
            <th scope="row">Repair attempts</th>
            {runs.map((run, i) => (
              <td key={i}>{run.repairs ?? "Unknown"}</td>
            ))}
          </tr>
          <tr>
            <th scope="row">Model spend</th>
            {runs.map((run, i) => (
              <td key={i}>
                {run.spend === null
                  ? "Unknown"
                  : run.spend > 0 && run.spend < 0.000001
                    ? "<$0.000001"
                    : "$" + run.spend.toFixed(6)}
              </td>
            ))}
          </tr>
          <tr>
            <th scope="row">USD / 1M in · out</th>
            {runs.map((run, i) => (
              <td key={i}>{run.rates ? run.rates.input + " · " + run.rates.output : "Unknown"}</td>
            ))}
          </tr>
          <tr>
            <th scope="row">Elapsed</th>
            {runs.map((run, i) => (
              <td key={i}>{(run.time / 1000).toFixed(2)} s</td>
            ))}
          </tr>
          <tr>
            <th scope="row">Reported tokens</th>
            {runs.map((run, i) => (
              <td key={i}>{run.tokens?.toLocaleString() ?? "Unknown"}</td>
            ))}
          </tr>
        </tbody>
      </table>
      <Matched data={comparison} />
    </>
  );
}

export function Benchmarks() {
  const [a, setA] = React.useState<Benchmark>();
  const [b, setB] = React.useState<Benchmark>();
  return (
    <details className="benchmark">
      <summary>Compare benchmarks</summary>
      <p>
        Choose two local <code>oce eval-agent --json</code> reports for the same model and suite. Results stay
        in this tab. Totals include failed tasks. Model spend uses each run’s input and output rates. Missing
        or estimated usage appears as unknown.
      </p>
      <div>
        <PickRun label="Run A" change={setA} />
        <PickRun label="Run B" change={setB} />
      </div>
      {a && b && <Results first={a} second={b} />}
      <ToolCheck />
    </details>
  );
}
