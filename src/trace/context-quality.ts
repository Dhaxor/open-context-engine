import type { ContextEntry } from "./protocol";
import { extractMentions } from "./composer";

function key(path: string) {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

/** Score what the ledger actually records. Overlap means repeated source
 * coordinates, not proof of identical text (a file may have changed). */
export function contextQuality(entries: ContextEntry[], prompt: string) {
  const requested = [...new Set(extractMentions(prompt).map(key))];
  const sources = new Set<string>();
  const intervals = new Map<string, [number, number][]>();
  const scores: number[] = [];
  let total = 0;
  for (const entry of entries) {
    if (entry.evicted || !["retrieval", "files"].includes(entry.bucket)) continue;
    const file = key(entry.label);
    sources.add(file);
    if (entry.bucket !== "retrieval") continue;
    if (typeof entry.score === "number" && Number.isFinite(entry.score)) scores.push(entry.score);
    const match = /^(\d+)-(\d+)$/.exec(entry.lines ?? "");
    if (!match) continue;
    const a = +match[1],
      b = +match[2];
    if (!Number.isSafeInteger(b) || a < 1 || b < a) continue;
    const ranges = intervals.get(file) ?? [];
    ranges.push([a, b]);
    intervals.set(file, ranges);
    total += b - a + 1;
  }
  let repeated = 0;
  const overlaps: string[] = [];
  for (const [file, ranges] of intervals) {
    let end = 0,
      duplicate = 0;
    for (const [a, b] of ranges.sort((x, y) => x[0] - y[0])) {
      duplicate += Math.max(0, Math.min(b, end) - a + 1);
      end = Math.max(b, end);
    }
    if (duplicate) overlaps.push(file);
    repeated += duplicate;
  }
  const missing = requested.filter((p) => !sources.has(p));
  return {
    files: sources.size,
    missing,
    overlaps,
    total,
    repeated,
    requested: requested.length,
    matched: requested.length - missing.length,
    meanRelevance: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
    uniqueness: total ? Math.round((100 * (total - repeated)) / total) : null,
  };
}
