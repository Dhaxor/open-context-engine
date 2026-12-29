import * as React from "react";
import { MessageCircle, RefreshCw } from "lucide-react";
import type { CommentSource, CommentReview, CommentTarget } from "../issue-comments";
import type { TraceTransport } from "./transport";
import { Modal } from "./workbench";

// Keep drafts local. A ticket never follows a change to tracker, recipient or body.
export function CommentDialog({ client, close }: { client: TraceTransport; close: () => void }) {
  const [sources, load] = React.useState<CommentSource[]>([]);
  const [targets, list] = React.useState<CommentTarget[]>([]);
  const [source, choose] = React.useState("");
  const [ref, select] = React.useState("");
  const [text, edit] = React.useState("");
  const [review, inspect] = React.useState<CommentReview>();
  const [sent, receipt] = React.useState("");
  const [error, fail] = React.useState("");
  const [busy, wait] = React.useState("");
  const lifetime = React.useRef(new AbortController());
  const command = (change: object) =>
    client.workspace!("issue-comments", { change }, lifetime.current.signal);
  const run = async (label: string, op: () => Promise<void>) => {
    if (busy) return;
    wait(label);
    fail("");
    try {
      await op();
    } catch (e) {
      inspect(undefined);
      fail(e instanceof Error ? e.message : "Could not verify this issue.");
    } finally {
      wait("");
    }
  };
  React.useEffect(() => {
    const ctrl = (lifetime.current = new AbortController());
    void run("Reading connected trackers…", async () => {
      const entries: CommentSource[] = await command({ op: "sources" });
      if (!entries.length) throw Error("No write-enabled trackers are connected.");
      if (!ctrl.signal.aborted) load(entries);
    });
    return () => ctrl.abort();
  }, [client]);
  const target = targets.find((t) => t.ref === ref);
  function fetchIssues(id: string) {
    choose(id);
    select("");
    list([]);
    inspect(undefined);
    fail("");
    if (id) void run("Checking open issues…", async () => list(await command({ op: "list", source: id })));
  }
  const posting = busy === "Posting comment…";
  return (
    <Modal
      title="Issue comment"
      close={() => {
        if (!posting) close();
      }}
    >
      <div className="wb-form engineering">
        {sent ? (
          <p role="status">Posted to {sent}.</p>
        ) : review ? (
          <>
            <div className="eng-project">
              <MessageCircle />
              <strong>
                {review.source.tracker} · {review.target.ref}
              </strong>
              <small>{review.source.label}</small>
            </div>
            <section>
              <strong>{review.target.title}</strong>
              <small>Last updated {new Date(review.target.updated).toLocaleString()}</small>
              <p className="run-details">{review.text}</p>
            </section>
            <p>
              This comment will be visible to people who can read the issue. Trace will check the current
              version again before posting. Review expires at {new Date(review.expires).toLocaleTimeString()}.
            </p>
          </>
        ) : (
          <>
            <label>
              Destination
              <select value={source} onChange={(e) => fetchIssues(e.target.value)} disabled={!!busy}>
                <option value="">Choose a connected tracker</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.tracker} · {s.label}
                  </option>
                ))}
              </select>
            </label>
            {source && (
              <>
                <div className="eng-row">
                  <small>
                    {busy
                      ? "Recent issues"
                      : targets.length
                        ? targets.length + " recent open issues"
                        : "No eligible issues"}
                  </small>
                  <button className="btn" onClick={() => fetchIssues(source)} disabled={!!busy}>
                    <RefreshCw />
                    Refresh
                  </button>
                </div>
                {!!targets.length && (
                  <label>
                    Issue
                    <select value={ref} onChange={(e) => select(e.target.value)} disabled={!!busy}>
                      <option value="">Choose an issue</option>
                      {targets.map((t) => (
                        <option key={t.ref} value={t.ref}>
                          {t.ref} · {t.title}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {target && (
                  <strong>
                    {target.ref} · {target.title}
                  </strong>
                )}
              </>
            )}
            <label>
              Comment
              <textarea
                rows={5}
                maxLength={2000}
                value={text}
                onChange={(e) => edit(e.target.value)}
                placeholder="What changed? What did you verify?"
                disabled={!!busy}
              />
            </label>
            <small>
              {text.length} / 2,000 · Plain text only. Avoid private details, mentions, links and tracker
              commands.
            </small>
          </>
        )}
        {busy && <p role="status">{busy}</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        {sent ? (
          <button className="wb-primary" onClick={close}>
            Done
          </button>
        ) : review ? (
          <>
            <button className="btn" disabled={!!busy} onClick={() => inspect(undefined)}>
              Edit
            </button>
            <button
              className="wb-primary"
              disabled={!!busy}
              onClick={() =>
                void run("Posting comment…", async () => {
                  const result = await command({ op: "post", ticket: review.ticket, approved: true });
                  if (!result?.posted || result.ref !== review.target.ref)
                    throw Error("Check the issue directly before retrying.");
                  receipt(review.source.tracker + " · " + review.target.ref);
                })
              }
            >
              Post to {review.source.tracker}
            </button>
          </>
        ) : (
          <>
            <button className="btn" onClick={close}>
              Cancel
            </button>
            <button
              className="wb-primary"
              disabled={!!busy || !target || !text.trim()}
              onClick={() =>
                target &&
                void run("Preparing review…", async () =>
                  inspect(await command({ op: "review", source, ref, version: target.version, text })),
                )
              }
            >
              Review comment
            </button>
          </>
        )}
      </footer>
    </Modal>
  );
}
