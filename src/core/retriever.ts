import * as path from "path";
import { SqliteStore, underPrefix } from "./sqlite-store";
import { SearchResult, SearchConfig } from "./types";
import { EmbeddingProvider } from "./embedder";
import { Reranker } from "./reranker";
import { packSearchResults, PackingDecision } from "./context-packer";
import { RecencyScores, applyRecencyBoost } from "./git-recency";
import { expandQuery } from "./query-expander";
import { fusionProfile } from "./query-profile";
import { QueryCache } from "./query-cache";
import { GraphExpander } from "./graph-expander";
import { moduleResolver } from "./code-graph";
import { createLogger, errText } from "./log";

const log = createLogger("retriever");

export interface RetrieveOptions {
  pathPrefix?: string;
  expandSymbols?: boolean;
  topK?: number;
  activePath?: string;
  openPaths?: string[];
  contextText?: string;
  /** Incremental-stage callback: invoked the moment each pipeline stage's
   *  results exist (bm25 → vector → fused → reranked). BM25 fires before the
   *  query embedding round-trip, so consumers get first results in
   *  milliseconds. See StreamingRetriever for the async-iterator wrapper. */
  onStage?: (stage: "bm25" | "vector" | "fused" | "reranked", results: SearchResult[]) => void;
  /** Throw when the query cannot be embedded, instead of answering from
   *  keywords. For measuring, where a silent switch would spoil the score. */
  requireVectors?: boolean;
}

export type RetrievalStageName = "bm25" | "vector" | "fused" | "reranked" | "expanded";

/** When a pipeline stage landed and how many candidates it held. Consumers use
 *  this to show retrieval progressing instead of an opaque spinner. */
export interface RetrievalStageTiming {
  stage: RetrievalStageName;
  ms: number;
  count: number;
}

export interface RetrievalDebugItem {
  rank: number;
  path: string;
  lines: string;
  symbolName?: string;
  parentSymbol?: string;
  score: number;
  vectorScore?: number;
  bm25Score?: number;
  rerankScore?: number;
  reason?: string;
  preview: string;
}

/** Every candidate list one ranking run produced, kept so `retrieveDebug` can
 *  report on the same run `retrieve` returned. */
export interface RankedStages {
  /** Why this index with vectors was searched by keyword only. */
  keywordOnlyReason?: string;
  vectorHits: SearchResult[];
  bm25Hits: SearchResult[];
  fused: SearchResult[];
  results: SearchResult[];
  finalK: number;
}

export interface RetrievalDebugReport {
  query: string;
  signals: string[];
  editorContext?: { activePath?: string; openPaths: string[]; contextSignals: string[] };
  vectorHits: RetrievalDebugItem[];
  bm25Hits: RetrievalDebugItem[];
  fused: RetrievalDebugItem[];
  ranked: RetrievalDebugItem[];
  expanded: RetrievalDebugItem[];
  final: RetrievalDebugItem[];
  /** Full final results (after expansion), so callers needn't re-run the pipeline. */
  finalResults: SearchResult[];
  /** Set when the embedding provider failed on the query, so that only the
   *  keyword half of the search ran. */
  keywordOnlyReason?: string;
  packing?: { includedFiles: number; includedChunks: number; droppedChunks: number; totalChars: number; decisions: PackingDecision[]; preview: string };
}

export class HybridRetriever {
  private cache: QueryCache;
  private recency: RecencyScores | null = null;
  private graphExpander: GraphExpander | null = null;

  constructor(
    private store: SqliteStore,
    private embedder: EmbeddingProvider,
    private search: SearchConfig,
    private reranker?: Reranker,
    cache?: QueryCache,
  ) {
    this.cache = cache ?? new QueryCache();
  }

  recentFileScore(path: string): number {
    return this.recency?.scores.get(path) ?? 0;
  }

  setRecencyScores(scores: RecencyScores): void {
    this.recency = scores;
  }

  setGraphExpander(expander: GraphExpander): void {
    this.graphExpander = expander;
  }

  getCache(): QueryCache {
    return this.cache;
  }

  async retrieve(query: string, opts: RetrieveOptions = {}): Promise<SearchResult[]> {
    return (await this.retrieveWithReason(query, opts)).results;
  }

  /** `retrieve`, plus why only keywords were searched if that is what happened. */
  async retrieveWithReason(query: string, opts: RetrieveOptions = {}): Promise<{ results: SearchResult[]; keywordOnlyReason?: string }> {
    const { ranked, expansion } = await this.runPipeline(query, opts);
    return { results: expansion.results, keywordOnlyReason: ranked.keywordOnlyReason };
  }

