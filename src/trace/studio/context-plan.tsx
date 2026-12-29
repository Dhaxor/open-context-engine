import * as React from "react";
import { ArrowRight, Download } from "lucide-react";
import type { ContextSummary, predictImpact } from "../task-context";
import type { TraceTransport } from "./transport";
import { saveJSON } from "./review-io";
import "./context-plan.css";

export function EvidencePlan({ summary }: { summary: ContextSummary }) {
  return (
    <details className="compiled">
      <summary>
        {summary.kind} · ~{summary.estimated.toLocaleString()} / {summary.budget.toLocaleString()} evidence
        tokens
      </summary>
      <meter
        aria-label="Evidence allowance used"
        min={0}
        max={Math.max(1, summary.budget)}
        value={summary.estimated}
      />
      <small>
        {Number(((100 * summary.estimated) / summary.window).toFixed(2))}% of the estimated{" "}
        {summary.window.toLocaleString()} token window · {summary.skipped} omitted · {summary.stale} stale or
        unreadable
      </small>
      {summary.update && (
        <small>
          Recompiled · {summary.update.added} new paths · {summary.update.retained} kept
          {summary.update.changed > 0 && " (" + summary.update.changed + " revised)"} ·{" "}
          {summary.update.removed} dropped
          {summary.update.read > 0 && " · " + summary.update.read + " in context"}
          {summary.update.suppressed > 0 && " · " + summary.update.suppressed + " excluded by you"}
        </small>
      )}
      {summary.sources.map((row, i) => (
        <div key={i}>
          <span>
            {row.kind}
            <small>{row.reason}</small>
          </span>
          <code>
            {row.path ?? "Project"}
            {row.line ? ":" + row.line : ""}
            {row.revision && <small>{row.revision}</small>}
          </code>
          <code>~{row.tokens}</code>
        </div>
      ))}
      {!summary.sources.length && (
        <small>No current indexed evidence matched. Name a file with @ to narrow the task.</small>
      )}
    </details>
  );
}

export function RiskPlan({ prediction: p }: { prediction: ReturnType<typeof predictImpact> }) {
  const direct = p.direct.length,
    upstream = p.indirect.length;
  return (
    <details className="compiled">
      <summary>
        Predicted impact · {direct} direct · {upstream} upstream
      </summary>
      {p.risks.map((r) => (
        <p key={r}>{r}</p>
      ))}
      {p.routes?.map((row, i) => (
        <div key={i}>
          <span>{row.label}</span>
          <code>
            {row.path}:{row.line} <ArrowRight size={12} /> {row.from}
          </code>
        </div>
      ))}
      {[...p.direct, ...p.indirect].map((e) => (
        <div key={e.path}>
          <span>{e.depth === 1 ? e.via : "Inferred"}</span>
          <code>
            {e.path} <ArrowRight size={12} /> {e.from}
          </code>
        </div>
      ))}
      {(["contracts", "consumers", "migrations", "constraints"] as const).map((kind) =>
        p[kind].map((path) => (
          <div key={kind + path}>
            <span>{kind}</span>
            <code>{path}</code>
          </div>
        )),
      )}
      {!p.risks.length && !p.routes?.length && !direct && (
        <small>No indexed caller edges found. Dynamic calls may still need review.</small>
      )}
    </details>
  );
}

export function ExportMemory({ client }: { client: TraceTransport }) {
  const [pending, wait] = React.useState(false);
  const [error, fail] = React.useState(false);
  return (
    <>
      <button
        className="btn"
        disabled={pending}
        onClick={async () => {
          wait(true);
          fail(false);
          try {
            saveJSON(await client.workspace!("memoryExport"), "trace-memory.json");
          } catch {
            fail(true);
          } finally {
            wait(false);
          }
        }}
      >
        <Download />
        {pending ? "Preparing…" : "Export memory"}
      </button>
      {error && <small role="alert">Could not export memory. Check project access.</small>}
    </>
  );
}
