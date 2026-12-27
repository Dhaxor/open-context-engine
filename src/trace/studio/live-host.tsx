import * as React from "react";
import { Copy } from "lucide-react";
import type { HostState, Invitation } from "../live-review";
import type { ReviewBoard } from "../review-book";
import { DiscussionView, EndControls, Messages, useRoom } from "./live";
import { Modal } from "./workbench";
import { Excerpt, locationOf, ReviewLines, units } from "./review-lines";
import type { ReviewLine } from "../review-file";
import type { TraceTransport } from "./transport";

function InvitationPanel({
  data,
  room,
  extra = false,
}: {
  data: Invitation;
  room: ReturnType<typeof useRoom>;
  extra?: boolean;
}) {
  const [code, type] = React.useState("");
  const [copied, mark] = React.useState(false);
  const link = React.useRef<HTMLInputElement>(null);
  return (
    <section className="peer-stack live-invite" aria-label="Reviewer invitation">
      {data.state === "inviting" ? (
        <>
          <h2>
            {extra ? "Invite another reviewer" : data.group ? "Start a group review" : "Invite one reviewer"}
          </h2>
          <p>
            Share this single-use link through a private channel. The reviewer needs access to the review
            port. Keep this dialog open and the Studio address private.{" "}
            {data.group && "Every confirmed reviewer sees the selected lines, names and full discussion."}
          </p>
          <div className="peer-row live-link">
            <input
              aria-label="Review link"
              ref={link}
              className="mono"
              readOnly
              value={data.url}
              onFocus={(e) => e.currentTarget.select()}
            />
            <button
              className="btn"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(data.url);
                  mark(true);
                } catch {
                  link.current?.focus();
                  link.current?.select();
                }
              }}
            >
              <Copy size={16} />
              {copied ? "Copied" : "Copy link"}
            </button>
          </div>
        </>
      ) : (
        <>
          <h2>
            Confirm <bdi>{data.name}</bdi>
          </h2>
          <p>
            Ask the reviewer for the six digits on their screen over a trusted channel. This confirms the
            browser. The name is self-reported. {extra && "Sharing includes earlier comments and names."}
          </p>
          <form
            className="peer-row live-verify"
            onSubmit={(e) => {
              e.preventDefault();
              if (code.length === 6) void room.send("approve", { request: data.id, code });
            }}
          >
            <label>
              Reviewer code
              <input
                className="mono"
                autoComplete="off"
                inputMode="numeric"
                placeholder="000 000"
                value={code}
                onChange={(e) => type(e.target.value.replace(/\D/g, "").slice(0, 6))}
              />
            </label>
            <button className="btn peer-primary" disabled={room.busy || code.length !== 6}>
              {extra ? "Admit reviewer" : "Share for 15 minutes"}
            </button>
          </form>
          {room.error && room.failed === "approve" && <p role="alert">{room.error}</p>}
        </>
      )}

      {extra && (
        <div className="peer-row between">
          <small>Invitation expires at {new Date(data.until).toLocaleTimeString()}</small>
          <button
            className="btn"
            disabled={room.busy}
            onClick={() => void room.send("cancel", { id: data.id })}
          >
            {data.state === "pending" ? "Decline request" : "Cancel invitation"}
          </button>
        </div>
      )}
    </section>
  );
}

export function LiveHost({
  initial,
  client,
  id,
  revision,
  lines,
  close,
  finish,
}: {
  initial: HostState;
  client: TraceTransport;
  id: string;
  revision: string;
  lines: ReviewLine[];
  close: () => void;
  finish: () => void;
}) {
  const call = (op: string, payload?: unknown) =>
    client.workspace!(
      "live-review",
      {
        id,
        revision,
        change: {
          op,
          ticket: initial.ticket,
          ...(op === "approve" ? (payload as { code: string; request: string }) : { payload }),
        },
      },
      AbortSignal.timeout(7000),
    );
  const room = useRoom(initial, call, () => call("stop"));
  const data = room.data;
  const panel = React.useRef<HTMLDivElement>(null);
  const members = data?.state === "active" ? data.discussion.reviewers?.length : undefined;
  React.useLayoutEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [data?.state, members]);
  const quit = () => {
    room.end();
    close();
  };
  return (
    <Modal title="Live peer review" close={quit}>
      <div className="peer-stack peer-panel live-panel" ref={panel}>
        {!data ? (
          <>
            <h2>Review closed</h2>
            <p>
              Check the current diff for saved comments. A changed checkout, lost connection or elapsed time
              ends access.
            </p>
          </>
        ) : data.state === "active" ? (
          <DiscussionView data={data} room={room} host>
            {data.invitation && (
              <InvitationPanel key={data.invitation.id} data={data.invitation} room={room} extra />
            )}
          </DiscussionView>
        ) : (
          <>
            <InvitationPanel key={data.id} data={data} room={room} />
            <small>
              {units(lines.length, "line")} · Only these lines and the new discussion will be visible. Copies
              cannot be recalled.
            </small>
            <ReviewLines lines={lines} />
          </>
        )}
      </div>
      <footer className="peer-actions peer-stack">
        {data ? (
          <EndControls data={data} leave={room.end} host />
        ) : (
          <button className="btn" onClick={finish}>
            View feedback
          </button>
        )}
      </footer>
    </Modal>
  );
}

export function SavedDiscussion({
  row,
  lines,
  resolve,
}: {
  row: Pick<ReviewBoard["packets"][number], "discussion">;
  lines?: ReviewLine[];
  resolve?: (index: number) => void;
}) {
  const d = row.discussion;
  if (!d) return null;
  return (
    <div className="peer-stack">
      <small>
        {d.reviewers ? (
          <>
            {d.reviewers.length} reviewers · <bdi>{d.reviewers.join(", ")}</bdi>
          </>
        ) : (
          <>
            Live review with <bdi>{d.reviewer}</bdi>
          </>
        )}{" "}
        · Code confirmed
      </small>
      {!d.threads.length && <p>No comments saved.</p>}
      {d.threads.map((t) => {
        const line = lines?.[t.index];
        return (
          <section key={t.index} className="peer-stack live-saved">
            <small>{line ? locationOf(line) : "Excerpt " + (t.index + 1)}</small>
            {line && <Excerpt line={line} />}
            <Messages thread={t} discussion={d} />
            <div className="peer-row between">
              <small>{t.resolved ? "Resolved" : "Open"}</small>
              {resolve && (
                <button className="btn" onClick={() => resolve(t.index)}>
                  {t.resolved ? "Reopen" : "Resolve"}
                </button>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
