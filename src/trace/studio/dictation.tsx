import * as React from "react";
import { Mic, Square, ArrowRight, ClipboardCheck, Search } from "lucide-react";
import { voicePreview, voiceText, type VoicePreview } from "../voice";
import "./dictation.css";
import { Modal } from "./workbench";

// Not every browser exposes Web Speech, and remote recognition can be a
// separate processor from the selected model. Never start it on mount.
interface Speech {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  processLocally?: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: (e: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void;
  onerror: (e: { error: string }) => void;
  onend: () => void;
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Speech;
  webkitSpeechRecognition?: new () => Speech;
};
export function Dictation({
  close,
  insert,
  open,
  localOnly,
  allowTask,
  blocked,
}: {
  close: () => void;
  insert: (text: string) => void;
  open: (request: VoicePreview) => void;
  localOnly: boolean;
  allowTask: boolean;
  blocked: boolean;
}) {
  const api = window as SpeechWindow;
  const Engine = api.SpeechRecognition ?? api.webkitSpeechRecognition;
  const local = !!Engine && "processLocally" in Engine.prototype;
  const [device, choose] = React.useState(local);
  const [text, edit] = React.useState("");
  const preview = voicePreview(text);
  const available = !!Engine && (!localOnly || local);
  const [active, listen] = React.useState(false);
  const [error, fail] = React.useState("");
  const recognizer = React.useRef<Speech | null>(null);
  React.useEffect(() => {
    if (localOnly) {
      choose(local);
      listen(false);
    }
    return () => {
      const s = recognizer.current;
      recognizer.current = null;
      try {
        s?.abort();
      } catch {
        /* detached */
      }
    };
  }, [localOnly, local]);
  const start = () => {
    if (!Engine || !available || recognizer.current) return;
    fail("");
    try {
      const s = new Engine();
      recognizer.current = s;
      const draft = text.trim();
      s.lang = navigator.language;
      s.continuous = true;
      s.interimResults = true;
      if (local) s.processLocally = localOnly || device;
      if ((device || localOnly) && s.processLocally !== true) throw Error("Offline recognition unavailable");
      s.onresult = (event) => {
        if (recognizer.current !== s) return;
        const results = Array.from(event.results, (r) => r[0].transcript.trim());
        edit([draft, ...results].filter(Boolean).join(" "));
      };
      s.onerror = (e) => {
        if (recognizer.current !== s) return;
        recognizer.current = null;
        listen(false);
        fail(
          e.error === "not-allowed"
            ? "Microphone permission denied. Check browser settings."
            : e.error === "language-not-supported"
              ? "On-device speech is unavailable for this language. Check your browser’s language packs."
              : "Recognition stopped · " + e.error,
        );
      };
      s.onend = () => {
        if (recognizer.current === s) {
          recognizer.current = null;
          listen(false);
        }
      };
      listen(true);
      s.start();
    } catch {
      recognizer.current = null;
      listen(false);
      fail("Unable to start speech recognition. Check microphone permissions.");
    }
  };
  const reason =
    preview?.kind === "task" && !allowTask
      ? "Enable parallel sessions and a project check to draft a task."
      : undefined;
  return (
    <Modal title="Dictate a message" close={close}>
      <div className="wb-form voice">
        {available ? (
          <>
            <div className="voice-listen">
              <button
                className="btn"
                type="button"
                onClick={() => {
                  if (!active) return start();
                  try {
                    recognizer.current?.stop();
                  } catch {
                    fail("Stop recording in your browser or close this dialog.");
                  }
                }}
              >
                {active ? (
                  <>
                    <Square /> Stop listening
                  </>
                ) : (
                  <>
                    <Mic /> Start listening
                  </>
                )}
              </button>
              <span role="status" data-on={active}>
                {active ? "Listening…" : navigator.language}
              </span>
            </div>
            {local && (
              <label className="desk-dependency">
                <input
                  type="checkbox"
                  checked={localOnly || device}
                  disabled={localOnly || active}
                  onChange={(e) => choose(e.target.checked)}
                />
                On-device recognition only
              </label>
            )}
            <small>
              {localOnly || device
                ? "Audio stays on this device."
                : "Your browser may send audio to its speech service."}{" "}
              Recording starts only when you choose.
            </small>
            {error && <p role="alert">{error}</p>}
          </>
        ) : (
          <small>
            {Engine
              ? "This workspace requires on-device speech."
              : "Speech recognition is unavailable in this browser."}{" "}
            Type here or use your keyboard’s microphone.
          </small>
        )}
        <label>
          Transcript
          <textarea
            aria-label="Dictation transcript"
            readOnly={active}
            rows={4}
            maxLength={12000}
            placeholder="Plan offline reading. Verify that bookmarks still work."
            value={text}
            onChange={(e) => edit(e.target.value)}
          />
        </label>
        {!active && preview ? (
          <section className="voice-preview" aria-label="Proposed action">
            {preview.kind === "task" ? (
              <>
                <strong>
                  <ClipboardCheck /> {preview.plan ? "Reviewed plan" : "Task draft"}
                </strong>
                <p>{preview.goal}</p>
                {!!preview.criteria.length && (
                  <>
                    <small>For human confirmation</small>
                    <ul>
                      {preview.criteria.map((label, i) => (
                        <li key={i}>{label}</li>
                      ))}
                    </ul>
                  </>
                )}
              </>
            ) : preview.kind === "find" ? (
              <>
                <strong>
                  <Search /> Search projects
                </strong>
                <p>{preview.query}</p>
              </>
            ) : (
              <strong>
                <ArrowRight />
                Open {preview.title}
              </strong>
            )}
            {reason && <small>{reason}</small>}
          </section>
        ) : (
          <small>
            Try “Plan offline reading. Verify that bookmarks still work”, “Search this project for bookmarks”
            or “Show timeline”.
          </small>
        )}
        {blocked && <p role="alert">Finish the active turn or command before inserting a draft.</p>}
        {text.length > 12000 && <p role="alert">Shorten the transcript to 12,000 characters.</p>}
      </div>
      <footer className="voice-actions">
        <button
          className={preview ? "btn" : "wb-primary"}
          type="button"
          disabled={blocked || active || !text.trim() || text.length > 12000}
          onClick={() => {
            insert(voiceText(text));
            close();
          }}
        >
          Add to draft
        </button>
        {!active && preview && (
          <button
            className="wb-primary"
            type="button"
            disabled={!!reason || (blocked && preview.kind === "task")}
            onClick={() => open(preview)}
          >
            {preview.kind === "task"
              ? "Review task"
              : preview.kind === "find"
                ? "Review search"
                : "Open view"}
          </button>
        )}
      </footer>
    </Modal>
  );
}
