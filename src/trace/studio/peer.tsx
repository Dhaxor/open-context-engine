import * as React from "react";
import { Download, MessageSquare, ShieldCheck } from "lucide-react";
import { Modal } from "./workbench";
import { ChooseJSON, ReviewLines, Excerpt, locationOf, units } from "./review-lines";
import { readReviewData, saveReviewData } from "./review-io";
import type { ReviewAction, ReviewBoard } from "../review-book";
import type { TraceTransport } from "./transport";
import "./peer.css";
import { LiveHost, SavedDiscussion } from "./live-host";
import type { HostState } from "../live-review";
type Packet = ReviewBoard["packets"][number];
function Thread({
  data,
  row,
  notes,
  toggle,
}: {
  data: ReviewBoard;
  row: Packet;
  notes: Array<{ index: number; body: string; resolved?: boolean }>;
  toggle?: (index: number) => void;
}) {
  return (
    <>
      {notes.map((n) => {
        const line = data.lines[row.anchors[n.index]];
        return (
          <div key={n.index} className="peer-quote">
            <small>{locationOf(line)}</small>
            <Excerpt line={line} />
            <div className="peer-opinion">{n.body}</div>
            {toggle && (
              <div className="peer-row between">
                <span>{n.resolved ? "Resolved" : "Open"}</span>
                <button className="btn" onClick={() => toggle(n.index)}>
                  {n.resolved ? "Reopen" : "Resolve"}
                </button>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
function ViewerLink() {
  return (
    <a className="btn" download="trace-review.html" href="/review.html">
      <Download size={16} />
      Save offline viewer
    </a>
  );
}
export function PeerReview({
  live,
  client,
  id,
  revision,
  close,
}: {
  live?: boolean;
  client: TraceTransport;
  id: string;
  revision: string;
  close: () => void;
}) {
  const [room, pair] = React.useState<HostState>();
  const [group, setGroup] = React.useState(false);
  const [data, set] = React.useState<ReviewBoard>();
  const [tab, go] = React.useState<"select" | "preview" | "saved" | "notes">("select");
  const [forget, ask] = React.useState<{ id: string; version: string }>();
  const [selected, mark] = React.useState(new Set<number>());
  const [error, fail] = React.useState("");
  const [busy, wait] = React.useState(false);
  const controller = React.useRef<AbortController | undefined>(undefined);
  const body = React.useRef<HTMLDivElement>(null);
  const back = (screen: typeof tab) => {
    go(screen);
    fail("");
    ask(undefined);
    set((d) => (d ? { ...d, preview: undefined } : undefined));
  };
  const update = React.useCallback(
    async (change?: ReviewAction) => {
      controller.current?.abort();
      const ctrl = (controller.current = new AbortController());
      wait(true);
      fail("");
      try {
        const next: ReviewBoard = await client.workspace!(
          "peer-review",
          { id, revision, change },
          ctrl.signal,
        );
        if (ctrl.signal.aborted) return;
        set(next);
        ask(undefined);
        if (next.file) {
          saveReviewData(next.file);
          go("saved");
          mark(new Set());
        } else if (!change || change.op === "export") {
          mark(new Set());
          go(next.packets.length ? "notes" : "select");
        } else go("notes");
      } catch (e) {
        if (!ctrl.signal.aborted) fail(e instanceof Error ? e.message : "Review unavailable.");
      } finally {
        if (!ctrl.signal.aborted) wait(false);
      }
    },
    [client, id, revision],
  );
  React.useEffect(() => {
    void update();
    return () => controller.current?.abort();
  }, [update]);
  React.useEffect(() => body.current?.scrollTo(0, 0), [tab, data?.preview, forget]);
  const read = async (file: File) => {
    wait(true);
    const ctrl = (controller.current = new AbortController());
    try {
      const feedback = await readReviewData(file);
      if (!ctrl.signal.aborted) await update({ op: "inspect", file: feedback });
    } catch (e) {
      if (!ctrl.signal.aborted) {
        fail(e instanceof Error ? e.message : "Cannot read feedback.");
        wait(false);
      }
    }
  };
  const preview = data?.preview;
  const reply = data?.packets.find((p) => p.id === preview?.id);
  const chosen = data?.lines.filter((_, i) => selected.has(i)) ?? [];
  const open =
    (data?.packets.flatMap((r) => r.discussion?.threads ?? []).filter((t) => !t.resolved).length ?? 0) +
    (data?.packets.flatMap((r) => r.replies.flatMap((p) => p.notes)).filter((n) => !n.resolved).length ?? 0);
  const toggle = (i: number) => {
    const next = new Set(selected);
    if (next.has(i)) next.delete(i);
    else if (next.size >= 200) {
      fail("Select up to 200 lines.");
      return;
    } else next.add(i);
    mark(next);
    fail("");
  };
  async function invite() {
    const ctrl = (controller.current = new AbortController());
    wait(true);
    fail("");
    try {
      const initial: HostState = await client.workspace!(
        "live-review",
        { id, revision, change: { op: "invite", group, selection: [...selected], source: data!.source } },
        ctrl.signal,
      );
      if (!ctrl.signal.aborted) {
        setGroup(false);
        pair(initial);
      }
    } catch (e) {
      if (!ctrl.signal.aborted) fail(e instanceof Error ? e.message : "Could not invite a reviewer.");
    } finally {
      if (!ctrl.signal.aborted) wait(false);
    }
  }
  if (room)
    return (
      <LiveHost
        initial={room}
        client={client}
        id={id}
        revision={revision}
        lines={chosen}
        close={close}
        finish={() => {
          pair(undefined);
          void update();
        }}
      />
    );
  const title = preview
    ? "Review incoming feedback"
    : forget
      ? "Forget review"
      : tab === "preview"
        ? "Confirm shared lines"
        : tab === "saved"
          ? "Review file ready"
          : "Peer review";
  return (
    <Modal title={title} close={close}>
      <div className="peer-stack peer-panel" ref={body} aria-busy={busy}>
        {!data && !error && <p role="status">Reading the Git snapshot…</p>}
        {data &&
          (forget ? (
            <>
              <h2>Forget review {forget.id.slice(0, 8)}?</h2>
              <p>
                Removes the local record and all saved comments. Future replies will no longer match. Copies
                sent to others are unaffected.
              </p>
            </>
          ) : preview && reply ? (
            <>
              <div className="peer-row between">
                <h2>
                  <bdi>{preview.author}</bdi>
                </h2>
                <span className="mono">{preview.id.slice(0, 8)}</span>
              </div>
              <p>
                Self-reported name. Verify the sender separately. These comments stay outside the conversation
                and cannot run commands.
              </p>
              <Thread data={data} row={reply} notes={preview.notes} />
            </>
          ) : tab === "saved" && data.file ? (
            <>
              <h2>
                {units(data.file.lines.length, "line")} · {data.file.id.slice(0, 8)}
              </h2>
              <p>
                Send the review JSON through a trusted channel. The recipient can open it in their own copy of
                the offline viewer and return a feedback JSON file. Keep the Studio address private.
              </p>
              <div className="peer-row">
                <button className="btn" onClick={() => saveReviewData(data.file!)}>
                  Save review again
                </button>
                <ViewerLink />
              </div>
            </>
          ) : tab === "preview" ? (
            <>
              <h2>
                {chosen.length} selected {chosen.length === 1 ? "line" : "lines"} ·{" "}
                {units(new Set(chosen.map((l) => l.file)).size, "file")}
              </h2>
              <p>
                Only these paths, line numbers and text, a review ID and the file format will leave Studio.
                Check for private information before saving. You can’t revoke a downloaded copy.
              </p>
              {live && (
                <label className="live-opt">
                  <input
                    type="checkbox"
                    checked={group}
                    disabled={busy}
                    onChange={(e) => setGroup(e.target.checked)}
                  />
                  <span>
                    Group review
                    <small>
                      Up to four reviewers can see each other’s names and the full discussion. Confirm each
                      browser separately.
                    </small>
                  </span>
                </label>
              )}
              <ReviewLines lines={chosen} />
            </>
          ) : (
            <>
              <div className="peer-row between">
                <div className="peer-row">
                  <button
                    className="btn"
                    disabled={busy}
                    aria-pressed={tab === "select"}
                    onClick={() => back("select")}
                  >
                    Select lines
                  </button>
                  <button
                    className="btn"
                    disabled={busy}
                    aria-pressed={tab === "notes"}
                    onClick={() => back("notes")}
                  >
                    Feedback · {open} open
                  </button>
                </div>
                <span className="mono">Tree {revision.split(":")[1]?.slice(0, 8)}</span>
              </div>
              {tab === "select" ? (
                <>
                  <p>
                    Select the exact lines to share. The reviewer sees only your excerpts. Include enough
                    context to make each change clear.
                  </p>
                  <div className="peer-row peer-filter">
                    <ShieldCheck size={16} />
                    <small>
                      {units(data.excluded, "file")} and {units(data.hidden, "line")} excluded by privacy,
                      format or size filters
                    </small>
                  </div>
                  {data.lines.length ? (
                    <ReviewLines lines={data.lines} select={toggle} marked={selected} />
                  ) : (
                    <p>No eligible text changes. Refresh Review after editing a file.</p>
                  )}
                </>
              ) : (
                <>
                  <p>
                    Open a returned file to check the author’s notes before importing. Only feedback on this
                    exact revision and selection can be accepted.
                  </p>
                  {!data.packets.length && <p>No selections exported for this version.</p>}
                  {data.packets.map((row) => (
                    <section className="peer-stack peer-replies" key={row.id}>
                      <div className="peer-row between">
                        <b className="mono">
                          {row.id.slice(0, 8)} · {units(row.anchors.length, "line")}
                        </b>
                        <button
                          className="btn"
                          disabled={busy}
                          onClick={() => ask({ id: row.id, version: row.version })}
                        >
                          Forget
                        </button>
                      </div>
                      <details>
                        <summary>Shared lines</summary>
                        <ReviewLines lines={row.anchors.map((i) => data.lines[i])} />
                      </details>
                      <SavedDiscussion
                        row={row}
                        lines={row.anchors.map((i) => data.lines[i])}
                        resolve={(index) => {
                          if (!busy) void update({ op: "resolve", id: row.id, version: row.version, index });
                        }}
                      />
                      {row.replies.map((r) => (
                        <div className="peer-stack" key={r.id}>
                          <div className="peer-row">
                            <MessageSquare size={16} />
                            <bdi>{r.author}</bdi>
                            <small>Self-reported</small>
                          </div>
                          <Thread
                            data={data}
                            row={row}
                            notes={r.notes}
                            toggle={(index) => {
                              if (!busy)
                                void update({
                                  op: "toggle",
                                  id: row.id,
                                  version: row.version,
                                  reply: r.id,
                                  index,
                                });
                            }}
                          />
                        </div>
                      ))}
                    </section>
                  ))}
                  {!!data.archived.length && (
                    <details>
                      <summary>Other revisions · {data.archived.length}</summary>
                      <p>
                        Earlier comments are read-only. Restore the original revision to see the source lines
                        or accept more feedback.
                      </p>
                      {data.archived.map((r) => (
                        <section className="peer-stack peer-replies" key={r.id}>
                          <div className="peer-row between">
                            <code>{r.id.slice(0, 8)}</code>
                            <button
                              className="btn"
                              disabled={busy}
                              onClick={() => ask({ id: r.id, version: r.version })}
                            >
                              Forget
                            </button>
                          </div>
                          <SavedDiscussion row={r} />
                          {r.replies.map((reply) => (
                            <div className="peer-stack" key={reply.id}>
                              <bdi>{reply.author} · Self-reported</bdi>
                              {reply.notes.map((note) => (
                                <div key={note.index} className="peer-quote">
                                  <small>
                                    Excerpt {note.index + 1} · {note.resolved ? "Resolved" : "Open"}
                                  </small>
                                  <span className="peer-opinion">{note.body}</span>
                                </div>
                              ))}
                            </div>
                          ))}
                        </section>
                      ))}
                    </details>
                  )}
                </>
              )}
            </>
          ))}
      </div>
      {error && (
        <div className="peer-error" role="alert">
          {error}
        </div>
      )}
      <footer className="peer-row peer-actions">
        {forget ? (
          <>
            <button disabled={busy} className="btn" onClick={() => back("notes")}>
              Back
            </button>
            <button
              disabled={busy}
              className="btn"
              data-variant="danger"
              onClick={() => update({ op: "forget", ...forget })}
            >
              Forget review
            </button>
          </>
        ) : preview && reply ? (
          <>
            <button className="btn" disabled={busy} onClick={() => back("notes")}>
              Discard
            </button>
            <button
              className="wb-primary"
              disabled={busy}
              onClick={() => update({ op: "accept", file: preview, version: reply.version })}
            >
              Import comments
            </button>
          </>
        ) : tab === "preview" && data ? (
          <>
            <button disabled={busy} className="btn" onClick={() => back("select")}>
              Edit selection
            </button>
            {live && (
              <button disabled={busy} className="btn" onClick={invite}>
                {group ? "Start group review" : "Invite reviewer"}
              </button>
            )}
            <button
              className="wb-primary"
              disabled={busy}
              onClick={() => update({ op: "export", source: data.source, selection: [...selected] })}
            >
              Save review
            </button>
          </>
        ) : tab === "saved" ? (
          <button className="wb-primary" onClick={() => back("notes")}>
            View feedback
          </button>
        ) : tab === "notes" ? (
          <>
            <ViewerLink />
            <ChooseJSON title="Open feedback file" read={read} disabled={busy} />
          </>
        ) : (
          <>
            <button className="btn" disabled={!selected.size || busy} onClick={() => mark(new Set())}>
              Clear
            </button>
            <button className="wb-primary" disabled={!selected.size || busy} onClick={() => back("preview")}>
              Preview selection · {selected.size}
            </button>
          </>
        )}
      </footer>
    </Modal>
  );
}
