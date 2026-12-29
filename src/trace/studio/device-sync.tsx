import * as React from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ArrowLeft,
  FileLock2,
  LockKeyhole,
  RefreshCw,
  FolderSync,
  FileUp,
  ShieldCheck,
} from "lucide-react";
import type { Note } from "../intelligence";
import { categories } from "../task-kind";
import { bindProfile, type InstalledProfile } from "../profile";
import { parseSyncItem, syncKey, syncRows, type SyncPackage, type SyncItem } from "../sync-items";
import { seal, unseal, readSyncFile, updateFile, type SyncHandle } from "./sync-file";
import type { HubData } from "./desk";
import type { TraceTransport } from "./transport";
import type { useLayout } from "./layout";
import { Recipients } from "./profiles";
import { Modal, Icon } from "./workbench";
import "./device-sync.css";

type Layout = ReturnType<typeof useLayout>;
type Selected = { bytes: Uint8Array; name: string; handle?: SyncHandle };
type Local = { profiles: InstalledProfile[]; notes: (Note & { current: boolean })[] };
type Review = ReturnType<typeof syncRows>[number];
const title = (item: SyncItem) => (item.kind === "memory" ? item.path : item.body.name);
const kind = { profile: "Profile", memory: "Memory", layout: "Layout" };
const error = (e: unknown) => (e instanceof Error ? e.message : "Cannot open the file.");
function inventory(data: Local, saved: Layout["prefs"]["saved"]) {
  const items: SyncItem[] = [],
    excluded: string[] = [];
  function add(raw: unknown, label: string) {
    try {
      const item = parseSyncItem(raw);
      if (items.some((i) => syncKey(i) === syncKey(item))) throw Error("Duplicate");
      items.push(item);
    } catch {
      excluded.push(label);
    }
  }
  for (const body of saved) add({ kind: "layout", body }, "layout");
  for (const { body } of data.profiles) add({ kind: "profile", body }, "profile");
  for (const n of data.notes)
    if (n.current && n.control?.approved)
      add(
        { kind: "memory", control: n.control, id: n.id, text: n.text, path: n.path, revision: n.revision },
        "memory",
      );
  return { items, excluded: excluded.length };
}
function Details({ item, hub }: { item: SyncItem; hub: HubData }) {
  if (item.kind === "memory")
    return (
      <>
        <b>
          {categories[item.control.category]} · {item.control.confidence}
        </b>
        <code>
          {item.path} · {item.revision.slice(0, 10)}
        </code>
        <p>{item.text}</p>
      </>
    );
  if (item.kind === "layout") {
    const l = item.body;
    return (
      <>
        <b>
          {l.name} · {l.theme ?? "Current theme"}
        </b>
        <p>
          {l.navigation ? "Navigation " + l.left + " px" : "Navigation hidden"} ·{" "}
          {l.inspector ? "Inspector " + l.right + " px" : "Inspector hidden"} · Console{" "}
          {l.console ? "visible" : "hidden"}
        </p>
      </>
    );
  }
  return (
    <>
      <b>{item.body.name}</b>
      <Recipients body={item.body} engines={hub.engines} />
      {item.body.skills.map((skill) => (
        <section key={skill.name}>
          <b>{skill.name}</b> · {skill.stages?.join(", ") ?? "All stages"}
          <p>{skill.text}</p>
          {skill.references?.map((r) => (
            <div key={r.name}>
              <code>{r.name}</code>
              <p>{r.text}</p>
            </div>
          ))}
        </section>
      ))}
    </>
  );
}
function download(bytes: Uint8Array<ArrayBuffer>) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  link.download = "workspace.trace-sync";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}
type Picker = {
  showOpenFilePicker?: (opts: {
    multiple: false;
    types: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<SyncHandle[]>;
};
const picker = window as unknown as Picker;

export function DeviceSync({
  client,
  project,
  session,
  layout,
  hub,
  workers,
  close,
}: {
  client: TraceTransport;
  project: string;
  session: string;
  layout: Layout;
  hub: HubData;
  workers: number;
  close: () => void;
}) {
  const [local, load] = React.useState<Local>();
  const [file, select] = React.useState<Selected>();
  const [pack, unlock] = React.useState<SyncPackage>();
  const [draft, edit] = React.useState<SyncItem[]>([]);
  const [screen, show] = React.useState<"start" | "unlock" | "compare" | "save">("start");
  const [key, inspect] = React.useState("");
  const [confirmed, consent] = React.useState(false);
  const [busy, wait] = React.useState("");
  const [problem, fail] = React.useState("");
  const [status, notice] = React.useState("");
  const [discard, confirmDiscard] = React.useState(false);
  const input = React.useRef<HTMLInputElement>(null);
  const phrase = React.useRef<HTMLInputElement>(null),
    repeat = React.useRef<HTMLInputElement>(null);
  const gone = React.useRef(false);
  const source = React.useRef(new AbortController());
  const host = project.split(/[\\/]/).filter(Boolean).at(-1) ?? "Workspace";
  const { items, excluded } = local ? inventory(local, layout.prefs.saved) : { items: [], excluded: 0 };
  const rows = syncRows(items, draft);
  const reviewing = rows.find((r) => r.key === key);
  const dirty = JSON.stringify(draft) !== JSON.stringify(pack?.items ?? []);
  const [changed, mark] = React.useState(new Set<string>());
  const move = (step: typeof screen, row = "") => {
    inspect(row);
    show(step);
    fail("");
    notice("");
    consent(false);
    confirmDiscard(false);
  };
  const request = async (action: string, fields?: Record<string, unknown>) => {
    const close = source.current.signal;
    const timed = AbortSignal.timeout(15000);
    try {
      return await client.workspace!(action, fields, AbortSignal.any([close, timed]));
    } catch (e) {
      if (!close.aborted && timed.aborted)
        throw Error("Device sync timed out. Refresh and check the workspace before retrying.");
      throw e;
    }
  };
  const collect = async (): Promise<Local> => {
    const [profiles, notes] = await Promise.all([request("profiles"), request("memory")]);
    return { profiles, notes };
  };
  async function run(label: string, fn: () => Promise<void>) {
    if (busy || gone.current) return;
    wait(label);
    fail("");
    notice("");
    confirmDiscard(false);
    try {
      await fn();
    } catch (e) {
      if (!gone.current && (e as Error)?.name !== "AbortError") fail(error(e));
    } finally {
      if (!gone.current) wait("");
    }
  }
  React.useEffect(() => {
    gone.current = false;
    source.current = new AbortController();
    return () => {
      gone.current = true;
      source.current.abort();
    };
  }, []);
  async function openFile(candidate: File, handle?: SyncHandle) {
    const bytes = await readSyncFile(candidate);
    select({ bytes, name: candidate.name, handle });
    move("unlock");
  }
  async function unlockFile() {
    if (!file) return;
    const result = await unseal(file.bytes, phrase.current!.value);
    if (gone.current) return;
    load(await collect());
    unlock(result);
    edit(result.items);
    move("compare");
  }
  function stage(row: Review) {
    const local = row.local;
    if (!local) return;
    edit((old) => [...old.filter((item) => syncKey(item) !== row.key), local]);
    mark((keys) => new Set([...keys, row.key]));
    move("compare");
    notice("Added to the draft. Save the encrypted file to keep this change.");
  }
  function remove(row: Review) {
    edit((old) => old.filter((item) => syncKey(item) !== row.key));
    move("compare");
    notice("Removed from the file draft. Your workspace is unchanged.");
  }
  async function apply(row: Review) {
    const next = row.file;
    if (!local || !next || !confirmed) return;
    if (next.kind === "profile") {
      const target = local.profiles.find((p) => syncKey({ kind: "profile", body: p.body }) === row.key);
      const bindings = bindProfile(next.body, hub.engines, workers);
      await request("profiles", {
        change: {
          op: "save",
          body: next.body,
          bindings,
          ref: target && { id: target.id, version: target.version },
        },
      });
    } else if (next.kind === "memory") {
      await request("syncMemory", { session, item: next, expected: row.local, approved: true });
    } else {
      const other = layout.prefs.saved.filter((body) => syncKey({ kind: "layout", body }) !== row.key);
      if (other.length >= 12) throw Error("Remove a saved layout first.");
      layout.update({ saved: [...other, next.body] });
    }
    if (gone.current) return;
    move("compare");
    notice("Applied to this workspace.");
    load(await collect());
  }
  async function save(linked: boolean) {
    const secret = phrase.current!.value;
    if (secret !== repeat.current!.value) throw Error("The passphrases do not match.");
    if (
      linked &&
      file?.handle?.requestPermission &&
      (await file.handle.requestPermission({ mode: "readwrite" })) !== "granted"
    )
      throw Error("Allow access to update the file, or download a copy.");
    if (gone.current) return;
    const before = inventory(await collect(), layout.prefs.saved).items;
    if (gone.current) return;
    const contents: SyncPackage = { format: "trace.sync/1", saved: Date.now(), project: host, items: draft };
    for (const item of draft) {
      const id = syncKey(item);
      if (
        changed.has(id) &&
        !before.some((local) => syncKey(local) === id && JSON.stringify(local) === JSON.stringify(item))
      )
        throw Error("An item changed or became private. Return to comparison, refresh and review it again.");
    }
    const bytes = await seal(contents, secret);
    if (gone.current) return;
    if (linked && file?.handle) {
      await updateFile(file.handle, file.bytes, bytes);
      select({ ...file, bytes });
    } else {
      download(bytes);
      select(undefined);
    }
    unlock(contents);
    mark(new Set());
    move("compare");
    notice(linked ? "Synced file updated." : "Encrypted download requested. Keep the passphrase separately.");
  }
  const dismiss = () => {
    if (busy) return;
    if (dirty && !discard) {
      confirmDiscard(true);
      return;
    }
    close();
  };
  const start = () => {
    select(undefined);
    unlock(undefined);
    edit([]);
    mark(new Set());
    move("start");
  };
  const checking = screen === "compare" && reviewing;
  const saveFile = screen === "save";
  const secrets = screen === "unlock" || saveFile;
  return (
    <Modal title="Device sync" close={dismiss}>
      <div className="wb-form sync-form" key={screen + key} aria-busy={!!busy}>
        {screen === "start" ? (
          <>
            <div className="sync-lead">
              <FileLock2 />
              <h2>Keep your setup in sync</h2>
            </div>
            <p>
              Choose layouts, project profiles and approved memories. Move the encrypted file through a drive
              you control.
            </p>
            <button
              className="wb-path"
              disabled={!!busy}
              onClick={() =>
                void run("Reading this workspace…", async () => {
                  load(await collect());
                  move("compare");
                })
              }
            >
              <LockKeyhole />
              Create encrypted file
            </button>
            {picker.showOpenFilePicker && (
              <button
                className="wb-path"
                disabled={!!busy}
                onClick={() =>
                  void run("Choosing file…", async () => {
                    const [handle] = await picker.showOpenFilePicker!({
                      multiple: false,
                      types: [
                        {
                          description: "Trace device sync",
                          accept: { "application/octet-stream": [".trace-sync"] },
                        },
                      ],
                    });
                    if (handle) await openFile(await handle.getFile(), handle);
                  })
                }
              >
                <FolderSync />
                Connect synced file
              </button>
            )}
            <button className="wb-path" disabled={!!busy} onClick={() => input.current?.click()}>
              <FileUp />
              Open a copy
            </button>
            <input
              type="file"
              accept=".trace-sync"
              hidden
              aria-label="Encrypted sync file"
              ref={input}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void run("Opening…", () => openFile(file));
              }}
            />
            <small>
              Files unlock in this window. Your passphrase never goes to the Trace server. Session history,
              provider accounts, approvals and command permissions stay here.
            </small>
          </>
        ) : secrets ? (
          <>
            <div className="sync-lead">
              <LockKeyhole />
              <h2>{saveFile ? "Save encrypted file" : "Unlock to compare"}</h2>
            </div>
            <p>{saveFile ? host + " · " + draft.length + " selected" : file?.name}</p>
            {saveFile && (
              <ul>
                {draft.map((item) => (
                  <li key={syncKey(item)}>
                    {kind[item.kind]} · {title(item)}
                  </li>
                ))}
              </ul>
            )}
            <label>
              File passphrase
              <input type="password" autoComplete="off" ref={phrase} maxLength={512} autoFocus />
            </label>
            {saveFile && (
              <label>
                Repeat passphrase
                <input type="password" autoComplete="off" ref={repeat} maxLength={512} />
              </label>
            )}
            <small>
              {saveFile
                ? "Use 14 or more characters. Trace can’t recover a lost passphrase. Review all selections for private details before sharing."
                : "Only apply items from people you trust. Opening this file changes nothing in your project."}
            </small>
            {saveFile && file?.handle && (
              <label className="desk-dependency">
                <input type="checkbox" checked={confirmed} onChange={(e) => consent(e.target.checked)} />
                Replace {file.name} using this passphrase
              </label>
            )}
          </>
        ) : checking ? (
          <>
            <div className="sync-lead">
              <Icon label="Back to comparison" onClick={() => move("compare")} disabled={!!busy}>
                <ArrowLeft />
              </Icon>
              <h2>
                {kind[(checking.local ?? checking.file!).kind]} · {checking.status}
              </h2>
            </div>
            {checking.local && (
              <section aria-label="Local item">
                <small>This workspace · {host}</small>
                <Details item={checking.local} hub={hub} />
              </section>
            )}
            {checking.file && (
              <section aria-label="Encrypted item">
                <small>File draft · {pack?.project ?? host}</small>
                <Details item={checking.file} hub={hub} />
              </section>
            )}
            {checking.file && checking.status !== "In sync" && (
              <>
                <p>
                  {checking.file.kind === "profile"
                    ? "This binds the profile to the local agents shown. Skills can influence future tasks."
                    : checking.file.kind === "memory"
                      ? "This memory can be used in future agent prompts if the source still matches."
                      : "This adds a saved layout without changing the active view."}
                </p>
                <label className="desk-dependency">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={!!busy}
                    onChange={(e) => consent(e.target.checked)}
                  />
                  I reviewed this item{checking.local ? " and approve replacing the local version" : ""}
                </label>
              </>
            )}
            {checking.file && (
              <button className="wb-path" disabled={!!busy} onClick={() => remove(checking)}>
                Remove from file draft
              </button>
            )}
          </>
        ) : (
          <>
            <div className="sync-lead">
              <h2>{host}</h2>
              <Icon
                label="Refresh local items"
                disabled={!!busy}
                onClick={() => void run("Reading…", async () => load(await collect()))}
              >
                <RefreshCw />
              </Icon>
            </div>
            {pack ? (
              <p>
                Comparing with <b>{pack.project}</b> · {new Date(pack.saved).toLocaleString()}
              </p>
            ) : (
              <p>Review an item to add it to the encrypted file.</p>
            )}
            {!!rows.length ? (
              <div className="sync-rows">
                {rows.map((r) => {
                  const item = (r.local ?? r.file)!;
                  return (
                    <button
                      type="button"
                      key={r.key}
                      disabled={!!busy}
                      onClick={() => move("compare", r.key)}
                    >
                      <small>{kind[item.kind]}</small>
                      <b>{title(item)}</b>
                      <span data-conflict={r.status === "Different"}>
                        {r.status === "In sync" && changed.has(r.key) ? "Added" : r.status}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p>Save a layout or task profile, or approve a project memory to get started.</p>
            )}
            <small>
              Only current, approved memories from the latest 100 appear.
              {!!excluded && " Some private or unsupported items were excluded."} Import one item at a time.
              File changes wait for you to save.
            </small>
            <small>
              <ShieldCheck /> {draft.length} in file draft{dirty ? " · unsaved changes" : ""}
            </small>
            {!dirty && (
              <button className="wb-path" disabled={!!busy} onClick={start}>
                Choose another file
              </button>
            )}
          </>
        )}
      </div>
      <footer className="sync-actions">
        {busy && <small role="status">{busy}</small>}
        {problem && <small role="alert">{problem}</small>}
        {!layout.saved && <small role="alert">Layout changes are only available in this window.</small>}
        {status && <small role="status">{status}</small>}
        {discard ? (
          <>
            <small>Discard unsaved changes to the file draft?</small>
            <button className="btn" onClick={() => confirmDiscard(false)}>
              Keep editing
            </button>
            <button className="btn" data-variant="danger" onClick={close}>
              Discard draft
            </button>
          </>
        ) : secrets ? (
          <>
            <button className="btn" disabled={!!busy} onClick={saveFile ? () => move("compare") : start}>
              Back
            </button>
            {saveFile ? (
              <>
                <button
                  className="wb-primary"
                  disabled={!!busy}
                  onClick={() => void run("Encrypting…", () => save(false))}
                >
                  Download copy
                </button>
                {file?.handle && (
                  <button
                    className="btn"
                    disabled={!!busy || !confirmed}
                    onClick={() => void run("Updating…", () => save(true))}
                  >
                    Update linked file
                  </button>
                )}
              </>
            ) : (
              <button
                className="wb-primary"
                disabled={!!busy}
                onClick={() => void run("Unlocking…", unlockFile)}
              >
                Unlock file
              </button>
            )}
          </>
        ) : checking ? (
          <>
            {checking.status === "In sync" && (
              <button className="btn" disabled={!!busy} onClick={() => move("compare")}>
                Done
              </button>
            )}
            {checking.local && checking.status !== "In sync" && (
              <button className="btn" disabled={!!busy} onClick={() => stage(checking)}>
                <ArrowUpFromLine />
                {checking.file ? "Use local in file" : "Add to file"}
              </button>
            )}
            {checking.file && checking.status !== "In sync" && (
              <button
                className="wb-primary"
                disabled={!!busy || !confirmed}
                onClick={() => void run("Applying…", () => apply(checking))}
              >
                <ArrowDownToLine />
                Apply here
              </button>
            )}
          </>
        ) : screen === "compare" ? (
          <button className="wb-primary" disabled={!!busy || !draft.length} onClick={() => move("save")}>
            <FileLock2 />
            Save encrypted file
          </button>
        ) : (
          <button className="btn" disabled={!!busy} onClick={close}>
            Close
          </button>
        )}
      </footer>
    </Modal>
  );
}
