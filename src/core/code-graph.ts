import * as path from "path";
import { SqliteStore } from "./sqlite-store";

export type EdgeKind = "imports" | "exports" | "calls" | "called_by" | "implements" | "extends" | "type_of" | "member_of";

export interface GraphEdge {
  sourcePath: string;
  sourceSymbol?: string;
  targetPath: string;
  targetSymbol?: string;
  kind: EdgeKind;
  confidence: number;
  /** First and last line of the function that an import stands in. */
  within?: [number, number];
}

/** Languages whose imports name files: their extensions, likeliest first, and
 *  what the file that stands for its folder is called. Go and C# import
 *  packages and namespaces, which are not files. */
const MODULES = [
  { extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"], folder: "index" },
  { extensions: [".py"], folder: "__init__" },
  { extensions: [".rs"], folder: "mod" },
  { extensions: [".java"], folder: "" },
];
const COMPONENT = /\.(?:vue|svelte|astro)$/; // a file with JavaScript in it

const languageOf = (file: string) =>
  COMPONENT.test(file) ? MODULES[0] : MODULES.find(m => m.extensions.some(ext => file.endsWith(ext)));

/** What an import can call a file, with how likely it means this one (lower
 *  wins): src/b/index.ts is "src/b/index", and "src/b" unless there is a src/b.ts. */
function moduleNames(file: string, { extensions, folder }: typeof MODULES[number]): [name: string, rank: number][] {
  const rank = extensions.findIndex(ext => file.endsWith(ext));
  if (rank < 0) return [];
  const stem = file.slice(0, -extensions[rank].length);
  const names: [string, number][] = [[stem, rank]];
  if (stem.endsWith(".d")) names.push([stem.slice(0, -2), rank + 2 * extensions.length]); // types.d.ts, when there is no types.ts
  if (folder && path.posix.basename(stem) === folder) names.push([path.posix.dirname(stem), rank + extensions.length]);
  return names;
}

/**
 * Finds the file that an import path means in the file that has the import.
 * The path is often not a file: code says "src/b" for src/b.ts, and TypeScript
 * says "src/b.js" for it too.
 */
export function moduleResolver(files: Iterable<string>): (target: string, importer: string) => string | undefined {
  const exact = new Set(files);
  const byName = new Map(MODULES.map(language => [language, new Map<string, { file: string; rank: number }>()]));
  for (const file of exact) {
    const language = languageOf(file);
    if (!language) continue;
    const names = byName.get(language)!;
    for (const [name, rank] of moduleNames(file, language)) {
      const other = names.get(name);
      if (!other || rank < other.rank) names.set(name, { file, rank });
    }
  }
  return (target, importer) => {
    const language = languageOf(importer);
    // A C# `using mod` is not about a file called "mod".
    if (exact.has(target) && (language || path.posix.extname(target))) return target;
    const names = language && byName.get(language)!;
    if (!names) return undefined;
    if (language.folder !== "__init__") {
      if (target.endsWith("/")) return names.get(path.posix.join(target, language.folder))?.file;
      const typed = target.replace(/\.([cm])js$/, ".$1ts"); // "./b.mjs" is b.mts before it is b.ts
      return exact.has(typed) ? typed : (names.get(target) ?? names.get(target.replace(/\.[cm]?jsx?$/, "")))?.file;
    }
    if (target.startsWith("./")) return names.get(path.posix.normalize(target.slice(2)))?.file;
    // Python looks beside a script, but not beside a module of a package, and in
    // the folder the program is started from. No file says which one that is, so
    // take the nearest above. Projects that keep their code in src/ import it
    // without saying so.
    for (let folder = path.posix.dirname(importer); ; ) {
      const up = path.posix.dirname(folder);
      if (up === folder || !exact.has(path.posix.join(folder, "__init__.py"))) {
        const found = names.get(path.posix.join(folder, target)) ?? names.get(path.posix.join(folder, "src", target));
        if (found) return found.file;
      }
      if (up === folder) return undefined;
      folder = up;
    }
  };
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
