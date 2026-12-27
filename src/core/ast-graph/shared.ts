import * as path from "path";
import type { Node as TsNode } from "web-tree-sitter";
import type { GraphEdge } from "../code-graph";

export interface ExtractionResult {
  edges: GraphEdge[];
  exports: string[];
}

export interface ImportTarget {
  targetPath: string;
  targetSymbol?: string;
  isTypeOnly: boolean;
  namespace?: boolean;
}

export interface Ctx {
  filePath: string;
  edges: GraphEdge[];
  exports: string[];
  importAliases: Map<string, ImportTarget>;
  anyImports: boolean;
  /** Lines of the function the walk is in. */
  within?: [number, number];
}

export interface LanguageGraphSpec {
  prescan?(root: TsNode, ctx: Ctx): void;
  visit(node: TsNode, ctx: Ctx): void;
}

const FUNCTIONS = new Set(["function_definition", "function_declaration", "function_expression", "function", "generator_function", "generator_function_declaration", "arrow_function", "method_definition", "function_item"]);

export function walk(node: TsNode, spec: LanguageGraphSpec, ctx: Ctx): void {
  const outside = ctx.within;
  if (FUNCTIONS.has(node.type)) ctx.within = [node.startPosition.row + 1, node.endPosition.row + 1];
  spec.visit(node, ctx);
  for (const child of node.namedChildren) if (child) walk(child, spec, ctx);
  ctx.within = outside;
}

/** "./b" in src/a.ts is "src/b". "./lib/", "." and ".." mean a folder, which
 *  the slash at the end tells moduleResolver. */
export function resolveRelative(fromPath: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const folder = /(?:^|\/)\.{0,2}$/.test(specifier) ? "/" : "";
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), specifier) + folder);
}

/** "pkg.b" is "pkg/b", wherever that is found. ".b" is one place only, which
 *  the "./" in front tells moduleResolver. */
export function resolvePythonModule(fromPath: string, module: string): string {
  if (module.startsWith(".")) {
    const dots = module.match(/^\.+/)![0].length;
    const dir = path.posix.dirname(fromPath);
    const parts = dir.split("/");
    const base = parts.slice(0, parts.length - (dots - 1)).join("/");
    const rest = module.slice(dots).replace(/\./g, "/");
    return `./${path.posix.join(base, rest)}`;
  }
  return module.replace(/\./g, "/");
}

export function pushImport(ctx: Ctx, targetPath: string, opts: { sourceSymbol?: string; targetSymbol?: string; confidence?: number; isTypeOnly?: boolean; namespace?: boolean } = {}): void {
  const sourceSymbol = opts.sourceSymbol;
  ctx.edges.push({ sourcePath: ctx.filePath, sourceSymbol, targetPath, targetSymbol: opts.targetSymbol, kind: "imports", confidence: opts.confidence ?? 1.0, ...(ctx.within ? { within: ctx.within } : {}) });
  ctx.anyImports = true;
  if (sourceSymbol && !opts.isTypeOnly) {
    ctx.importAliases.set(sourceSymbol, {
      targetPath, targetSymbol: opts.targetSymbol, isTypeOnly: false, namespace: opts.namespace,
    });
  }
}

/** `local` is what the file itself calls it: `export { local as name }`. */
export function pushExport(ctx: Ctx, name: string, local = name): void {
  ctx.exports.push(name);
  ctx.edges.push({ sourcePath: ctx.filePath, sourceSymbol: name, targetPath: ctx.filePath, targetSymbol: local, kind: "exports", confidence: 1.0 });
}

export function pushHeritage(ctx: Ctx, kind: "extends" | "implements", source: string, target: string, confidence = 0.85): void {
  ctx.edges.push({ sourcePath: ctx.filePath, sourceSymbol: source, targetPath: ctx.filePath, targetSymbol: target, kind, confidence });
}

export function pushCall(ctx: Ctx, target: ImportTarget, confidence = 0.75): void {
  ctx.edges.push({ sourcePath: ctx.filePath, sourceSymbol: undefined, targetPath: target.targetPath, targetSymbol: target.targetSymbol, kind: "calls", confidence });
}

export function fieldText(node: TsNode, field: string): string | undefined { return node.childForFieldName(field)?.text; }

export function stringNodeText(node: TsNode): string | null {
  if (node.type !== "string" && node.type !== "interpreted_string_literal" && node.type !== "raw_string_literal" && node.type !== "string_literal" && node.type !== "encapsed_string") return null;
  const frag = node.namedChildren.find((c) => c && (c.type === "string_fragment" || c.type === "raw_str_part" || c.type === "interpreted_string_literal_content" || c.type === "string_content"));
  if (frag) return frag.text;
  const t = node.text;
  if (t.length >= 2 && (t.startsWith("\"") || t.startsWith("'") || t.startsWith("`"))) return t.slice(1, -1);
  return t;
}

export function joinRelative(fromPath: string, specifier: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), specifier));
}

export function findChild(node: TsNode, type: string): TsNode | null {
  for (const c of node.namedChildren) if (c && c.type === type) return c;
  return null;
}

export function topLevelIn(node: TsNode, rootType: string): boolean {
  let p: TsNode | null = node.parent;
  while (p) {
    if (p.type === rootType) return true;
    if (p.type === "class" || p.type === "module" || p.type === "class_declaration" || p.type === "object_declaration") return false;
    p = p.parent;
  }
  return false;
}