  /**
   * The one retrieval pipeline. `retrieve` projects its results; `retrieveDebug`
   * builds a report from the same run. They MUST NOT diverge — an explanation
   * that describes a pipeline production never ran is worse than no explanation,
   * and the harness renders this report as evidence to the user.
   */
  private async runPipeline(query: string, opts: RetrieveOptions): Promise<{
    ranked: RankedStages;
    trimmed: SearchResult[];
    expansion: { results: SearchResult[]; reasons: Map<string, string> };
  }> {
    const ranked = await this.rank(query, opts);
    const trimmed = this.applyMinScore(ranked.results).slice(0, ranked.finalK);
    return { ranked, trimmed, expansion: this.expandFor(trimmed, query, opts) };
  }

  /** Graph expansion when the AST code graph is available, symbol/proximity
   *  expansion otherwise, and neither when the caller opted out. */
  private expandFor(trimmed: SearchResult[], query: string, opts: RetrieveOptions): { results: SearchResult[]; reasons: Map<string, string> } {
    if (!(opts.expandSymbols ?? this.search.expandSymbols ?? true)) {
      return { results: trimmed, reasons: new Map<string, string>() };
    }
    const { pathPrefix } = opts;
    if (this.graphExpander) return this.graphExpander.expand(trimmed, query, { pathPrefix });
    const { results, reasons } = this.expandResults(trimmed, query);
    return { results: pathPrefix ? results.filter(r => underPrefix(r.chunk.path, pathPrefix)) : results, reasons };
  }

  /**
   * Relevance floor (SearchConfig.minScore). RRF fusion scores live on a
   * ~1/60 scale, so the floor deliberately applies to the BOUNDED per-result
   * relevance signals instead: the reranker's 0..1 relevance when present,
   * else vector cosine SIMILARITY (vectorScore stores sqlite-vec's cosine
   * distance, so similarity = 1 - distance). Keyword-only results (unbounded
   * BM25, no vector) are never floored — no comparable scale to cut on.
   */
  private applyMinScore(results: SearchResult[]): SearchResult[] {
    const floor = this.search.minScore ?? 0;
    if (floor <= 0) return results;
    return results.filter(r => {
      const relevance = r.rerankScore ?? (r.vectorScore !== undefined ? 1 - r.vectorScore : undefined);
      return relevance === undefined || relevance >= floor;
    });
  }

  async retrieveDebug(query: string, opts: RetrieveOptions = {}): Promise<RetrievalDebugReport> {
    const { ranked, trimmed, expansion: expanded } = await this.runPipeline(query, opts);
    const packed = packSearchResults(expanded.results, { maxTotalChars: this.search.maxOutputLength });
    const fusion = this.search.adaptiveFusion === false ? null : fusionProfile(query);
    return {
      query,
      signals: [
        ...querySignals(query),
        ...(fusion ? [`fusion: ${fusion.shape}-shaped (bm25×${fusion.bm25}, vector×${fusion.vector})`] : ["fusion: balanced (adaptive off)"]),
      ],
      editorContext: {
        activePath: opts.activePath,
        openPaths: opts.openPaths ?? [],
        contextSignals: [...querySignals(opts.contextText ?? "")],
      },
      vectorHits: toDebugItems(ranked.vectorHits.slice(0, 12)),
      bm25Hits: toDebugItems(ranked.bm25Hits.slice(0, 12)),
      fused: toDebugItems(ranked.fused.slice(0, 12)),
      ranked: toDebugItems(ranked.results.slice(0, 12)),
      expanded: toDebugItems(expanded.results.slice(trimmed.length), expanded.reasons),
      final: toDebugItems(expanded.results, expanded.reasons),
      finalResults: expanded.results,
      ...(ranked.keywordOnlyReason ? { keywordOnlyReason: ranked.keywordOnlyReason } : {}),
      packing: { ...packed, preview: packed.output.slice(0, 4000) },
    };
  }

