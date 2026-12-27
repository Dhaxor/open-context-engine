import * as React from "react";
import { ArrowLeft, Archive, Check, ChevronRight, FileUp, Quote, ShieldCheck, Trash2 } from "lucide-react";
import { basename } from "../format";
import { Modal } from "./workbench";
import type { TraceTransport } from "./transport";
import {
  MAX_SELECTION,
  validTitle,
  previewTranscript,
  quoteTranscript,
  MAX_TRANSCRIPT,
  type TranscriptAction,
  type TranscriptPreview,
  type TranscriptResult,
  type TranscriptSummary,
} from "../transcript";
import "./imports.css";

type Page =
  | { kind: "library" }
  | { kind: "preview"; data: TranscriptPreview }
  | { kind: "saved"; data: TranscriptResult };
const describe = (e: unknown) => (e instanceof Error ? e.message : "Could not read this import.");
const count = (n: number) => n + (n === 1 ? " message" : " messages");
const read = async (file: File) => {
  if (file.size > MAX_TRANSCRIPT) throw Error("Choose a transcript up to 16 MiB.");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw Error("Choose a UTF-8 text file.");
  }
  return previewTranscript(text);
};
export function ImportDialog({
  client,
  close,
  insert,
  blocked,
  project,
}: {
  client: TraceTransport;
  close: () => void;
  insert: (s: string) => void;
  blocked: boolean;
  project: string;
}) {
  const [page, show] = React.useState<Page>({ kind: "library" });
  const [list, setList] = React.useState<TranscriptSummary[]>();
  const [query, search] = React.useState("");
  const [busy, wait] = React.useState(false);
  const [error, fail] = React.useState("");
  const [removing, remove] = React.useState(false);
  const [title, name] = React.useState("");
  const [checked, check] = React.useState<Set<number>>(new Set());
  const [review, inspect] = React.useState(false);
  const picker = React.useRef<HTMLInputElement>(null);
  const request = (change: TranscriptAction) => client.workspace!("imported-history", { change });
  const go = (next: Page) => {
    check(new Set());
    inspect(false);
    remove(false);
    fail("");
    search("");
    setList(undefined);
    show(next);
    name(next.kind === "preview" ? next.data.source + " conversation" : "");
  };
  const back = () => go({ kind: "library" });
  const run = async (fn: () => Promise<void>) => {
    wait(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(describe(e));
    } finally {
      wait(false);
    }
  };
  React.useEffect(() => {
    if (page.kind !== "library") return;
    const controller = new AbortController();
    setList(undefined);
    fail("");
    const timer = setTimeout(
      () => {
        client.workspace!("imported-history", { change: { op: "list", query } }, controller.signal)
          .then((rows) => {
            if (!controller.signal.aborted) setList(rows);
          })
          .catch((e) => {
            if (!controller.signal.aborted) fail(describe(e));
          });
      },
      query ? 180 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, query, page.kind]);
  const wrap = (content: React.ReactNode) => (
    <Modal title="Imported conversations" close={close}>
      <div className="imports">{content}</div>
    </Modal>
  );
  const warning = error && <p role="alert">{error}</p>;
  if (page.kind === "library")
    return wrap(
      <>
        <div className="imports-top">
          <div>
            <h3>Bring in a conversation</h3>
            <small>OpenCode JSON · Claude Code or Codex JSONL · 16 MiB max</small>
          </div>
          <input
            ref={picker}
            hidden
            type="file"
            accept=".json,.jsonl"
            aria-label="Transcript file"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void run(async () => go({ kind: "preview", data: await read(file) }));
            }}
          />
          <button className="wb-primary" disabled={busy} onClick={() => picker.current?.click()}>
            <FileUp />
            Choose file
          </button>
        </div>
        <div className="imports-note">
          <ShieldCheck />
          <span>The file stays in this browser. Only messages you select and save go to this project.</span>
        </div>
        <div className="imports-line">
          <b title={project}>Saved in {basename(project)}</b>
          <small>{list?.length ?? "…"}</small>
        </div>
        <input
          type="search"
          maxLength={120}
          aria-label="Search imports"
          placeholder="Search titles, sources and messages"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        {warning}
        <div className="imports-scroll">
          {!list && !error && <small role="status">Reading imports…</small>}
          {list?.length === 0 && (
            <p>{query ? "No matching imports." : "No saved conversations from other agents yet."}</p>
          )}
          {list?.map((item) => (
            <button
              className="imports-entry"
              key={item.id}
              disabled={busy}
              onClick={() =>
                run(async () => go({ kind: "saved", data: await request({ op: "open", id: item.id }) }))
              }
            >
              <Archive />
              <span>
                {item.title}
                <small>
                  {item.source} · {count(item.count)} · {new Date(item.saved).toLocaleDateString()}
                </small>
              </span>
              <ChevronRight />
            </button>
          ))}
        </div>
      </>,
    );
  const saved = page.kind === "saved" ? page.data.summary : undefined;
  const source = page.kind === "preview" ? page.data.source : page.data.summary.source;
  const all = page.data.messages;
  const messages = all.filter((m) => checked.has(m.position));
  const selection = { source, title: title.trim(), messages };
  const bytes = new TextEncoder().encode(JSON.stringify(selection)).length;
  let quote = "",
    problem = "";
  if (checked.size) {
    if (saved) {
      try {
        quote = quoteTranscript(source, messages);
      } catch (e) {
        problem = describe(e);
      }
    } else if (!title.trim()) problem = "Name the import to save it.";
    else if (bytes > MAX_SELECTION || messages.length > 200 || !validTitle(selection.title))
      problem =
        bytes > MAX_SELECTION || messages.length > 200
          ? "Choose at most 200 messages and 256 KiB."
          : "Use a short title without private details.";
  }
  const visible = review
    ? messages
    : all.filter((m) => m.text.toLowerCase().includes(query.trim().toLowerCase()));
  const act = () => {
    if (busy || !messages.length || problem) return;
    if (!review) {
      inspect(true);
      return;
    }
    if (saved) {
      if (!blocked) {
        insert(quote);
        close();
      }
      return;
    }
    void run(async () => go({ kind: "saved", data: await request({ op: "save", excerpt: selection }) }));
  };
  return wrap(
    <>
      <div className="imports-line">
        <button disabled={busy} onClick={review ? () => inspect(false) : back}>
          <ArrowLeft />
          {review ? "Edit selection" : "Library"}
        </button>
        <b>{source}</b>
        <small>
          {saved ? "Saved copy" : "Local preview"} · {count(all.length)}
        </small>
      </div>
      {saved ? (
        <div className="imports-line">
          <h3>{saved.title}</h3>
          {removing ? (
            <>
              <button disabled={busy} onClick={() => remove(false)}>
                Cancel
              </button>
              <button
                className="imports-delete"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await request({ op: "remove", id: saved.id });
                    back();
                  })
                }
              >
                Remove from project
              </button>
            </>
          ) : (
            <button disabled={busy} onClick={() => remove(true)}>
              <Trash2 />
              Remove
            </button>
          )}
        </div>
      ) : (
        <label>
          Import title · <span title={project}>{basename(project)}</span>
          <input
            type="text"
            aria-label="Import title"
            maxLength={80}
            disabled={busy || review}
            value={title}
            onChange={(e) => name(e.target.value)}
          />
        </label>
      )}
      {page.kind === "preview" && (
        <small>
          {page.data.hidden > 0 && <>{page.data.hidden} filtered for privacy or size. </>}
          {page.data.excluded > 0 && <>{page.data.excluded} other records skipped. </>}Check for sensitive
          content before saving.
        </small>
      )}
      {!review && (
        <input
          type="search"
          aria-label="Find messages"
          placeholder="Find a message in this conversation"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
      )}
      {review && (
        <div className="imports-note">
          <ShieldCheck />
          {saved
            ? "Untrusted text can influence an agent. Review the quote before sending."
            : "Only these messages and the title will be saved on the project host. The source and roles are unverified."}
        </div>
      )}
      <div className="imports-scroll" key={String(review) + query}>
        {review && saved ? (
          <pre>{quote}</pre>
        ) : (
          visible.map((m) => (
            <label className="imports-message" key={m.position} data-selected={checked.has(m.position)}>
              <input
                type="checkbox"
                disabled={busy || review}
                aria-label={"Message " + m.position}
                checked={checked.has(m.position)}
                onChange={() => {
                  const next = new Set(checked);
                  if (next.has(m.position)) next.delete(m.position);
                  else next.add(m.position);
                  check(next);
                  fail("");
                }}
              />
              <span>
                <small>
                  <b>{m.role === "user" ? "User" : "Assistant"}</b>
                  <span className="mono">#{m.position}</span>
                </small>
                {m.text}
              </span>
            </label>
          ))
        )}
        {!visible.length && <p>No matching messages.</p>}
      </div>
      {removing && <small>Removing this import leaves any copies in drafts or conversations.</small>}
      {warning}
      {problem && <small role="alert">{problem}</small>}
      {saved && blocked && (
        <small>Finish the current action or clear the command in the composer before quoting.</small>
      )}
      <div className="imports-line imports-foot">
        <div>
          <b>{messages.length} selected</b>
          <small>
            {saved
              ? "Quotes stay in your unsent draft"
              : (messages.length ? (bytes / 1024).toFixed(1) : 0) + " / 256 KiB"}
          </small>
        </div>
        {!review && messages.length > 0 && (
          <button disabled={busy} onClick={() => check(new Set())}>
            Clear
          </button>
        )}
        <button
          className="wb-primary"
          disabled={busy || !!problem || !messages.length || (!!saved && blocked) || removing}
          onClick={act}
        >
          {!review ? (
            <>
              Review selection
              <ChevronRight />
            </>
          ) : saved ? (
            <>
              <Quote />
              Add to draft
            </>
          ) : (
            <>
              <Check />
              Save import
            </>
          )}
        </button>
      </div>
    </>,
  );
}
