import * as React from "react";
import { Check, Copy, Radio, ShieldCheck, Unplug } from "lucide-react";
import type { AccessPanel, AccessAction } from "../observer-access";
import type { ObservationScope } from "../scoped-observer";
import type { TraceTransport } from "./transport";
import { Icon, Modal } from "./workbench";
import "./observer-panel.css";

const scopes: Record<ObservationScope, string> = {
  usage: "Input and output token counts",
  tools: "Tool success and duration",
  retrieval: "Search timing, hits and dropped results",
  checkpoints: "Checkpoint file counts and rewind availability",
};
const label = { listening: "Listening", pending: "Request", active: "Sharing" };
export function ObserverStatus({
  states,
  project,
  open,
}: {
  states: AccessPanel["state"][];
  project: number;
  open: (project: number) => void;
}) {
  const shown = states[project] && states[project] !== "off" ? project : states.findIndex((s) => s !== "off");
  const s = states[shown];
  if (!s || s === "off") return null;
  return (
    <button type="button" className="observer-indicator" onClick={() => open(shown)}>
      <Radio size={16} />
      SDK access · {label[s]}
      {shown !== project ? " in project " + (shown + 1) : ""}
      <span>Manage</span>
    </button>
  );
}

function Approval({
  panel,
  apply,
  waiting,
  here,
}: {
  panel: Extract<AccessPanel, { state: "pending" }>;
  apply: (action: AccessAction) => void;
  waiting: boolean;
  here: boolean;
}) {
  const [grants, grant] = React.useState<ObservationScope[]>([]);
  const [compared, confirm] = React.useState(false);
  const [minutes, duration] = React.useState(15);
  return (
    <>
      <div className="observer-code">
        <span>
          Compare with <b>{panel.name}</b>
        </span>
        <output aria-label="Comparison code">
          {panel.code.slice(0, 3)} {panel.code.slice(3)}
        </output>
      </div>
      <small>
        The client chooses its name. Decline if you didn’t start this request or the codes differ.
      </small>
      {!here && <p role="alert">Return to the invited session to approve this request.</p>}
      <div className="observer-list">
        <div>
          <Check size={16} />
          Run phase and turn number<small>Required</small>
        </div>
        {panel.requested.map((s) => (
          <label key={s}>
            <input
              type="checkbox"
              checked={grants.includes(s)}
              onChange={(e) => grant(e.target.checked ? [...grants, s] : grants.filter((x) => x !== s))}
            />
            {scopes[s]}
          </label>
        ))}
      </div>
      <label className="observer-duration">
        Share for
        <select value={minutes} onChange={(e) => duration(+e.target.value)}>
          {[5, 15, 60].map((n) => (
            <option key={n} value={n}>
              {n} minutes
            </option>
          ))}
        </select>
      </label>
      <label className="observer-confirm">
        <input type="checkbox" checked={compared} onChange={(e) => confirm(e.target.checked)} />
        The codes match
      </label>
      <div className="observer-buttons">
        <button
          className="btn"
          disabled={waiting}
          onClick={() => apply({ op: "stop", ticket: panel.ticket })}
        >
          Decline
        </button>
        <button
          className="wb-primary"
          disabled={waiting || !here || !compared}
          onClick={() => apply({ op: "approve", shared: grants, minutes, ticket: panel.ticket })}
        >
          Share selected
        </button>
      </div>
    </>
  );
}

function Listening({ port }: { port: number }) {
  const cmd = "oce observe " + port + " --usage --tools --retrieval --checkpoints";
  const [copy, copied] = React.useState("");
  return (
    <>
      <h2>Start the observer</h2>
      <p>
        Run this command in another terminal on this computer. You’ll choose what to share once it connects.
      </p>
      <div className="observer-command">
        <code>{cmd}</code>
        <Icon
          label="Copy observer command"
          onClick={() =>
            !navigator.clipboard
              ? copied("Select the command to copy it manually.")
              : void navigator.clipboard.writeText(cmd).then(
                  () => copied("Copied"),
                  () => copied("Select the command to copy it manually."),
                )
          }
        >
          <Copy />
        </Icon>
      </div>
      {copy && <small role="status">{copy}</small>}
      <p>
        Using the TypeScript SDK? Pass <code>{port}</code> to <code>observeTrace</code> as the port. Only the
        first request can use this invitation.
      </p>
    </>
  );
}

