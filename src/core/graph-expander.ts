import { SearchResult, Chunk } from "./types";
import { CodeGraph, GraphEdge, EdgeKind } from "./code-graph";
import { SqliteStore } from "./sqlite-store";
import { isTestPath } from "./repo-map";

export interface GraphExpansionOptions {
  maxResults?: number;
  maxDepth?: number;
  decayPerHop?: number;
  kinds?: EdgeKind[];
}

const DEFAULTS: Required<GraphExpansionOptions> = {
  maxResults: 10,
  maxDepth: 2,
  decayPerHop: 0.55,
  kinds: ["imports", "exports", "calls", "called_by", "implements", "extends", "type_of"],
};

/** Neighbours one result may add in each direction, so that the first result
 *  does not use up the room of the others. */
const MAX_PER_RESULT = 3;

/** Files that import a whole module, each of which is searched for one of its
 *  names. A module can have thousands. */
const MAX_MODULE_IMPORTS = 50;

interface Neighbour { chunk: Chunk; confidence: number; reason: string }

/**
 * Adds the neighbours of the top results: the definitions a result uses from
 * other files, and the code in other files that uses what a result defines.
 */
export class GraphExpander {
  constructor(
    private graph: CodeGraph,
    private store: SqliteStore,
  ) {}

  expand(results: SearchResult[], _query: string, opts: GraphExpansionOptions = {}): { results: SearchResult[]; reasons: Map<string, string> } {
    const cfg = { ...DEFAULTS, ...opts };
    const seen = new Set(results.map(r => r.chunk.id));
    const reasons = new Map<string, string>();
    const extras: SearchResult[] = [];
    const follow = (from: SearchResult[], neighboursOf: (chunk: Chunk) => Iterable<Neighbour>) => {
      for (const { chunk, score } of from) {
        let added = 0;
        for (const next of neighboursOf(chunk)) {
          if (extras.length >= cfg.maxResults) return;
          if (seen.has(next.chunk.id)) continue;
          seen.add(next.chunk.id);
          reasons.set(next.chunk.id, next.reason);
          extras.push({ chunk: next.chunk, score: score * cfg.decayPerHop * next.confidence });
          if (++added >= MAX_PER_RESULT) break;
        }
      }
    };

    const top = results.slice(0, 5);
    follow(top, chunk => this.definitionsUsedBy(chunk, cfg.kinds));
    const definitions = extras.slice(0, 3);
    follow(top, chunk => this.usersOf(chunk, cfg.kinds));
    if (cfg.maxDepth >= 2) follow(definitions, chunk => this.definitionsUsedBy(chunk, cfg.kinds));

    return { results: [...results, ...extras], reasons };
  }

  private *definitionsUsedBy(chunk: Chunk, kinds: EdgeKind[]): Generator<Neighbour> {
    const used = importEdges(this.graph.getOutgoing(chunk.path, undefined, ["imports"]))
      .filter(edge => mentions(chunk.contents, edge.sourceSymbol))
      .map(edge => ({ edge, kind: isCalled(chunk.contents, edge.sourceSymbol) ? "calls" as const : "imports" as const }))
      .filter(({ kind }) => kinds.includes(kind));
    for (const { edge, kind } of firstWhere(used, u => u.kind === "calls")) {
      const { sourceSymbol: name, targetPath, targetSymbol } = edge;
      const named = targetSymbol && targetSymbol !== "default";
      // A default import, and a whole module, get their name in the file that imports them.
      const symbols = named ? [targetSymbol] : [this.defaultExport(targetPath), ...(targetSymbol ? [] : membersOf(chunk.contents, name)), name];
      for (const symbol of new Set(symbols)) {
        const [definition] = symbol ? this.store.getChunksBySymbol(symbol, 1, targetPath) : [];
        if (!definition) continue;
        yield { chunk: definition, confidence: edge.confidence, reason: `${kind} ${targetPath}:${symbol}` };
        if (targetSymbol) break;
      }
    }
  }

  private *usersOf(chunk: Chunk, kinds: EdgeKind[]): Generator<Neighbour> {
    const symbol = chunk.symbolName;
    if (!symbol) return;
    const importers = (target?: string) => importEdges(this.graph.getIncoming(chunk.path, target, ["imports"]));
    const isDefault = this.defaultExport(chunk.path) === symbol;
    const uses = [
      ...[...importers(symbol), ...(isDefault ? importers("default") : [])].map(edge => ({ edge, name: edge.sourceSymbol })),
      ...importers().filter(e => !e.targetSymbol).slice(0, MAX_MODULE_IMPORTS)
        .map(edge => ({ edge, name: isDefault || edge.sourceSymbol === symbol ? edge.sourceSymbol : `${edge.sourceSymbol}.${symbol}` })),
    ];
    for (const { edge, name } of firstWhere(uses, u => !isTestPath(u.edge.sourcePath))) {
      // Not the import line: the code that does something with the name.
      const user = this.store.getChunksReferencingIdentifier(name, edge.sourcePath, 4)
        .find(c => isCalled(c.contents, name) || (c.symbolName && c.symbolName !== name));
      if (!user) continue;
      const kind = isCalled(user.contents, name) ? "calls" : "imports";
      if (!kinds.includes(kind)) continue;
      yield { chunk: user, confidence: edge.confidence, reason: `${edge.sourcePath}${user.symbolName ? `:${user.symbolName}` : ""} ${kind} this` };
    }
  }

  /** The name a file gives to what it exports as its default, if it has one. */
  private defaultExport(file: string): string | undefined {
    return this.graph.getOutgoing(file, "default", ["exports"])[0]?.targetSymbol;
  }
}

/** Named imports from one file to another. */
function importEdges(edges: GraphEdge[]): (GraphEdge & { sourceSymbol: string })[] {
  return edges.filter((e): e is GraphEdge & { sourceSymbol: string } => !!e.sourceSymbol && e.sourcePath !== e.targetPath);
}

function firstWhere<T>(items: T[], first: (item: T) => boolean): T[] {
  return [...items.filter(first), ...items.filter(i => !first(i))];
}

function mentions(code: string, name: string): boolean {
  return new RegExp(`(?<![\\w$])${escape(name)}(?![\\w$])`).test(code);
}

/** What code uses of a module it calls `name`: "run" for `name.run()`. */
function membersOf(code: string, name: string): string[] {
  return Array.from(code.matchAll(new RegExp(`(?<![\\w$.])${escape(name)}\\.([A-Za-z_$][\\w$]*)`, "g")), m => m[1]);
}

function isCalled(code: string, name: string): boolean {
  return new RegExp(`(?<![\\w$])${escape(name)}(?:\\.\\w+)*(?:<[^<>()]*>)?\\(`).test(code);
}

function escape(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
