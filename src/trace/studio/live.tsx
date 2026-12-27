import * as React from "react";
import { MessagesSquare, ArrowDown, Check, CornerDownRight, UserPlus } from "lucide-react";
import type { LiveState } from "../live-review";
import type { Discussion } from "../review-book";
import { ReviewLines, Excerpt, locationOf, units } from "./review-lines";
import "./live.css";

type Operation = "post" | "resolve" | "approve" | "add" | "remove" | "cancel";
type Request = (op: "state" | Operation, payload?: unknown) => Promise<LiveState | { state: "unchanged" }>;
export function useRoom(initial: LiveState, request: Request, leave: () => Promise<unknown>) {
  const [data, set] = React.useState<LiveState | null>(initial);
  const [error, fail] = React.useState("");
  const [busy, wait] = React.useState(false);
  const [failed, issue] = React.useState<Operation>();
  const controller = React.useRef({ active: true, epoch: 0, sending: false });
  const cursor = React.useRef<{ version?: string; presence?: string }>({});
  const remember = (next: LiveState) => {
    cursor.current = next.state === "active" ? { version: next.version, presence: next.presence } : {};
    set(next);
  };
  const api = React.useRef({ request, leave });
  api.current = { request, leave };
  const end = React.useCallback(() => {
    const current = controller.current;
    if (!current.active) return;
    current.active = false;
    set(null);
    void api.current.leave().catch(() => {});
  }, []);
  React.useEffect(() => {
    const current = controller.current;
    let reading = false;
    async function poll() {
      if (reading || !current.active || current.sending) return;
      const epoch = current.epoch;
      reading = true;
      try {
        const next = await api.current.request("state", cursor.current);
        if (current.active && epoch === current.epoch && next.state !== "unchanged") {
          remember(next);
        }
      } catch {
        if (current.active && epoch === current.epoch) end();
      } finally {
        reading = false;
      }
    }
    const timer = setInterval(poll, 1250);
    window.addEventListener("pagehide", end);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", end);
      end();
    };
  }, [end]);
  async function send(op: Operation, payload: unknown) {
    const current = controller.current;
    if (current.sending || !current.active) return false;
    current.sending = true;
    current.epoch++;
    fail("");
    wait(true);
    try {
      const next = await api.current.request(op, payload);
      if (next.state === "unchanged") return false;
      if (current.active) {
        remember(next);
      }
      return true;
    } catch (e) {
      issue(op);
      fail(e instanceof Error ? e.message : "Could not save comment.");
      return false;
    } finally {
      current.sending = false;
      wait(false);
    }
  }
  return { data, error, failed, send, busy, end };
}
type Room = ReturnType<typeof useRoom>;
type Thread = Discussion["threads"][number];
export function Messages({ thread, discussion }: { thread: Thread; discussion: Discussion }) {
  return (
    <div className="live-messages peer-stack" role="log" aria-label="Discussion">
      {thread.messages.map((message, i) => (
        <div key={i} className="peer-stack live-message">
          <div className="peer-row">
            {i > 0 && <CornerDownRight size={14} />}
            <strong>
              <bdi>
                {message.by === "host"
                  ? "Author"
                  : message.slot === undefined
                    ? discussion.reviewer
                    : (discussion.reviewers?.[message.slot] ?? "Reviewer")}
              </bdi>
            </strong>
            {message.by === "guest" && (
              <small>Reviewer{message.slot !== undefined ? " #" + (message.slot + 1) : ""}</small>
            )}
            <time className="mono" dateTime={new Date(message.at).toISOString()}>
              {new Date(message.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </time>
          </div>
          <bdi>{message.body}</bdi>
        </div>
      ))}
    </div>
  );
}
function Reviewers({
  data,
  room,
  host,
  children,
}: {
  data: Extract<LiveState, { state: "active" }>;
  room: Room;
  host: boolean;
  children?: React.ReactNode;
}) {
  const names = data.discussion.reviewers;
  const online = data.online;
  if (!names || !online) return null;
  return (
    <div className="peer-stack live-roster">
      <details>
        <summary>
          Reviewers · {online.length} online <span>{host ? "Manage access" : "View group"}</span>
        </summary>
        <div className="live-people">
          <ul>
            {names.map((name, slot) => {
              const present = online.includes(slot);
              return (
                <li className="peer-row" key={slot}>
                  <span className="mono live-number">#{slot + 1}</span>
                  <bdi>{name}</bdi>
                  {data.self === slot && <small>You</small>}
                  <small className="live-status" data-online={present}>
                    {present ? "Online" : "Left"}
                  </small>
                  {host && present && (
                    <button
                      type="button"
                      className="btn"
                      disabled={room.busy}
                      aria-label={"Remove " + name}
                      onClick={() => void room.send("remove", { slot })}
                    >
                      Remove
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {host &&
            !data.invitation &&
            (names.length >= 4 ? (
              <small>Four browsers have joined. Start a new review to invite others.</small>
            ) : (
              <button
                type="button"
                className="btn"
                disabled={room.busy}
                onClick={() => void room.send("add", {})}
              >
                <UserPlus size={16} />
                Invite another
              </button>
            ))}
        </div>
      </details>
      {children}
    </div>
  );
}

export function DiscussionView({
  data,
  room,
  host,
  children,
}: {
  children?: React.ReactNode;
  data: Extract<LiveState, { state: "active" }>;
  room: Room;
  host: boolean;
}) {
  const { lines, discussion, version } = data;
  const { threads, reviewer } = discussion;
  const [index, select] = React.useState(0);
  const [drafts, update] = React.useState<Record<number, string>>({});
  const line = lines[index],
    thread = threads.find((t) => t.index === index);
  const body = drafts[index] ?? "";
  const open = threads.filter((t) => !t.resolved);
  const feed = React.useRef<HTMLDivElement>(null);
  const code = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [index, thread?.messages.length]);
  function jump() {
    const i = open.findIndex((t) => t.index === index);
    const next = open[(i + 1) % open.length].index;
    select(next);
    code.current?.querySelectorAll(".peer-pick")[next]?.scrollIntoView({ block: "nearest" });
  }
  return (
    <div className="peer-stack live-content">
      <div className="peer-row between">
        <div className="peer-row">
          <span className="live-badge">
            <MessagesSquare size={16} />
            Live
          </span>
          <bdi>{discussion.reviewers ? "Group review" : host ? reviewer : "Connected to author"}</bdi>
        </div>
        <div className="peer-row">
          <small>
            {units(lines.length, "line")} · {open.length} open
          </small>
          {open.length > 0 && (
            <button className="btn" onClick={jump}>
              Next open
              <ArrowDown size={14} />
            </button>
          )}
        </div>
      </div>
      <Reviewers data={data} room={room} host={host}>
        {children}
      </Reviewers>
      <div className="live-grid">
        <div ref={code} className="live-excerpts">
          <ReviewLines
            lines={lines}
            choose={select}
            current={index}
            marked={new Set(threads.map((t) => t.index))}
          />
        </div>
        <div className="peer-stack live-notes">
          <div className="peer-quote">
            <small>{locationOf(line)}</small>
            <Excerpt line={line} />
          </div>
          {thread ? (
            <>
              <div ref={feed} className="live-feed" tabIndex={0} aria-label="Thread messages" role="region">
                <Messages thread={thread} discussion={discussion} />
              </div>
              <div className="peer-row between">
                <small>{thread.resolved ? "Resolved" : "Open thread"}</small>
                {host && (
                  <button
                    className="btn"
                    disabled={room.busy}
                    onClick={() => void room.send("resolve", { version, index })}
                  >
                    {!thread.resolved && <Check size={14} />}
                    {thread.resolved ? "Reopen" : "Resolve"}
                  </button>
                )}
              </div>
            </>
          ) : (
            <p>Select a line to start a discussion.</p>
          )}
          {!thread?.resolved && (
            <form
              className="peer-stack"
              onSubmit={async (e) => {
                e.preventDefault();
                if (await room.send("post", { version, index, body }))
                  update((prev) => (prev[index] === body ? { ...prev, [index]: "" } : prev));
              }}
            >
              <label>
                {thread ? "Reply" : "Comment"}
                <textarea
                  rows={3}
                  maxLength={1000}
                  value={body}
                  onChange={(e) => update({ ...drafts, [index]: e.target.value })}
                  placeholder="Discuss this line…"
                />
              </label>
              <div className="peer-row between">
                <small className="mono">{body.length} / 1000</small>
                <button className="btn peer-primary" disabled={room.busy || !body.trim()}>
                  {thread ? "Send reply" : "Send comment"}
                </button>
              </div>
            </form>
          )}
          {room.error && room.failed !== "approve" && <p role="alert">{room.error}</p>}
        </div>
      </div>
      <small>
        Comments are saved in the author’s local review history. They stay outside the agent conversation.
      </small>
    </div>
  );
}
export function EndControls({ data, leave, host }: { data: LiveState; leave: () => void; host: boolean }) {
  return (
    <div className="peer-row between live-end">
      <small>
        {data.state === "active" ? "Review ends" : "Invitation expires"} at{" "}
        {new Date(data.until).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })}
      </small>
      <button className="btn" data-variant="danger" onClick={leave}>
        {host ? "End review" : "Leave review"}
      </button>
    </div>
  );
}
