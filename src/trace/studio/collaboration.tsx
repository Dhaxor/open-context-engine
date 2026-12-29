import * as React from "react";
import { Check, Send, Users } from "lucide-react";
import type { Contribution, PairView } from "../collaboration";
import "./collaboration.css";

type View = PairView & { ticket?: string; key?: string };
type Action = { op: string; [field: string]: unknown };
type Talk = (change: Action, key?: string) => Promise<View | null>;
export function useConversation(talk: Talk) {
  const [view, display] = React.useState<View | null>(null);
  const [issue, report] = React.useState("");
  const [busy, write] = React.useState(false);
  const wire = React.useRef(talk);
  wire.current = talk;
  const access = React.useRef<string | undefined>(undefined);
  const active = React.useRef(true);
  const fault = React.useRef(0);
  const sequence = React.useRef(0);
  const sending = React.useRef(false);
  const reading = React.useRef(false);
  const send = React.useCallback(async (change: Action) => {
    const poll = change.op === "state";
    if (sending.current || (poll && reading.current)) return false;
    if (poll) reading.current = true;
    else {
      sending.current = true;
      write(true);
      report("");
    }
    const seq = poll ? sequence.current : ++sequence.current;
    try {
      const data = await wire.current(change, access.current);
      if (!active.current) {
        if (data?.ticket || data?.key)
          void wire.current({ op: "stop" }, data.ticket ?? data.key).catch(() => {});
        return false;
      }
      if (seq !== sequence.current) return false;
      access.current = data?.key ?? data?.ticket ?? (data ? access.current : undefined);
      if (fault.current) report("");
      fault.current = 0;
      display(data);
      return true;
    } catch (e) {
      if (!active.current || seq !== sequence.current) return false;
      if (poll) {
        fault.current++;
        if (fault.current >= 3) {
          access.current = undefined;
          display(null);
          report("Collaboration ended or the connection was lost. Ask for a new invitation.");
        } else report("Reconnecting… New messages may be delayed.");
      } else report(e instanceof Error ? e.message : "Check the invitation.");
      return false;
    } finally {
      if (poll) reading.current = false;
      else {
        sending.current = false;
        if (active.current) write(false);
      }
    }
  }, []);
  const linked = !!view;
  React.useEffect(() => {
    if (!linked) return;
    const timer = setInterval(() => void send({ op: "state" }), 1800);
    return () => clearInterval(timer);
  }, [linked, send]);
  React.useEffect(() => {
    active.current = true;
    const end = () => {
      sequence.current++;
      if (access.current) void wire.current({ op: "stop" }, access.current).catch(() => {});
      access.current = undefined;
    };
    window.addEventListener("pagehide", end);
    return () => {
      active.current = false;
      end();
      window.removeEventListener("pagehide", end);
    };
  }, []);
  return { view, issue, busy, send };
}
export type Channel = ReturnType<typeof useConversation>;

export const inviteHint =
  "Share only text you are comfortable sending to this person. No credentials or private paths.";
export const trouble = (issue: string) => (issue ? <p role="alert">{issue}</p> : null);

