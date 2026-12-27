import * as React from "react";
import { createRoot } from "react-dom/client";
import { FileInput, ShieldCheck, Download } from "lucide-react";
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "./styles.css";
import { ChooseJSON, Excerpt, locationOf, ReviewLines, units } from "./review-lines";
import { readReviewData, saveReviewData } from "./review-io";
import { parseReview, parseFeedback, type ReviewFile, type Feedback } from "../review-file";
import "./reviewer.css";

function Reviewer() {
  const [file, load] = React.useState<ReviewFile>();
  const [digest, stamp] = React.useState("");
  const [author, sign] = React.useState("");
  const [at, select] = React.useState(0);
  const [comments, update] = React.useState<Record<number, string>>({});
  const [error, fail] = React.useState("");
  const [busy, wait] = React.useState(false);
  const [preview, review] = React.useState<Feedback>();
  const [saved, done] = React.useState(false);
  const notes = Object.entries(comments)
    .map(([i, body]) => ({ index: Number(i), body: body.trim() }))
    .filter((n) => n.body);
  const input = React.useRef<HTMLTextAreaElement>(null);
  React.useEffect(() => {
    const protect = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    if (notes.length && !saved) window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [notes.length, saved]);
  async function read(f: File) {
    wait(true);
    fail("");
    try {
      const data = parseReview(await readReviewData(f));
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(data)));
      stamp(Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join(""));
      load(data);
      update({});
      select(0);
      sign("");
      review(undefined);
      done(false);
    } catch {
      fail("Could not open this review. Choose a valid Trace review JSON file up to 256 KiB.");
    } finally {
      wait(false);
    }
  }
  function prepare() {
    if (!file) return;
    try {
      review(parseFeedback({ format: "trace.feedback.v1", id: file.id, digest, author, notes }));
      fail("");
    } catch {
      fail("Enter a display name and 1–30 plain-text comments without hidden characters.");
    }
  }
  const choose = (i: number) => {
    select(i);
    requestAnimationFrame(() => input.current?.focus());
  };
  const line = file?.lines[at];
  const back = () => {
    review(undefined);
    fail("");
  };
  return (
    <main className="peer-reader peer-stack">
      <header className="peer-row between">
        <b>
          Trace <span>/</span> Peer review
        </b>
        <span className="peer-row">
          <ShieldCheck size={16} />
          Offline viewer
        </span>
      </header>
      {!file || !line ? (
        <section className="reader-start peer-stack">
          <FileInput size={28} />
          <h1>Review selected changes</h1>
          <p>
            Open a review JSON file to read the selected lines and return comments. Everything stays in this
            tab until you save feedback.
          </p>
          <ChooseJSON title="Open review file" disabled={busy} read={read} />
        </section>
      ) : preview ? (
        <section className="reader-start peer-stack">
          <h1>
            Return {notes.length} {notes.length === 1 ? "comment" : "comments"}
          </h1>
          <p>
            Review {file.id.slice(0, 8)} · {preview.author} · Display name is self-reported.
          </p>
          {preview.notes.map((n) => (
            <div className="peer-quote" key={n.index}>
              <small>{locationOf(file.lines[n.index])}</small>
              <Excerpt line={file.lines[n.index]} />
              <span className="reader-body">{n.body}</span>
            </div>
          ))}
          <p>
            The file includes your display name, comments, line references, review ID and fingerprint. Source
            text is excluded unless you quote it.
          </p>
          <div className="peer-row between">
            <button className="btn" onClick={back}>
              Edit notes
            </button>
            <button
              className="btn peer-primary"
              onClick={() => {
                saveReviewData(preview);
                done(true);
              }}
            >
              <Download size={16} />
              Save feedback
            </button>
          </div>
          {saved && (
            <>
              <p role="status">Return the feedback JSON file to the author through a trusted channel.</p>
              <ChooseJSON title="Open another review" disabled={busy} read={read} />
            </>
          )}
        </section>
      ) : (
        <>
          <div className="peer-row between">
            <h1>Selected changes</h1>
            <span className="mono">
              {file.id.slice(0, 8)} · {units(file.lines.length, "line")}
            </span>
          </div>
          <div className="reader-grid">
            <section className="peer-stack">
              <p>Select a line to comment. The author chose these excerpts. Other changes may be missing.</p>
              <ReviewLines
                lines={file.lines}
                current={at}
                choose={choose}
                marked={new Set(notes.map((n) => n.index))}
              />
            </section>
            <section className="peer-stack reader-note">
              <div className="peer-row between">
                <h2>Review notes</h2>
                <span>{notes.length} / 30</span>
              </div>
              <div className="peer-quote">
                <small>{locationOf(line)}</small>
                <Excerpt line={line} />
              </div>
              <label>
                Comment
                <textarea
                  ref={input}
                  rows={4}
                  maxLength={1000}
                  value={comments[at] ?? ""}
                  onChange={(e) => {
                    update({ ...comments, [at]: e.target.value });
                    done(false);
                  }}
                  placeholder="What should the author check?"
                />
              </label>
              <label>
                Display name
                <input
                  maxLength={48}
                  value={author}
                  onChange={(e) => {
                    sign(e.target.value);
                    done(false);
                  }}
                />
              </label>
              {notes.length > 1 && (
                <div className="peer-row">
                  {notes.map((n, i) => (
                    <button
                      key={n.index}
                      className="btn"
                      aria-pressed={n.index === at}
                      title={locationOf(file.lines[n.index])}
                      onClick={() => choose(n.index)}
                    >
                      Note {i + 1}
                    </button>
                  ))}
                </div>
              )}
              <button
                className="btn peer-primary"
                disabled={!author.trim() || !notes.length || notes.length > 30}
                onClick={prepare}
              >
                Review feedback
              </button>
              <p>Notes live in this tab. Save before closing.</p>
            </section>
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Reviewer />);
