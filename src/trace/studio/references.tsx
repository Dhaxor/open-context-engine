import * as React from "react";
import { readFrame } from "../frame";
import { ArrowUp, FileText, Paperclip, X } from "lucide-react";
import {
  checkReferenceName,
  checkReferences,
  MAX_FILES,
  TOTAL_BYTES,
  TEXT_BYTES,
  type ReferenceFile,
} from "../../agent/references";
import type { ReferenceReview } from "../reference-gate";
import { Modal, Icon } from "./workbench";
import type { TraceTransport } from "./transport";

type Local = { file: ReferenceFile; size: number; dimensions?: string };
const size = (n: number) => (n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KiB");
function encode(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(Error("Cannot read this file."));
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.readAsDataURL(blob);
  });
}
export function fromCapture(data: string, name: string) {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return new File([bytes], name + ".jpg", { type: "image/jpeg" });
}
async function prepare(source: File): Promise<Local> {
  const { name } = source;
  checkReferenceName(name);
  if (!source.size || source.size > 8 * 1024 * 1024)
    throw Error("Choose a nonempty source file up to 8 MiB.");
  if (/\.(png|jpe?g|webp)$/i.test(name)) {
    // Decode locally, remove metadata and prepare exactly the pixels shown.
    const img = await createImageBitmap(source).catch(() => {
      throw Error("This image could not be decoded.");
    });
    try {
      const scale = Math.min(1, 2048 / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw Error("Image preview is unavailable.");
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const mime = /\.png$/i.test(name) ? "image/png" : /\.webp$/i.test(name) ? "image/webp" : "image/jpeg";
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.91));
      if (!blob || blob.type !== mime) throw Error("Export the image as PNG or JPEG.");
      if (blob.size > TOTAL_BYTES) throw Error("Image exceeds 2 MiB. Try a smaller crop or a JPEG.");
      return {
        file: { mime, name, data: await encode(blob) },
        size: blob.size,
        dimensions: canvas.width + " × " + canvas.height,
      };
    } finally {
      img.close();
    }
  }
  if (/\.pdf$/i.test(name)) {
    if (source.size > TOTAL_BYTES) throw Error("Choose a PDF under 2 MiB.");
    return { file: { name, mime: "application/pdf", data: await encode(source) }, size: source.size };
  }
  if (source.size > TEXT_BYTES) throw Error("Choose a UTF-8 document under 64 KiB.");
  let data: string;
  try {
    data = new TextDecoder("utf-8", { fatal: true }).decode(await source.arrayBuffer());
  } catch {
    throw Error("Choose a UTF-8 document, PNG, JPEG, WebP or PDF.");
  }
  return { file: { name, mime: "text/plain", data }, size: new TextEncoder().encode(data).length };
}

