import * as React from "react";
import qrcode from "qrcode-generator";
import { Check, Copy, ShieldCheck, Smartphone } from "lucide-react";
import type { PhonePanel, PhoneAction } from "../phone";
import { Modal } from "./workbench";
import type { TraceTransport } from "./transport";
import "./observer-panel.css";

const names = { inviting: "Waiting for phone", pending: "Compare codes", active: "Phone connected" };
export function PhoneIndicator({ state, open }: { state: PhonePanel["state"]; open: () => void }) {
  return state === "off" ? null : (
    <button className="observer-indicator" onClick={open}>
      <Smartphone size={16} />
      {names[state]}
      <span>Manage</span>
    </button>
  );
}

function Invitation({ url }: { url: string }) {
  const image = React.useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    return qr.createDataURL(5);
  }, [url]);
  const [copy, notice] = React.useState("");
  return (
    <>
      <div className="observer-code">
        <img className="phone-qr" src={image} alt="One-use phone invitation" />
        <code>{new URL(url).origin}</code>
      </div>
      <p>
        Scan with your phone on the private network. Treat this single-use link as private. Confirm the
        matching code here before sharing anything.
      </p>
      {url.startsWith("http://") && (
        <small>Loopback address. A second device needs a local tunnel to this same port.</small>
      )}
      <div className="observer-buttons">
        <button
          className="btn"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(url);
              notice("Link copied.");
            } catch {
              notice("Clipboard blocked. Scan the QR instead.");
            }
          }}
        >
          <Copy /> Copy invitation
        </button>
        <small role="status">{copy}</small>
      </div>
    </>
  );
}
function Consent({
  panel,
  here,
  busy,
  apply,
}: {
  panel: Extract<PhonePanel, { state: "pending" }>;
  here: boolean;
  busy: boolean;
  apply: (a: PhoneAction) => void;
}) {
  const [matched, match] = React.useState(false);
  const [edits, edit] = React.useState(false);
  const [monitor, follow] = React.useState(false);
  const [answers, answer] = React.useState(false);
  const [minutes, limit] = React.useState(15);
  return (
    <>
      <div className="observer-code">
        Compare with <bdi>{panel.device}</bdi>
        <output aria-label="Comparison code">
          {panel.code.slice(0, 3)} {panel.code.slice(3)}
        </output>
      </div>
      <p>
        The device name is self-reported. Decline if you didn’t request this session or the numbers differ.
      </p>
      {!here && <p role="alert">Return to the invited session to approve.</p>}
      <div className="observer-list">
        <div>
          <Check size={16} />
          Turn, activity and task check counts<small>Required</small>
        </div>
        <label>
          <input
            type="checkbox"
            checked={monitor}
            disabled={answers || edits}
            onChange={(e) => follow(e.target.checked)}
          />
          Allow status after going offline
        </label>
        <label>
          <input
            type="checkbox"
            disabled={monitor}
            checked={answers}
            onChange={(e) => answer(e.target.checked)}
          />
          Share future model responses
        </label>
        <label>
          <input
            type="checkbox"
            disabled={monitor}
            checked={edits}
            onChange={(e) => edit(e.target.checked)}
          />
          Review and decide single file edits
        </label>
      </div>
      {monitor && (
        <small>
          Progress only. This phone can reconnect until access expires, even if it sleeps. Replies and edit
          decisions are off.
        </small>
      )}
      {(answers || edits) && (
        <p className="observer-note">
          Responses and proposed edits can contain private code. The phone can see only the permissions you
          select for this session.
        </p>
      )}
      {edits && (
        <small>
          Only complete, single-match replacements in indexed text files. Commands, deletes, new files and
          task approvals stay on desktop.
        </small>
      )}
      <label className="observer-duration">
        Duration
        <select value={minutes} onChange={(e) => limit(+e.target.value)}>
          {[5, 15, 60].map((n) => (
            <option key={n} value={n}>
              {n} minutes
            </option>
          ))}
        </select>
      </label>
      <label>
        <input checked={matched} onChange={(e) => match(e.target.checked)} type="checkbox" />
        The codes match on both screens
      </label>
      <div className="observer-buttons">
        <button className="btn" disabled={busy} onClick={() => apply({ op: "stop", ticket: panel.ticket })}>
          Decline
        </button>
        <button
          className="wb-primary"
          disabled={!here || busy || !matched}
          onClick={() => apply({ op: "approve", ticket: panel.ticket, edits, answers, minutes, monitor })}
        >
          Connect phone
        </button>
      </div>
    </>
  );
}
export function PhoneDialog({
  client,
  id,
  title,
  project,
  close,
  refresh,
}: {
  client: TraceTransport;
  id: string;
  title: string;
  project: number;
  close: () => void;
  refresh: () => void;
}) {
  const [panel, set] = React.useState<PhonePanel>();
  const [busy, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  const [note, tell] = React.useState("");
  const previous = React.useRef<PhonePanel | undefined>(undefined);
  const flight = React.useRef<AbortController | undefined>(undefined);
  const update = React.useCallback(
    async (change?: PhoneAction) => {
      if (!change && flight.current) return;
      flight.current?.abort();
      const ctrl = (flight.current = new AbortController());
      if (change) {
        wait(true);
        tell("");
      }
      try {
        const next: PhonePanel = await client.workspace!("phone", { change }, ctrl.signal);
        if (ctrl.signal.aborted) return;
        if (previous.current?.state !== next.state) {
          if (previous.current && next.state === "off")
            tell(
              change?.op === "stop" ? "Phone access stopped." : "Invitation expired or phone disconnected.",
            );
          refresh();
        }
        previous.current = next;
        set(next);
        fail("");
      } catch (e) {
        if (!ctrl.signal.aborted) fail(e instanceof Error ? e.message : "Phone unavailable.");
      } finally {
        if (flight.current === ctrl) {
          flight.current = undefined;
          wait(false);
        }
      }
    },
    [client, refresh],
  );
  React.useEffect(() => {
    void update();
    const timer = setInterval(() => void update(), 1000);
    return () => {
      clearInterval(timer);
      flight.current?.abort();
      flight.current = undefined;
    };
  }, [update]);
  const here = panel?.state === "off" || (panel?.session === id && panel.project === project);
  const seconds =
    panel && panel.state !== "off" ? Math.max(0, Math.ceil((panel.until - Date.now()) / 1000)) : 0;
  return (
    <Modal title="Phone access" close={close}>
      <div className="observer-panel">
        {error && <p role="alert">{error}</p>}
        {note && <p role="status">{note}</p>}
        {!panel && !error && <small>Checking phone access…</small>}
        {panel && (
          <>
            <div className="observer-heading">
              <span>
                <Smartphone />
                {here ? title : "Project " + (panel.project + 1) + " · other session"}
              </span>
              {panel.state !== "off" && (
                <code>
                  {names[panel.state]} · {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
                </code>
              )}
            </div>
            {panel.state === "off" ? (
              <>
                <h2>Follow this session from your phone</h2>
                <p>
                  Start with live progress. After comparing codes, you can share future replies or allow
                  one-time decisions on proposed edits.
                </p>
                <div className="observer-note">
                  <ShieldCheck />
                  One device · {panel.origin}
                </div>
                <small>
                  Use a private connection to the phone port only. Never forward the Studio port. Reloading
                  the phone ends access.
                </small>
                <div className="observer-buttons">
                  <small>Invitation lasts 90 seconds</small>
                  <button
                    disabled={!id || busy}
                    className="wb-primary"
                    onClick={() => update({ op: "invite", session: id })}
                  >
                    Create invitation
                  </button>
                </div>
              </>
            ) : panel.state === "pending" ? (
              <Consent key={panel.ticket} panel={panel} busy={busy} here={here} apply={update} />
            ) : (
              <>
                {panel.state === "inviting" ? (
                  <Invitation url={panel.url} />
                ) : (
                  <>
                    <h2>
                      <bdi>{panel.device}</bdi>
                    </h2>
                    <div className="observer-list">
                      <div>
                        <Check />
                        Live progress
                      </div>
                      {panel.answers && (
                        <div>
                          <Check />
                          Future model responses
                        </div>
                      )}
                      {panel.edits && (
                        <div>
                          <Check />
                          One-time edit decisions
                        </div>
                      )}
                    </div>
                    <p>
                      {panel.monitor
                        ? "Progress only. This phone can reconnect until expiry. Revoke here to stop access now."
                        : "Revoke access at any time. A reset, mode change or 25 seconds without a phone update ends the connection."}
                    </p>
                  </>
                )}
                <div className="observer-buttons">
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() => update({ op: "stop", ticket: panel.ticket })}
                  >
                    {panel.state === "inviting" ? "Cancel invitation" : "Revoke phone"}
                  </button>
                  <button className="btn" onClick={close}>
                    Done
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
