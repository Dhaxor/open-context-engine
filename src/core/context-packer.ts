import { SearchResult } from "./types";

export interface PackingOptions {
  maxTotalChars?: number;
  maxFileChars?: number;
  maxChunksPerFile?: number;
  mergeLineGap?: number;
}

export interface PackingDecision {
  path: string;
  lines: string;
  action: "included" | "merged" | "dropped";
  reason: string;
  chars: number;
  score?: number;
}

export interface PackedContext {
  output: string;
  decisions: PackingDecision[];
  includedFiles: number;
  includedChunks: number;
  droppedChunks: number;
  totalChars: number;
}

interface Span {
  path: string;
  startLine: number;
  endLine: number;
  lines: Line[];
  score: number;
  symbols: Set<string>;
  sourceCount: number;
}

/** A line of code with its number, or a note that some are missing. */
interface Line { n?: number; text: string }

const DEFAULTS = { maxTotalChars: 24_000, maxFileChars: 8_000, maxChunksPerFile: 4, mergeLineGap: 8 };

export function packSearchResults(results: SearchResult[], opts: PackingOptions = {}): PackedContext {
  const cfg = { ...DEFAULTS, ...opts };
  const decisions: PackingDecision[] = [];
  if (!results.length) return { output: "No results found.", decisions, includedFiles: 0, includedChunks: 0, droppedChunks: 0, totalChars: 17 };

  const byPath = new Map<string, SearchResult[]>();
  for (const r of results) {
    const arr = byPath.get(r.chunk.path) ?? [];
    arr.push(r); byPath.set(r.chunk.path, arr);
  }
  const files = [...byPath.entries()].sort((a, b) => maxScore(b[1]) - maxScore(a[1]));
  const sections: string[] = [];
  let total = 0, includedChunks = 0, droppedChunks = 0;

  for (const [path, fileResults] of files) {
    const selected = fileResults
      .sort((a, b) => b.score - a.score)
      .slice(0, cfg.maxChunksPerFile)
      .sort((a, b) => a.chunk.startLine - b.chunk.startLine);
    for (const r of fileResults.slice(cfg.maxChunksPerFile)) {
      droppedChunks++;
      decisions.push(decision(r, "dropped", "per-file chunk budget"));
    }

    const { text, spans, dropped } = renderFile(path, mergeSpans(selected, cfg, decisions), cfg.maxFileChars, decisions);
    let fileBody = text;
    droppedChunks += dropped;
    if (!spans.length) continue;
    if (total + fileBody.length > cfg.maxTotalChars) {
      const remaining = cfg.maxTotalChars - total;
      if (remaining < 400) {
        droppedChunks += spans.reduce((n, s) => n + s.sourceCount, 0);
        for (const s of spans) decisions.push(spanDecision(s, "dropped", "total context budget"));
        continue;
      }
      fileBody = fileBody.slice(0, remaining - 28) + "\n... (file truncated)";
    }
    sections.push(fileBody);
    total += fileBody.length + 7;
    includedChunks += spans.reduce((n, s) => n + s.sourceCount, 0);
    if (total >= cfg.maxTotalChars) break;
  }

  const output = [
    `Relevant context (packed): ${sections.length} file${sections.length === 1 ? "" : "s"}, ${includedChunks} chunk${includedChunks === 1 ? "" : "s"}${droppedChunks ? `, ${droppedChunks} dropped by budget` : ""}.`,
    sections.join("\n\n---\n\n"),
  ].filter(Boolean).join("\n\n");
  return { output, decisions, includedFiles: sections.length, includedChunks, droppedChunks, totalChars: output.length };
}