  private async rank(query: string, opts: RetrieveOptions = {}): Promise<RankedStages> {
    const candidateK = opts.topK != null ? Math.max(opts.topK * 4, 40) : (this.search.candidateK ?? 60);
    const finalK = opts.topK ?? this.search.topK;

    // Opt-out for callers that want the raw configured weights (A/B harness).
    const fusion = this.search.adaptiveFusion === false
      ? { shape: "intent" as const, vector: 1, bm25: 1, signals: [] }
      : fusionProfile(query);

    const { original, expanded } = expandQuery(query);
    const vectorQuery = expanded;

    // BM25 first: it's a synchronous local SQLite query, so streaming
    // consumers see their first results before the (network) query embed.
    const bm25Hits = this.store.bm25Search(original, candidateK, opts.pathPrefix);
    opts.onStage?.("bm25", bm25Hits);

    // Keyword-only mode (sqlite-vec unavailable): the short-circuit must come
    // BEFORE the query embed — an empty vectorSearch alone would still spend
    // (or crash on) an embedding call that has nothing to consume it.
    let vectorHits: SearchResult[] = [];
    let keywordOnlyReason: string | undefined;
    if (this.store.isVectorAvailable()) {
      let queryVec = this.cache.getEmbedding(vectorQuery);
      if (!queryVec) {
        try {
          queryVec = (await this.embedder.embed([vectorQuery], "query"))[0];
          this.cache.setEmbedding(vectorQuery, queryVec);
        } catch (err) {
          // Ollama stopped, or no network: the keyword half still answers.
          if (opts.requireVectors) throw err;
          keywordOnlyReason = errText(err);
        }
      }
      if (queryVec) vectorHits = this.store.vectorSearch(queryVec, candidateK, opts.pathPrefix);
    }
    opts.onStage?.("vector", vectorHits);

    let fused = applyEditorContextBoost(applySymbolAwareBoost(reciprocalRankFusion(
      [
        // Adaptive fusion: the query's shape tilts the configured weights.
        // Definition-shaped queries lean BM25 (exact-vocabulary gold sits at
        // BM25 rank 1 and equal-weight RRF demotes it below vector-preferred
        // doc hits — the measured Flask inversion); intent-shaped queries
        // lean semantic. See query-profile.ts for the profile math.
        { results: vectorHits, weight: (this.search.vectorWeight ?? 1.0) * fusion.vector },
        { results: bm25Hits, weight: (this.search.bm25Weight ?? 1.0) * fusion.bm25 },
      ],
      this.search.candidateK ?? 60,
    ), query), opts);

    if (this.recency) {
      fused = applyRecencyBoost(fused, this.recency, this.search.recencyWeight ?? 0.3) as SearchResult[];
    }
    opts.onStage?.("fused", fused);

    let results = fused;
    if (this.reranker && (this.search.rerank ?? true) && results.length > 1) {
      try {
        const reranked = await this.reranker.rerank(query, results.map(r => r.chunk), Math.max(finalK, 15));
        if (reranked.length) {
          results = applyEditorContextBoost(applySymbolAwareBoost(reranked.map((r, i) => ({ ...r, score: 1 / (i + 1), rerankScore: r.rerankScore })), query), opts);
          if (this.recency) {
            results = applyRecencyBoost(results, this.recency, this.search.recencyWeight ?? 0.3) as SearchResult[];
          }
          opts.onStage?.("reranked", results);
        }
      } catch (err) {
        // A reranker outage must not take down search — fall back to the fused
        // (vector + BM25 + boost) ordering, which is already good.
        log.info("reranker failed; using fused order", { error: errText(err) });
      }
    }
    if (this.search.adaptiveFusion !== false && fusion.shape === "definition") {
      results = promoteDeclarationMatches(results, query);
    }
    return { vectorHits, bm25Hits, fused, results, finalK, keywordOnlyReason };
  }

  private expandResults(results: SearchResult[], query: string): { results: SearchResult[]; reasons: Map<string, string> } {
    const seen = new Set(results.map(r => r.chunk.id));
    const reasons = new Map<string, string>();
    const extras: SearchResult[] = [];
    const indexedPaths = this.store.getIndexedPaths();
    const usageTerms = new Set([...querySignals(query), ...results.map(r => r.chunk.symbolName).filter(Boolean).map(s => s!)].slice(0, 12));
    const addExtra = (chunk: SearchResult["chunk"], score: number, reason: string): boolean => {
      if (seen.has(chunk.id)) return false;
      seen.add(chunk.id);
      reasons.set(chunk.id, reason);
      extras.push({ chunk, score });
      return extras.length >= 12;
    };
    for (const r of results.slice(0, 5)) {
      const related = [
        ...(r.chunk.symbolName ? this.store.getChunksBySymbol(r.chunk.symbolName, 3).map(chunk => ({ chunk, reason: `same symbol: ${r.chunk.symbolName}`, factor: 0.65 })) : []),
        ...(r.chunk.parentSymbol ? this.store.getChunksByParentSymbol(r.chunk.parentSymbol, r.chunk.path, 4).map(chunk => ({ chunk, reason: `same parent: ${r.chunk.parentSymbol}`, factor: 0.62 })) : []),
        ...this.store.getChunksNear(r.chunk.path, r.chunk.startLine, r.chunk.endLine, 3).map(chunk => ({ chunk, reason: "nearby chunk", factor: 0.55 })),
      ];
      for (const importedPath of resolveRelativeImportPaths(r.chunk.path, extractRelativeImportSpecifiers(r.chunk.contents), indexedPaths)) {
        related.push(...this.store.getChunksByPath(importedPath, 2).map(chunk => ({ chunk, reason: `local import: ${importedPath}`, factor: 0.5 })));
      }
      for (const d of related) if (addExtra(d.chunk, r.score * d.factor, d.reason)) break;
      if (extras.length >= 12) break;
      const refs = extractIdentifiers(r.chunk.contents);
      for (const ref of refs.slice(0, 6)) {
        const defs = this.store.getChunksBySymbol(ref, 1);
        for (const d of defs) {
          if (addExtra(d, r.score * 0.48, `definition: ${ref}`)) break;
        }
        if (extras.length >= 12) break;
      }
      if (extras.length >= 12) break;
    }
    for (const term of usageTerms) {
      for (const d of this.store.getChunksReferencingIdentifier(term, undefined, 3)) {
        if (addExtra(d, Math.max(0.01, results[0]?.score ?? 1) * 0.42, `usage/caller: ${term}`)) break;
      }
      if (extras.length >= 12) break;
    }
    return { results: [...results, ...extras], reasons };
  }
}

