import * as React from "react";
import { ArrowLeft, ArrowRight, CircleCheck, CircleX, RotateCw } from "lucide-react";
import { formatRepairHint } from "../repair-hint";
import type { RepairCard } from "../repair-memory";
import type { TraceTransport } from "./transport";

export function RepairMemory({ client, back }: { client: TraceTransport; back: () => void }) {
  const [rows, show] = React.useState<RepairCard[]>();
  const [busy, wait] = React.useState(true);
  const [error, fail] = React.useState("");
  const [notice, say] = React.useState("");
  const current = React.useRef(0);
  const request = React.useCallback(
    async (row?: RepairCard, decision?: "approve" | "pause" | "forget") => {
      const ticket = ++current.current;
      wait(true);
      fail("");
      say("");
      try {
        const list = await client.workspace!(
          row ? "decideRepair" : "repairs",
          row && { id: row.id, version: row.version, decision },
        );
        if (ticket !== current.current) return;
        show(list);
        if (decision)
          say(
            decision === "forget"
              ? "Repair forgotten."
              : decision === "pause"
                ? "Reuse paused."
                : "Approved for matching failures.",
          );
      } catch (e) {
        if (ticket === current.current)
          fail(e instanceof Error ? e.message : "Unable to load verified repairs.");
      } finally {
        if (ticket === current.current) wait(false);
      }
    },
    [client],
  );
  React.useEffect(() => {
    show(undefined);
    void request();
    return () => {
      current.current++;
    };
  }, [request]);
  return (
    <div className="wb-form repair-library" aria-busy={busy}>
      <div className="repair-actions">
        <button className="btn" autoFocus onClick={back}>
          <ArrowLeft /> Intelligence
        </button>
        <button
          className="wb-icon"
          aria-label="Refresh verified repairs"
          disabled={busy}
          onClick={() => void request()}
        >
          <RotateCw />
        </button>
      </div>
      <small>
        Approved hints reach the agent only when the failing Git tree, checks and error match. Trace still
        runs every check.
      </small>
      {error && <span role="alert">{error}</span>}
      <small role="status">{busy ? "Checking repair memory…" : notice}</small>
      {!busy && !error && !rows?.length && (
        <div className="repair-empty">
          <strong>No verified repairs yet</strong>
          <small>
            When Autopilot fixes a failed check in a recorded edit and the checks pass, review the change
            here.
          </small>
        </div>
      )}
      {rows?.map((row) => (
        <section key={row.id} aria-label={row.category + " · " + row.id.slice(0, 8)}>
          <div className="repair-label">
            <strong>{row.category}</strong>
            <small data-approved={row.approved}>{row.approved ? "In use" : "Review only"}</small>
          </div>
          <div className="repair-trees">
            <div>
              <small>Failed tree</small>
              <code title={row.from}>
                <CircleX />
                {row.from.slice(0, 8)}
              </code>
            </div>
            <ArrowRight aria-label="Repaired to" />
            <div>
              <small>Passed tree</small>
              <code title={row.to}>
                <CircleCheck />
                {row.to.slice(0, 8)}
              </code>
            </div>
          </div>
          <ul>
            {row.changes.map((c, i) => (
              <li key={c.file + ":" + i}>
                <strong>{c.operation}</strong>
                <code>
                  {c.file}:{c.start}
                  {c.start !== c.end ? "–" + c.end : ""}
                </code>
              </li>
            ))}
          </ul>
          <small>
            {row.checks} {row.checks === 1 ? "check" : "checks"} passed ·{" "}
            {new Date(row.time).toLocaleDateString()} · {row.id.slice(0, 8)}
          </small>
          <details className="wb-scope repair-preview">
            <summary>Preview agent hint</summary>
            <pre>{formatRepairHint(row.changes)}</pre>
          </details>
          <div className="repair-actions">
            <button
              className="btn"
              disabled={busy || !!error}
              onClick={() => void request(row, row.approved ? "pause" : "approve")}
            >
              {row.approved ? "Pause reuse" : "Use in repairs"}
            </button>
            <button
              className="btn"
              disabled={busy || !!error}
              onClick={() => {
                if (window.confirm("Forget this repair hint? The task report will stay available."))
                  void request(row, "forget");
              }}
            >
              Forget
            </button>
          </div>
        </section>
      ))}
    </div>
  );
}
