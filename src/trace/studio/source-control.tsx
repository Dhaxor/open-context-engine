import * as React from "react";
import { GitBranch, GitCommitHorizontal, Minus, Plus, RotateCw, Undo2 } from "lucide-react";
import type { GitStatus, GitPatch, Change } from "../local-git";
import type { TraceTransport, StudioHost } from "./transport";
import { parseDiff } from "../format";
import { Modal, Icon } from "./workbench";
import "./source-control.css";

type Selection = { file: string; staged: boolean };
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Source control unavailable.";

export function SourceControl({
  client,
  host,
  id,
  close,
  select,
  changed,
}: {
  client: TraceTransport;
  host: StudioHost;
  id: string;
  close: () => void;
  select: (id: string) => void;
  changed: () => void;
}) {
  const [state, set] = React.useState<GitStatus>();
  const [selection, choose] = React.useState<Selection>();
  const [patch, display] = React.useState<GitPatch>();
  const [message, edit] = React.useState("");
  const [working, wait] = React.useState(true);
  const [error, fail] = React.useState("");
  const [notice, report] = React.useState("");
  const [warning, warn] = React.useState("");
  const [folder, browse] = React.useState(false);
  const request = React.useRef(0);
  const call = (control: string, fields: Record<string, unknown> = {}) =>
    client.workspace!("git", { control, id, ...fields });
  const staged = state?.changes.filter((c) => c.staged) ?? [];
  const conflicts = state?.changes.filter((c) => c.conflict) ?? [];
  const active = state?.changes.find((c) => c.file === selection?.file);
  async function read(target?: Selection, cached?: GitStatus) {
    const ticket = ++request.current;
    wait(true);
    fail("");
    display(undefined);
    try {
      const next: GitStatus = cached ?? (await call("status"));
      if (ticket !== request.current) return;
      set(next);
      const available = next.changes.filter((c) => !c.protected);
      const row =
        available.find((c) => c.file === target?.file) ?? available.find((c) => c.conflict) ?? available[0];
      if (!row) {
        choose(undefined);
        return;
      }
      const staged = !!row.staged && (!row.working || (!!target?.staged && row.file === target.file));
      const selected = { file: row.file, staged };
      choose(selected);
      const diff = await call("patch", { ...selected, revision: next.revision });
      if (ticket === request.current) display(diff);
    } catch (e) {
      if (ticket === request.current) fail(errorText(e));
    } finally {
      if (ticket === request.current) wait(false);
    }
  }
  React.useEffect(() => {
    void read();
    return () => {
      request.current++;
    };
  }, [id, client]);
  async function run(control: string, fields: Record<string, unknown>, label: string, confirm?: string) {
    if (working || !state) return;
    wait(true);
    fail("");
    report("");
    const ticket = ++request.current;
    try {
      if (confirm && !(await host.confirm(confirm))) return;
      if (ticket !== request.current) return;
      warn("");
      const result = await call(control, { revision: state.revision, ...fields });
      changed();
      if (ticket !== request.current) return;
      if (control === "branch") {
        select(result.id);
        return;
      }
      if (control === "commit") edit("");
      if (result.warning) warn(result.warning);
      else report(label + (result.head ? " · " + result.head.slice(0, 8) : ""));
      await read(
        typeof fields.file === "string" ? { file: fields.file, staged: control === "stage" } : selection,
      );
    } catch (e) {
      if (ticket === request.current) fail(errorText(e));
    } finally {
      if (ticket === request.current) wait(false);
    }
  }
  const stage = (file: string, staged: boolean, hunk?: number) =>
    void run(
      staged ? "unstage" : "stage",
      { file, hunk },
      (staged ? "Unstaged " : "Staged ") + (hunk === undefined ? file : "hunk in " + file),
    );
  const group = (title: string, rows: Change[], indexed = false) =>
    rows.length > 0 && (
      <section>
        <h3>
          {title}
          <span>{rows.length}</span>
        </h3>
        {rows.map((row) => {
          const selected = row.file === selection?.file && selection.staged === indexed;
          return (
            <div className="sc-change" data-selected={selected} key={row.file}>
              <button
                disabled={row.protected || working}
                aria-pressed={selected}
                onClick={() => {
                  browse(false);
                  void read({ file: row.file, staged: indexed }, state);
                }}
              >
                <code>{indexed ? row.staged : row.working}</code>
                <span>
                  {row.file}
                  {row.protected && <small>Review locally</small>}
                </span>
              </button>
              {!row.protected && (
                <Icon
                  label={(indexed ? "Unstage " : "Stage ") + row.file}
                  disabled={working || !!error}
                  onClick={() => stage(row.file, indexed)}
                >
                  {indexed ? <Minus /> : <Plus />}
                </Icon>
              )}
            </div>
          );
        })}
      </section>
    );
  const switchBranch = async (name: string) => {
    const next = state?.branches.find((b) => b.name === name);
    if (!next || next.name === state?.branch) return;
    if (next.session) {
      select(next.session);
      return;
    }
    await run(
      "branch",
      { branch: name, head: next.head, confirm: name },
      "",
      "Open " +
        name +
        " in a separate worktree? Trace will load its project settings and index files. Only open trusted branches.",
    );
  };
  const noCommit =
    working ||
    !!error ||
    !message.trim() ||
    !staged.length ||
    staged.some((c) => c.protected) ||
    conflicts.length > 0;
  const lines = React.useMemo(() => (patch ? parseDiff(patch.text, 3500) : []), [patch]);
  let hunk = -1;
  return (
    <Modal title="Source control" close={close} wide>
      <div className="sc-toolbar">
        <GitBranch />
        <select
          aria-label="Switch local branch"
          value={state?.branch ?? ""}
          disabled={working || !state}
          onChange={(e) => void switchBranch(e.target.value)}
        >
          {state?.branches.map((b) => (
            <option key={b.name} value={b.name} disabled={b.occupied && !b.session}>
              {b.name}
              {b.occupied && !b.session ? " · in use" : ""}
            </option>
          ))}
        </select>
        <code>{state?.head.slice(0, 8)}</code>
        <button className="btn sc-browse" onClick={() => browse(!folder)} aria-expanded={folder}>
          Files · {state?.changes.length ?? 0}
        </button>
        <Icon
          label="Refresh source control"
          disabled={working}
          onClick={() => {
            report("");
            warn("");
            void read(selection);
          }}
        >
          <RotateCw />
        </Icon>
      </div>
      {warning && (
        <p className="sc-note sc-warning" role="alert">
          {warning}
        </p>
      )}
      {error ? (
        <p className="sc-note" role="alert">
          {error}
        </p>
      ) : (
        notice && (
          <p className="sc-note" role="status">
            {notice}
          </p>
        )
      )}
      <div className="sc-layout" aria-busy={working}>
        <aside data-expanded={folder}>
          {state && (
            <>
              {group("Conflicts", conflicts)}
              {group("Staged", staged, true)}
              {group(
                "Working changes",
                state.changes.filter((c) => !c.conflict && c.working),
              )}
              {!state.changes.length && <p>No pending changes</p>}
            </>
          )}
        </aside>
        <div className="sc-view">
          {working ? (
            <p role="status">Reading Git state…</p>
          ) : !patch || !active || !selection ? (
            <p>
              {error
                ? "Refresh to load the latest changes."
                : state?.changes.length
                  ? "Review protected changes in your terminal."
                  : "Working tree clean."}
            </p>
          ) : (
            <>
              <div className="sc-file">
                <strong>{active.file}</strong>
                <button
                  className="btn"
                  disabled={!!error}
                  onClick={() => stage(active.file, selection.staged)}
                >
                  {selection.staged ? "Unstage file" : active.conflict ? "Mark resolved" : "Stage file"}
                </button>
              </div>
              <div className="sc-patch" key={selection.file + selection.staged + state?.revision}>
                {patch.conflicts.map((c, i) => (
                  <section className="sc-conflict" key={i}>
                    <strong>
                      Conflict {i + 1} of {patch.conflicts.length}
                    </strong>
                    <div>
                      {(["current", "incoming"] as const).map((side) => (
                        <div key={side}>
                          <small>{side === "current" ? "Current" : "Incoming"}</small>
                          <pre>{c[side] || "∅"}</pre>
                          <button
                            className="btn"
                            disabled={!!error}
                            onClick={() =>
                              void run(
                                "resolve",
                                { file: active.file, block: i, side },
                                "Resolution saved. Stage when ready.",
                                "Keep " + side + " for this conflict in " + active.file + "?",
                              )
                            }
                          >
                            Keep {side}
                          </button>
                        </div>
                      ))}
                    </div>
                    {c.base !== undefined && (
                      <details>
                        <summary>Common ancestor</summary>
                        <pre>{c.base}</pre>
                      </details>
                    )}
                    <button
                      className="btn"
                      disabled={!!error}
                      onClick={() =>
                        void run(
                          "resolve",
                          { file: active.file, block: i, side: "both" },
                          "Both sides saved. Check the result before staging.",
                          "Keep current followed by incoming in " + active.file + "?",
                        )
                      }
                    >
                      Keep both
                    </button>
                  </section>
                ))}
                <div className="review-body">
                  {lines.map((line, i) => {
                    const index = line.text.startsWith("@@ ") ? ++hunk : -1;
                    return (
                      <div key={i} className={line.kind}>
                        {index >= 0 && patch.hunks[index] !== undefined && (
                          <button
                            className="btn"
                            disabled={!!error}
                            onClick={() => stage(active.file, selection.staged, index)}
                          >
                            {selection.staged ? "Unstage hunk" : "Stage hunk"}
                          </button>
                        )}
                        {line.text || " "}
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
      <footer className="sc-commit">
        {state?.undo && (
          <Icon
            label="Undo local commit"
            disabled={working || !!error}
            onClick={() =>
              void run(
                "undo",
                { confirm: state.head },
                "Commit undone. Files remain staged.",
                "Undo " +
                  state.head.slice(0, 8) +
                  " on " +
                  state.branch +
                  "? This moves your local branch back one commit and preserves the index and files. Only proceed for unpublished work.",
              )
            }
          >
            <Undo2 />
          </Icon>
        )}
        <input
          aria-label="Commit message"
          placeholder="Commit message"
          maxLength={4000}
          value={message}
          onChange={(e) => edit(e.target.value)}
        />
        <button
          className="btn"
          data-variant="primary"
          disabled={noCommit}
          onClick={() =>
            state &&
            void run(
              "commit",
              { message, confirm: state.branch },
              "Committed locally",
              "Commit " +
                staged.length +
                " staged file(s) to " +
                state.branch +
                (state.merging ? " and finish this merge" : "") +
                "? Local Git hooks may run.\n\n" +
                message.trim(),
            )
          }
        >
          <GitCommitHorizontal /> Commit staged · {staged.length}
        </button>
      </footer>
    </Modal>
  );
}
