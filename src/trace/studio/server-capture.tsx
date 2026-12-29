import * as React from "react";
import { ArrowDown, ArrowUp, Check, GitBranch, Play, Plus, Square, X } from "lucide-react";
import { MAX_PREVIEW_STEPS, stepsOf, type PreviewStep } from "../preview-steps";
import { Icon } from "./workbench";
import type { LaunchReview, DevServerState } from "../server-preview";
import type { Inspection } from "../browser";
import type { TraceTransport } from "./transport";

type Draft = { id: number; click: string; expected: string };
function blank(id: number): Draft {
  return { id, click: "", expected: "" };
}

function StepList({ steps, done = false }: { steps: PreviewStep[]; done?: boolean }) {
  return (
    <ol className="preview-actions">
      {steps.map(({ click, expected }, i) => (
        <li key={i}>
          <span aria-hidden="true">{String(i + 1).padStart(2, "0")}</span>
          <div>
            {click && (
              <div>
                {done ? "Clicked" : "Click"} “{click}”
              </div>
            )}
            {expected && (
              <div className={done ? "preview-passed" : undefined}>
                {done ? "Found" : "Wait for"} “{expected}”
              </div>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function ServerCapture({
  route,
  client,
  capture,
  show,
}: {
  route: string;
  client: TraceTransport;
  capture?: Inspection;
  show: (capture?: Inspection) => void;
}) {
  const [viewport, size] = React.useState("desktop");
  const [rows, edit] = React.useState([blank(0)]);
  const next = React.useRef(1);
  const [keep, persist] = React.useState(false);
  const [service, updateService] = React.useState<DevServerState>({ running: false });
  const [approval, review] = React.useState<LaunchReview>();
  const [error, fail] = React.useState("");
  const [busy, wait] = React.useState(false);
  const controller = React.useRef<AbortController | null>(null);
  const heading = React.useRef<HTMLHeadingElement>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const form = React.useRef<HTMLFormElement>(null);
  const stage = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => () => controller.current?.abort(), []);
  React.useEffect(() => {
    const ctrl = new AbortController();
    if (busy) return;
    const refresh = () =>
      void client.workspace!("preview-state", {}, ctrl.signal)
        .then((value) => {
          if (!ctrl.signal.aborted && value?.running !== undefined) {
            updateService(value);
            if (value.running && value.owner) persist(true);
          }
        })
        .catch(() => {});
    refresh();
    const timer = setInterval(refresh, 15000);
    return () => {
      ctrl.abort();
      clearInterval(timer);
    };
  }, [client, busy]);
  async function stopServer() {
    if (busy) return;
    wait(true);
    review(undefined);
    fail("");
    try {
      updateService(await client.workspace!("preview-stop", {}));
      persist(false);
    } catch (e) {
      fail(e instanceof Error ? e.message : "Check the active preview server.");
    } finally {
      wait(false);
    }
  }
  React.useEffect(() => {
    if (approval && !busy) heading.current?.focus();
    if (approval || error) stage.current?.scrollIntoView({ block: "nearest" });
    if (error) trigger.current?.focus({ preventScroll: true });
  }, [approval, error, busy]);
  function clear() {
    show();
    review(undefined);
    fail("");
  }
  // Resolve focus in the same commit as the row change, before another
  // keyboard action can land on a different input.
  const focus = React.useRef<number | "review" | undefined>(undefined);
  React.useLayoutEffect(() => {
    const target = focus.current;
    focus.current = undefined;
    if (target === "review") trigger.current?.focus();
    else if (target !== undefined)
      form.current?.querySelectorAll<HTMLInputElement>(".preview-step input")[target * 2]?.focus();
  });
  function focusStep(index: number) {
    focus.current = index;
  }
  function update(index: number, values: Partial<PreviewStep>) {
    fail("");
    edit(rows.map((row, i) => (i === index ? { ...row, ...values } : row)));
  }
  function move(index: number, to: number) {
    fail("");
    const ordered = rows.slice();
    ordered.splice(to, 0, ...ordered.splice(index, 1));
    edit(ordered);
    focusStep(to);
  }
  const steps = rows.map(({ click, expected }) => ({ click: click.trim(), expected: expected.trim() }));
  const empty = steps.some((step) => !step.click && !step.expected);
  const multiple = steps.length > 1;
  async function run() {
    if (controller.current || (multiple && empty)) return;
    const request = (controller.current = new AbortController());
    wait(true);
    fail("");
    show();
    try {
      const data = await client.workspace!(
        approval ? "preview-start" : "preview-review",
        {
          viewport,
          ...(keep ? { keep: true } : {}),
          ...(multiple ? { steps } : steps[0]),
          ticket: approval?.ticket,
        },
        request.signal,
      );
      request.signal.throwIfAborted();
      if (approval) {
        review(undefined);
        show(data);
      } else {
        if (multiple && !data.steps) throw Error("Restart Trace with support for multiple preview steps.");
        review(data);
      }
    } catch (e) {
      review(undefined);
      fail(
        request.signal.aborted ? "Capture stopped." : e instanceof Error ? e.message : "Preview unavailable.",
      );
    } finally {
      controller.current = null;
      wait(false);
    }
  }
  const result = capture?.snapshot;
  const actual = result ? stepsOf(result) : [];
  return (
    <div className="server-preview">
      {!busy && service.running && (
        <aside className="dev-server">
          <span>
            <strong>Server running · {service.tree.slice(0, 8)}</strong>
            <small>
              {service.owner ? "This session" : "Another session"} · until{" "}
              {new Date(service.expires).toLocaleTimeString()}
            </small>
          </span>
          <button className="btn" onClick={() => void stopServer()}>
            <Square />
            Stop server
          </button>
        </aside>
      )}
      {!busy && !approval && !result && (
        <form
          className="server-fields"
          ref={form}
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <div className="preview-heading">
            <div>
              <h3>Server preview</h3>
              <code>{route}</code>
            </div>
            <label>
              Viewport
              <select
                value={viewport}
                onChange={(e) => {
                  fail("");
                  size(e.target.value);
                }}
              >
                <option value="desktop">Desktop · 1280</option>
                <option value="tablet">Tablet · 768</option>
                <option value="mobile">Phone · 390</option>
              </select>
            </label>
          </div>
          <div className="preview-steps-heading">
            <strong>Before capture</strong>
            <span>
              {rows.length} / {MAX_PREVIEW_STEPS}
            </span>
          </div>
          <p>Use exact button names. Each text check must pass before the next step.</p>
          <ol className="preview-steps">
            {rows.map((row, i) => (
              <li key={row.id} className="preview-step">
                <span aria-hidden="true">{String(i + 1).padStart(2, "0")}</span>
                <label>
                  {multiple ? "Click button" : "Click before capture"}
                  <input
                    value={row.click}
                    placeholder="Button name (optional)"
                    maxLength={160}
                    aria-label={multiple ? "Step " + (i + 1) + " click button" : undefined}
                    onChange={(e) => update(i, { click: e.target.value })}
                  />
                </label>
                <label>
                  Wait for visible text
                  <input
                    value={row.expected}
                    placeholder="Expected text (optional)"
                    maxLength={160}
                    aria-label={multiple ? "Step " + (i + 1) + " wait for visible text" : undefined}
                    onChange={(e) => update(i, { expected: e.target.value })}
                  />
                </label>
                {multiple && (
                  <div className="preview-move">
                    <Icon label={"Move step " + (i + 1) + " up"} disabled={!i} onClick={() => move(i, i - 1)}>
                      <ArrowUp />
                    </Icon>
                    <Icon
                      label={"Move step " + (i + 1) + " down"}
                      disabled={i + 1 === rows.length}
                      onClick={() => move(i, i + 1)}
                    >
                      <ArrowDown />
                    </Icon>
                    <Icon
                      label={"Remove step " + (i + 1)}
                      onClick={() => {
                        fail("");
                        edit(rows.filter((r) => r !== row));
                        focusStep(Math.min(i, rows.length - 2));
                      }}
                    >
                      <X />
                    </Icon>
                  </div>
                )}
              </li>
            ))}
          </ol>
          <div className="preview-controls">
            <button
              type="button"
              className="btn"
              disabled={empty || rows.length >= MAX_PREVIEW_STEPS}
              onClick={() => {
                fail("");
                edit([...rows, blank(next.current++)]);
                focusStep(rows.length);
              }}
            >
              <Plus />
              Add step
            </button>
            <button ref={trigger} className="wb-primary" disabled={multiple && empty}>
              Review launch
            </button>
          </div>
          {!service.running && (
            <label className="dev-keep">
              <input type="checkbox" checked={keep} onChange={(e) => persist(e.target.checked)} />
              Keep server running for 30 minutes
            </label>
          )}
          {multiple && empty && (
            <p role="status">Enter a button or visible text in each step, or remove empty steps.</p>
          )}
        </form>
      )}
      <div ref={stage} className="server-stage">
        {busy ? (
          <div className="server-progress" role="status">
            {approval
              ? "Running preview · tree " + approval.tree.slice(0, 8)
              : "Reading the selected Git tree…"}
            <button autoFocus className="btn" onClick={() => controller.current?.abort()}>
              <Square />
              Stop
            </button>
          </div>
        ) : approval ? (
          <section className="server-approval">
            <div>
              <GitBranch />
              {approval.branch && approval.branch + " · "}Tree {approval.tree.slice(0, 8)} ·{" "}
              {approval.files.toLocaleString()} files ·{" "}
              {approval.bytes < 1048576
                ? Math.ceil(approval.bytes / 1024) + " KiB"
                : (approval.bytes / 1048576).toFixed(2) + " MiB"}
              {approval.excluded > 0 ? " · " + approval.excluded + " excluded" : ""}
            </div>
            <h3 tabIndex={-1} ref={heading}>
              {approval.reuse ? "Capture the running snapshot?" : "Run this snapshot locally?"}
            </h3>
            <p>
              These commands run with your user permissions in a temporary copy. They can access your computer
              and network. Only run code you trust.
            </p>
            {approval.keep && (
              <p>
                {approval.reuse
                  ? "Reuse this process without rebuilding. Server-side state from earlier captures may remain."
                  : "After the first capture this server can run for up to 30 minutes, even when Studio is closed. Its temporary copy persists until it stops."}
              </p>
            )}
            <dl>
              {approval.build && (
                <>
                  <dt>Build</dt>
                  <dd>
                    <code>{approval.build}</code>
                  </dd>
                </>
              )}
              <dt>Serve</dt>
              <dd>
                <code>{approval.command}</code>
              </dd>
              <dt>Capture</dt>
              <dd>
                {viewport} · {approval.route}
              </dd>
              {!empty && (
                <>
                  <dt>Steps</dt>
                  <dd>
                    <StepList steps={approval.steps ?? steps} />
                  </dd>
                </>
              )}
            </dl>
            <div>
              <button
                className="btn"
                onClick={() => {
                  review(undefined);
                  focus.current = "review";
                }}
              >
                Cancel
              </button>
              <button className="wb-primary" onClick={() => void run()}>
                <Play />
                {approval.reuse ? "Capture again" : "Run and capture"}
              </button>
            </div>
          </section>
        ) : error ? (
          <p role="alert">{error}</p>
        ) : result ? (
          <>
            <div className="server-result">
              <div role="status">
                <GitBranch />
                Tree {result.tree.slice(0, 8)} · {capture.width}×{capture.height} ·{" "}
                {((result.elapsedMs ?? 0) / 1000).toFixed(1)} s ·{" "}
                {service.running ? "Server running" : "Server stopped"}
                {actual.length > 1 ? (
                  <span>
                    <Check />
                    {actual.length} steps complete
                  </span>
                ) : (
                  result.expected && (
                    <span>
                      <Check />
                      Found “{result.expected}”
                    </span>
                  )
                )}
              </div>
              <div>
                <button
                  className="btn"
                  onClick={() => {
                    clear();
                    focusStep(0);
                  }}
                >
                  Edit capture
                </button>
                <button className="btn" onClick={() => void run()}>
                  Review launch
                </button>
              </div>
            </div>
            {actual.length > 1 && (
              <details className="preview-complete">
                <summary>Completed steps</summary>
                <StepList steps={actual} done />
              </details>
            )}
          </>
        ) : (
          <p>
            Review the current Git tree and commands before running.{" "}
            {keep
              ? "Use the same snapshot to repeat a capture. Stop the server to use newer files."
              : "Trace stops the server after capture."}
          </p>
        )}
      </div>
    </div>
  );
}
