import * as React from "react";
import { ArrowLeft, MessageSquarePlus, Check } from "lucide-react";
import { reviewLines, type PullReview, type InlineReview, type ReviewEvent } from "../pull-review";
import type { StudioHost, TraceTransport } from "./transport";
import { Modal } from "./workbench";

const labels = { COMMENT: "Comment", APPROVE: "Approve", REQUEST_CHANGES: "Request changes" };
export function ReviewPull({
  client,
  repo,
  pull,
  host,
  back,
  close,
}: {
  client: TraceTransport;
  repo: string;
  pull: PullReview;
  host: StudioHost;
  back: () => void;
  close: () => void;
}) {
  const [active, focus] = React.useState(0);
  const [nav, showNav] = React.useState(false);
  const [event, choose] = React.useState<ReviewEvent>("COMMENT");
  const [body, edit] = React.useState("");
  const [notes, save] = React.useState<InlineReview[]>([]);
  const [waiting, wait] = React.useState(false);
  const [sent, posted] = React.useState<number>();
  const [error, fail] = React.useState("");
  const [warning, warn] = React.useState("");
  const file = pull.files[active];
  const lines = React.useMemo(() => reviewLines(file?.patch ?? ""), [file]);
  const frozen = waiting || !!sent || !!error;
  const unsent = !sent && (body.trim() || notes.length);
  async function leave(action: () => void) {
    if (
      !waiting &&
      (!unsent || (await host.confirm("Discard your unsent review of " + repo + "#" + pull.number + "?")))
    )
      action();
  }
  async function send() {
    const target = repo + "#" + pull.number;
    if (
      frozen ||
      !body.trim() ||
      !(await host.confirm(
        labels[event] +
          " on " +
          target +
          " at " +
          pull.head.slice(0, 12) +
          "? GitHub will receive this summary and " +
          notes.length +
          " inline comment(s) under your account.\n\n" +
          body.trim(),
      ))
    )
      return;
    wait(true);
    try {
      const result = await client.workspace!("github", {
        control: "sendReview",
        number: pull.number,
        ticket: pull.ticket,
        head: pull.head,
        base: pull.base,
        event,
        body,
        comments: notes,
        confirm: target,
      });
      posted(result.id);
    } catch (e) {
      fail(e instanceof Error ? e.message : "Review not confirmed. Check GitHub before retrying.");
    } finally {
      wait(false);
    }
  }
  async function annotate(line: number, side: "LEFT" | "RIGHT") {
    const old = notes.find((n) => n.path === file.path && n.line === line && n.side === side);
    const result = await host.ask(
      (old ? "Edit comment or clear to remove" : "Comment") +
        " · " +
        file.path +
        " · " +
        (side === "RIGHT" ? "new" : "old") +
        " line " +
        line,
      old?.body,
    );
    if (result === null) return;
    if (result.length > 4000) {
      warn("Use at most 4,000 characters per comment.");
      return;
    }
    warn("");
    const rest = notes.filter((n) => n !== old);
    save(result.trim() ? [...rest, { path: file.path, line, side, body: result.trim() }] : rest);
  }
  return (
    <Modal wide title={repo + " #" + pull.number + " · " + pull.title} close={() => void leave(close)}>
      <div className="sc-toolbar pr-toolbar">
        <button className="btn" disabled={waiting} onClick={() => void leave(back)}>
          <ArrowLeft /> Pull requests
        </button>
        <code>
          {pull.branch} → {pull.target} · {pull.head.slice(0, 10)}
        </code>
        <button className="btn sc-browse" aria-expanded={nav} onClick={() => showNav(!nav)}>
          Files · {pull.count}
        </button>
        <small>{notes.length} inline</small>
      </div>
      {warning && <p role="alert">{warning}</p>}
      {error ? (
        <p className="sc-note" role="alert">
          {error}
        </p>
      ) : sent ? (
        <p className="sc-note" role="status">
          <Check /> Review sent · {sent}
        </p>
      ) : (
        (!pull.complete || pull.draft) && (
          <p className="sc-note">
            {pull.draft ? "Draft pull request. " : ""}
            {!pull.complete ? "Partial diff. Some files or changes have no preview. " : ""}Approval
            unavailable.
          </p>
        )
      )}
      <div className="sc-layout">
        <aside data-expanded={nav}>
          <h3>
            Changed files<span>{pull.count}</span>
          </h3>
          {pull.files.map((row, i) => (
            <div key={row.path} className="sc-change" data-selected={i === active}>
              <button
                aria-pressed={active === i}
                onClick={() => {
                  focus(i);
                  showNav(false);
                }}
              >
                <span>
                  {row.path}
                  <small>
                    {row.status} · +{row.additions} −{row.deletions}
                    {notes.some((n) => n.path === row.path) ? " · commented" : ""}
                  </small>
                </span>
              </button>
            </div>
          ))}
        </aside>
        <div className="sc-view">
          <div className="sc-file">
            <strong>{file?.path ?? "No patch available"}</strong>
            <small>{file?.previous ? "From " + file.previous : file?.status}</small>
          </div>
          <div className="sc-patch" key={active}>
            {file?.patch ? (
              <div className="review-body pr-lines">
                {lines.map((row, i) => {
                  const note = notes.find(
                    (n) => n.path === file.path && n.side === row.side && n.line === row.line,
                  );
                  return (
                    <React.Fragment key={i}>
                      <div className={row.kind}>
                        {row.side ? (
                          <button
                            aria-label={
                              "Comment on " + (row.side === "LEFT" ? "old" : "new") + " line " + row.line
                            }
                            disabled={frozen || (!note && notes.length >= 20)}
                            onClick={() => void annotate(row.line!, row.side!)}
                          >
                            <MessageSquarePlus />
                            {row.line}
                          </button>
                        ) : (
                          <span />
                        )}
                        {row.text}
                      </div>
                      {note && <div className="pr-comment">{note.body}</div>}
                    </React.Fragment>
                  );
                })}
              </div>
            ) : (
              <p>
                {file?.protected
                  ? "Protected path. Review locally."
                  : "GitHub did not supply a viewable text patch within the size limit."}
              </p>
            )}
          </div>
        </div>
      </div>
      <footer className="sc-commit pr-send">
        <select
          disabled={frozen}
          aria-label="Review action"
          value={event}
          onChange={(e) => choose(e.target.value as ReviewEvent)}
        >
          <option value="COMMENT">Comment</option>
          <option value="REQUEST_CHANGES">Request changes</option>
          <option value="APPROVE" disabled={!pull.complete || pull.draft}>
            Approve
          </option>
        </select>
        <textarea
          readOnly={frozen}
          rows={2}
          aria-label="Review summary"
          maxLength={10000}
          value={body}
          placeholder="Summarize your review for GitHub"
          onChange={(e) => edit(e.target.value)}
        />
        <button
          className="btn"
          data-variant="primary"
          disabled={frozen || !body.trim()}
          onClick={() => void send()}
        >
          {waiting ? "Submitting…" : sent ? "Sent" : "Submit review"}
        </button>
      </footer>
    </Modal>
  );
}
