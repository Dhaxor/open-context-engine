import * as React from "react";
import { Bell, BellOff, Moon, Pause } from "lucide-react";
import {
  AlertQueue,
  silent,
  initialAlerts,
  readAlerts,
  type AlertSettings,
  type AlertSignal,
  type AlertTarget,
} from "../alerts";
import { Modal } from "./workbench";
import "./alerts.css";

const storageKey = "trace.alerts.v1";
function read() {
  try {
    return (
      readAlerts(
        window.traceDesktop?.alerts ? window.traceDesktop.alerts.read() : localStorage.getItem(storageKey),
      ) ?? initialAlerts
    );
  } catch {
    return initialAlerts;
  }
}

export function useAlerts(rows: AlertSignal[], disabled: boolean, open: (item?: AlertTarget) => void) {
  const [settings, change] = React.useState<AlertSettings>(read);
  const current = React.useRef(open);
  current.current = open;
  const queue = React.useRef(new AlertQueue());
  const active = React.useRef<Notification | undefined>(undefined);
  const desktop = window.traceDesktop?.alerts;

  React.useEffect(() => {
    if (disabled) return;
    const click = (event: Event) => current.current((event as CustomEvent<AlertTarget>).detail);
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey && !desktop) change(read());
    };
    const dismiss = () => {
      active.current?.close();
      active.current = undefined;
    };
    window.addEventListener("trace:open-alert", click);
    window.addEventListener("storage", sync);
    window.addEventListener("focus", dismiss);
    return () => {
      window.removeEventListener("trace:open-alert", click);
      window.removeEventListener("storage", sync);
      window.removeEventListener("focus", dismiss);
      dismiss();
    };
  }, [disabled, desktop]);

  React.useEffect(() => {
    if (disabled || desktop) return;
    const visible = document.visibilityState === "visible" && document.hasFocus();
    if (silent(settings, Date.now()) || visible) {
      active.current?.close();
      active.current = undefined;
    }
    const available = typeof Notification !== "undefined" && Notification.permission === "granted";
    const note = queue.current.poll(rows, settings, visible || !available);
    if (!note) return;
    try {
      const notification = new Notification(note.title, {
        body: note.body,
        tag: "trace-activity",
        silent: true,
      });
      active.current = notification;
      notification.onclick = () => {
        notification.close();
        if (active.current !== notification || silent(read(), Date.now())) return;
        active.current = undefined;
        window.focus();
        current.current(note.target);
      };
    } catch {
      /* A browser can still disallow native notifications in a managed profile. */
    }
  }, [rows, disabled, desktop, settings]);

  return {
    settings,
    async save(next: AlertSettings) {
      const raw = JSON.stringify(next);
      if (!readAlerts(raw)) throw Error("Choose a valid start and end time.");
      if (desktop) {
        if (!(await desktop.save(raw))) throw Error("Trace could not save your alert settings.");
      } else {
        if (next.mode !== "off") {
          if (typeof Notification === "undefined")
            throw Error("This browser has no desktop alerts. Use Inbox or pair a phone.");
          if (Notification.permission !== "granted" && (await Notification.requestPermission()) !== "granted")
            throw Error("Allow notifications for this site in the browser, then try again.");
        }
        try {
          localStorage.setItem(storageKey, raw);
        } catch {
          throw Error("Allow local storage to save alert settings.");
        }
      }
      change(next);
    },
  };
}
type Controls = ReturnType<typeof useAlerts>;

export function AlertButton({ settings, open }: { settings: AlertSettings; open: () => void }) {
  const Icon = settings.mode === "off" ? BellOff : Bell;
  return (
    <button
      type="button"
      className="inbox-alert"
      onClick={open}
      aria-label="Private alerts"
      title="Private alerts"
    >
      <Icon aria-hidden size={17} />
      Alerts
    </button>
  );
}

const choices = [
  ["off", "Off", "Use the inbox inside Studio."],
  ["decisions", "Decisions and failures", "Approvals, blocked tasks and session errors."],
  ["all", "Include results", "Also tell me when a turn ends or a task is ready for review."],
] as const;

export function AlertDialog({ settings, save, close }: Controls & { close: () => void }) {
  const [draft, write] = React.useState(settings);
  const [saving, pending] = React.useState(false);
  const [error, fail] = React.useState("");
  const quiet = draft.quiet;
  const snoozed = draft.snooze > Date.now();
  const enabled = draft.mode !== "off";
  const set = (patch: Partial<AlertSettings>) => {
    write((old) => ({ ...old, ...patch }));
    fail("");
  };
  return (
    <Modal title="Private alerts" close={close}>
      <form
        className="trace-alerts"
        onSubmit={async (e) => {
          e.preventDefault();
          if (saving) return;
          pending(true);
          try {
            await save(draft);
            close();
          } catch (err) {
            fail(err instanceof Error ? err.message : "Unable to save these settings.");
            pending(false);
          }
        }}
      >
        <div className="alert-options">
          <p>
            Get a single alert for updates across open projects when{" "}
            {window.traceDesktop ? "Trace is in the background" : "this tab is in the background"}. File
            names, prompts and code stay private.
          </p>
          <fieldset disabled={saving}>
            <legend>What should interrupt you?</legend>
            {choices.map(([mode, title, detail]) => (
              <label className="alert-choice" key={mode}>
                <input
                  type="radio"
                  name="mode"
                  value={mode}
                  checked={mode === draft.mode}
                  onChange={() => set({ mode })}
                />
                <span>
                  {title}
                  <small>{detail}</small>
                </span>
              </label>
            ))}
          </fieldset>
          {enabled && (
            <fieldset disabled={saving}>
              <legend>Timing</legend>
              <label>
                <input
                  type="checkbox"
                  checked={draft.remind}
                  onChange={(e) => set({ remind: e.target.checked })}
                />
                Remind me once after 10 minutes awaiting approval
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={!!quiet}
                  onChange={(e) =>
                    set({ quiet: e.target.checked ? { start: "22:00", end: "07:00" } : undefined })
                  }
                />
                <Moon size={16} aria-hidden />
                Quiet hours
              </label>
              {quiet && (
                <div className="alert-times">
                  {(["start", "end"] as const).map((k) => (
                    <label key={k}>
                      {k === "start" ? "From" : "Until"}
                      <input
                        type="time"
                        value={quiet[k]}
                        required
                        onChange={(e) => set({ quiet: { ...quiet, [k]: e.target.value } })}
                      />
                    </label>
                  ))}
                  <small>Local time. Only pending updates appear afterward.</small>
                </div>
              )}
              <button
                type="button"
                className="btn alert-pause"
                onClick={() => set({ snooze: snoozed ? 0 : Date.now() + 3600_000 })}
              >
                <Pause size={14} aria-hidden />
                {snoozed ? "Resume alerts" : "Pause for one hour"}
              </button>
              {snoozed && (
                <small>
                  Paused until{" "}
                  {new Date(draft.snooze).toLocaleTimeString(undefined, {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </small>
              )}
            </fieldset>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
        <footer>
          <button className="btn" type="button" onClick={close} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="wb-primary" disabled={saving}>
            {saving ? "Saving…" : "Save alerts"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