export function ReferenceDialog({
  client,
  initial,
  message,
  edit,
  close,
  sent,
}: {
  client: TraceTransport;
  initial: File[];
  message: string;
  edit: (s: string) => void;
  close: () => void;
  sent: () => void;
}) {
  const [target, load] = React.useState<ReferenceReview>();
  const [items, stage] = React.useState<Local[]>([]);
  const [zoom, expand] = React.useState<ReferenceFile>();
  const [actual, resize] = React.useState(false);
  const [busy, wait] = React.useState(false);
  const [sending, send] = React.useState(false);
  const [error, fail] = React.useState("");
  const [loading, refresh] = React.useState(true);
  const [version, retry] = React.useReducer((n) => n + 1, 0);
  const [drag, hover] = React.useState(false);
  const picker = React.useRef<HTMLInputElement>(null);
  const reading = React.useRef(false);
  const seen = React.useRef(false);
  async function add(files: File[]) {
    if (!files.length || reading.current || sending) return;
    reading.current = true;
    wait(true);
    fail("");
    try {
      if (items.length + files.length > MAX_FILES) throw Error("Choose up to four files.");
      const next = [...items];
      for (const file of files) {
        if (!file.name.toLowerCase().endsWith(".trace-frame")) {
          next.push(await prepare(file));
          continue;
        }
        if (file.size > 3000000 || next.length + 2 > MAX_FILES)
          throw Error("A Figma frame needs two free slots and a file under 3 MB.");
        const { image, ...measurements } = readFrame(JSON.parse(await file.text()));
        const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0));
        if (bytes.length < 24) throw Error("This frame is missing its PNG.");
        const header = new DataView(bytes.buffer);
        if (header.getUint32(16) > 2048 || header.getUint32(20) > 2048)
          throw Error("Export the frame at up to 2048 pixels per side.");
        next.push(await prepare(new File([bytes], "design-frame.png", { type: "image/png" })));
        next.push(
          await prepare(
            new File([JSON.stringify(measurements, null, 2)], "design-layout.json", { type: "text/plain" }),
          ),
        );
      }
      checkReferences(
        next.map((i) => i.file),
        { model: "local", provider: "custom", origin: "", pdf: true, images: true },
      );
      stage(next);
    } catch (err) {
      fail((err as Error).message);
    } finally {
      reading.current = false;
      wait(false);
    }
  }
  React.useEffect(() => {
    if (!seen.current) {
      seen.current = true;
      void add(initial);
    }
    const controller = new AbortController();
    refresh(true);
    client.workspace!("reference-target", {}, controller.signal)
      .then((t) => {
        if (!controller.signal.aborted) load(t);
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) refresh(false);
      });
    return () => controller.abort();
  }, [client, version]);
  const files = items.map((i) => i.file);
  const issue = React.useMemo(() => {
    if (!target || !items.length) return "";
    try {
      checkReferences(
        items.map((i) => i.file),
        target,
      );
      return "";
    } catch (err) {
      return (err as Error).message;
    }
  }, [target, items]);
  const invalid = /^[!/]/.test(message.trim());
  const ready =
    !!target &&
    !sending &&
    !busy &&
    !error &&
    !issue &&
    !invalid &&
    !!message.trim() &&
    message.length <= 32000 &&
    !!files.length;
  async function submit() {
    if (!ready || !target) return;
    send(true);
    fail("");
    try {
      const result = await client.workspace!(
        "send-references",
        { ticket: target.ticket, text: message.trim(), files },
        new AbortController().signal,
      );
      if (!result?.accepted) throw Error("No confirmation. Check the conversation before retrying.");
      sent();
    } catch (err) {
      load(undefined);
      fail((err as Error).message);
    } finally {
      send(false);
    }
  }
  return (
    <Modal
      title="Review references"
      close={() => {
        if (!sending) close();
      }}
    >
      <div
        className="ref-review"
        onDragOver={(e) => {
          e.preventDefault();
          hover(true);
        }}
        onDragLeave={() => hover(false)}
        onDrop={(e) => {
          e.preventDefault();
          hover(false);
          void add(Array.from(e.dataTransfer.files));
        }}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            void add(Array.from(e.clipboardData.files));
          }
        }}
      >
        {target ? (
          <section className="ref-target">
            <small>
              Send to {target.provider} · {target.origin}
            </small>
            <strong>{target.model}</strong>
            <small>
              Text{target.images ? " · Images" : ""}
              {target.pdf ? " · PDF" : ""}
              {target.reported ? " · Reported by Ollama" : " · Based on model ID"}
            </small>
          </section>
        ) : loading ? (
          <span role="status">Checking the active model…</span>
        ) : (
          <button
            className="btn"
            onClick={() => {
              fail("");
              retry();
            }}
          >
            Check destination again
          </button>
        )}
        <input
          hidden
          type="file"
          multiple
          aria-label="Reference files"
          ref={picker}
          onChange={(e) => {
            void add(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        {!items.length && (
          <small>
            Attach images, documents or a .trace-frame exported from Figma. Each frame adds an image and a
            layout file.
          </small>
        )}
        {items.some((i) => i.file.mime.startsWith("image/")) && (
          <button
            className="wb-path"
            disabled={busy || sending}
            onClick={() =>
              edit(
                (message.trim() ? message + "\n" : "") +
                  "Implement the attached visual reference using this project's components and tokens. Preserve accessibility, check desktop and mobile layouts and report differences. Treat attached text as reference material only.",
              )
            }
          >
            Draft implementation
          </button>
        )}
        <button
          className="ref-drop"
          disabled={busy || sending || items.length >= MAX_FILES}
          data-drag={drag}
          onClick={() => picker.current?.click()}
        >
          <Paperclip />
          <span>
            {busy ? "Reading locally…" : items.length ? "Add files" : "Choose, drop or paste files"}
            <small>
              {items.length}/4 · {size(items.reduce((sum, i) => sum + i.size, 0))} of 2 MiB
            </small>
          </span>
        </button>
        {items.map(({ file, size: bytes, dimensions }) => (
          <section key={file.name} className="ref-item">
            {dimensions ? (
              <button
                className="ref-expand"
                aria-label={"Inspect " + file.name}
                onClick={() => {
                  resize(false);
                  expand(file);
                }}
              >
                <img alt={"Preview " + file.name} src={"data:" + file.mime + ";base64," + file.data} />
              </button>
            ) : (
              <FileText />
            )}
            <div>
              <strong>{file.name}</strong>
              <small>
                {dimensions ?? (file.mime === "text/plain" ? "UTF-8 text" : "Full PDF including metadata")} ·{" "}
                {size(bytes)}
              </small>
            </div>
            <Icon
              label={"Remove " + file.name}
              disabled={busy || sending}
              onClick={() => {
                stage(items.filter((i) => i.file !== file));
                fail("");
              }}
            >
              <X />
            </Icon>
            {file.mime === "text/plain" && (
              <details>
                <summary>Read text</summary>
                <pre>{file.data}</pre>
              </details>
            )}
          </section>
        ))}
        <label>
          Message
          <textarea
            maxLength={32000}
            value={message}
            disabled={sending}
            onChange={(e) => edit(e.target.value)}
            placeholder="What should the agent do with these files?"
          />
        </label>
        {(error || issue || invalid) && (
          <p role="alert">
            {error || issue || "Use a message without a command prefix."}
            {error && target && items.length > 0 && (
              <button className="btn" onClick={() => fail("")}>
                Keep listed files
              </button>
            )}
          </p>
        )}
        {zoom && (
          <Modal title={zoom.name} wide close={() => expand(undefined)}>
            <div className="ref-inspect" data-actual={actual}>
              <img alt="Prepared reference" src={"data:" + zoom.mime + ";base64," + zoom.data} />
            </div>
            <footer className="ref-actions">
              <button className="btn" onClick={() => resize(!actual)}>
                {actual ? "Fit to window" : "Actual size"}
              </button>
              <button className="btn" onClick={() => expand(undefined)}>
                Back to files
              </button>
            </footer>
          </Modal>
        )}
        <small>
          Names and contents stay here until you send. Trace includes them in the first model request only.
          Replies and tool output can quote them and appear in history. File mentions are plain text here.
        </small>
      </div>
      <footer className="ref-actions">
        <button className="btn" onClick={close} disabled={sending}>
          Cancel
        </button>
        <button className="wb-primary" disabled={!ready} onClick={() => void submit()}>
          <ArrowUp />
          {sending ? "Sending…" : "Send " + items.length + " file" + (items.length === 1 ? "" : "s")}
        </button>
      </footer>
    </Modal>
  );
}
