import * as path from "path";
import type { Tree as TsTree } from "web-tree-sitter";
import { GraphEdge, EdgeKind } from "./code-graph";
import { File } from "./types";
import { extractEdgesFromTree } from "./ast-graph-extractor";

export interface ExtractionResult {
  edges: GraphEdge[];
  exports: string[];
}

/**
 * Top-level dispatcher: prefer AST extraction when a parse tree is available,
 * otherwise fall back to the regex extractor. The regex path is the same
 * `extractEdgesFromSource` exported below — kept intentionally byte-compatible
 * with prior behavior so any caller that bypasses the AST path still works.
 *
 * The AST path NEVER runs without a `tree` — callers that don't have one
 * should either call `parseFile` first (cheaper if they also chunk) or accept
 * the regex result.
 */
export function extractEdges(
  file: File,
  language: string | null,
  tree: TsTree | null,
): ExtractionResult {
  if (tree && language) {
    try {
      const ast = extractEdgesFromTree(file, language, tree);
      // An AST result with empty edges is legitimate (a file with no imports).
      // The only fallback trigger is an explicit exception above.
      return ast;
    } catch (err) {
      if (process.env.OPEN_CONTEXT_DEBUG) console.error(`AstGraphExtractor: error on ${file.path}:`, err);
    }
  }
  if (!language) return { edges: [], exports: [] };
  return extractEdgesFromSource(file.path, file.contents, language);
}

export function extractEdgesFromSource(filePath: string, contents: string, language: string): ExtractionResult {
  switch (language) {
    case "typescript":
    case "tsx":
    case "javascript":
      return extractTypeScriptEdges(filePath, contents);
    case "python":
      return extractPythonEdges(filePath, contents);
    case "go":
      return extractGoEdges(filePath, contents);
    case "rust":
      return extractRustEdges(filePath, contents);
    case "java":
      return extractJavaEdges(filePath, contents);
    case "c_sharp":
      return extractCSharpEdges(filePath, contents);
    default:
      return { edges: [], exports: [] };
  }
}

interface Block {
  /** Text between the brackets. */
  body: string;
  /** Match of what has to follow the closing bracket. */
  tail: RegExpMatchArray;
  /** Offset just past the tail, where the search resumes. */
  end: number;
}

/**
 * Reads a bracketed list whose opening bracket a pattern has just matched: the
 * text up to the next `close`, then `tail` (anchored with `^`).
 *
 * As a single regex this is `\{([^}]+)\}tail`, and in a file that repeats the
 * opening ("import {import {import {...") every repeat scans on to the same
 * distant, or missing, bracket. That is quadratic: a file at the default 1 MB
 * size limit took minutes. Every opening before one closing bracket shares that
 * bracket and what follows it, so both are looked up once and remembered.
 * Offsets must be passed in ascending order.
 */
function blockReader(contents: string, close: string, tail = /^/): (from: number) => Block | null {
  let at = contents.indexOf(close);
  let tailAt = -1;
  let tailMatch: RegExpMatchArray | null = null;
  return from => {
    if (at !== -1 && at < from) at = contents.indexOf(close, from);
    if (at === -1) return null;
    if (tailAt !== at) {
      tailAt = at;
      tailMatch = contents.slice(at + 1).match(tail);
    }
    return tailMatch && { body: contents.slice(from, at), tail: tailMatch, end: at + 1 + tailMatch[0].length };
  };
}

/** Every non-empty `head ... close` block; `head` ends on the opening bracket. */
function* matchBlocks(contents: string, head: RegExp, close: string): Generator<{ head: RegExpExecArray; body: string }> {
  const readBlock = blockReader(contents, close);
  let match: RegExpExecArray | null;
  while ((match = head.exec(contents))) {
    const block = readBlock(head.lastIndex);
    if (!block?.body) continue;
    head.lastIndex = block.end;
    yield { head: match, body: block.body };
  }
}

/**
 * `x as y` -> ["x", "y"]; `x` -> ["x"]. The pattern takes one space before
 * `as` and leaves the rest to trim(): with `\s+as` a long run of spaces is
 * rescanned from every space in it.
 */
function splitAlias(clause: string): string[] {
  return clause.trim().split(/\sas\s+/).map(s => s.trim());
}

