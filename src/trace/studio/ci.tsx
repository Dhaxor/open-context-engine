import * as React from "react";
import { ArrowLeft, ArrowRight, GitPullRequest, Radar } from "lucide-react";
import type { CiPreview, CiWatch } from "../ci";
import type { TraceTransport } from "./transport";
import { Modal } from "./workbench";

const message = (error: unknown) =>
  error instanceof Error ? error.message : "Could not read CI. Refresh and try again.";

export function ReviewCI({
  client,
  repo,
  preview,
  close,
  back,
  started,
}: {
  client: TraceTransport;
  repo: string;
  preview: CiPreview;
  close: () => void;
  back: () => void;
  started: () => void;
}) {
  const { snapshot: pin, commands, prepare, unavailable, ticket } = preview;
  const [repair, enable] = React.useState(false);
  const [limit, retries] = React.useState(1);
  const [budget, tokens] = React.useState(25000);
  const [confirmedHead, confirm] = React.useState("");
  const [pending, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  const head = pin.head.slice(0, 8);
  async function arm() {
    if (pending || error || (repair && confirmedHead !== head)) return;
    wait(true);
    try {
      await client.workspace!("github", {
        control: "ci-arm",
        ticket,
        repair,
        confirm: repo,
        confirmedHead,
        limit,
        budget,
      });
      started();
    } catch (e) {
      fail(message(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Modal
      title={"Watch CI · #" + pin.number}
      close={() => {
        if (!pending) close();
      }}
    >
      <div className="wb-form ci-review">
        <div className="ci-heading">
          <strong>{repo}</strong>
          <code>
            {pin.status} · {pin.checks} {pin.checks === 1 ? "check" : "checks"}
          </code>
        </div>
        <div className="ci-refs">
          <div>
            <small>Head · {pin.branch}</small>
            <code>{head}</code>
          </div>
          <ArrowRight aria-hidden="true" />
          <div>
            <small>Base · {pin.target}</small>
            <code>{pin.base.slice(0, 8)}</code>
          </div>
        </div>
        {pin.failed.length > 0 && <small>Failed · {pin.failed.join(", ")}</small>}
        <small>
          Check every 45 seconds for up to 30 minutes while Trace runs. A changed PR or a server restart ends
          the watch.
        </small>
        {unavailable ? (
          <small>{unavailable}</small>
        ) : (
          <label className="ci-enable">
            <input
              type="checkbox"
              checked={repair}
              disabled={pending}
              onChange={(e) => {
                enable(e.target.checked);
                confirm("");
              }}
            />
            Repair a failure locally
          </label>
        )}
        {repair && (
          <>
            <small>
              Trust this revision only if it is safe to run on your machine. Trace can fetch the commit, open
              an isolated worktree and run these commands. Local check output can reach your model.
            </small>
            <div className="ci-commands">
              {prepare && <code>Setup · {prepare}</code>}
              {commands.map((cmd, i) => (
                <code key={i}>Check · {cmd}</code>
              ))}
            </div>
            <div className="wb-fields">
              <label>
                Repair limit
                <select disabled={pending} value={limit} onChange={(e) => retries(Number(e.target.value))}>
                  {[1, 2, 3].map((v) => (
                    <option key={v} value={v}>
                      {v} {v === 1 ? "attempt" : "attempts"}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Token budget
                <select disabled={pending} value={budget} onChange={(e) => tokens(Number(e.target.value))}>
                  {[10000, 25000, 50000].map((v) => (
                    <option key={v} value={v}>
                      {v.toLocaleString()}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <small>
              One task only if the failure reproduces locally. The patch stays in Studio for review. No
              automatic push or merge.
            </small>
            <label>
              Type <code>{head}</code> to trust this commit
              <input
                aria-label="Confirm head commit"
                autoComplete="off"
                spellCheck={false}
                disabled={pending}
                value={confirmedHead}
                onChange={(e) => confirm(e.target.value)}
              />
            </label>
          </>
        )}
        {error && <span role="alert">{error}</span>}
      </div>
      <footer className="task-submit ci-actions">
        <button className="btn" disabled={pending} onClick={back}>
          <ArrowLeft /> Back
        </button>
        <button
          className="btn"
          data-variant="primary"
          disabled={pending || !!error || (repair && confirmedHead !== head)}
          onClick={() => void arm()}
        >
          <Radar />
          {pending ? "Starting…" : repair ? "Watch and repair" : "Start watch"}
        </button>
      </footer>
    </Modal>
  );
}

export function CIWatches({ client, open }: { client: TraceTransport; open: (id: string) => void }) {
  const [rows, show] = React.useState<CiWatch[]>([]);
  const [pending, wait] = React.useState("");
  const [error, fail] = React.useState("");
  const seq = React.useRef(0);
  const sync = React.useCallback(
    async (control = "ci-list", watch?: string) => {
      const key = ++seq.current;
      if (watch) wait(control);
      try {
        const next = await client.workspace!("github", { control, watch });
        if (seq.current === key) {
          show(next);
          fail("");
        }
      } catch (e) {
        if (seq.current === key) fail(message(e));
      } finally {
        if (watch && seq.current === key) wait("");
      }
    },
    [client],
  );
  React.useEffect(() => {
    void sync();
    return () => {
      seq.current++;
    };
  }, [sync]);
  const live = rows.some((r) => r.stage === "watching" || r.stage === "starting");
  React.useEffect(() => {
    if (pending || !live) return;
    const timer = setTimeout(() => void sync(), 3000);
    return () => clearTimeout(timer);
  }, [pending, live, rows, sync]);
  if (!rows.length && !error) return null;
  return (
    <section className="ci-watches" aria-label="CI watches">
      <h2>CI watches · {rows.length}</h2>
      {error && (
        <span role="alert">
          {error}{" "}
          <button className="btn" disabled={!!pending} onClick={() => void sync()}>
            Retry
          </button>
        </span>
      )}
      {rows.map((w) => {
        const active = w.stage === "watching" || w.stage === "starting";
        return (
          <div key={w.id} className="ci-watch">
            <div className="ci-heading">
              <strong>
                <GitPullRequest /> #{w.snapshot.number} · {w.snapshot.head.slice(0, 8)}
              </strong>
              <code data-stage={w.stage}>{w.stage}</code>
            </div>
            <small>{w.detail}</small>
            {w.snapshot.failed.length > 0 && <small>Failed · {w.snapshot.failed.join(", ")}</small>}
            {active && (
              <small>
                {w.limits
                  ? "Local repair · " +
                    w.limits.limit +
                    " max · " +
                    w.limits.budget.toLocaleString() +
                    " tokens"
                  : "Watch only"}{" "}
                · ends {new Date(w.until).toLocaleTimeString()}
              </small>
            )}
            <div className="ci-actions">
              {w.stage === "watching" && (
                <button
                  className="btn"
                  disabled={!!pending || !w.checked || Date.now() - w.checked < 5000}
                  onClick={() => void sync("ci-poll", w.id)}
                >
                  Check now
                </button>
              )}
              {active && (
                <button
                  className="btn"
                  disabled={pending === "ci-stop"}
                  onClick={() => void sync("ci-stop", w.id)}
                >
                  Stop watch
                </button>
              )}
              {w.session && (
                <button className="btn" onClick={() => open(w.session!)}>
                  Open repair task <ArrowRight />
                </button>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
