import * as React from "react";
import { Copy, Files, Undo2 } from "lucide-react";
import { Modal } from "./workbench";
import type { BuildBook } from "../build-files";
import type { SessionSummary } from "./components";

type Draft = { key: string; address: string; file?: string; text: string; busy: boolean };

export function ClosedSession({
  missing,
  resume,
  project,
  book,
  sessions,
  drafts,
  discardPrompt,
}: {
  missing: boolean;
  resume?: () => void;
  project: number;
  book: BuildBook;
  sessions: SessionSummary[];
  drafts: Record<string, string>;
  discardPrompt: (id: string) => void;
}) {
  const [opened, show] = React.useState(false);
  const [choice, select] = React.useState("");
  const [message, notify] = React.useState("");
  const [confirm, ask] = React.useState<string>();
  const [copying, wait] = React.useState(false);
  const box = React.useRef<HTMLTextAreaElement>(null);
  const [, redraw] = React.useReducer((n) => n + 1, 0);
  const titles = React.useRef(new Map<string, string>());
  React.useEffect(() => {
    for (const session of sessions) titles.current.set(project + ":" + session.id, session.title);
    for (const id of titles.current.keys()) {
      if (!sessions.some((session) => id === project + ":" + session.id) && !drafts[id] && !book.dirty(id)) {
        titles.current.delete(id);
      }
    }
  }, [project, sessions, drafts, book]);
  const lost: Draft[] = [];
  const live = new Set(sessions.map((s) => project + ":" + s.id));
  const prefix = project + ":";
  // Never load this material into a replacement checkout. It is kept only by
  // this tab, using the original in-memory worktree id.
  if (sessions.length) {
    for (const address of new Set([...book.dirtySessions(), ...Object.keys(drafts)])) {
      if (!address.startsWith(prefix) || live.has(address) || address === prefix + "initial") continue;
      const files = book.at(address);
      if (drafts[address])
        lost.push({ key: JSON.stringify([address]), address, text: drafts[address], busy: false });
      for (const file of files.keys()) {
        lost.push({
          key: JSON.stringify([address, file]),
          address,
          file,
          text: files.get(file)!.text,
          busy: files.isSaving(file),
        });
      }
    }
  }
  const item = lost.find((r) => r.key === choice) ?? lost[0];
  const change = (key: string) => {
    select(key);
    notify("");
    ask(undefined);
  };
  const close = () => {
    change("");
    show(false);
  };
  React.useEffect(() => {
    if (!lost.length && opened) close();
  }, [lost.length, opened]);
  if (!missing && !item) return null;
  async function copy() {
    wait(true);
    try {
      await navigator.clipboard.writeText(item.text);
      notify("Copied to your clipboard.");
    } catch {
      box.current?.focus();
      box.current?.select();
      notify("Use your device’s Copy command.");
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <div className="closed-session" role="status">
        <span>{missing ? "Session closed elsewhere" : "Drafts from a closed session"}</span>
        {item && (
          <button className="btn" onClick={() => show(true)}>
            <Files />
            Recover drafts ({lost.length})
          </button>
        )}
        {missing && resume && (
          <button className="btn" onClick={resume}>
            Open project session
          </button>
        )}
      </div>
      {opened && item && (
        <Modal title="Recover drafts" close={close}>
          <div className="wb-form recover-draft">
            <p>
              These edits are only in this tab. Copy them before reloading. They won’t be applied to another
              worktree.
            </p>
            <label>
              Draft
              <select disabled={copying} value={item.key} onChange={(e) => change(e.target.value)}>
                {lost.map((r) => (
                  <option value={r.key} key={r.key}>
                    {r.file ?? "Unsent message"} · {titles.current.get(r.address) || r.address.slice(prefix.length)}
                  </option>
                ))}
              </select>
            </label>
            <textarea aria-label="Draft contents" ref={box} readOnly value={item.text} spellCheck={false} />
            {message && <small role="status">{message}</small>}
            {confirm === item.key ? (
              <>
                <p>Discard this draft from the tab? This cannot be undone.</p>
                <div>
                  <button className="btn" onClick={() => ask(undefined)}>
                    Keep draft
                  </button>
                  <button
                    className="btn"
                    disabled={item.busy}
                    onClick={() => {
                      if (item.file) book.at(item.address).discard(item.file);
                      else discardPrompt(item.address);
                      change("");
                      redraw();
                      if (lost.length === 1) close();
                    }}
                  >
                    Confirm discard
                  </button>
                </div>
              </>
            ) : (
              <div>
                <button className="btn" disabled={item.busy || copying} onClick={() => ask(item.key)}>
                  <Undo2 />
                  Discard
                </button>
                <button className="wb-primary" disabled={copying} onClick={() => void copy()}>
                  <Copy />
                  Copy draft
                </button>
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
