import { SearchResult, Chunk } from "./types";
import { CodeGraph, GraphEdge, EdgeKind } from "./code-graph";
import { SqliteStore, underPrefix } from "./sqlite-store";
import { isTestPath } from "./repo-map";
import { commentsAndStrings } from "./source-text";

export interface GraphExpansionOptions {
  maxResults?: number;
  maxDepth?: number;
  decayPerHop?: number;
  kinds?: EdgeKind[];
  /** Only add code from paths that start with this. */
  pathPrefix?: string;
}

const DEFAULTS: Required<Omit<GraphExpansionOptions, "pathPrefix">> = {
  maxResults: 10,
  maxDepth: 2,
  decayPerHop: 0.55,
  kinds: ["imports", "exports", "calls", "called_by", "implements", "extends", "type_of"],
};

/** Neighbours one result may add in each direction, so that the first result
 *  does not use up the room of the others. */
const MAX_PER_RESULT = 3;

/** Files searched for code that uses a result. A module can have thousands of importers. */
const MAX_IMPORTERS = 50;

/** Files that an import may pass through on its way to the code: an index.ts
 *  that exports what other files define, or a Python __init__.py. */
const MAX_HOPS = 3;

interface Neighbour { chunk: Chunk; confidence: number; reason: string }

/** One thing a file takes from another. `as` is how its code writes it: "tax",
 *  or "taxes.tax" when it imports the whole module. `alone` is for a whole
 *  module that is itself the thing: `tax(5)`, and not `tax.rate(5)`. */
interface Use { edge: GraphEdge; symbol: string; as: string; alone?: boolean }

/**
 * Adds the neighbours of the top results: the definitions a result uses from
 * other files, and the code in other files that uses what a result defines.
 * Code uses a thing when it has the name that its file imports it under. That
 * can still be another thing with that name, such as a parameter.
 */
export class GraphExpander {
  constructor(
    private graph: CodeGraph,
    private store: SqliteStore,
  ) {}

