import * as React from "react";
import { FileCode2, MessageSquare } from "lucide-react";
import type { ReviewLine } from "../review-file";
import "./review-lines.css";

export const units = (number: number, unit: "line" | "file") =>
  number + " " + unit + (number === 1 ? "" : "s");
export function Excerpt({ line }: { line: ReviewLine }) {
  return (
    <span className="peer-excerpt mono" data-side={line.side}>
      <span>{line.number}</span>
      <i>{line.side}</i>
      <span>{line.text || " "}</span>
    </span>
  );
}
export const locationOf = (l: ReviewLine) =>
  l.file + " · " + (l.side === "-" ? "before" : "after") + " line " + l.number;
export function ReviewLines({
  lines,
  select,
  marked,
  current,
  choose,
}: {
  lines: ReviewLine[];
  select?: (i: number) => void;
  marked?: Set<number>;
  current?: number;
  choose?: (i: number) => void;
}) {
  return (
    <div className="peer-files">
      {lines.map((line, i) => {
        const prev = lines[i - 1],
          start = prev?.file !== line.file;
        const gap = !start && prev.side === line.side && line.number !== prev.number + 1;
        const active = marked?.has(i);
        return (
          <React.Fragment key={i}>
            {start && (
              <div className="peer-file mono">
                <FileCode2 size={16} />
                {line.file}
              </div>
            )}
            {gap && (
              <div className="peer-gap" aria-label="Lines omitted">
                ···
              </div>
            )}
            {select ? (
              <label className="peer-pick" data-on={active}>
                <input
                  type="checkbox"
                  checked={!!active}
                  aria-label={"Include " + locationOf(line)}
                  onChange={() => select(i)}
                />
                <Excerpt line={line} />
              </label>
            ) : choose ? (
              <button
                type="button"
                className="peer-pick"
                aria-label={"Comment on " + locationOf(line)}
                aria-pressed={current === i}
                onClick={() => choose(i)}
              >
                <MessageSquare size={16} fill={active ? "currentColor" : "none"} />
                <Excerpt line={line} />
              </button>
            ) : (
              <Excerpt line={line} />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}
export function ChooseJSON({
  title,
  read,
  disabled,
}: {
  title: string;
  read: (f: File) => void;
  disabled?: boolean;
}) {
  const pick = React.useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={pick}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) read(f);
        }}
      />
      <button type="button" className="btn" disabled={disabled} onClick={() => pick.current?.click()}>
        {title}
      </button>
    </>
  );
}
