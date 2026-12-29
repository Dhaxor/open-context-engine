import * as React from "react";
import { FolderSync, Download, RefreshCw, ShieldCheck, Boxes, Fingerprint } from "lucide-react";
import { ChooseJSON } from "./review-lines";
import { saveJSON } from "./review-io";
import { Modal, Icon } from "./workbench";
import type { TraceTransport } from "./transport";
import type { auditReport } from "../../core/audit-report";
import type { EnvironmentRecord } from "../environment";
import "./controls.css";
type Evidence = {
  environment: EnvironmentRecord;
  report: ReturnType<typeof auditReport>;
  changes?: string[];
};
export function Controls({
  client,
  close,
  sync,
}: {
  sync?: () => void;
  client: TraceTransport;
  close: () => void;
}) {
  const [evidence, load] = React.useState<Evidence>();
  const [busy, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  const controller = React.useRef<AbortController | undefined>(undefined);
  async function inspect(file?: File) {
    controller.current?.abort();
    const request = (controller.current = new AbortController());
    wait(true);
    fail("");
    try {
      if (file && file.size > 65536) throw Error("Choose a Trace environment record under 64 KiB.");
      let compare: unknown;
      if (file) {
        try {
          compare = JSON.parse(await file.text());
        } catch {
          throw Error("This is not a JSON environment record.");
        }
      }
      if (request.signal.aborted) return;
      const value = await client.workspace!("controls", { compare }, request.signal);
      if (!request.signal.aborted) load(value);
    } catch (e) {
      if (!request.signal.aborted) {
        load(undefined);
        fail(e instanceof Error ? e.message : "Controls unavailable.");
      }
    } finally {
      if (!request.signal.aborted) wait(false);
    }
  }
  React.useEffect(() => {
    void inspect();
    return () => controller.current?.abort();
  }, [client]);
  const { environment, report, changes } = evidence ?? {};
  const runtime = environment?.runtime,
    policy = report?.policy,
    chain = report?.chain;
  const result = {
    intact: "Chain intact",
    invalid: "Verification failed",
    empty: "No events",
    disabled: "Recording off",
    unavailable: "Verification unavailable",
  };
  return (
    <Modal title="Workspace controls" close={close}>
      <div className="wb-form control-view">
        <div className="mode-header">
          <div>
            <small>Current checkout</small>
            <h2>
              {policy?.locked ? "Organization lock active" : policy ? "Local controls" : "Checking policies…"}
            </h2>
          </div>
          <Icon label="Refresh evidence" onClick={() => void inspect()} disabled={busy}>
            <RefreshCw />
          </Icon>
        </div>
        {sync && (
          <button className="wb-path" onClick={sync}>
            <FolderSync /> Device sync
          </button>
        )}
        {busy && <p role="status">Reading current evidence…</p>}
        {error && <p role="alert">{error}</p>}
        {policy && report && environment && runtime && chain && (
          <>
            <section>
              <h3>
                <ShieldCheck />
                Effective policy
              </h3>
              {policy.warnings > 0 && (
                <p role="alert">
                  {policy.warnings} policy warnings. Inspect them with <code>oce policy</code>.
                </p>
              )}
              <dl>
                <dt>Edits</dt>
                <dd>{policy.edits ? "Allowed" : "Blocked"}</dd>
                <dt>Commands</dt>
                <dd>
                  {!policy.shell
                    ? "Blocked"
                    : policy.allowlist === undefined
                      ? "Allowed"
                      : policy.allowlist + " allowed prefixes"}
                  {policy.requiresSandbox ? " · sandbox required" : ""}
                </dd>
                <dt>Web search</dt>
                <dd>{policy.web ? "Allowed" : "Blocked"}</dd>
                <dt>Embeddings</dt>
                <dd>
                  {policy.localEmbeddings
                    ? "Local only"
                    : policy.providers !== undefined
                      ? policy.providers + " allowed providers"
                      : "No policy restriction"}
                </dd>
                <dt>Audit</dt>
                <dd>{policy.requiresAudit ? "Required" : "Optional"}</dd>
              </dl>
              <small>
                {policy.layers} policy sources · {policy.ignored} additional exclusions. Session permissions
                and model restrictions still apply.
              </small>
            </section>
            <section>
              <h3>
                <Fingerprint />
                Audit evidence
              </h3>
              <strong data-state={chain.state}>
                {result[chain.state]}
                {chain.line ? " at event " + chain.line : ""} · {chain.checked.toLocaleString()} verified
              </strong>
              {report.writeFailures > 0 && (
                <p role="alert">Incomplete history · {report.writeFailures} recording failures.</p>
              )}
              {chain.head && (
                <details>
                  <summary>Verified head · {chain.head.slice(0, 10)}</summary>
                  <code>{chain.head}</code>
                  <dl>
                    {Object.entries(chain.totals).map(([k, v]) => (
                      <React.Fragment key={k}>
                        <dt>{k}</dt>
                        <dd>{v.toLocaleString()}</dd>
                      </React.Fragment>
                    ))}
                  </dl>
                </details>
              )}
              <small>
                Counts and log continuity for this checkout only. Excludes prompts, file names and event
                payloads. Keep a trusted head separately to detect removed history.
              </small>
              <button className="btn" disabled={busy} onClick={() => saveJSON(report, "trace-audit.json")}>
                <Download />
                Export audit summary
              </button>
            </section>
            <section>
              <h3>
                <Boxes />
                Environment
              </h3>
              <p>
                Node {runtime.node} · {runtime.platform} {runtime.arch} · Trace {runtime.trace}
              </p>
              {!!environment.files.length && (
                <details>
                  <summary>{environment.files.length} root inputs</summary>
                  <dl>
                    {environment.files.map((m) => (
                      <React.Fragment key={m.path}>
                        <dt>{m.path}</dt>
                        <dd>
                          <code>{m.digest.slice(0, 12)}</code>
                        </dd>
                      </React.Fragment>
                    ))}
                  </dl>
                </details>
              )}
              <small>
                Compare runtime and root manifests across workers. This record excludes variable values,
                installed packages and file contents.
              </small>
              {changes &&
                (changes.length ? (
                  <div role="alert">
                    <strong>Environment differs</strong>
                    {changes.map((c) => (
                      <p key={c}>{c}</p>
                    ))}
                  </div>
                ) : (
                  <p role="status">All captured inputs match.</p>
                ))}
              <div className="control-actions">
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => saveJSON(environment, "trace-environment.json")}
                >
                  <Download />
                  Save environment
                </button>
                <ChooseJSON title="Compare record" disabled={busy} read={(file) => void inspect(file)} />
              </div>
            </section>
          </>
        )}
      </div>
    </Modal>
  );
}