  expand(results: SearchResult[], _query: string, opts: GraphExpansionOptions = {}): { results: SearchResult[]; reasons: Map<string, string> } {
    const cfg = { ...DEFAULTS, ...opts };
    const inside = (file: string) => !opts.pathPrefix || underPrefix(file, opts.pathPrefix);
    const seen = new Set(results.map(r => r.chunk.id));
    const reasons = new Map<string, string>();
    const extras: SearchResult[] = [];
    const follow = (from: SearchResult[], neighboursOf: (chunk: Chunk) => Iterable<Neighbour>) => {
      for (const { chunk, score } of from) {
        let added = 0;
        for (const next of neighboursOf(chunk)) {
          if (extras.length >= cfg.maxResults) return;
          if (seen.has(next.chunk.id) || !inside(next.chunk.path)) continue;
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
    follow(top, chunk => this.usersOf(chunk, cfg.kinds, inside));
    if (cfg.maxDepth >= 2) follow(definitions, chunk => this.definitionsUsedBy(chunk, cfg.kinds));

    return { results: [...results, ...extras], reasons };
  }

  private *definitionsUsedBy(chunk: Chunk, kinds: EdgeKind[]): Generator<Neighbour> {
    const code = codeOf(chunk);
    const used = this.graph.getOutgoing(chunk.path, undefined, ["imports"])
      .flatMap(edge => usesIn(code, edge))
      .filter(use => this.reaches(use.edge, chunk))
      .map(use => ({ ...use, kind: isCalled(code, use) ? "calls" as const : "imports" as const }))
      .filter(({ kind }) => kinds.includes(kind));
    for (const { edge, symbol, as, kind } of firstWhere(used, u => u.kind === "calls")) {
      const definition = this.definitionOf(edge.targetPath, symbol, as);
      if (definition) yield { chunk: definition, confidence: edge.confidence, reason: `${kind} ${definition.path}:${definition.symbolName}` };
    }
  }

  /** The code that a file's `symbol` is, in the file that it comes from. `as`
   *  names a default export that has no name of its own. */
  private definitionOf(file: string, symbol: string, as?: string, hops = MAX_HOPS, seen = new Set<string>()): Chunk | undefined {
    if (seen.has(`${file}\n${symbol}`) || seen.size > 100) return undefined;
    seen.add(`${file}\n${symbol}`);
    const exported = this.graph.getOutgoing(file, symbol, ["exports"])[0]?.targetSymbol;
    const name = exported && exported !== "default" ? exported : symbol === "default" ? as : symbol;
    const [own] = name ? this.store.getChunksBySymbol(name, 1, file) : [];
    if (!hops || (own && !own.parentSymbol)) return own;
    // A method is what the file gives out only if it does not pass on another thing with that name.
    const imports = firstWhere(this.graph.getOutgoing(file, undefined, ["imports"]).filter(e => e.targetPath !== file), e => !e.within);
    // `const { B } = require("./b")` does not, where `export * from` and Python's imports do.
    if (own && !exported && !file.endsWith(".py") && !imports.some(e => !e.sourceSymbol && e.confidence >= 0.9)) return own;
    const passedOn = imports.filter(e => e.targetSymbol && (e.sourceSymbol === symbol || e.sourceSymbol === exported));
    for (const e of passedOn) {
      const found = this.definitionOf(e.targetPath, e.targetSymbol!, as, hops - 1, seen);
      if (found) return found;
    }
    if (passedOn.length) return undefined;
    for (const e of exported || symbol === "default" ? [] : imports) { // export * from "./m"
      const found = e.sourceSymbol ? undefined : this.definitionOf(e.targetPath, symbol, undefined, hops - 1, seen);
      if (found) return found;
    }
    return own;
  }

  /** Whether an import counts for this code. One inside a function counts there
   *  only, and hides the file's own import of that name. */
  private reaches({ sourcePath, sourceSymbol, within }: GraphEdge, chunk: Chunk): boolean {
    const covers = (lines?: [number, number]) => !!lines && lines[0] <= chunk.endLine && lines[1] >= chunk.startLine;
    return within ? covers(within) : !this.graph.getOutgoing(sourcePath, sourceSymbol, ["imports"]).some(e => covers(e.within));
  }

  private *usersOf(chunk: Chunk, kinds: EdgeKind[], inside: (file: string) => boolean): Generator<Neighbour> {
    if (!chunk.symbolName) return;
    // Who imports a function does not use the method with its name.
    if (chunk.parentSymbol) {
      const imported = this.definitionOf(chunk.path, chunk.symbolName);
      if (!imported?.parentSymbol || imported.path !== chunk.path) return;
    }
    const uses = this.usesOf(chunk.path, chunk.symbolName).filter(u => inside(u.edge.sourcePath));
    for (const use of firstWhere(uses, u => !isTestPath(u.edge.sourcePath)).slice(0, MAX_IMPORTERS)) {
      const { edge } = use;
      const users = this.store.getChunksByPath(edge.sourcePath, 500)
        .filter(c => c.contents.includes(use.as) && uses.some(u => u.as === use.as && u.edge.sourcePath === edge.sourcePath && this.reaches(u.edge, c)))
        .map(c => ({ chunk: c, code: codeOf(c) }))
        .filter(({ code }) => mentions(code, use));
      // Not the import line: the code that does something with the name.
      const caller = users.find(u => isCalled(u.code, use));
      const user = (caller ?? users.find(u => u.chunk.symbolName && u.chunk.symbolName !== use.as))?.chunk;
      const kind = caller ? "calls" : "imports";
      if (!user || !kinds.includes(kind)) continue;
      yield { chunk: user, confidence: edge.confidence, reason: `${edge.sourcePath}${user.symbolName ? `:${user.symbolName}` : ""} ${kind} this` };
    }
  }

  /** The imports that take `name` from the file that defines it, also through files that pass it on. */
  private usesOf(definedIn: string, name: string): Use[] {
    const uses: Use[] = [];
    const seen = new Set<string>();
    const queue = this.exportedAs(definedIn, name).map(symbol => ({ file: definedIn, symbol, hops: MAX_HOPS }));
    for (const { file, symbol, hops } of queue) {
      if (seen.has(`${file}\n${symbol}`) || seen.size > 20) continue;
      seen.add(`${file}\n${symbol}`);
      const passOn = (to: string, local: string) => {
        if (hops) for (const next of this.exportedAs(to, local)) queue.push({ file: to, symbol: next, hops: hops - 1 });
      };
      for (const edge of this.graph.getIncoming(file, symbol, ["imports"])) {
        if (!edge.sourceSymbol || edge.sourcePath === file) continue;
        uses.push({ edge, symbol, as: edge.sourceSymbol });
        if (this.reexports(edge.sourcePath, edge.sourceSymbol)) passOn(edge.sourcePath, edge.sourceSymbol);
      }
      for (const edge of this.graph.getIncoming(file, undefined, ["imports"])) {
        if (edge.targetSymbol || edge.sourcePath === file) continue;
        if (edge.sourceSymbol) {
          if (symbol !== "default") uses.push({ edge, symbol, as: `${edge.sourceSymbol}.${symbol}` });
          else if (hasDefaultExports(edge.sourcePath)) uses.push({ edge, symbol, as: edge.sourceSymbol, alone: true });
        } else if (symbol !== "default" && hops && !this.graph.getOutgoing(edge.sourcePath, symbol, ["exports"]).length) {
          queue.push({ file: edge.sourcePath, symbol, hops: hops - 1 }); // export * from "./m"
        }
      }
    }
    return uses;
  }

  /** The names under which a file gives out what it calls `local`. */
  private exportedAs(file: string, local: string): string[] {
    const names = this.graph.getOutgoing(file, undefined, ["exports"]).filter(e => e.targetSymbol === local && e.sourceSymbol).map(e => e.sourceSymbol!);
    return [...new Set([local, ...names])];
  }

  private reexports(file: string, local: string): boolean {
    return file.endsWith("__init__.py") || this.graph.getOutgoing(file, undefined, ["exports"]).some(e => e.targetSymbol === local);
  }
}

/** Python's `import tax` gives the module and nothing that is called "default". */
function hasDefaultExports(importer: string): boolean {
  return !importer.endsWith(".py");
}

/** What code uses of an import of its file. */
function usesIn(code: string, edge: GraphEdge): Use[] {
  const { sourceSymbol: name, targetSymbol } = edge;
  if (!name || edge.sourcePath === edge.targetPath) return [];
  const itself: Use = { edge, symbol: targetSymbol ?? "default", as: name, alone: !targetSymbol };
  const uses = (targetSymbol || hasDefaultExports(edge.sourcePath)) && mentions(code, itself) ? [itself] : [];
  if (targetSymbol) return uses;
  const members = new Set(Array.from(code.matchAll(new RegExp(`${BEFORE}${escape(name)}\\s*\\??\\.\\s*([A-Za-z_$][\\w$]*)`, "g")), m => m[1]));
  return [...Array.from(members, symbol => ({ edge, symbol, as: `${name}.${symbol}` })), ...uses];
}

function firstWhere<T>(items: T[], first: (item: T) => boolean): T[] {
  return [...items.filter(first), ...items.filter(i => !first(i))];
}

/** Not in the middle of a name, and not a member of something else: the `get`
 *  in `map.get()` is not an imported `get`. `...get()` is. */
const BEFORE = "(?<![\\w$]|(?<!\\.)\\.)";

function mentions(code: string, { as, alone }: Use): boolean {
  return new RegExp(`${BEFORE}${spelled(as)}(?![\\w$]${alone ? "|\\s*\\??\\.[\\w$]" : ""})`).test(code);
}

function isCalled(code: string, { as, alone }: Use): boolean {
  return new RegExp(`(?<!\\bdef\\s+)${BEFORE}${spelled(as)}${alone ? "" : "(?:\\??\\.\\w+)*"}(?:<[^<>()]*>)?(?:\\?\\.)?\\(`).test(code);
}

/** "taxes.tax" as a pattern: code may break the line before the dot. */
function spelled(name: string): string {
  return name.split(".").map(escape).join("\\s*\\??\\.\\s*");
}

function escape(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A chunk without its comments and strings, which can name anything. The code
 *  inside a template or an f-string stays. The names of methods go too where they
 *  are declared: `tax(n) {` looks like a call of an imported tax. */
function codeOf({ path, contents, symbolName, parentSymbol, symbolKind }: Chunk): string {
  let code = contents.replace(commentsAndStrings(path), found => {
    if (!/^(?:`|[A-Za-z]?[fF][A-Za-z]?["'])/.test(found)) return /^[#/]/.test(found) ? " " : '""';
    return ` ${Array.from(found.matchAll(/\{((?:[^{}]|\{[^{}]*\})*)\}/g), m => `(${m[1]})`).join(" ")} `;
  });
  // Types call nothing: `tax(n): number` in them is the head of a method.
  if (symbolKind === "interface" || symbolKind === "type") code = code.replace(/[\w$]+\??(?=\s*(?:<[^<>()]*>)?\()/g, "");
  return symbolName && parentSymbol ? code.replace(new RegExp(`(?<![\\w$])${escape(symbolName)}(?![\\w$])`), "") : code;
}