interface RankedList { results: SearchResult[]; weight: number; }

export function reciprocalRankFusion(lists: RankedList[], topK: number, k = 60): SearchResult[] {
  const scores = new Map<string, { result: SearchResult; score: number }>();
  for (const { results, weight } of lists) {
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const rrfBoost = weight / (k + i + 1);
      const existing = scores.get(r.chunk.id);
      if (existing) {
        existing.score += rrfBoost;
        existing.result = mergeScoreFields(existing.result, r);
      } else {
        scores.set(r.chunk.id, { result: r, score: rrfBoost });
      }
    }
  }
  return [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map(({ result, score }) => ({ ...result, score }));
}

function mergeScoreFields(a: SearchResult, b: SearchResult): SearchResult {
  return {
    ...a,
    vectorScore: a.vectorScore ?? b.vectorScore,
    bm25Score: a.bm25Score ?? b.bm25Score,
    rerankScore: a.rerankScore ?? b.rerankScore,
  };
}

export function applySymbolAwareBoost(results: SearchResult[], query: string): SearchResult[] {
  const signals = querySignals(query);
  if (!signals.size) return results;
  return results
    .map(r => ({ result: r, boosted: r.score * symbolBoostMultiplier(r, signals) }))
    .sort((a, b) => b.boosted - a.boosted)
    .map(({ result, boosted }) => ({ ...result, score: boosted }));
}

/**
 * Definition-shaped queries NAME a symbol; when a fused chunk DECLARES that
 * exact symbol (its symbolName matches an identifier token from the query),
 * it is the definition home even when the file is textually sparse — Flask's
 * wrappers.py lost to helpers.py's make_response on "Response subclass
 * returned by views". A large additive bonus (relative to the current top
 * score) lifts the declaration above importers and mentions, which
 * multipliers cannot do from a low base rank. Capped at 3 promotions so one
 * query can't flood the list with same-symbol chunks.
 */
export function promoteDeclarationMatches(results: SearchResult[], query: string): SearchResult[] {
  if (!results.length) return results;
  const idents = extractIdentifiers(query)
    .map(normalize)
    .filter(t => t.length >= 3 && !STOP.has(t));
  if (!idents.length) return results;
  const top = Math.max(...results.map(r => r.score), 0.0001);
  let promoted = 0;
  return results
    .map(r => {
      if (promoted >= 3) return r;
      const sym = normalize(r.chunk.symbolName);
      if (sym && idents.includes(sym)) {
        promoted++;
        return { ...r, score: r.score + top * 0.6 };
      }
      return r;
    })
    .sort((a, b) => b.score - a.score);
}

export function applyEditorContextBoost(results: SearchResult[], opts: RetrieveOptions): SearchResult[] {  const activePath = normalizePath(opts.activePath);
  const openPaths = new Set((opts.openPaths ?? []).map(normalizePath).filter(Boolean) as string[]);
  const contextSignals = querySignals(opts.contextText ?? "");
  if (!activePath && !openPaths.size && !contextSignals.size) return results;
  return results
    .map(r => ({ result: r, boosted: r.score * editorContextMultiplier(r, activePath, openPaths, contextSignals) }))
    .sort((a, b) => b.boosted - a.boosted)
    .map(({ result, boosted }) => ({ ...result, score: boosted }));
}

