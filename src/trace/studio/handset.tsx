import * as React from "react";
import { createRoot } from "react-dom/client";
import { Check, GitPullRequest, Monitor, Radio, ShieldCheck, Unplug } from "lucide-react";
import type { PhoneSnapshot } from "../phone";
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "./styles.css";
import "./handset.css";

const invite = new URLSearchParams(location.hash.slice(1)).get("invite");
history.replaceState(null, "", "/");
const phases = {
  thinking: "Thinking",
  idle: "Idle",
  retrieving: "Finding context",
  "calling-tool": "Using tools",
  "awaiting-approval": "Needs a decision",
  interrupted: "Interrupted",
};
const remaining = (until: number) => {
  const seconds = Math.ceil(Math.max(0, until - Date.now()) / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
};
type Live = Extract<PhoneSnapshot, { state: "active" }>;
function Proposal({
  edit,
  disabled,
  decide,
}: {
  edit: NonNullable<Live["edit"]>;
  disabled: boolean;
  decide: (choice: "allow" | "deny") => void;
}) {
  const [confirm, ask] = React.useState(false);
  return (
    <section className="hand-proposal">
      <div className="hand-row">
        <b>
          <GitPullRequest size={16} /> Replace once
        </b>
        <span className="mono">{remaining(edit.until)}</span>
      </div>
      <code>{edit.path}</code>
      <div className="hand-patch">
        <div>
          <small>Before</small>
          <pre>{edit.before}</pre>
        </div>
        <div>
          <small>After</small>
          <pre>{edit.after || "∅  Remove matched text"}</pre>
        </div>
      </div>
      {confirm && <p role="status">Allow this exact replacement once? Future edits still need approval.</p>}
      <div className="hand-decisions">
        <button disabled={disabled} onClick={() => (confirm ? ask(false) : decide("deny"))}>
          {confirm ? "Back" : "Decline"}
        </button>
        <button
          className="hand-primary"
          disabled={disabled || Date.now() >= edit.until}
          onClick={() => (confirm ? decide("allow") : ask(true))}
        >
          {confirm ? "Confirm edit" : "Allow once"}
        </button>
      </div>
    </section>
  );
}
function Progress({
  data,
  disabled,
  decide,
}: {
  data: Live;
  disabled: boolean;
  decide: (choice: "allow" | "deny") => void;
}) {
  return (
    <>
      <section className="hand-heading">
        <div className="hand-row">
          <small className="mono">TURN {data.turn}</small>
          <small>Ends in {remaining(data.until)}</small>
        </div>
        <h1>{phases[data.phase]}</h1>
      </section>
      {data.work && (
        <section className="hand-work">
          <div className="hand-row">
            <h2>Task · {data.work.stage}</h2>
            <small>{data.work.needsReview ? "Review in Studio" : "Worktree"}</small>
          </div>
          {data.work.passed + data.work.failed > 0 && (
            <p>
              {data.work.passed} checks passed · {data.work.failed} failed
            </p>
          )}
        </section>
      )}
      {data.edit && <Proposal key={data.edit.ticket} edit={data.edit} disabled={disabled} decide={decide} />}
      {data.desktop && (
        <div className="hand-inline">
          <Monitor size={20} />
          Check Studio on your computer for this request.
        </div>
      )}
      {data.answer && (
        <section>
          <h2>Latest response</h2>
          <p className="hand-answer">{data.answer}</p>
        </section>
      )}
      <section className="hand-stats" aria-label="Since connecting">
        <div>
          <small>Tool calls</small>
          <b>{data.tools}</b>
        </div>
        <div>
          <small>Edits</small>
          <b>{data.changes}</b>
        </div>
        <div>
          <small>Tokens</small>
          <b>{(data.input + data.output).toLocaleString()}</b>
        </div>
      </section>
      <section>
        <div className="hand-row">
          <h2>Activity</h2>
          <small>Since pairing</small>
        </div>
        <ol>
          {data.activity.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ol>
      </section>
      <small className="hand-inline">
        <ShieldCheck size={16} />
        Live status{data.monitor ? " · Reconnect until expiry" : ""}
        {data.answers ? " · Replies" : ""}
        {data.edits ? " · Edit decisions" : ""}
      </small>
    </>
  );
}

function Phone() {
  const [device, name] = React.useState("");
  const [view, show] = React.useState<PhoneSnapshot>();
  const [offline, disconnect] = React.useState(false);
  const [ended, end] = React.useState(!invite);
  const [notice, say] = React.useState("");
  const [busy, wait] = React.useState(false);
  const key = React.useRef("");
  const backgroundUntil = React.useRef(0);
  const current = React.useRef<AbortController | undefined>(undefined);
  const last = React.useRef(0);
  const stop = React.useCallback((message: string) => {
    current.current?.abort();
    current.current = undefined;
    key.current = "";
    backgroundUntil.current = 0;
    show(undefined);
    end(true);
    say(message);
    disconnect(false);
  }, []);
  const send = React.useCallback(
    async (route: "join" | "state" | "decide", body: object = {}) => {
      if (route === "state" && (current.current || !key.current)) return;
      const ctrl = new AbortController();
      current.current?.abort();
      current.current = ctrl;
      if (route !== "state") {
        wait(true);
        say("");
      }
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch("/" + route, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(key.current ? { Authorization: "Bearer " + key.current } : {}),
          },
          body: JSON.stringify(body),
          credentials: "omit",
          redirect: "error",
          signal: ctrl.signal,
        });
        const data = await res.json();
        if (current.current !== ctrl) return;
        if (res.status === 409) {
          say("This request changed. Check the current decision on desktop.");
          show(undefined);
          disconnect(true);
          return;
        }
        if (!res.ok) return stop("The invitation or connection has ended. Pair again from Studio.");
        // The phone and Studio may have different wall clocks. The server
        // enforces expiry independently of this display-only adjustment.
        const skew = Date.now() - data.serverTime;
        data.until += skew;
        if (data.edit) data.edit.until += skew;
        if (route === "join") {
          key.current = data.key;
          show({ state: "pending", code: data.code, until: data.until });
        } else if (data.state === "pending" || data.state === "active") show(data);
        else return stop("Connection ended.");
        backgroundUntil.current = data.monitor === true ? data.until : 0;
        last.current = Date.now();
        disconnect(document.hidden);
        if (route === "decide") say("Decision received.");
      } catch {
        if (current.current !== ctrl) return;
        if (!key.current)
          return stop("Couldn’t reach Studio. Check the private connection and create another invitation.");
        if (route === "decide") say("Decision unconfirmed. Check Studio before trying again.");
        disconnect(true);
      } finally {
        clearTimeout(timer);
        if (current.current === ctrl) {
          current.current = undefined;
          wait(false);
        }
      }
    },
    [stop],
  );
  const leave = React.useCallback(() => {
    if (key.current)
      void fetch("/leave", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key.current },
        credentials: "omit",
        redirect: "error",
        body: "{}",
        keepalive: true,
      }).catch(() => {});
    stop("Disconnected. Pair again from Studio.");
  }, [stop]);
  React.useEffect(() => {
    const tick = () => {
      if (!key.current) return;
      if (Date.now() - last.current >= 25000 && Date.now() >= backgroundUntil.current)
        return stop("Connection timed out. Pair again from Studio.");
      if (!document.hidden) void send("state");
    };
    const visibility = () => {
      if (!key.current) return;
      disconnect(true);
      if (!document.hidden) tick();
    };
    const timer = setInterval(tick, 1500);
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [send, leave, stop]);
  const live = !offline && view?.state === "active";
  return (
    <main className="handset">
      <header className="hand-row">
        <b>
          <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M2 5h20M2 12h14M2 19h8" fill="none" stroke="currentColor" strokeWidth="3.5" />
          </svg>
          Trace
        </b>
        {live ? (
          <span className="hand-live">
            <Radio size={16} />
            Live
          </span>
        ) : (
          <small>Phone access</small>
        )}
      </header>
      {ended ? (
        <section className="hand-heading">
          <Unplug />
          <h1>Not connected</h1>
          <p role="status">{notice || "Open Phone access in Studio and scan a new invitation."}</p>
        </section>
      ) : (
        <>
          {notice && (
            <p className="hand-message" role="status">
              {notice}
            </p>
          )}
          {offline ? (
            <p role="status">Reconnecting… Decisions are unavailable.</p>
          ) : !view ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (device.trim() && !busy) void send("join", { invite, device: device.trim() });
              }}
            >
              <h1>Pair with Studio</h1>
              <p>
                Give this phone a name you’ll recognize on your computer. Then compare the codes on both
                screens.
              </p>
              <label>
                Device name
                <input
                  required
                  maxLength={36}
                  placeholder="My phone"
                  value={device}
                  pattern="[\\p{L}\\p{N} ._\\(\\)\\-]+"
                  onChange={(e) => name(e.target.value)}
                />
              </label>
              <button className="hand-primary" disabled={busy || !device.trim()}>
                Request access
              </button>
            </form>
          ) : view.state === "pending" ? (
            <section className="hand-heading">
              <h1>Compare the codes</h1>
              <output className="mono" aria-label="Comparison code">
                {view.code.slice(0, 3)} {view.code.slice(3)}
              </output>
              <p>Confirm in Studio only if both numbers match.</p>
              <small>Waiting for approval · {remaining(view.until)}</small>
            </section>
          ) : (
            <Progress
              data={view}
              disabled={busy}
              decide={(decision) => void send("decide", { decision, ticket: view.edit?.ticket })}
            />
          )}
          {(view || offline) && (
            <button onClick={leave}>
              <Unplug size={16} /> Disconnect
            </button>
          )}
          {live && (
            <small>
              <Check size={14} /> Access ends after 25 seconds offline or in the background.
            </small>
          )}
        </>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Phone />);
