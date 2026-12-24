import { SqliteStore } from "./sqlite-store";

export type EdgeKind = "imports" | "exports" | "calls" | "called_by" | "implements" | "extends" | "type_of" | "member_of";

export interface GraphEdge {
  sourcePath: string;
  sourceSymbol?: string;
  targetPath: string;
  targetSymbol?: string;
  kind: EdgeKind;
  confidence: number;
}

const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".cs"];

/** What an import can call a file, with how likely it means this one (lower
 *  wins): src/b/index.ts is "src/b/index", and "src/b" unless there is a src/b.ts. */
function moduleNames(file: string): [name: string, rank: number][] {
  const rank = MODULE_EXTENSIONS.findIndex(ext => file.endsWith(ext));
  if (rank < 0) return [];
  const stem = file.slice(0, -MODULE_EXTENSIONS[rank].length);
  const folder = stem.match(/^(.+)\/(?:index|__init__|mod)$/)?.[1];
  return folder ? [[stem, rank], [folder, rank + MODULE_EXTENSIONS.length]] : [[stem, rank]];
}

/**
 * Finds the file that an import path means. The path is often not a file:
 * code says "src/b" for src/b.ts, and TypeScript says "src/b.js" for it too.
 */
export function moduleResolver(files: Iterable<string>): (target: string) => string | undefined {
  const exact = new Set(files);
  const byName = new Map<string, { file: string; rank: number }>();
  for (const file of exact) {
    for (const [name, rank] of moduleNames(file)) {
      const other = byName.get(name);
      if (!other || rank < other.rank) byName.set(name, { file, rank });
    }
  }
  return target => exact.has(target) ? target
    : (byName.get(target) ?? byName.get(target.replace(/\.[cm]?jsx?$/, "")))?.file;
}

export class CodeGraph {
  private store: SqliteStore;

  constructor(store: SqliteStore) {
    this.store = store;
  }

  addEdges(edges: GraphEdge[]): void {
    this.store.addGraphEdges(edges);
  }

  removeByPath(path: string): void {
    this.store.removeGraphEdgesByPath(path);
  }

  getOutgoing(path: string, symbol?: string, kinds?: EdgeKind[]): GraphEdge[] {
    return this.store.getGraphEdgesFrom(path, symbol, kinds);
  }

  getIncoming(path: string, symbol?: string, kinds?: EdgeKind[]): GraphEdge[] {
    return this.store.getGraphEdgesTo(path, symbol, kinds);
  }

  getRelated(path: string, symbol?: string, maxDepth = 2): GraphEdge[] {
    const seen = new Set<string>();
    const results: GraphEdge[] = [];
    const queue: { path: string; symbol?: string; depth: number }[] = [{ path, symbol, depth: 0 }];

    while (queue.length > 0) {
      const { path: p, symbol: s, depth } = queue.shift()!;
      if (depth >= maxDepth) continue;
      const key = `${p}:${s ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const outgoing = this.getOutgoing(p, s);
      const incoming = this.getIncoming(p, s);
      const edges = [...outgoing, ...incoming];

      for (const edge of edges) {
        const edgeKey = `${edge.sourcePath}:${edge.sourceSymbol ?? ""}->${edge.targetPath}:${edge.targetSymbol ?? ""}:${edge.kind}`;
        if (seen.has(edgeKey)) continue;
        seen.add(edgeKey);
        results.push(edge);

        if (depth + 1 < maxDepth) {
          const nextPath = edge.sourcePath === p ? edge.targetPath : edge.sourcePath;
          const nextSymbol = edge.sourcePath === p ? edge.targetSymbol : edge.sourceSymbol;
          queue.push({ path: nextPath, symbol: nextSymbol, depth: depth + 1 });
        }
      }
    }

    return results;
  }

  getImportersOf(path: string): string[] {
    const edges = this.getIncoming(path, undefined, ["imports"]);
    return [...new Set(edges.map(e => e.sourcePath))];
  }

  getImportsOf(path: string): string[] {
    const edges = this.getOutgoing(path, undefined, ["imports"]);
    return [...new Set(edges.map(e => e.targetPath))];
  }

  getCallersOf(symbol: string): GraphEdge[] {
    return this.store.getGraphEdgesTo(undefined as any, symbol, ["calls", "called_by"]);
  }

  getImplementorsOf(symbol: string): GraphEdge[] {
    return this.store.getGraphEdgesTo(undefined as any, symbol, ["implements", "extends"]);
  }
}
