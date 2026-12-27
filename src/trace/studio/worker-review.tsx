import * as React from "react";
import { Check, ChevronLeft, ChevronRight, GitMerge } from "lucide-react";
import { Modal, type Job } from "./workbench";
import type { TraceTransport } from "./transport";
import { resolveHunks, type Choice, type WorkerConflict, type ConflictNotice } from "../worker-resolution";
import "./worker-review.css";

export function WorkerReview({ client, job }: { client: TraceTransport; job: Job }) {
  const [open, show] = React.useState(false);
  if (!job.conflict || !client.workspace || !client.task) return null;
  return (
    <>
      <button className="wb-primary" onClick={() => show(true)}>
        Resolve edits
      </button>
      {open && <Review client={client} id={job.id} notice={job.conflict} close={() => show(false)} />}
    </>
  );
}

function Review({
  client,
  id,
  notice,
  close,
}: {
  client: TraceTransport;
  id: string;
  notice: ConflictNotice;
  close: () => void;
}) {
  const [proposal, load] = React.useState<WorkerConflict>();
  const [error, fail] = React.useState("");
  const [sending, send] = React.useState(false);
  const [page, go] = React.useState(0);
  const [preview, view] = React.useState<string>();
  const [picks, set] = React.useState<(Choice | undefined)[]>(() => Array(notice.count).fill(undefined));
  const pending = picks.filter((p) => !p).length;
  const { ticket } = notice;
  React.useEffect(() => {
    const ac = new AbortController();
    client.workspace!("worker-conflict", { id, conflictTicket: ticket }, ac.signal)
      .then((value) => {
        if (!ac.signal.aborted) load(value);
      })
      .catch((err) => {
        if (!ac.signal.aborted) fail(err.message);
      });
    return () => ac.abort();
  }, [client, id, ticket]);
  const submit = async () => {
    if (sending || pending || preview === undefined) return;
    send(true);
    fail("");
    try {
      await client.task!("resolve-conflict", id, { conflictTicket: ticket, choices: picks });
      close();
    } catch (err) {
      fail((err as Error).message);
      send(false);
    }
  };
  const h = proposal?.hunks[page];
  function option(pick: Choice, label: string, text?: string) {
    const active = picks[page] === pick;
    return (
      <button
        type="button"
        key={pick}
        aria-pressed={active}
        onClick={() => {
          fail("");
          set(picks.map((p, i) => (i === page ? pick : p)));
        }}
      >
        <span>
          {label}
          {active && <Check aria-hidden />}
        </span>
        {text !== undefined && <code>{text || <em>No lines</em>}</code>}
      </button>
    );
  }
  const inspecting = preview !== undefined;
  const above = h?.before.split("\n").slice(-3, -1).join("\n");
  const below = (proposal?.hunks[page + 1]?.before ?? proposal?.tail)?.split("\n").slice(0, 2).join("\n");
  return (
    <Modal title={inspecting ? "Review merged file" : "Resolve worker edits"} close={close} wide>
      {!proposal && !error && <p role="status">Loading worker edits…</p>}
      {proposal && h && (
        <>
          <div className="merge-file">
            <GitMerge />
            <code>{proposal.file}</code>
            <small>
              Tree {proposal.tree.slice(0, 8)} · expires{" "}
              {new Date(notice.expires).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </small>
          </div>
          <div className="merge-body" key={inspecting ? "preview" : page}>
            {inspecting ? (
              <>
                <strong>Combined result</strong>
                <pre tabIndex={0}>
                  <code>{preview || <em>Empty file</em>}</code>
                </pre>
                <p>
                  The batch keeps your choices and all nonconflicting edits. It discards other versions on
                  success. More reviews may follow.
                </p>
              </>
            ) : (
              <>
                <div className="merge-nav">
                  <strong aria-live="polite">
                    Conflict {page + 1} of {notice.count}
                  </strong>
                  {notice.count > 1 && (
                    <>
                      <button
                        className="wb-icon"
                        aria-label="Previous conflict"
                        disabled={!page}
                        onClick={() => go(page - 1)}
                      >
                        <ChevronLeft />
                      </button>
                      <button
                        className="wb-icon"
                        aria-label="Next conflict"
                        disabled={page + 1 === notice.count}
                        onClick={() => go(page + 1)}
                      >
                        <ChevronRight />
                      </button>
                    </>
                  )}
                </div>
                <div className="merge-original">
                  <small>Original lines{above || below ? " · shown in merged context" : ""}</small>
                  {above && <code className="merge-nearby">{above}</code>}
                  <code className="merge-base">{h.base || <em>No lines</em>}</code>
                  {below && <code className="merge-nearby">{below}</code>}
                </div>
                <div className="merge-choices" role="group" aria-label="Choose a version">
                  {option("current", "A · " + proposal.left, h.current)}
                  {option("incoming", "B · " + proposal.right, h.incoming)}
                  {option("both", "Keep both · A then B")}
                  {option("base", "Keep original")}
                </div>
                <small>Choose one version for this conflict. Edits outside it stay in the result.</small>
              </>
            )}
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {proposal && (
        <footer>
          {inspecting ? (
            <>
              <button className="btn" disabled={sending} onClick={() => view(undefined)}>
                Back to edits
              </button>
              <button className="wb-primary" disabled={sending} onClick={() => void submit()}>
                {sending ? "Applying…" : "Use resolution"}
              </button>
            </>
          ) : (
            <>
              <small aria-live="polite">
                {notice.count - pending} of {notice.count} resolved
              </small>
              {pending && picks[page] ? (
                <button className="wb-primary" onClick={() => go(picks.findIndex((p) => !p))}>
                  Next unresolved
                </button>
              ) : (
                <button
                  className="wb-primary"
                  disabled={!!pending}
                  onClick={() => {
                    try {
                      view(resolveHunks(proposal, picks));
                    } catch (err) {
                      fail((err as Error).message);
                    }
                  }}
                >
                  Review result
                </button>
              )}
            </>
          )}
        </footer>
      )}
    </Modal>
  );
}
