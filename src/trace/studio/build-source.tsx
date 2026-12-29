import * as React from "react";
import { FileCode2, RotateCw, Save, Undo2 } from "lucide-react";
import type { DocumentView } from "../intelligence";
import type { BuildFiles } from "../build-files";
import type { TraceTransport } from "./transport";
import type { BuildEditor } from "./build-editor";
import { Icon, loadEditor } from "./workbench";

type Props = {
  client: TraceTransport;
  paths: string[];
  files: BuildFiles;
  buffer: BuildEditor;
  saved: () => void;
  blocked: boolean;
};

type Renderer =
  | "waiting"
  | "plain"
  | "failed"
  | {
      library: Awaited<ReturnType<typeof loadEditor>>;
      target: ReturnType<BuildFiles["current"]>;
      doc: DocumentView;
      conflicted: boolean;
    };

const compactQuery = "(max-width:680px), (pointer:coarse)";

function useTouchKeyboard() {
  const [compact, set] = React.useState(() => window.matchMedia(compactQuery).matches);
  React.useEffect(() => {
    const media = window.matchMedia(compactQuery);
    const adapt = () => set(media.matches);
    media.addEventListener("change", adapt);
    return () => media.removeEventListener("change", adapt);
  }, []);
  return compact;
}

export function BuildSource(props: Props) {
  const { files, paths } = props;
  const compact = useTouchKeyboard();
  const location = files.current();
  const file = location?.file ?? paths[0];
  const [revision, reload] = React.useReducer((n) => n + 1, 0);
  if (!file || !location) return null;
  return (
    <article className="build-source" aria-label="Source editor">
      <header>
        <FileCode2 />
        <select
          aria-label="Build file"
          title={file}
          value={file}
          onChange={(e) => files.select(e.target.value)}
        >
          {paths.map((p) => (
            <option key={p} value={p}>
              {files.get(p) ? "• " : ""}
              {p}
            </option>
          ))}
        </select>
        <Icon
          label="Reload source"
          disabled={files.isSaving(file)}
          onClick={() => {
            props.buffer.close();
            files.select(file);
            reload();
          }}
        >
          <RotateCw />
        </Icon>
      </header>
      <SourceBuffer
        key={JSON.stringify([file, location?.line, location?.revision, location?.column, revision, compact])}
        {...props}
        file={file}
        compact={compact}
        reload={() => {
          props.buffer.close();
          files.select(file);
          reload();
        }}
      />
    </article>
  );
}