export function PairFeed({
  channel,
  view,
  host,
  disabled,
  insert,
}: {
  channel: Channel;
  view: Extract<PairView, { state: "active" }>;
  host: boolean;
  disabled?: boolean;
  insert?: (draft: string) => void;
}) {
  const [body, edit] = React.useState("");
  const [proposal, asProposal] = React.useState(false);
  const [recent, posted] = React.useState("");
  const { busy, issue, send } = channel;
  const total = view.work ? view.work.passed + view.work.failed : 0;
  const scroll = React.useRef<HTMLDivElement>(null);
  const shouldScroll = React.useRef(true);
  React.useEffect(() => {
    const el = scroll.current;
    if (el && shouldScroll.current) el.scrollTop = el.scrollHeight;
  }, [view.messages.length]);
  async function mark(item: Contribution, decision: "drafted" | "dismissed") {
    if (decision === "drafted" && (disabled || !insert)) return;
    if (
      (await send({ op: "mark", number: item.number, version: view.version, decision })) &&
      decision === "drafted"
    ) {
      // Keep a pasted suggestion ordinary prompt text. Never expand mentions.
      insert?.(
        "Review this teammate suggestion before acting: " + JSON.stringify(item.text.replaceAll("@", "＠")),
      );
    }
  }
  return (
    <>
      <div className="pair-summary">
        <div>
          <strong>
            <Users aria-hidden size={16} />
            Owner + {view.name}
          </strong>
          <small>
            Until {new Date(view.until).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
          </small>
        </div>
        <p>{view.brief}</p>
        <div className="pair-stats" role="status">
          <span>
            Turn {view.turn} · {view.phase === "waiting" ? "Owner decision needed" : view.phase}
          </span>
          {view.work && <span>{view.work.stage}</span>}
          {total > 0 && (
            <span>
              {view.work!.passed}/{total} checks passed
            </span>
          )}
        </div>
      </div>
      <div
        role="log"
        className="pair-log"
        aria-label="Shared discussion"
        ref={scroll}
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          shouldScroll.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {!view.messages.length && (
          <p>Write a note or discuss the next step. Only the owner can send instructions to the agent.</p>
        )}
        {view.messages.map((m) => (
          <article key={m.number} data-proposal={m.kind === "proposal"}>
            <strong>
              {m.by === "host" ? "Owner" : view.name}{" "}
              <small>{m.kind === "proposal" ? "Proposed instruction" : "Note"}</small>
            </strong>
            <p>{m.text}</p>
            {m.decision ? (
              <small className="pair-result">
                <Check size={16} aria-hidden />
                {m.decision === "drafted" ? "Copied to the owner’s draft" : "Declined by owner"}
              </small>
            ) : (
              host &&
              m.kind === "proposal" && (
                <>
                  <div className="pair-row">
                    <button
                      className="btn"
                      disabled={busy || disabled}
                      onClick={() => void mark(m, "drafted")}
                    >
                      Add to draft
                    </button>
                    <button className="btn" disabled={busy} onClick={() => void mark(m, "dismissed")}>
                      Decline
                    </button>
                  </div>
                  {disabled && (
                    <small>Wait for the current task or clear the command in your composer first.</small>
                  )}
                </>
              )
            )}
          </article>
        ))}
      </div>
      {trouble(issue)}
      <form
        className="pair-compose"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!body.trim() || busy) return;
          if (
            await send({
              op: "post",
              payload: { kind: proposal ? "proposal" : "note", text: body, version: view.version },
            })
          ) {
            edit("");
            posted(proposal ? "Proposal shared" : "Note shared");
            shouldScroll.current = true;
          }
        }}
      >
        <label>
          {proposal ? "Suggested next instruction" : "Shared note"}
          <input
            autoComplete="off"
            maxLength={600}
            value={body}
            placeholder={proposal ? "Ask the owner to review this draft" : "Write to your teammate…"}
            onChange={(e) => {
              edit(e.target.value);
              posted("");
            }}
            disabled={busy}
          />
        </label>
        <div className="pair-row">
          {!host && (
            <label>
              <input
                type="checkbox"
                checked={proposal}
                disabled={busy}
                onChange={(e) => asProposal(e.target.checked)}
              />
              Propose next prompt
            </label>
          )}
          <button className="btn peer-primary" disabled={busy || !body.trim() || view.messages.length >= 50}>
            <Send size={15} aria-hidden />
            {proposal ? "Propose" : "Send note"}
          </button>
        </div>
        <small role="status">
          {view.messages.length}/50 ·{" "}
          {view.messages.length >= 50 ? "Discussion full" : recent || "Messages stay in this room."}
        </small>
      </form>
    </>
  );
}

export function GuestSession({
  invite,
  request,
}: {
  invite: string;
  request: (route: string, body: unknown, key?: string) => Promise<any>;
}) {
  const [name, edit] = React.useState("");
  const channel = useConversation(async (change, key) => {
    if (change.op === "stop") {
      await request("pair/leave", {}, key);
      return null;
    }
    if (change.op === "join") return request("pair/join", { name, invite });
    return request("pair/" + change.op, change.payload ?? {}, key);
  });
  const { view, send, issue, busy } = channel;
  const [left, leave] = React.useState(false);
  return (
    <main className="peer-reader pair-guest">
      <header className="peer-row between">
        <b>
          Trace <span>/</span> Live session
        </b>
        <small>Progress only</small>
      </header>
      <div className="pair-content">
        {left ? (
          <p>Collaboration ended.</p>
        ) : !view ? (
          <form
            className="pair-compose"
            onSubmit={(e) => {
              e.preventDefault();
              void send({ op: "join" });
            }}
          >
            <h1>Plan the next step together</h1>
            <p>
              The owner can see your name and messages. After they confirm your code, you can follow progress
              and propose a prompt. Replies, files and approvals stay in Studio.
            </p>
            <label>
              Display name
              <input maxLength={40} autoComplete="off" value={name} onChange={(e) => edit(e.target.value)} />
            </label>
            <button disabled={!name.trim() || busy} className="btn peer-primary">
              Request access
            </button>
            {trouble(issue)}
          </form>
        ) : (
          <>
            {view.state === "pending" && (
              <>
                <h1>Confirm with the owner</h1>
                <p>
                  Read these digits to the owner over a trusted channel. Wait for them to approve this
                  browser.
                </p>
                <strong className="pair-digits">{view.code}</strong>
                {trouble(issue)}
              </>
            )}
            {view.state === "active" && <PairFeed channel={channel} view={view} host={false} />}
            <div className="pair-row">
              <button
                className="btn"
                disabled={busy}
                onClick={async () => {
                  if (await send({ op: "stop" })) leave(true);
                }}
              >
                Leave session
              </button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
