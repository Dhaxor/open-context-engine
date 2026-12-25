import { Chunk, File, DEFAULT_CHUNK_CONFIG } from "./types";
import { computeBlobName } from "./utils";

const BOUNDARY_PATTERNS = [
  /^(export\s+)?(default\s+)?(async\s+)?function\s+/,
  /^(export\s+)?(default\s+)?(abstract\s+)?(class|interface|type|enum)\s+/,
  /^(export\s+)?(const|let|var)\s+\w+\s*=\s*(\(|async|function)/,
  /^def\s+/,
  /^class\s+/,
  /^async\s+def\s+/,
  /^(pub\s+)?(fn|struct|impl|trait|enum|mod)\s+/,
  /^(public|private|protected|internal)\s+(static\s+)?(abstract\s+)?(class|interface|enum|void|async|record|struct)\s+/,
  /^func\s+/,
  /^type\s+\w+\s+struct/,
  /^package\s+/,
  /^module\s+/,
];

/** The most that the packer can show whole of 80 lines, which it numbers (see maxFileChars there). */
const MAX_PART_CHARS = 7_000;

/** Cuts `lines` into parts of at most `max` characters: between lines, and
 *  within a line that is longer than that by itself. */
export function splitByChars(lines: string[], startLine: number, max: number): { lines: string[]; start: number; end: number }[] {
  const out: { lines: string[]; start: number; end: number }[] = [];
  for (let first = 0; first < lines.length;) {
    let next = first, length = 0;
    while (next < lines.length && length + lines[next].length + 1 <= max) length += lines[next++].length + 1;
    if (next === first) {
      for (let at = 0; at < lines[first].length; at += max) out.push({ lines: [lines[first].slice(at, at + max)], start: startLine + first, end: startLine + first });
      next++;
    } else {
      out.push({ lines: lines.slice(first, next), start: startLine + first, end: startLine + next - 1 });
    }
    first = next;
  }
  return out;
}

export class CodeChunker {
  private chunkSize: number;
  private chunkOverlap: number;
  private maxChunkChars: number;

  constructor(
    chunkSize = DEFAULT_CHUNK_CONFIG.chunkSize,
    chunkOverlap = DEFAULT_CHUNK_CONFIG.chunkOverlap,
    maxChunkChars = 20000,
  ) {
    if (chunkOverlap >= chunkSize) throw new Error("chunkOverlap must be less than chunkSize");
    this.chunkSize = chunkSize;
    this.chunkOverlap = chunkOverlap;
    this.maxChunkChars = maxChunkChars;
  }

  chunkFile(file: File): Chunk[] {
    const lines = file.contents.split("\n");
    if (!lines.length || (lines.length === 1 && lines[0] === "")) return [];
    const spans = lines.length <= this.chunkSize
      ? [[1, lines.length] as [number, number]]
      : this.boundarySpans(lines);
    const chunks: Chunk[] = [];
    const ids = new Set<string>();
    for (const [start, end] of spans) {
      const body = lines.slice(start - 1, end);
      if (!body.length) continue;
      for (const sub of splitByChars(body, start, Math.min(MAX_PART_CHARS, this.maxChunkChars))) {
        const chunk = this.mk(file, sub.lines, sub.start, sub.end);
        // Two parts of one long line can be the same text, which is stored once.
        if (!ids.has(chunk.id)) chunks.push(chunk);
        ids.add(chunk.id);
      }
    }
    return chunks;
  }

  private boundarySpans(lines: string[]): [number, number][] {
    const bounds: number[] = [1];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l) continue;
      if (!BOUNDARY_PATTERNS.some(p => p.test(l))) continue;
      const lineNo = i + 1;
      if (lineNo - bounds[bounds.length - 1] >= 2) bounds.push(lineNo);
    }
    bounds.push(lines.length + 1);
    const spans: [number, number][] = [];
    for (let i = 0; i < bounds.length - 1; i++) {
      const start = bounds[i];
      let end = bounds[i + 1] - 1;
      while (end - start + 1 > this.chunkSize && i + 2 < bounds.length) break;
      spans.push([start, end]);
    }
    return this.mergeSmallAndSplitLarge(spans);
  }

  private mergeSmallAndSplitLarge(spans: [number, number][]): [number, number][] {
    const merged: [number, number][] = [];
    for (const s of spans) {
      const size = s[1] - s[0] + 1;
      if (size > this.chunkSize) {
        for (let ls = s[0]; ls <= s[1]; ls += Math.max(1, this.chunkSize - this.chunkOverlap)) {
          const le = Math.min(ls + this.chunkSize - 1, s[1]);
          merged.push([ls, le]);
          if (le >= s[1]) break;
        }
        continue;
      }
      const last = merged[merged.length - 1];
      if (last && (last[1] - last[0] + 1) + size <= this.chunkSize) {
        last[1] = s[1];
      } else {
        merged.push([s[0], s[1]]);
      }
    }
    return merged;
  }

  private mk(f: File, lines: string[], start: number, end: number): Chunk {
    const c = lines.join("\n");
    return {
      id: computeBlobName(`${f.path}:${start}-${end}`, c),
      path: f.path,
      startLine: start,
      endLine: end,
      contents: c,
    };
  }
}
