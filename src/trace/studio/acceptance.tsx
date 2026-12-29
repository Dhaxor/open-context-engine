import * as React from "react";
import { Check, ChevronRight, CircleDashed, ClipboardCheck, GitCompareArrows, Plus, X } from "lucide-react";
import { compareSolutions } from "../solutions";
import type { Criterion } from "../acceptance";
import type { TraceTransport } from "./transport";
import { modelUSD, quantity } from "../format";
import { Icon, Modal, type Job } from "./workbench";
import "./acceptance.css";

type CriteriaDraft = { criteria: Criterion[]; baseline: boolean };
export const blankCriteria: CriteriaDraft = { criteria: [], baseline: false };
function criterion(kind: Criterion["kind"], label = ""): Criterion {
  switch (kind) {
    case "regression":
      return { kind, label, check: 0, symptom: "", witness: "", path: "" };
    case "fix":
      return { kind, label, check: 0, symptom: "" };
    case "changed":
      return { kind, label, path: "" };
    case "review":
      return { kind, label };
    case "check":
      return { kind, label, check: 0 };
  }
}
export function CriteriaEditor({
  draft,
  change,
  commands,
  disabled,
  consent,
  approve,
}: {
  draft: CriteriaDraft;
  change: (draft: CriteriaDraft) => void;
  commands: string[];
  disabled: boolean;
  consent: boolean;
  approve: (value: boolean) => void;
}) {
  const { criteria, baseline } = draft;
  const fix = criteria.some((c) => c.kind === "fix" || c.kind === "regression");
  const active = criteria.length > 0 || baseline;
  const [initiallyOpen] = React.useState(active);
  return (
    <details className="criteria-editor" open={initiallyOpen}>
      <summary>
        <ClipboardCheck size={16} /> Acceptance criteria{" "}
        <span>
          {criteria.length || "Optional"}
          {fix || baseline ? " · baseline" : ""}
        </span>
      </summary>
      <fieldset disabled={disabled}>
        <small>Require evidence on the final patch. A failed project check always blocks landing.</small>
        {criteria.map((c, i) => {
          const replace = (item: Criterion) =>
            change({ ...draft, criteria: criteria.map((a, j) => (i === j ? item : a)) });
          return (
            <section key={i} className="criterion" aria-label={"Criterion " + (i + 1)}>
              <div>
                <code>{String(i + 1).padStart(2, "0")}</code>
                <input
                  aria-label={"Success condition " + (i + 1)}
                  placeholder="What must be true?"
                  value={c.label}
                  required
                  maxLength={220}
                  onChange={(e) => replace({ ...c, label: e.target.value })}
                />
                <Icon
                  label={"Remove criterion " + (i + 1)}
                  onClick={() => change({ ...draft, criteria: criteria.filter((_, j) => j !== i) })}
                >
                  <X />
                </Icon>
              </div>
              <label>
                Evidence
                <select
                  value={c.kind}
                  onChange={(e) => replace(criterion(e.target.value as Criterion["kind"], c.label))}
                >
                  <option value="check">Check passes</option>
                  <option value="fix">Reproduce first, then pass</option>
                  <option
                    value="regression"
                    disabled={c.kind !== "regression" && criteria.some((x) => x.kind === "regression")}
                  >
                    Replay a new regression test
                  </option>
                  <option value="changed">File changes</option>
                  <option value="review">Human confirmation</option>
                </select>
              </label>
              {"check" in c && (
                <label>
                  Required check
                  <select value={c.check} onChange={(e) => replace({ ...c, check: Number(e.target.value) })}>
                    {commands.map((name, j) => (
                      <option value={j} key={j}>
                        {j + 1} · {name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {c.kind === "regression" && (
                <>
                  <label>
                    New test path
                    <input
                      required
                      maxLength={220}
                      value={c.path}
                      placeholder="tests/offline.test.ts"
                      onChange={(e) => replace({ ...c, path: e.target.value })}
                    />
                  </label>
                  <label>
                    Expected success text
                    <input
                      required
                      minLength={4}
                      maxLength={220}
                      value={c.witness}
                      placeholder="Unique to the passing test"
                      onChange={(e) => replace({ ...c, witness: e.target.value })}
                    />
                  </label>
                  <small>
                    Start from a passing check. Trace replays the new test alone on the original code in
                    another disposable checkout. This runs your setup and selected check again. Use a test
                    runner that discovers new files.
                  </small>
                </>
              )}
              {(c.kind === "fix" || c.kind === "regression") && (
                <label>
                  Expected failure text
                  <input
                    value={c.symptom}
                    maxLength={220}
                    required
                    placeholder="Exact text from the failing check"
                    onChange={(e) => replace({ ...c, symptom: e.target.value })}
                  />
                </label>
              )}
              {c.kind === "changed" && (
                <label>
                  Project path
                  <input
                    value={c.path}
                    maxLength={220}
                    required
                    placeholder="src/editor.ts"
                    onChange={(e) => replace({ ...c, path: e.target.value })}
                  />
                </label>
              )}
            </section>
          );
        })}
        <button
          type="button"
          className="wb-path"
          disabled={criteria.length >= 12}
          onClick={() => change({ ...draft, criteria: [...criteria, criterion("check")] })}
        >
          <Plus /> Add criterion
        </button>
        <label className="desk-dependency">
          <input
            type="checkbox"
            checked={fix || baseline}
            disabled={fix}
            onChange={(e) => change({ ...draft, baseline: e.target.checked })}
          />
          Run checks on the untouched worktree first
        </label>
        {(fix || baseline) && (
          <small>
            Requires a clean branch. For existing failures the original check must show the expected text
            before any edits. Changes to existing tests or their runner can require review.
          </small>
        )}
        {active && (
          <label className="desk-dependency">
            <input type="checkbox" checked={consent} onChange={(e) => approve(e.target.checked)} />
            Approve this goal and evidence plan
          </label>
        )}
      </fieldset>
    </details>
  );
}
const tree = (revision: string) => revision.split(":")[1]?.slice(0, 8) ?? revision.slice(0, 8);
export function CriteriaButton({ job, client }: { job: Job; client: TraceTransport }) {
  const [opened, show] = React.useState(false);
  const [pending, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  const id = React.useId();
  const state = job.acceptance!;
  const result = state.result;
  const open = job.awaitingCriteria;
  const confirmed = result?.proofs.filter((p) => ["confirmed", "passed"].includes(p.state)).length ?? 0;
  const close = () => {
    if (!pending) {
      fail("");
      show(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className={open ? "wb-primary" : "btn"}
        aria-label="Review criteria"
        onClick={() => show(true)}
      >
        <ClipboardCheck size={16} />{" "}
        {open ? "Decide" : state.criteria.length ? confirmed + "/" + state.criteria.length : "Baseline"}
      </button>
      {opened && (
        <Modal title="Acceptance evidence" close={close}>
          <form
            className="wb-form criteria-proof"
            id={id}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!open || !result || pending) return;
              const data = new FormData(e.currentTarget);
              const decisions = result.proofs.flatMap((item, index) =>
                item.state === "missing" || item.state === "review"
                  ? [{ index, decision: data.get("decision" + index), note: data.get("note" + index) }]
                  : [],
              );
              wait(true);
              fail("");
              try {
                await client.task!(
                  "criteria",
                  job.id,
                  { criteriaRevision: result.revision, decisions },
                  false,
                );
                show(false);
              } catch (err) {
                fail(err instanceof Error ? err.message : "Could not confirm the current patch.");
              } finally {
                wait(false);
              }
            }}
          >
            <strong>{job.goal}</strong>
            {state.original && (
              <div className="criteria-run">
                <code>Original · {tree(state.original.revision)}</code>
                <ChevronRight size={16} />
                <code>{result ? "Patch · " + tree(result.revision) : "Awaiting patch"}</code>
              </div>
            )}
            {state.original?.passed.map((pass, i) => (
              <small key={i}>
                Check {i + 1} · {pass ? "passed" : "failed"} on original
                {result
                  ? " · " + (result.changes[i] === "review" ? "passed with check edits" : result.changes[i])
                  : ""}
              </small>
            ))}
            {state.criteria.map((c, i) => {
              const p = result?.proofs[i];
              const done = p?.state === "passed" || p?.state === "confirmed";
              return (
                <section key={i} className="criterion" data-done={done}>
                  <strong>
                    {done ? <Check size={16} /> : <CircleDashed size={16} />} {c.label}
                  </strong>
                  {p?.changedCheck && (
                    <small className="changed-check">
                      Changed check · <bdi>{p.changedCheck}</bdi>
                    </small>
                  )}
                  <small>
                    {p
                      ? p.changedCheck && p.state === "review"
                        ? p.detail
                        : p.state + " · " + p.detail
                      : "Waiting for verification"}
                  </small>
                  {(c.kind === "fix" || c.kind === "regression") && <code>Failure text · {c.symptom}</code>}
                  {c.kind === "regression" && (
                    <>
                      <code>
                        {c.path} · {c.witness}
                      </code>
                      {result?.replay && (
                        <small>
                          Original + test · exit {result.replay.exit} · {result.replay.duration} ms · blob{" "}
                          {result.replay.blob.slice(0, 12)}
                        </small>
                      )}
                    </>
                  )}
                  {open && (p?.state === "review" || p?.state === "missing") && (
                    <>
                      <label>
                        Decision
                        <select name={"decision" + i} defaultValue="" required disabled={pending}>
                          <option value="" disabled>
                            Choose a decision
                          </option>
                          {p.state === "review" && <option value="confirmed">I verified this</option>}
                          <option value="exception">Accept an exception</option>
                        </select>
                      </label>
                      <label>
                        Evidence or reason
                        <input name={"note" + i} required maxLength={220} disabled={pending} />
                      </label>
                    </>
                  )}
                </section>
              );
            })}
            {error && <p role="alert">{error}</p>}
          </form>
          <footer>
            <button className="btn" onClick={close} disabled={pending}>
              {open ? "Decide later" : "Done"}
            </button>
            {open && (
              <button type="submit" form={id} className="wb-primary" disabled={pending}>
                {pending ? "Checking revision…" : "Record decisions"}
              </button>
            )}
          </footer>
        </Modal>
      )}
    </>
  );
}

export function SolutionPairs({ jobs, open }: { jobs: Job[]; open: (session: string) => void }) {
  return jobs
    .filter((job) => job.pair?.side === "A")
    .map((a) => {
      const b = jobs.find((job) => job.pair?.id === a.pair!.id && job.pair?.side === "B");
      if (!b) return null;
      let summary;
      try {
        summary = compareSolutions(a, b);
      } catch {
        return (
          <p key={a.id} role="alert">
            The comparison inputs no longer match. Inspect each task separately.
          </p>
        );
      }
      return (
        <section className="solution-pair" aria-label="Solution comparison" key={a.id}>
          <strong>
            <GitCompareArrows size={16} /> {a.goal}
          </strong>
          <small>
            Shared base · {a.pair!.head.slice(0, 8)} · {a.budget.toLocaleString()} tokens each
          </small>
          <div>
            {summary.rows.map(({ task, verified, exceptions, cost, files, dependencies, tests }) => (
              <section key={task.id} data-pick={summary.pick === task.id}>
                <strong>
                  {task.pair?.side} · {task.agent}
                </strong>
                <span>
                  {verified ? "Verified" : task.detail} · {task.checks?.filter((c) => c.passed).length ?? 0}/
                  {quantity(task.checks?.length ?? 0, "check")}
                </span>
                <code>
                  {cost === undefined ? "Spend unknown" : modelUSD(cost)} · {task.tokens.toLocaleString()}{" "}
                  tokens
                </code>
                <details>
                  <summary>
                    {quantity(files.length, "file")} ·{" "}
                    {quantity(dependencies.length, "dependency", "dependencies")} ·{" "}
                    {quantity(tests.length, "test")}
                  </summary>
                  {files.map((f) => (
                    <code key={f}>{f}</code>
                  ))}
                  {files.length === 50 && <small>First 50 files</small>}
                </details>
                {exceptions > 0 && <small>{quantity(exceptions, "exception")}</small>}
                {task.assessment && (
                  <details>
                    <summary>Review findings</summary>
                    <p>{task.assessment}</p>
                  </details>
                )}
                <button
                  className="btn"
                  disabled={!jobs.find((j) => j.id === task.id)?.attached}
                  onClick={() => open(task.session)}
                >
                  Inspect solution {task.pair?.side}
                </button>
              </section>
            ))}
          </div>
          <p>
            {summary.pick ? "Suggested · " + (summary.pick === a.id ? "A" : "B") + " · " : ""}
            {summary.reason}
          </p>
        </section>
      );
    });
}