function extractTypeScriptEdges(filePath: string, contents: string): ExtractionResult {
  const edges: GraphEdge[] = [];
  const exports: string[] = [];

  // Static imports. The first alternative stops at the brace: readNames takes
  // the names and the `from` clause.
  const importHead = /import\s+(?:type\s+)?(?:(\w+)\s*,\s*)?\{|import\s+(?:type\s+)?(\w+)\s+from\s+["']([^"']+)["']/g;
  const readNames = blockReader(contents, "}", /^\s+from\s+["']([^"']+)["']/);
  let head: RegExpExecArray | null;
  while ((head = importHead.exec(contents))) {
    let defaultImport = head[2];
    let namedImports = "";
    let specifier = head[3];
    if (!specifier) {
      const names = readNames(importHead.lastIndex);
      if (!names?.body) continue;
      importHead.lastIndex = names.end;
      defaultImport = head[1];
      namedImports = names.body;
      specifier = names.tail[1];
    }
    const targetPath = resolveSpecifier(filePath, specifier);
    if (!targetPath) continue;

    if (defaultImport) {
      edges.push({ sourcePath: filePath, sourceSymbol: defaultImport, targetPath, targetSymbol: "default", kind: "imports", confidence: 1.0 });
    }
    for (const named of parseNamedImports(namedImports)) {
      edges.push({ sourcePath: filePath, sourceSymbol: named.local, targetPath, targetSymbol: named.imported, kind: "imports", confidence: 1.0 });
    }
  }

  // import("x") and require("x")
  const callImportPatterns = [
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /require\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of callImportPatterns) {
    for (const match of contents.matchAll(pattern)) {
      const targetPath = resolveSpecifier(filePath, match[1]);
      if (targetPath) {
        edges.push({ sourcePath: filePath, targetPath, kind: "imports", confidence: 0.9 });
      }
    }
  }

  // Export extraction: declarations, then `export { a, b as c }` lists
  const declared = contents.matchAll(/export\s+(?:default\s+)?(?:function|class|const|let|var|interface|type|enum)\s+(\w+)/g);
  const listed = matchBlocks(contents, /export\s+\{/g, "}");
  for (const exported of [...Array.from(declared, m => m[1]), ...Array.from(listed, b => b.body)]) {
    if (!exported.includes(",")) {
      exports.push(exported);
      edges.push({ sourcePath: filePath, sourceSymbol: exported, targetPath: filePath, targetSymbol: exported, kind: "exports", confidence: 1.0 });
    } else {
      for (const name of exported.split(",").map(s => splitAlias(s)[0])) {
        if (name) {
          exports.push(name);
          edges.push({ sourcePath: filePath, sourceSymbol: name, targetPath: filePath, targetSymbol: name, kind: "exports", confidence: 1.0 });
        }
      }
    }
  }

  // Extends/implements extraction
  const classPatterns = [
    /class\s+(\w+)\s+extends\s+(\w+)/g,
    /class\s+(\w+)\s+implements\s+([^{]+)/g,
    /interface\s+(\w+)\s+extends\s+([^{]+)/g,
  ];

  for (const [idx, pattern] of classPatterns.entries()) {
    for (const match of contents.matchAll(pattern)) {
      const source = match[1];
      const targets = match[2].split(",").map(s => s.trim().split("<")[0].trim());
      const kind: EdgeKind = idx === 1 ? "implements" : "extends";
      for (const target of targets) {
        if (target && /^[A-Z]/.test(target)) {
          edges.push({ sourcePath: filePath, sourceSymbol: source, targetPath: filePath, targetSymbol: target, kind, confidence: 0.8 });
        }
      }
    }
  }

  // Function/method calls (high-confidence: known imports being called). The
  // first import of a name wins. Indexed by name because a search through the
  // edges for every call is quadratic in a file with many imports.
  const importBySymbol = new Map<string, GraphEdge>();
  for (const edge of edges) {
    if (edge.kind === "imports" && edge.sourceSymbol && !importBySymbol.has(edge.sourceSymbol)) {
      importBySymbol.set(edge.sourceSymbol, edge);
    }
  }
  const callPattern = /\b([A-Za-z_]\w*)\s*\(/g;
  for (const match of contents.matchAll(callPattern)) {
    const importEdge = importBySymbol.get(match[1]);
    if (importEdge) {
      edges.push({ sourcePath: filePath, sourceSymbol: undefined, targetPath: importEdge.targetPath, targetSymbol: importEdge.targetSymbol, kind: "calls", confidence: 0.7 });
    }
  }

  return { edges, exports };
}

function extractPythonEdges(filePath: string, contents: string): ExtractionResult {
  const edges: GraphEdge[] = [];
  const exports: string[] = [];

  // from X import Y
  const fromImport = /from\s+(\.+\w*(?:\.\w+)*)\s+import\s+([^#\n]+)/g;
  for (const match of contents.matchAll(fromImport)) {
    const module = match[1];
    const names = match[2].split(",").map(s => splitAlias(s)[0]);
    const targetPath = resolvePythonModule(filePath, module);
    if (!targetPath) continue;
    for (const name of names) {
      if (name && name !== "*") {
        edges.push({ sourcePath: filePath, sourceSymbol: name, targetPath, targetSymbol: name, kind: "imports", confidence: 1.0 });
      }
    }
  }

  // import X
  const directImport = /^import\s+(\w+(?:\.\w+)*)/gm;
  for (const match of contents.matchAll(directImport)) {
    const module = match[1];
    const targetPath = resolvePythonModule(filePath, module);
    if (targetPath) {
      edges.push({ sourcePath: filePath, targetPath, kind: "imports", confidence: 0.9 });
    }
  }

  // class X(BaseClass)
  for (const { head, body } of matchBlocks(contents, /class\s+(\w+)\s*\(/g, ")")) {
    const className = head[1];
    exports.push(className);
    const bases = body.split(",").map(s => s.trim().split("[")[0].trim());
    for (const base of bases) {
      if (base && base !== "object" && /^[A-Z]/.test(base)) {
        edges.push({ sourcePath: filePath, sourceSymbol: className, targetPath: filePath, targetSymbol: base, kind: "extends", confidence: 0.8 });
      }
    }
  }

  // def at module level = export
  const defPattern = /^def\s+(\w+)/gm;
  for (const match of contents.matchAll(defPattern)) {
    exports.push(match[1]);
  }

  return { edges, exports };
}

function extractGoEdges(filePath: string, contents: string): ExtractionResult {
  const edges: GraphEdge[] = [];
  const exports: string[] = [];

  // import "path" or import alias "path"
  const singleImport = /import\s+(?:(\w+)\s+)?"([^"]+)"/g;

  for (const { body } of matchBlocks(contents, /import\s*\(/g, ")")) {
    for (const line of body.split("\n")) {
      const m = line.match(/"([^"]+)"/);
      if (m) {
        const targetPath = m[1];
        edges.push({ sourcePath: filePath, targetPath, kind: "imports", confidence: 1.0 });
      }
    }
  }
  for (const match of contents.matchAll(singleImport)) {
    edges.push({ sourcePath: filePath, targetPath: match[2], kind: "imports", confidence: 1.0 });
  }

  // Exported functions/types (capitalized)
  const funcHead = /^func\s+(?:\(|([A-Z]\w*))/gm;
  const readReceiver = blockReader(contents, ")", /^\s+([A-Z]\w*)/);
  let head: RegExpExecArray | null;
  while ((head = funcHead.exec(contents))) {
    let name = head[1];
    if (!name) {
      const receiver = readReceiver(funcHead.lastIndex);
      if (!receiver?.body) continue;
      funcHead.lastIndex = receiver.end;
      name = receiver.tail[1];
    }
    exports.push(name);
  }

  const typePattern = /^type\s+([A-Z]\w*)\s+(?:struct|interface)/gm;
  for (const match of contents.matchAll(typePattern)) {
    exports.push(match[1]);
  }

  return { edges, exports };
}

function extractRustEdges(filePath: string, contents: string): ExtractionResult {
  const edges: GraphEdge[] = [];
  const exports: string[] = [];

  // use crate::X or use super::X
  const useHead = /use\s+((?:crate|super|self)(?:::\w+)+)(::\{)?/g;
  const readNames = blockReader(contents, "}");
  let head: RegExpExecArray | null;
  while ((head = useHead.exec(contents))) {
    const basePath = head[1];
    let names = [basePath.split("::").pop()!];
    const list = head[2] ? readNames(useHead.lastIndex) : null;
    if (list?.body) {
      useHead.lastIndex = list.end;
      names = list.body.split(",").map(s => s.trim());
    }
    const targetPath = basePath.replace(/::/g, "/");
    for (const name of names) {
      if (name && name !== "self") {
        edges.push({ sourcePath: filePath, sourceSymbol: name, targetPath, targetSymbol: name, kind: "imports", confidence: 0.9 });
      }
    }
  }

  // pub fn/struct/enum/trait = exports
  const pubPattern = /pub\s+(?:fn|struct|enum|trait|type)\s+(\w+)/g;
  for (const match of contents.matchAll(pubPattern)) {
    exports.push(match[1]);
  }

  // impl Trait for Struct
  const implPattern = /impl\s+(\w+)\s+for\s+(\w+)/g;
  for (const match of contents.matchAll(implPattern)) {
    edges.push({ sourcePath: filePath, sourceSymbol: match[2], targetPath: filePath, targetSymbol: match[1], kind: "implements", confidence: 0.9 });
  }

  return { edges, exports };
}

function extractJavaEdges(filePath: string, contents: string): ExtractionResult {
  const edges: GraphEdge[] = [];
  const exports: string[] = [];

  // import com.foo.Bar
  const importPattern = /import\s+(?:static\s+)?([\w.]+)/g;
  for (const match of contents.matchAll(importPattern)) {
    const fqn = match[1];
    const parts = fqn.split(".");
    const symbol = parts[parts.length - 1];
    edges.push({ sourcePath: filePath, sourceSymbol: symbol, targetPath: fqn.replace(/\./g, "/"), targetSymbol: symbol, kind: "imports", confidence: 0.9 });
  }

  // class X extends Y implements Z
  const classPattern = /class\s+(\w+)(?:\s+extends\s+(\w+))?(?:\s+implements\s+([^{]+))?/g;
  for (const match of contents.matchAll(classPattern)) {
    const className = match[1];
    exports.push(className);
    if (match[2]) {
      edges.push({ sourcePath: filePath, sourceSymbol: className, targetPath: filePath, targetSymbol: match[2], kind: "extends", confidence: 0.9 });
    }
    if (match[3]) {
      for (const iface of match[3].split(",").map(s => s.trim().split("<")[0].trim())) {
        if (iface) edges.push({ sourcePath: filePath, sourceSymbol: className, targetPath: filePath, targetSymbol: iface, kind: "implements", confidence: 0.9 });
      }
    }
  }

  return { edges, exports };
}

function extractCSharpEdges(filePath: string, contents: string): ExtractionResult {
  const edges: GraphEdge[] = [];
  const exports: string[] = [];

  // using Namespace
  const usingPattern = /using\s+(?:static\s+)?([\w.]+)\s*;/g;
  for (const match of contents.matchAll(usingPattern)) {
    edges.push({ sourcePath: filePath, targetPath: match[1].replace(/\./g, "/"), kind: "imports", confidence: 0.8 });
  }

  // class X : Base, IInterface
  const classHead = /(?:class|struct|record)\s+(\w+)\s*(?:<|:\s*([^{]+))/g;
  const readTypeParams = blockReader(contents, ">", /^\s*:\s*([^{]+)/);
  let head: RegExpExecArray | null;
  while ((head = classHead.exec(contents))) {
    const className = head[1];
    let baseList = head[2];
    if (!baseList) {
      const typeParams = readTypeParams(classHead.lastIndex);
      if (!typeParams) continue;
      classHead.lastIndex = typeParams.end;
      baseList = typeParams.tail[1];
    }
    exports.push(className);
    const bases = baseList.split(",").map(s => s.trim().split("<")[0].trim());
    for (const base of bases) {
      if (!base) continue;
      const kind: EdgeKind = base.startsWith("I") && /^I[A-Z]/.test(base) ? "implements" : "extends";
      edges.push({ sourcePath: filePath, sourceSymbol: className, targetPath: filePath, targetSymbol: base, kind, confidence: 0.8 });
    }
  }

  return { edges, exports };
}

function resolveSpecifier(fromPath: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const dir = path.posix.dirname(fromPath);
  return path.posix.normalize(path.posix.join(dir, specifier));
}

function resolvePythonModule(fromPath: string, module: string): string | null {
  if (module.startsWith(".")) {
    const dots = module.match(/^\.+/)![0].length;
    const dir = path.posix.dirname(fromPath);
    const parts = dir.split("/");
    const base = parts.slice(0, parts.length - (dots - 1)).join("/");
    const rest = module.slice(dots).replace(/\./g, "/");
    return rest ? path.posix.join(base, rest) : base;
  }
  return module.replace(/\./g, "/");
}

function parseNamedImports(str: string): { imported: string; local: string }[] {
  if (!str.trim()) return [];
  return str.split(",").map(s => {
    const parts = splitAlias(s);
    const imported = parts[0].replace(/^type\s+/, "").trim();
    const local = (parts[1] ?? imported).trim();
    return { imported, local };
  }).filter(x => x.imported);
}