export function ObserverPanel({
  client,
  id,
  title,
  close,
  refresh,
}: {
  client: TraceTransport;
  id: string;
  title: string;
  close: () => void;
  refresh: () => void;
}) {
  const [panel, set] = React.useState<AccessPanel>();
  const [waiting, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  const [result, notice] = React.useState("");
  const last = React.useRef<AccessPanel | undefined>(undefined);
  const busy = React.useRef(false);
  const request = React.useRef<AbortController | null>(null);
  const update = React.useCallback(
    async (action?: AccessAction) => {
      if (!action && (busy.current || request.current)) return;
      request.current?.abort();
      const controller = (request.current = new AbortController());
      if (action) {
        busy.current = true;
        wait(true);
        fail("");
        notice("");
      }
      try {
        const next: AccessPanel = await client.workspace!("observer", { change: action }, controller.signal);
        if (controller.signal.aborted) return;
        if (next.state === "off" && last.current && last.current.state !== "off") {
          notice(
            action?.op === "stop"
              ? last.current.state === "active"
                ? "Access revoked."
                : last.current.state === "pending"
                  ? "Request declined."
                  : "Invitation cancelled."
              : "Connection ended or invitation expired.",
          );
        }
        if (
          next.state !== last.current?.state ||
          (next.state !== "off" && last.current?.state !== "off" && last.current?.ticket !== next.ticket)
        ) {
          if (next.state !== "off") notice("");
          refresh();
          fail("");
        }
        last.current = next;
        set(next);
      } catch (err) {
        if (!controller.signal.aborted)
          fail(err instanceof Error ? err.message : "Could not read observer access.");
      } finally {
        if (request.current === controller) {
          request.current = null;
          busy.current = false;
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
      request.current?.abort();
      request.current = null;
      busy.current = false;
    };
  }, [update]);
  const countdown =
    panel && panel.state !== "off" ? Math.max(0, Math.ceil((panel.expiresAt - Date.now()) / 1000)) : 0;
  const remaining = Math.floor(countdown / 60) + ":" + String(countdown % 60).padStart(2, "0");
  const here = panel?.state === "off" || id === panel?.session;
  return (
    <Modal title="SDK access" close={close}>
      <div className="observer-panel">
        {error && <p role="alert">{error}</p>}
        {result && <p role="status">{result}</p>}
        {!panel ? (
          !error && <small>Reading observer access…</small>
        ) : (
          <>
            <div className="observer-heading">
              <span>
                <Radio size={16} />
                {panel.state === "off" || here ? title : "Session " + panel.session}
              </span>
              {panel.state !== "off" && (
                <code>
                  {label[panel.state]} · {remaining}
                </code>
              )}
            </div>
            {panel.state === "off" ? (
              <>
                <h2>Share live session metrics</h2>
                <p>
                  Connect a local tool to this session. It can follow the run phase and turn number. You
                  choose any additional metrics after comparing a code.
                </p>
                <p className="observer-note">
                  <ShieldCheck size={16} />
                  Read only. No prompts, file paths, code, tool output or previous events are sent.
                </p>
                <div className="observer-buttons">
                  <small>Invitation lasts 60 seconds</small>
                  <button
                    className="wb-primary"
                    disabled={waiting || !id}
                    onClick={() => void update({ op: "listen", session: id })}
                  >
                    Start pairing
                  </button>
                </div>
              </>
            ) : panel.state === "pending" ? (
              <Approval key={panel.ticket} panel={panel} waiting={waiting} here={here} apply={update} />
            ) : (
              <>
                {panel.state === "listening" ? (
                  <Listening port={panel.port} />
                ) : (
                  <>
                    <h2>Sharing with {panel.name}</h2>
                    <p>
                      Access ends at {new Date(panel.expiresAt).toLocaleTimeString()} or when this connection
                      closes.
                    </p>
                    <div className="observer-list">
                      <div>
                        <Check size={16} />
                        Run phase and turn number
                      </div>
                      {panel.shared.map((s) => (
                        <div key={s}>
                          <Check size={16} />
                          {scopes[s]}
                        </div>
                      ))}
                    </div>
                    <p>
                      Closing this dialog keeps the feed open. Revoking stops future updates. The observer can
                      retain data already sent.
                    </p>
                  </>
                )}
                <div className="observer-buttons">
                  <small>One session · Read only</small>
                  <button
                    className="btn"
                    disabled={waiting}
                    onClick={() => void update({ op: "stop", ticket: panel.ticket })}
                  >
                    <Unplug size={16} />
                    {panel.state === "active" ? "Revoke access" : "Cancel pairing"}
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
