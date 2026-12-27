import * as React from "react";
import { Check, RotateCw } from "lucide-react";
import type { WorkspaceTools } from "../intelligence";
import type { TraceTransport } from "./transport";
type View = ReturnType<WorkspaceTools["rulesFor"]>;

export function ProjectRules({
  client,
  file,
  extension,
  open,
}: {
  client: TraceTransport;
  file: string;
  extension: string;
  open: (file: string) => void;
}) {
  const [view, set] = React.useState<View>();
  const [error, fail] = React.useState("");
  const [loading, wait] = React.useState(false);
  const request = async (rule?: View["rules"][number], local = !!view?.scope) => {
    if (loading) return;
    wait(true);
    fail("");
    try {
      set(
        await client.workspace!(rule ? "setConvention" : "conventions", {
          file,
          local,
          key: rule?.key,
          accept: rule ? !rule.accepted : undefined,
          version: view?.version,
        }),
      );
    } catch (e) {
      fail(e instanceof Error ? e.message : "Could not read project conventions.");
    } finally {
      wait(false);
    }
  };
  return (
    <details
      className="project-rules"
      onToggle={(e) => {
        if (e.target === e.currentTarget && e.currentTarget.open) void request();
      }}
    >
      <summary>Project conventions · {extension}</summary>
      <div aria-busy={loading}>
        {view?.packagePath && (
          <>
            <div className="rule-scope" role="group" aria-label="Convention scope">
              <button
                type="button"
                className="btn"
                disabled={loading}
                aria-pressed={!view.scope}
                onClick={() => void request(undefined, false)}
              >
                Project
              </button>
              <button
                type="button"
                className="btn"
                disabled={loading}
                aria-pressed={!!view.scope}
                onClick={() => void request(undefined, true)}
              >
                Package
              </button>
            </div>
            <small className="rule-boundary">
              {view.scope
                ? view.scope + "/" + view.manifest
                : "All " + extension + " files · package rules take priority"}
            </small>
          </>
        )}
        <div className="rule-sample">
          <small>
            {loading
              ? "Checking evidence…"
              : view
                ? "Sampled " + view.examined + " of " + view.eligible + " files"
                : "Evidence unavailable"}
          </small>
          <button
            className="wb-icon"
            aria-label="Refresh conventions"
            disabled={loading}
            onClick={() => void request()}
          >
            <RotateCw />
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
        {view?.rules.map((rule) => (
          <div className="rule-evidence" key={rule.key}>
            <strong>{rule.text}</strong>
            {rule.accepted && (
              <small data-current={rule.strong && !rule.changedPackage}>
                {rule.changedPackage ? (
                  "Paused · package manifest changed"
                ) : rule.strong ? (
                  <>
                    <Check /> Used by tasks
                  </>
                ) : (
                  "Paused · insufficient evidence"
                )}
              </small>
            )}
            <details>
              <summary>
                {rule.files.length} of {rule.total} agree
              </summary>
              {rule.files.map((path) => (
                <button key={path} className="wb-path" onClick={() => open(path)}>
                  {path}
                </button>
              ))}
            </details>
            <button className="btn" disabled={loading || !!error} onClick={() => void request(rule)}>
              {rule.accepted ? "Forget rule" : view.scope ? "Use in package" : "Use in tasks"}
            </button>
          </div>
        ))}
        {view && (
          <small>
            {!view.rules.length && "No consistent pattern yet. "}
            {view.scope ? "Package rules override project defaults for this package only. " : ""}
            Rules apply while at least three files and 80% of detectable samples agree.
          </small>
        )}
      </div>
    </details>
  );
}