/** Joins neighbours, as long as the result can be shown whole. */
function mergeSpans(results: SearchResult[], cfg: { mergeLineGap: number; maxFileChars: number }, decisions: PackingDecision[]): Span[] {
  const spans: Span[] = [];
  for (const r of results) {
    const c = r.chunk;
    const last = spans[spans.length - 1];
    const near = last !== undefined && c.startLine <= last.endLine + cfg.mergeLineGap;
    const lines = c.contents.split("\n").map((text, i): Line => ({ n: c.startLine + i, text })).filter(l => !near || l.n! > last.endLine);
    const symbols = [c.symbolName, c.parentSymbol].filter(Boolean) as string[];
    if (near && (!lines.length || sizeOf(last.lines) + sizeOf(lines) < cfg.maxFileChars * 0.9)) {
      const gap = c.startLine - last.endLine - 1;
      if (gap > 0) last.lines.push({ text: `... (${gap} lines omitted)` });
      last.lines.push(...lines);
      last.endLine = Math.max(last.endLine, c.endLine);
      last.score = Math.max(last.score, r.score);
      for (const s of symbols) last.symbols.add(s);
      last.sourceCount += 1;
      decisions.push(decision(r, "merged", `nearby range ${last.startLine}-${last.endLine}`));
    } else {
      spans.push({ path: c.path, startLine: lines[0].n!, endLine: c.endLine, lines, score: r.score, symbols: new Set(symbols), sourceCount: 1 });
      decisions.push(decision(r, "included", "selected by rank"));
    }
  }
  return spans;
}

/** The best spans get the room first, and are shown in the order of the file.
 *  One that is too long is cut: its beginning says more than nothing at all. */
function renderFile(path: string, all: Span[], maxChars: number, decisions: PackingDecision[]): { text: string; spans: Span[]; dropped: number } {
  const header = (spans: Span[]) => {
    const symbols = [...new Set(spans.flatMap(s => [...s.symbols]))].slice(0, 8);
    return `## ${path}${symbols.length ? `\nSymbols: ${symbols.join(", ")}` : ""}`;
  };
  let used = header(all).length, dropped = 0;
  const blocks = new Map<Span, string>();
  for (const s of [...all].sort((a, b) => b.score - a.score)) {
    const title = `\n\nLines ${s.startLine}-${s.endLine} (score ${s.score.toFixed(4)}):\n`;
    const lines = cut(s, maxChars - used - title.length);
    if (!lines) {
      dropped += s.sourceCount;
      decisions.push(spanDecision(s, "dropped", "per-file character budget"));
      continue;
    }
    const block = title + lines.map(show).join("\n");
    blocks.set(s, block); used += block.length + 1;
  }
  const spans = all.filter(s => blocks.has(s));
  return { text: [header(spans), ...spans.map(s => blocks.get(s))].join("\n"), spans, dropped };
}

/** As many of its first lines as there is room for, or nothing if those say too little. */
function cut({ lines, endLine }: Span, room: number): Line[] | null {
  if (sizeOf(lines) <= room) return lines;
  let end = 0;
  for (let size = 60; end < lines.length && (size += sizeOf([lines[end]])) <= room;) end++; // 60 for the note
  return end < 5 ? null : [...lines.slice(0, end), { text: `... (cut here, continues to line ${endLine})` }];
}

function show({ n, text }: Line): string { return n === undefined ? text : `${String(n).padStart(5)} │ ${text}`; }
function sizeOf(lines: Line[]): number { return lines.reduce((sum, l) => sum + show(l).length + 1, 0); }
function maxScore(results: SearchResult[]): number { return Math.max(...results.map(r => r.score)); }
function decision(r: SearchResult, action: PackingDecision["action"], reason: string): PackingDecision { return { path: r.chunk.path, lines: `${r.chunk.startLine}-${r.chunk.endLine}`, action, reason, chars: r.chunk.contents.length, score: r.score }; }
function spanDecision(s: Span, action: PackingDecision["action"], reason: string): PackingDecision { return { path: s.path, lines: `${s.startLine}-${s.endLine}`, action, reason, chars: sizeOf(s.lines), score: s.score }; }
