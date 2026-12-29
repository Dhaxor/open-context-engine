import { CheckCircle2, FileText, Download, XCircle } from "lucide-react";
import { Answer } from "./components";
import type { Job } from "./workbench";
import { saveJSON } from "./review-io";
import { recipes } from "../engineering-kinds";
import "./task-overview.css";

export function TaskOverview({ job, cite }: { job: Job; cite: (path: string, line: number) => void }) {
  const report =
    job.reportKind && Object.hasOwn(recipes, job.reportKind) ? recipes[job.reportKind] : undefined;
  const checks = job.checks ?? [],
    passed = checks.filter((c) => c.passed).length;
  const source = report ? job.reportSource : undefined;
  const title = report ? report.name + (source ? " " + source.ref : "") : job.title;
  const ref = job.routine?.base ?? job.revision?.split(":")[0];
  return (
    <article className="task-overview" aria-label={report ? "Advisory report" : "Task progress"}>
      <header>
        <span>
          <FileText />
          {report ? "Read-only report" : "Autopilot"}
        </span>
        {ref && <code title={ref}>{ref.slice(0, 10)}</code>}
      </header>
      <h1>{title}</h1>
      {source && (
        <code className="task-source" title={source.version}>
          {source.source}
          {source.version ? " · " + source.version.slice(0, 12) : ""}
        </code>
      )}
      <p className="task-latest" role="status">
        {job.waiting ?? job.detail}
      </p>
      {job.assessment && <Answer text={job.assessment} onCite={cite} />}
      {!report && job.goal !== job.title && <p>{job.goal}</p>}
      {!!checks.length && (
        <section>
          <h2>
            Local checks{" "}
            <span>
              {passed} / {checks.length}
            </span>
          </h2>
          {checks.map((c, index) => (
            <div className="outcome-check" key={index}>
              {c.passed ? (
                <CheckCircle2 aria-label="Passed" />
              ) : (
                <XCircle className="failure" aria-label="Failed" />
              )}
              <code>{c.name}</code>
              <span>{c.duration} ms</span>
            </div>
          ))}
        </section>
      )}
      {report && (
        <footer>
          <p>
            Checks cover the local commit. External code stays unexecuted. This report is kept in memory until
            you close Studio or dismiss the task.
          </p>
          {job.assessment && (
            <button
              className="wb-path"
              onClick={() =>
                saveJSON(
                  {
                    format: "trace.advisory/1",
                    kind: job.reportKind,
                    event: source,
                    revision: ref,
                    checks,
                    report: job.assessment,
                  },
                  "report-" + job.id.slice(0, 8) + ".json",
                )
              }
            >
              <Download />
              Export report
            </button>
          )}
        </footer>
      )}
    </article>
  );
}
