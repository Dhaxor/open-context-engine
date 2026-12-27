import * as React from "react";
import { Mic, Square } from "lucide-react";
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
export function Dictation({ close, insert }: { close: () => void; insert: (text: string) => void }) {
  const api = window as SpeechWindow;
  const Engine = api.SpeechRecognition ?? api.webkitSpeechRecognition;
  const local = !!Engine && "processLocally" in Engine.prototype;
  const [device, choose] = React.useState(local);
  const [text, edit] = React.useState("");
  const [active, listen] = React.useState(false);
  const [error, fail] = React.useState("");
  const recognizer = React.useRef<Speech | null>(null);
  React.useEffect(
    () => () => {
      const s = recognizer.current;
      recognizer.current = null;
      s?.abort();
    },
    [],
  );
  const start = () => {
    if (!Engine || recognizer.current) return;
    fail("");
    try {
      const s = new Engine();
      recognizer.current = s;
      const draft = text.trim();
      s.lang = navigator.language;
      s.continuous = true;
      s.interimResults = true;
      if (local) s.processLocally = device;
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
      s.start();
      listen(true);
    } catch {
      recognizer.current = null;
      listen(false);
      fail("Unable to start speech recognition. Check microphone permissions.");
    }
  };
  return (
    <Modal title="Dictate a message" close={close}>
      <div className="wb-form">
        {!Engine ? (
          <p>
            This browser does not provide speech recognition. You can use your system’s dictation in the
            composer.
          </p>
        ) : (
          <>
            {local && (
              <label className="desk-dependency">
                <input
                  type="checkbox"
                  disabled={active}
                  checked={device}
                  onChange={(e) => choose(e.target.checked)}
                />
                On-device recognition only
              </label>
            )}
            <small>
              {device
                ? "Speech recognition stays on this device."
                : "Your browser may send audio to its speech service."}{" "}
              Review the text before adding it to your draft.
            </small>
            <button className="wb-path" onClick={() => (active ? recognizer.current?.stop() : start())}>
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
            <span role="status">{active ? "Listening…" : navigator.language}</span>
            {error && <p role="alert">{error}</p>}
            <textarea
              aria-label="Dictation transcript"
              readOnly={active}
              rows={5}
              value={text}
              onChange={(e) => edit(e.target.value)}
            />
            <button
              className="wb-primary"
              disabled={active || !text.trim()}
              onClick={() => {
                const phrase = text.trim();
                insert(/^[!/]/.test(phrase) ? "Dictation · " + phrase : phrase);
                close();
              }}
            >
              Add to draft
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