function editorContextMultiplier(result: SearchResult, activePath: string | null, openPaths: Set<string>, contextSignals: Set<string>): number {
  const chunkPath = normalizePath(result.chunk.path) ?? "";
  let boost = 1;
  if (activePath && chunkPath === activePath) boost += 0.9;
  else if (openPaths.has(chunkPath)) boost += 0.35;
  const symbol = normalize(result.chunk.symbolName);
  const parent = normalize(result.chunk.parentSymbol);
  const contents = normalize(result.chunk.contents.slice(0, 1000));
  for (const signal of contextSignals) {
    if (symbol && (symbol === signal || symbol.includes(signal))) boost += 0.4;
    if (parent && (parent === signal || parent.includes(signal))) boost += 0.25;
    if (contents.includes(signal)) boost += 0.12;
  }
  return Math.min(boost, 2.5);
}

function normalizePath(p: string | undefined): string | null {
  if (!p) return null;
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function symbolBoostMultiplier(result: SearchResult, signals: Set<string>): number {
  const c = result.chunk;
  let boost = 1;
  const symbol = normalize(c.symbolName);
  const parent = normalize(c.parentSymbol);
  const pathName = normalize(c.path);
  const contents = normalize(c.contents.slice(0, 600));
  for (const s of signals) {
    if (symbol === s) boost += 1.4;
    else if (symbol && (symbol.includes(s) || s.includes(symbol))) boost += 0.8;
    if (parent && (parent === s || parent.includes(s))) boost += 0.5;
    if (pathName.includes(s)) boost += 0.35;
    if (contents.includes(s)) boost += 0.15;
  }
  return Math.min(boost, 4);
}

function querySignals(query: string): Set<string> {
  const raw = extractIdentifiers(query).concat(query.split(/[\s./#:_-]+/));
  return new Set(raw.map(normalize).filter(t => t.length >= 3 && !STOP.has(t)));
}

function normalize(s: string | undefined): string {
  return (s ?? "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function extractRelativeImportSpecifiers(text: string): string[] {
  const specs = new Set<string>();
  const patterns = [
    /import\s+(?:[^"']+?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/g,
    /export\s+[^"']+?\s+from\s+["'](\.{1,2}\/[^"']+)["']/g,
    /require\(["'](\.{1,2}\/[^"']+)["']\)/g,
  ];
  for (const p of patterns) for (const m of text.matchAll(p)) specs.add(m[1]);
  return [...specs];
}

export function resolveRelativeImportPaths(fromPath: string, specs: string[], indexedPaths: string[]): string[] {
  const resolve = moduleResolver(indexedPaths);
  const out: string[] = [];
  for (const spec of specs) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), spec));
    const file = resolve(base, fromPath);
    if (file && !out.includes(file)) out.push(file);
  }
  return out;
}

function toDebugItems(results: SearchResult[], reasons = new Map<string, string>()): RetrievalDebugItem[] {
  return results.map((r, i) => ({
    rank: i + 1,
    path: r.chunk.path,
    lines: `${r.chunk.startLine}-${r.chunk.endLine}`,
    symbolName: r.chunk.symbolName,
    parentSymbol: r.chunk.parentSymbol,
    score: Number(r.score.toFixed(6)),
    vectorScore: r.vectorScore,
    bm25Score: r.bm25Score,
    rerankScore: r.rerankScore,
    reason: reasons.get(r.chunk.id),
    preview: r.chunk.contents.slice(0, 240).replace(/\s+/g, " ").trim(),
  }));
}

const IDENT_PATTERN = /[A-Za-z_][A-Za-z0-9_]{2,}/g;
const STOP = new Set([
  "function", "class", "interface", "const", "let", "var", "return", "import", "export",
  "from", "this", "true", "false", "null", "undefined", "void", "public", "private",
  "protected", "static", "async", "await", "new", "type", "enum", "struct", "trait",
  "impl", "pub", "fn", "mod", "use", "def", "self", "None", "True", "False", "for",
  "while", "if", "else", "elif", "and", "or", "not", "break", "continue", "switch",
  "case", "default", "try", "catch", "finally", "throw", "throws", "package",
  "string", "number", "boolean", "any", "array", "object", "the", "that", "with",
  "when", "where", "what", "which", "who", "why", "how", "editor", "highlighted",
]);

function extractIdentifiers(text: string): string[] {
  const tokens = text.match(IDENT_PATTERN) ?? [];
  const counts = new Map<string, number>();
  for (const t of tokens) {
    const lower = t.toLowerCase();
    if (STOP.has(lower)) continue;
    if (t.length < 3) continue;
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);
}