function SourceBuffer({
  buffer: editorView,
  file,
  files,
  client,
  compact,
  blocked,
  reload,
  saved,
}: Props & { file: string; compact: boolean; reload: () => void }) {
  const container = React.useRef<HTMLDivElement>(null);
  const editor = React.useRef<ReturnType<BuildEditor["attach"]>>(null);
  const saveButton = React.useRef<HTMLButtonElement>(null);
  const base = React.useRef<DocumentView>(null);
  const [ready, mark] = React.useState<DocumentView>();
  const [failure, fail] = React.useState("");
  const [renderer, renderWith] = React.useState<Renderer>(compact ? "plain" : "waiting");
  // Once a person starts selecting, typing or scrolling, keep the native
  // control until the next open. Replacing it would lose their caret and undo.
  const keepPlain = () => {
    if (renderer === "waiting") renderWith("plain");
  };
  const [stale, conflict] = React.useState(false);
  const draft = files.get(file),
    saving = files.isSaving(file);
  // If a save from another mode or viewport is still in flight, open the
  // resulting revision. Reading the disk early would resurrect an old draft.
  const [waiting, wait] = React.useState(() => files.isSaving(file));
  React.useEffect(() => {
    if (waiting && !saving) wait(false);
  }, [waiting, saving]);
  React.useEffect(() => {
    if (waiting) return;
    const abort = new AbortController();
    const { signal } = abort;
    const target = files.current();
    async function read() {
      const rich = compact ? undefined : loadEditor().catch(() => undefined);
      const { doc, error } = await client.workspace!("document", { file }, signal).then(
        (doc: DocumentView) => ({ doc, error: "" }),
        (e) => ({ doc: undefined, error: e instanceof Error ? e.message : "Source unavailable." }),
      );
      if (signal.aborted) return;
      const record = files.get(file);
      if (!record && (!doc || doc.path !== file)) throw Error(error || "Source unavailable.");
      if (target?.revision && doc?.revision !== target.revision && !record)
        throw Error("Source changed. Reload the file or refresh the search.");
      const original = record?.doc ?? doc!;
      const buffer = record?.text ?? original.text;
      base.current = original;
      const conflicted = !!record && (!doc || doc.revision !== record.doc.revision || !doc.editable);
      if (conflicted) {
        conflict(true);
        fail(
          error
            ? error + " Copy your edits before discarding."
            : "File changed on disk or is now read only. Copy your edits before discarding.",
        );
      }
      mark(original);
      if (!rich) return;
      const library = await rich;
      if (signal.aborted) return;
      renderWith((current) => {
        if (current !== "waiting") return current;
        return library ? { library, target, doc: { ...original, text: buffer }, conflicted } : "failed";
      });
    }
    void read().catch((e) => {
      if (!signal.aborted) fail(e instanceof Error ? e.message : "Error loading source.");
    });
    return () => {
      abort.abort();
      base.current = null;
    };
  }, [compact, client, file, files, waiting]);

  React.useLayoutEffect(() => {
    if (typeof renderer === "string" || !container.current) return;
    try {
      editor.current = editorView.attach(
        renderer.library,
        container.current,
        renderer.target,
        renderer.doc,
        {
          save: () => saveButton.current?.click(),
          change: (text) => {
            if (base.current) files.edit(base.current, text);
          },
        },
        renderer.conflicted,
      );
    } catch {
      editorView.close();
      renderWith("failed");
    }
    return () => {
      editor.current?.dispose();
      editor.current = null;
    };
  }, [renderer, files, editorView]);

  React.useEffect(() => {
    if (ready) editor.current?.readonly(!ready.editable || saving);
  }, [saving, ready, renderer]);

  async function save() {
    if (blocked || stale || saving || !ready?.editable) return;
    editor.current?.readonly(true);
    const doc = await files.save(file, (fields) => client.workspace!("save", fields, undefined, false));
    if (doc) {
      if (base.current) {
        base.current = doc;
        mark(doc);
      }
      saved();
    }
    // Reload to check the saved revision on conflict. The user's draft is kept
    // in BuildFiles and reopened against its original base.
    if (!doc && base.current && files.error(file)?.includes("changed on disk")) reload();
    editor.current?.readonly(!base.current?.editable);
  }
  const warning = failure || files.error(file);
  const status =
    waiting || saving
      ? "Saving…"
      : !ready
        ? "Opening…"
        : !ready.editable
          ? "Read only"
          : draft
            ? "Unsaved edits"
            : compact
              ? "Saved on disk"
              : renderer === "failed"
                ? "Plain text · reload to retry the editor"
                : renderer === "waiting"
                  ? "Plain text · loading syntax…"
                  : renderer === "plain"
                    ? "Plain text · Ctrl / ⌘ S"
                    : "UTF-8 · Ctrl / ⌘ S";
  return (
    <>
      {typeof renderer === "string" && ready ? (
        <textarea
          key={file}
          aria-label={"Source for " + file}
          className={compact ? "build-text" : "build-text build-plain"}
          onFocus={keepPlain}
          onPointerDown={keepPlain}
          onScroll={keepPlain}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          readOnly={saving || !ready.editable}
          defaultValue={draft?.text ?? ready.text}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              saveButton.current?.click();
            }
          }}
          onChange={(e) => {
            keepPlain();
            const doc = base.current!;
            const text = e.currentTarget.value;
            files.edit(doc, doc.text.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text);
          }}
        />
      ) : (
        <div className="build-code" ref={container} aria-busy={!ready && !failure} />
      )}
      {warning && <p role="alert">{warning}</p>}
      <footer>
        <small role="status">
          {!ready && warning ? "Couldn't open" : blocked && draft ? "Save when agent stops" : status}
        </small>
        {!!draft && (
          <Icon
            label="Discard unsaved edits"
            disabled={saving}
            onClick={() => {
              if (window.confirm("Discard your unsaved edits to " + file + "?")) {
                files.discard(file);
                reload();
              }
            }}
          >
            <Undo2 />
          </Icon>
        )}
        <button
          className="btn"
          ref={saveButton}
          disabled={!draft || !ready?.editable || saving || blocked || stale}
          onClick={save}
        >
          <Save />
          Save file
        </button>
      </footer>
    </>
  );
}
