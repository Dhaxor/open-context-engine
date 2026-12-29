import type { Impact } from "./intelligence";
import { queryTerms, taskKind, type TaskKind } from "./task-kind";
import { estimateTokens } from "../agent/utils";
import { privateLine } from "./private-line";

export type Signal =
  | "source"
  | "caller"
  | "upstream"
  | "dependency"
  | "test"
  | "contract"
  | "migration"
  | "decision"
  | "convention"
  | "failure"
  | "coverage"
  | "recent"
  | "constraint";
export interface Candidate {
  kind: Signal;
  path?: string;
  line?: number;
  revision?: string;
  reason: string;
  text: string;
  weight: number;
}
export interface ContextSummary {
  kind: TaskKind;
  update?: import("./task-feedback").Adaptation;
  estimated: number;
  budget: number;
  window: number;
  skipped: number;
  stale: number;
  sources: {
    kind: Signal;
    path?: string;
    line?: number;
    revision?: string;
    reason: string;
    tokens: number;
  }[];
}
// Conservative English inflections complement FTS5's Porter tokenizer in
// the lexical stage. Never rewrite paths, excerpts or the query itself.
function stem(word: string) {
  if (word.length < 5) return word;
  if (word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  if (word.length > 6 && word.endsWith("ed")) return word.slice(0, -2);
  return word;
}

/** Promote the actual query hits and their enclosing class in preference to
 * an unrelated declaration near the top of the file. Outline coordinates
 * never copy chunk contents, even when source excerpts are turned off. */
export function sourceFocus(
  symbols: Impact["symbols"],
  terms: string[],
  matches: ReadonlyArray<Pick<import("../core/types").Chunk, "startLine" | "symbolName" | "parentSymbol">>,
) {
  const entries = symbols.filter(({ name }) => name.length <= 128 && !privateLine(name));
  const ranked = entries
    .map((entry) => {
      const name = entry.name.toLowerCase();
      const words = terms.reduce((n, t) => n + (name.includes(t) || name.includes(stem(t)) ? 1 : 0), 0);
      const i = matches.findIndex(
        (hit) =>
          hit.startLine === entry.line ||
          hit.symbolName === entry.name ||
          (!hit.symbolName && entry.line >= hit.startLine && entry.line - hit.startLine <= 6),
      );
      const owner = matches.some((hit) => hit.parentSymbol === entry.name);
      return { ...entry, score: words * 4 + (i < 0 ? 0 : 6 / (1 + i / 2)) + (owner ? 3 : 0) };
    })
    .sort((a, b) => b.score - a.score);
  const line = ranked[0]?.score ? ranked[0].line : (matches[0]?.startLine ?? ranked[0]?.line ?? 1);
  // Use #L so a legitimate symbol such as activeToken followed by a line
  // number is unambiguously a coordinate, not a key/value credential.
  const names = ranked
    .slice(0, 6)
    .map((s) => s.name + "#L" + s.line)
    .join(", ");
  return { line, names };
}

const boosts: Partial<Record<TaskKind, Signal[]>> = {
  review: ["caller", "contract", "test", "coverage", "upstream"],
  repair: ["failure", "test", "recent", "decision"],
  interface: ["convention", "constraint", "decision", "dependency"],
  refactor: ["contract", "caller", "upstream", "migration", "constraint"],
  test: ["test", "coverage", "failure", "caller"],
  docs: ["decision", "constraint", "contract"],
  format: ["convention"],
  explore: ["upstream", "dependency", "caller"],
};

/**
 * Keep the best lexical hit, then prefer matches in identifiers over
 * repeated mentions in large bodies, fixtures or prompt text. A candidate
 * can only come from this project's local keyword index.
 */
export function questionHits<
  T extends Pick<
    import("../core/types").Chunk,
    "symbolName" | "parentSymbol" | "path" | "contents" | "startLine"
  >,
>(term: string, raw: T[], alternatives: T[]) {
  const words = queryTerms(term);
  if (words.length < 2) return raw;
  // A leading verb describes what to do in a natural-language request.
  // Don't let it win just because many filenames contain a verb such as
  // "map" or "test". Exact identifiers retain the lexical top position.
  const instruction =
    /^\s*(map|review|fix|test|show|implement|improve|add|trace|check|explain|find|update|compare|use)\s+/i
      .exec(term)?.[1]
      .toLowerCase();
  const parts = (v: string) =>
    new Set(v.split(/(?<=[a-z])(?=[A-Z])|[^\p{L}\p{N}]+/u).map((w) => stem(w.toLowerCase())));
  // Each search has its own rank scale. Appending a focused list to a long
  // raw list demotes its best results, and first-wins deduplication discards
  // corroborating evidence. Give each location one vote per search.
  const candidates = new Map<string, { row: T; rank: number }>();
  for (const hits of [raw, alternatives]) {
    const seen = new Set<string>();
    for (const [index, row] of hits.entries()) {
      const key = row.path + "\0" + row.startLine;
      if (seen.has(key)) continue;
      seen.add(key);
      const candidate = candidates.get(key) ?? { row, rank: 0 };
      const vote = 4 / (1 + index / 10);
      // The two queries share words. Discount the weaker vote so that an
      // exact identifier seen by only one search can outrank generic overlap.
      candidate.rank = Math.max(candidate.rank, vote) + Math.min(candidate.rank, vote) / 2;
      candidates.set(key, candidate);
    }
  }
  const ranked = Array.from(candidates.values(), ({ row, rank }) => {
    const symbol = parts((row.symbolName ?? "") + " " + (row.parentSymbol ?? ""));
    const file = parts(row.path.split("/").pop() ?? "");
    const text = (row.contents ?? "").slice(0, 3000).toLowerCase();
    const match = words.reduce((n, w) => {
      if (words.length > 2 && instruction === w) return n;
      const token = stem(w);
      const named = token.length >= 3 && (symbol.has(token) || file.has(token));
      return n + (named ? 4 : 0) + (text.includes(token) ? 1 : 0);
    }, 0);
    return { row, value: match + rank };
  });
  // Keep the lexical winner in first position. Quoted names and explicit
  // file mentions are selected upstream, ahead of the ranked candidates.
  const first = ranked.shift();
  ranked.sort((a, b) => b.value - a.value);
  return first ? [first.row, ...ranked.map((r) => r.row)] : [];
}

export function compileEvidence(
  goal: string,
  input: Candidate[],
  options: { limit?: number; window?: number; stale?: number } = {},
) {
  const kind = taskKind(goal);
  const window = Number.isSafeInteger(options.window) && options.window! > 0 ? options.window! : 32000;
  const limit = Number.isSafeInteger(options.limit) && options.limit! > 0 ? options.limit! : 1600;
  const budget = Math.min(limit, 4096, Math.floor(window / 12));
  const entries = input
    .filter(
      (c) =>
        c.text.trim() &&
        c.text.length <= 2400 &&
        !c.text.split(/\r?\n/).some(privateLine) &&
        !privateLine(c.reason) &&
        (!c.path || !privateLine(c.path)),
    )
    .map((c) => ({ c, score: c.weight + (boosts[kind]?.includes(c.kind) ? 18 : 0) }))
    .sort((a, b) => b.score - a.score || a.c.text.length - b.c.text.length);
  const sources: ContextSummary["sources"] = [];
  const seen = new Set<string>(),
    parts: string[] = [];
  // The symbol outline and its optional snippet have independent priorities.
  // Reuse a citation only after the first part has actually fit, and only at
  // the same line and revision. Keep both reasons in the inspection panel.
  const citations = new Map<string, number>();
  let estimated = 0;
  for (const { c } of entries) {
    const { weight, text, ...source } = c;
    const key = (c.path ?? "") + "|" + text.trim().replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    const cite = c.kind === "source" && c.path ? JSON.stringify([c.path, c.line, c.revision]) : undefined;
    const existing = cite ? citations.get(cite) : undefined;
    const heading =
      existing === undefined
        ? "[" + c.kind + (c.path ? " · " + c.path + (c.line ? ":" + c.line : "") : "") + "] "
        : "";
    const row = heading + text.trim();
    const tokens = estimateTokens((parts.length ? "\n" : "") + row);
    if (estimated + tokens > budget || sources.length >= 36) continue;
    estimated += tokens;
    if (existing !== undefined) parts[existing] += "\n" + row;
    else {
      if (cite) citations.set(cite, parts.length);
      parts.push(row);
    }
    sources.push({ ...source, tokens });
    seen.add(key);
  }
  const summary: ContextSummary = {
    estimated,
    window,
    budget,
    sources,
    kind,
    skipped: input.length - sources.length,
    stale: options.stale ?? 0,
  };
  return { prompt: parts.join("\n"), summary };
}

const contract =
  /(?:^|\/)(?:openapi|swagger|schema|contracts?|api|graphql|proto|sdk)(?:[./_-]|$)|\.(?:proto|gql|graphql|d\.ts)$/i;
const migration = /(?:^|\/)(?:migrations?|db\/schema|prisma|alembic|drizzle)(?:[./_-]|$)|\.sql$/i;
const architecture = /(?:^|\/)(?:architecture|adr|decisions|contributing|codeowners)(?:[./_-]|$)/i;

export interface ForecastEdge {
  path: string;
  from: string;
  via: string;
  depth: 1 | 2;
  symbol?: string;
}
export function predictImpact(maps: Impact[], paths: string[], callers: (p: string) => string[]) {
  const allowed = new Set(paths),
    direct: ForecastEdge[] = [],
    indirect: ForecastEdge[] = [];
  const roots = new Set(maps.map((m) => m.path));
  const seen = new Set(roots);
  let truncated = maps.some((m) => m.truncated);
  for (const m of maps)
    for (const edge of m.incoming) {
      if (seen.has(edge.path) || !allowed.has(edge.path)) continue;
      if (direct.length >= 24) {
        truncated = true;
        break;
      }
      direct.push({ ...edge, from: m.path, depth: 1 });
      seen.add(edge.path);
    }
  for (const parent of direct.slice(0, 12))
    for (const next of callers(parent.path)) {
      if (!allowed.has(next) || seen.has(next)) continue;
      if (indirect.length >= 24) {
        truncated = true;
        break;
      }
      indirect.push({ path: next, from: parent.path, depth: 2, via: "possible upstream import or call" });
      seen.add(next);
    }
  if (direct.length > 12) truncated = true;
  const connected = [...new Set([...seen, ...maps.flatMap((m) => m.outgoing.map((e) => e.path))])].filter(
    (p) => allowed.has(p),
  );
  const contracts = connected.filter((p) => contract.test(p));
  const migrations = connected.filter((p) => migration.test(p));
  const constraints = paths
    .filter(
      (p) =>
        architecture.test(p) &&
        (/^[^/]+$/.test(p) || [...roots].some((root) => p.split("/")[0] === root.split("/")[0])),
    )
    .slice(0, 4);
  const consumers = direct.filter((e) => contracts.includes(e.from)).map((e) => e.path);
  const risks: string[] = [];
  if (contracts.length)
    risks.push(
      "Check compatibility for " + contracts.length + " API or contract file(s). Verify each known consumer.",
    );
  if (migrations.length) risks.push("Inspect schema changes, upgrade and rollback on a disposable database.");
  if (indirect.length)
    risks.push("Run integration tests for " + indirect.length + " possible second-hop caller(s).");
  if (direct.length && !maps.some((m) => m.tests.length))
    risks.push("No linked test found. Add a focused caller regression test.");
  if (truncated) risks.push("Only a bounded part of the dependency graph is shown.");
  return {
    direct,
    indirect,
    contracts,
    consumers,
    migrations,
    constraints,
    risks,
    truncated,
    routes: [] as import("./task-links").TaskLink[],
  };
}
