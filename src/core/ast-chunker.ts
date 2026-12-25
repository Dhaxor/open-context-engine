import type { Node as TsNode } from "web-tree-sitter";
import { Chunk, File, SymbolKind } from "./types";
import { computeBlobName } from "./utils";
import { CodeChunker, splitByChars } from "./chunker";
import { ParserPool, ParsedFile, languageForPath } from "./ast-graph-shared";

export interface AstChunkerOptions {
  maxChunkChars: number;
  fallback: CodeChunker;
  /** Optional shared pool so chunker + graph-extractor parse each file once. */
  pool?: ParserPool;
}

interface LanguageSpec {
  atomic: Map<string, SymbolKind>;
  containers: Set<string>;
  nameFields: string[];
  /** Custom name resolution, checked before nameFields — for grammars with
   *  declarator chains (C/C++) or no name fields at all (Kotlin). */
  resolveName?: (node: TsNode) => string | undefined;
  /** Class-like containers, which ALSO get a chunk of their own (the class line
   *  and its fields, symbolName = class name) in addition to their members.
   *  Without it the class declaration itself is unindexed — no
   *  getChunksBySymbol("Response"), no find-symbol-definition for classes,
   *  and definition-shaped ranking has no declaration home to lift. */
  classlike?: Set<string>;
  /** Declarations that only their value tells apart: `const run = () => …`. */
  declares?: (node: TsNode, parent: TsNode) => { name: string; kind: SymbolKind } | undefined;
}

/** A named part of a file. Lines count from 1. */
interface Piece {
  kind: SymbolKind; name?: string; parent: string | null; start: number; end: number;
  /** For a class: its last line. `end` is then moved to just before its first member. */
  classEnd?: number;
}

/** What `collect` finds in a file. */
interface Parts {
  pieces: Piece[];
  lines: string[];
  /** Lines with nothing but comments, and where each of these begins. */
  comments: Map<number, number>;
  /** Lines of decorators and attributes, which belong to the piece below them. */
  decorators: Set<number>;
  /** Lines that say nothing on their own: imports, and `namespace x {`. */
  skipped: Set<number>;
  /** Constants on one line, by that line. */
  constants: Map<number, string>;
  scopes: { name: string | null; start: number; end: number; isClass?: boolean }[];
}

/** Code between the pieces. `fields`: it stands among the fields of a class. */
interface Rest { start: number; end: number; parent: string | null; fields: boolean }

const COMMENT = /comment$/;
const DECORATOR = /^(?:decorator|attribute_item)$/;
const IMPORT = /^(?:import_statement|import_from_statement|future_import_statement|import_declaration|import_list|import_header|package_clause|package_declaration|package_header|use_declaration|extern_crate_declaration|using_directive|preproc_include|namespace_use_declaration|php_tag)$/;
/** A line that only closes what is above it, or opens a group in Go. */
const CLOSER = /^(?:[\s})\];,]*|end;?|(?:const|var|type) \()$/;
/** A line that says nothing without the code around it. `#ifdef HAVE_GIF` does. */
const NOISE = /^(?:[})\];,][\s})\];,]*(?:(?:\/\/|\/\*).*)?|#\s*(?:endif|else|pragma)\b.*|#\s*(?:el)?if(?:def)?\s+(?:\d+|__cplusplus)|namespace [\w.\\:]+;|template\s*<[^;{(]*>|#!?\[[^\]]*\])$/;
/** A long table is found by its rows. It is cut into parts of this many
 *  characters, which the packer can show whole (see maxFileChars there). */
const TABLE_CHARS = 5_000;
/** Comments for lawyers and linters. */
const BOILERPLATE = /copyright|licen[sc]ed under|SPDX-|all rights reserved|eslint-|prettier-ignore|@ts-(?:nocheck|ignore|expect)|pylint:|noqa/i;
/** From this many words on, a comment is a chunk of its own: a question in plain
 *  words finds it better than as part of the code (eval/oce.eval.json: MRR 0.67
 *  against 0.63). A shorter one says little without its code. */
const LONG_COMMENT = 6;
/** `shop::Cart::add` is `add`, and belongs to `Cart`. */
const SCOPED = /^(?!operator\b|[\s\S]{300})[\s\S]*?\b(\w+)(?:<.*>)?::\s*(~?\w+|operator\b.*)$/;
const wordsIn = (lines: string[]): number => (lines.join(" ").match(/[A-Za-z]{2,}/g) ?? []).length;

const SPECS: Record<string, LanguageSpec> = {
  typescript: tsSpec(),
  tsx: tsSpec(),
  javascript: tsSpec(),
  python: pySpec(),
  go: goSpec(),
  rust: rustSpec(),
  java: javaSpec(),
  c_sharp: csharpSpec(),
  c: cSpec(),
  cpp: cppSpec(),
  ruby: rubySpec(),
  php: phpSpec(),
  kotlin: kotlinSpec(),
  swift: swiftSpec(),
};

export class AstChunker {
  // Pool is shared across calls so we don't construct a Parser per file.
  // Constructor accepts an external pool; the graph extractor instantiated in
  // OpenContext shares the same one, which is how parse-once-per-file works.
  private pool: ParserPool;
  private ownsPool: boolean;

  constructor(private opts: AstChunkerOptions) {
    this.pool = opts.pool ?? new ParserPool();
    this.ownsPool = !opts.pool;
  }

  static languageFor(filePath: string): string | null {
    return languageForPath(filePath);
  }

  /** Public access to the pool so OpenContext can share it with AstGraphExtractor. */
  getPool(): ParserPool { return this.pool; }

  /**
   * Parse the file once and return the tree + dispose handle. Returns null on
   * unsupported extensions, WASM load failures, or parse aborts — caller
   * should treat that the same as the chunker's regex fallback path. Callers
   * must `dispose()` exactly once, ideally in a finally.
   */
  async parseFile(file: File): Promise<ParsedFile | null> {
    return this.pool.parseFile(file.path, file.contents);
  }

  /**
   * Chunk a file into semantic units. If `opts.parsed` is provided, the
   * existing parse tree is reused (so the graph extractor and the chunker
   * share one parse). If parse/coverage fails, falls back to the line-based
   * chunker on the raw source.
   *
   * Note: when called with `parsed`, this method DOES NOT dispose the tree —
   * the caller passed it in and owns its lifecycle. When called without
   * `parsed`, the method parses + disposes internally.
   */
  async chunkFile(file: File, opts: { parsed?: ParsedFile | null } = {}): Promise<Chunk[]> {
    const lang = AstChunker.languageFor(file.path);
    if (!lang) return this.opts.fallback.chunkFile(file);
    const spec = SPECS[lang];

    // Either reuse the passed-in parse, or do one ourselves and dispose at the end.
    const provided = opts.parsed ?? null;
    const parsed = provided ?? (await this.parseFile(file));
    if (!parsed) return this.opts.fallback.chunkFile(file);
    try {
      const lines = file.contents.split("\n");
      const parts: Parts = { pieces: [], lines, comments: new Map(), decorators: new Set(), skipped: new Set(), constants: new Map(), scopes: [] };
      this.collect(parsed.tree.rootNode, spec, null, parts);
      if (!parts.pieces.length) return this.opts.fallback.chunkFile(file);
      if (this.isMinified(parts.pieces, lines, file.contents.length)) return this.opts.fallback.chunkFile(file);
      const out: Chunk[] = [];
      // Members of one-line classes, getters on a shared line, and similar
      // dense layouts can yield multiple chunks with the same
      // `${path}:${start}-${end}` + node text — same id. Suffix repeats so
      // the store's UNIQUE(chunks.id) never rejects a file.
      const idSeen = new Map<string, number>();
      const add = (chunk: Chunk): void => {
        const n = idSeen.get(chunk.id) ?? 0;
        idSeen.set(chunk.id, n + 1);
        out.push(n ? { ...chunk, id: computeBlobName(`${file.path}:${chunk.startLine}-${chunk.endLine}#${n}`, chunk.contents) } : chunk);
      };
      const taken = this.layOut(parts);
      for (const c of parts.pieces) {
        const body = lines.slice(c.start - 1, c.end).join("\n");
        const max = c.kind === "function" || c.kind === "method" ? this.opts.maxChunkChars : Math.min(TABLE_CHARS, this.opts.maxChunkChars);
        for (const piece of this.splitOversize(body, c.start, c.end, max)) {
          add(this.mk(file, piece.body, piece.start, piece.end, c.name, c.kind, c.parent, lang));
        }
      }
      for (const rest of this.rest(parts, taken)) {
        const contents = lines.slice(rest.start - 1, rest.end).join("\n");
        for (const c of this.opts.fallback.chunkFile({ path: file.path, contents })) {
          const start = rest.start + c.startLine - 1, end = rest.start + c.endLine - 1;
          const names: string[] = [];
          for (let line = start; line <= end; line++) if (parts.constants.has(line)) names.push(parts.constants.get(line)!);
          const only = names.length === 1 ? names[0] : undefined;
          add(this.mk(file, c.contents, start, end, only, only ? "variable" : rest.fields ? "field" : undefined, rest.parent, lang));
        }
      }
      return out;
    } catch (err) {
      if (process.env.OPEN_CONTEXT_DEBUG) console.error(`AstChunker: chunkFile error on ${file.path}:`, err);
      return this.opts.fallback.chunkFile(file);
    } finally {
      // Only dispose if we did the parse ourselves; otherwise the caller owns it.
      if (!provided) parsed.dispose();
    }
  }

  private collect(node: TsNode, spec: LanguageSpec, parent: string | null, parts: Parts): void {
    for (const child of node.namedChildren) {
      if (!child) continue;
      const start = child.startPosition.row + 1;
      // Some grammars count the line break as part of a line comment.
      const end = child.endPosition.row + (child.endPosition.column === 0 && child.endPosition.row > child.startPosition.row ? 0 : 1);
      if (COMMENT.test(child.type)) {
        const after = child.endPosition.row === end - 1 ? parts.lines[end - 1].slice(child.endPosition.column) : "";
        if (this.startsLine(child, parts.lines) && /^\s*(?:\/\/|$)/.test(after.replace(/\/\*.*?\*\//g, ""))) for (let i = start; i <= end; i++) parts.comments.set(i, start);
        continue;
      }
      const alone = DECORATOR.test(child.type) ? parts.decorators : IMPORT.test(child.type) ? parts.skipped : null;
      if (alone) {
        if (this.startsLine(child, parts.lines) && (alone !== parts.skipped || this.endsLine(child))) for (let i = start; i <= end; i++) alone.add(i);
        continue;
      }
      // The line `template <typename T>` belongs to what is below it.
      if (child.type === "template_declaration") {
        const templated = child.namedChildren[child.namedChildren.length - 1];
        for (let i = start; templated && i <= templated.startPosition.row; i++) parts.decorators.add(i);
      }
      // `struct x *next;` and `class X;` name a type that is defined elsewhere.
      if (/^(?:class|struct|union|enum)_specifier$/.test(child.type) && !child.childForFieldName("body")) continue;
      // `#ifdef DEBUG` does not own what is inside, but keeps it apart from the rest.
      if (child.type === "preproc_ifdef") {
        parts.scopes.push({ name: parent, start, end });
        this.collect(child, spec, parent, parts);
        continue;
      }
      const exported = exportedClass(child);
      const kind = exported ? undefined : spec.atomic.get(child.type);
      if (kind) {
        const full = this.nameOf(child, spec);
        const [, scope = parent, name = full] = SCOPED.exec(full ?? "") ?? [];
        parts.pieces.push({ kind, name, parent: scope, start, end });
        continue;
      }
      const value = spec.declares?.(child, node);
      if (value?.kind === "variable" && start === end) { parts.constants.set(start, value.name); continue; }
      if (value) {
        // An object with functions in it is cut up like a class.
        const inside: Parts = { ...parts, pieces: [] };
        if (value.kind === "variable") this.collect(child, spec, value.name, inside);
        if (inside.pieces.length) parts.scopes.push({ name: value.name, start, end });
        parts.pieces.push({ ...value, parent, start, end, ...(inside.pieces.length ? { classEnd: end } : {}) }, ...inside.pieces);
        continue;
      }
      const full = exported ?? (spec.containers.has(child.type) ? this.containerName(child, spec) : null);
      if (!full) { this.collect(child, spec, parent, parts); continue; }
      const isClass = !!exported || (spec.classlike?.has(child.type) && !isNamespace(child));
      const [, scope = parent, name = full] = (isClass && SCOPED.exec(full)) || [];
      parts.scopes.push({ name, start, end, isClass });
      if (!isClass) {
        const body = child.childForFieldName("body");
        // `impl Display for Shop {` does say something.
        // Ruby has no brace, and a comment above the first class is not in the body.
        const opened = body && (body.text.startsWith("{") ? body : child.childForFieldName("name") ?? child).startPosition.row + 1;
        if (opened && child.type !== "impl_item") for (let i = start; i <= opened && i < end; i++) parts.skipped.add(i);
        this.collect(child, spec, name, parts);
        continue;
      }
      const at = parts.pieces.length;
      this.collect(child, spec, name, parts);
      parts.pieces.splice(at, 0, { kind: "class", name, parent: scope, start, end, ...(end > start ? { classEnd: end } : {}) });
    }
  }

  /** Chunks are whole lines, so with hundreds of functions on one line each
   *  would be a copy of it: 81 MB of chunks for a bundle of 147 KB. */
  private isMinified(pieces: Piece[], lines: string[], size: number): boolean {
    const before = [0];
    for (const line of lines) before.push(before[before.length - 1] + line.length + 1);
    const total = pieces.reduce((sum, p) => p.classEnd === undefined ? sum + before[p.end] - before[p.start - 1] : sum, 0);
    return total > 100_000 && total > size * 3;
  }

  /** Not from the node before it: finding that one takes longer the more there are. */
  private startsLine(node: TsNode, lines: string[]): boolean {
    return !lines[node.startPosition.row].slice(0, node.startPosition.column).trim();
  }

  /** Whether only imports and comments share the last line of an import. In a
   *  PHP template, code follows the tag: `<?php get_header(); ?>`. */
  private endsLine(node: TsNode): boolean {
    const row = node.endPosition.row;
    const after = (n: TsNode): TsNode | null => n.nextSibling ?? (n.parent && after(n.parent)); // a later tag has a parent of its own
    for (let next = after(node); next && next.startPosition.row === row; next = after(next)) {
      if (!/^[;\s]*$/.test(next.type) && !IMPORT.test(next.type) && !(COMMENT.test(next.type) && node.type !== "php_tag")) return node.endPosition.column === 0;
    }
    return true;
  }

  /** Gives every piece its decorators and the short comment above it, and every
   *  class its fields. Returns the lines that are then taken. */
  private layOut(parts: Parts): Set<number> {
    const { lines } = parts;
    const taken = new Set(parts.skipped);
    for (const p of parts.pieces) if (p.classEnd === undefined) for (let i = p.start; i <= p.end; i++) taken.add(i);
    for (const p of parts.pieces) {
      let top = p.start, first = p.start;
      while (!taken.has(top - 1) && (parts.comments.has(top - 1) || parts.decorators.has(top - 1))) if (parts.decorators.has(--top)) first = top;
      if (wordsIn(lines.slice(top - 1, first - 1)) < LONG_COMMENT) first = top;
      while (p.start > first) taken.add(--p.start);
    }
    for (const [i, p] of parts.pieces.entries()) {
      if (p.classEnd === undefined) continue;
      // Pieces stand in the order of the file, so its members come next.
      let next = i + 1;
      while (next < parts.pieces.length && parts.pieces[next].start <= p.start) next++;
      p.end = Math.min(p.classEnd, (parts.pieces[next]?.start ?? Infinity) - 1);
      while (p.end > p.start && (!lines[p.end - 1].trim() || parts.comments.has(p.end))) p.end--;
      for (let i = p.start; i <= p.end; i++) taken.add(i);
    }
    return taken;
  }

  /** The code between the pieces: constants, tables, statements, fields below a method. */
  private rest(parts: Parts, taken: Set<number>): Rest[] {
    const { lines } = parts;
    const edges = new Set(parts.scopes.flatMap(s => [s.start, s.end + 1]));
    const out: Rest[] = [];
    const scopes = [...parts.scopes].sort((a, b) => a.start - b.start || b.end - a.end);
    const open: typeof scopes = []; // the innermost is last
    for (let i = 1, next = 0; i <= lines.length; i++) {
      if (taken.has(i)) continue;
      let start = i;
      while (i < lines.length && !taken.has(i + 1) && !edges.has(i + 1)) i++;
      let end = i;
      const empty = (n: number) => CLOSER.test(lines[n - 1].trim());
      while (start <= end && empty(start)) start++;
      while (end > start && empty(end) && !lines[end - 1].trim()) end--;
      if (start > end) continue;
      const text = lines.slice(start - 1, end);
      if (text.every(t => !t.trim() || NOISE.test(t.trim()))) continue;
      const prose = text.every((t, n) => !t.trim() || parts.comments.has(start + n));
      if (prose) {
        const comments = this.commentsIn(parts, start, end).filter(c => !BOILERPLATE.test(lines.slice(c.start - 1, c.end).join(" ")));
        if (!comments.length) continue;
        start = comments[0].start; end = comments[comments.length - 1].end;
        if (wordsIn(lines.slice(start - 1, end)) < LONG_COMMENT) continue;
      }
      while (next < scopes.length && scopes[next].start <= start) {
        while (open.length && open[open.length - 1].end < scopes[next].start) open.pop();
        open.push(scopes[next++]);
      }
      while (open.length && open[open.length - 1].end < end) open.pop();
      const scope = open[open.length - 1];
      out.push({ start, end, parent: scope?.name ?? null, fields: !prose && !!scope?.isClass });
    }
    return out;
  }

  /** The comments in these lines. Line comments that begin alike are one. */
  private commentsIn({ lines, comments }: Parts, start: number, end: number): { start: number; end: number }[] {
    const out: { start: number; end: number }[] = [];
    const mark = (n: number) => /^(?:\/\/[/!]?|#)/.exec(lines[n - 1].trim())?.[0];
    for (let n = start; n <= end; n++) {
      if (!comments.has(n)) continue;
      const last = out[out.length - 1];
      if (last?.end === n - 1 && (comments.get(n) === comments.get(n - 1) || (mark(n) && mark(n) === mark(n - 1)))) last.end = n;
      else out.push({ start: n, end: n });
    }
    return out;
  }

  private containerName(node: TsNode, spec: LanguageSpec): string | null {
    const custom = spec.resolveName?.(node);
    if (custom) return custom;
    for (const f of spec.nameFields) {
      const n = node.childForFieldName(f);
      if (n?.text) return n.text;
    }
    return null;
  }

  private nameOf(node: TsNode, spec: LanguageSpec): string | undefined {
    const custom = spec.resolveName?.(node);
    if (custom) return custom;
    for (const f of spec.nameFields) {
      const n = node.childForFieldName(f);
      if (n?.text) return n.text;
    }
    if (/^(?:class|struct|union)_specifier$/.test(node.type)) return undefined; // `struct { int a; } sizes[] = {`
    const id = node.descendantsOfType(["identifier", "type_identifier", "property_identifier", "field_identifier"])[0];
    return id?.text || undefined;
  }

  private splitOversize(body: string, start: number, end: number, max: number): { body: string; start: number; end: number }[] {
    if (body.length <= max) return [{ body, start, end }];
    return splitByChars(body.split("\n"), start, max).map(p => ({ body: p.lines.join("\n"), start: p.start, end: p.end }));
  }

  private mk(file: File, contents: string, startLine: number, endLine: number, name: string | undefined, kind: SymbolKind | undefined, parent: string | null, lang: string): Chunk {
    return {
      id: computeBlobName(`${file.path}:${startLine}-${endLine}`, contents),
      path: file.path,
      startLine, endLine, contents,
      symbolName: name, symbolKind: kind,
      parentSymbol: parent ?? undefined,
      language: lang,
    };
  }

  dispose(): void {
    if (this.ownsPool) this.pool.disposeAll();
  }
}

function tsSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["function_declaration", "function"],
      ["generator_function_declaration", "function"],
      ["method_definition", "method"],
      ["method_signature", "method"],
      ["function_signature", "function"],
      ["abstract_method_signature", "method"],
      ["type_alias_declaration", "type"],
      ["enum_declaration", "enum"],
      ["interface_declaration", "interface"],
    ]),
    containers: new Set([
      "class_declaration", "abstract_class_declaration",
      "module", "internal_module", "namespace_declaration",
      "class_body", "program", "statement_block", "export_statement",
    ]),
    classlike: new Set(["class_declaration", "abstract_class_declaration"]),
    nameFields: ["name"],
    declares: scriptDeclares,
  };
}

const SCRIPT_FUNCTION = /^(?:arrow_function|function_expression|generator_function|function)$/;

/** A function, or a call that is given one: `memo(() => …)`, `create(set => …)`. */
function isScriptFunction(value: TsNode | null): boolean {
  if (!value) return false;
  if (SCRIPT_FUNCTION.test(value.type)) return true;
  if (/^(?:as_expression|satisfies_expression|parenthesized_expression)$/.test(value.type)) return isScriptFunction(value.namedChildren[0]);
  if (value.type !== "call_expression" || /\.(?:map|flatMap|filter|find|reduce|some|every|sort|then|from)$/.test(value.childForFieldName("function")?.text ?? "")) return false;
  return value.childForFieldName("arguments")?.namedChildren.some(a => !!a && SCRIPT_FUNCTION.test(a.type)) ?? false;
}

function scriptDeclares(node: TsNode, parent: TsNode): { name: string; kind: SymbolKind } | undefined {
  if (node.type === "public_field_definition" || node.type === "field_definition") {
    const name = node.childForFieldName("name") ?? node.childForFieldName("property");
    return name && isScriptFunction(node.childForFieldName("value")) ? { name: name.text, kind: "method" } : undefined;
  }
  const topLevel = /^(?:program|export_statement)$/.test(parent.type)
    || (parent.type === "statement_block" && /module|namespace/.test(parent.parent?.type ?? ""));
  if (!topLevel) return undefined;
  if (node.type === "expression_statement") { // exports.run = function () {…}
    const set = node.namedChildren[0];
    const name = set?.type === "assignment_expression" ? set.childForFieldName("left")?.childForFieldName("property")?.text : undefined;
    return name && name !== "exports" && isScriptFunction(set!.childForFieldName("right")) ? { name, kind: "function" } : undefined;
  }
  if (node.type !== "lexical_declaration" && node.type !== "variable_declaration") return undefined;
  const declared = node.namedChildren.filter(c => c?.type === "variable_declarator");
  const name = declared[0]?.childForFieldName("name");
  if (declared.length !== 1 || name?.type !== "identifier") return undefined;
  const value = declared[0]!.childForFieldName("value");
  if (/^require\s*\([^()]*\)(?!\s*(?:\.\s*\w+\s*)*\()/.test(value?.text ?? "")) return undefined; // an import
  if (isScriptFunction(value)) return { name: name.text, kind: "function" };
  return { name: name.text, kind: "variable" };
}

function pySpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["function_definition", "function"],
    ]),
    containers: new Set(["class_definition", "module", "block"]),
    classlike: new Set(["class_definition"]),
    nameFields: ["name"],
    // LIMITS = {…} over several lines, and run = lambda …
    declares: (node, parent) => {
      const set = node.type === "expression_statement" && parent.type === "module" ? node.namedChildren[0] : null;
      const name = set?.type === "assignment" ? set.childForFieldName("left") : null;
      if (name?.type !== "identifier") return undefined;
      if (set!.childForFieldName("right")?.type === "lambda") return { name: name.text, kind: "function" };
      return { name: name.text, kind: "variable" };
    },
  };
}

function goSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["function_declaration", "function"],
      ["method_declaration", "method"],
      ["type_spec", "type"],
      ["type_alias", "type"],
    ]),
    containers: new Set(["source_file"]),
    nameFields: ["name"],
    declares: (node, parent) => {
      const inGroup = /^(?:const|var)_spec$/.test(node.type) && (parent.namedChildren.length > 1 || parent.type.endsWith("_list"));
      const spec = inGroup ? node : parent.type === "source_file" && /^(?:const|var)_declaration$/.test(node.type) && node.namedChildren.length === 1 ? node.namedChildren[0] : null;
      const name = spec?.childForFieldName("name")?.text;
      return name ? { name, kind: "variable" } : undefined;
    },
  };
}

function rustSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["function_item", "function"],
      ["struct_item", "struct"],
      ["enum_item", "enum"],
      ["trait_item", "interface"],
      ["type_item", "type"],
      ["union_item", "struct"],
    ]),
    containers: new Set(["source_file", "impl_item", "mod_item", "declaration_list"]),
    nameFields: ["name"],
    declares: node => {
      const name = /^(?:const|static)_item$/.test(node.type) ? node.childForFieldName("name")?.text : undefined;
      return name ? { name, kind: "variable" } : undefined;
    },
    // The methods of `impl<T> Display for Shop<T>` are Shop's.
    resolveName: node => node.type === "impl_item" ? node.childForFieldName("type")?.text.replace(/<[\s\S]*/, "") : undefined,
  };
}

function javaSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["method_declaration", "method"],
      ["constructor_declaration", "method"],
      ["interface_declaration", "interface"],
      ["enum_declaration", "enum"],
      ["annotation_type_declaration", "type"],
    ]),
    containers: new Set(["program", "class_declaration", "class_body", "record_declaration", "enum_body"]),
    classlike: new Set(["class_declaration", "record_declaration"]),
    nameFields: ["name"],
  };
}

/** C/C++: the symbol name hides at the bottom of a declarator chain
 *  (`function_declarator → identifier`), possibly behind pointers. */
function declaratorChainName(node: TsNode): string | undefined {
  const direct = node.childForFieldName("name");
  if (direct?.text) return direct.text;
  let d = node.childForFieldName("declarator");
  if (/^\(\s*void\s*\)$/.test(d?.text ?? "")) return undefined; // `int WINAPI run(void) {` is read as a function `(void)` that returns a `run`
  while (d) {
    // `LRESULT CALLBACK WndProc(` is read as `CALLBACK::WndProc` without the `::`,
    // and `API std::string name(` as `std::string::name` without the last one.
    let after: TsNode | null = null;
    for (let q: TsNode | null = d; q?.type === "qualified_identifier"; q = q.childForFieldName("name")) if (q.children.some(c => c?.type === "::" && c.isMissing)) after = q.childForFieldName("name");
    if (after) { d = after; continue; }
    if (/^template_(?:function|method)$/.test(d.type)) return d.childForFieldName("name")?.text;
    if (/identifier$|^operator_|^destructor_name$/.test(d.type)) return d.text.replace(/(\boperator\s+\w[^(]*)\([\s\S]*/, "$1").trimEnd(); // operator bool() const
    // What a `&` or a bracket stands before has no field of its own.
    d = d.childForFieldName("declarator") ?? (/^(?:reference|parenthesized)_declarator$/.test(d.type) ? d.namedChildren[d.namedChildren.length - 1] : null);
  }
  return undefined;
}

/** A Ruby module around classes. One with code of its own is like a class. */
function isNamespace(node: TsNode): boolean {
  return node.type === "module" && !node.childForFieldName("body")?.namedChildren.some(c => !/^(?:module|class|comment)$/.test(c?.type ?? ""));
}

/** `class API Cart : public Base {` reads like a function that returns an `API`. */
function exportedClass(node: TsNode): string | undefined {
  if (node.type !== "function_definition" || !/^(?:class|struct)_specifier$/.test(node.childForFieldName("type")?.type ?? "")) return undefined;
  const head = node.text.split("{")[0];
  return head.includes("(") ? undefined : /\b(\w+)\s*(?:final\s*)?(?::(?!:)|$)/.exec(head)?.[1];
}

function cSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["function_definition", "function"],
      ["type_definition", "type"],
      ["struct_specifier", "struct"],
      ["enum_specifier", "enum"],
      ["union_specifier", "struct"],
    ]),
    containers: new Set(["translation_unit", "preproc_if", "preproc_else", "linkage_specification"]),
    nameFields: ["name"],
    resolveName: declaratorChainName,
  };
}

function cppSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["function_definition", "function"],
      ["type_definition", "type"],
      ["alias_declaration", "type"],
      ["enum_specifier", "enum"],
      ["union_specifier", "struct"],
    ]),
    containers: new Set([
      "translation_unit", "namespace_definition", "declaration_list",
      // classes/structs are containers so their methods chunk individually.
      "class_specifier", "struct_specifier", "field_declaration_list",
      "template_declaration", "linkage_specification",
      "preproc_if", "preproc_else",
    ]),
    classlike: new Set(["class_specifier", "struct_specifier"]),
    nameFields: ["name"],
    resolveName: declaratorChainName,
  };
}

function rubySpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["method", "method"],
      ["singleton_method", "method"],
    ]),
    containers: new Set(["program", "module", "class", "singleton_class", "body_statement"]),
    classlike: new Set(["class", "module"]),
    nameFields: ["name"],
  };
}

function phpSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["function_definition", "function"],
      ["method_declaration", "method"],
      ["interface_declaration", "interface"],
      ["enum_declaration", "enum"],
    ]),
    containers: new Set(["program", "namespace_definition", "class_declaration", "trait_declaration", "declaration_list"]),
    classlike: new Set(["class_declaration", "trait_declaration"]),
    nameFields: ["name"],
  };
}

/** Kotlin's grammar exposes almost no named fields — names are direct
 *  `type_identifier` (classes/objects) or `simple_identifier` (functions) children. */
function kotlinName(node: TsNode): string | undefined {
  for (const child of node.namedChildren) {
    if (!child) continue;
    if (child.type === "type_identifier" || child.type === "simple_identifier") return child.text;
  }
  return undefined;
}

function kotlinSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["function_declaration", "function"],
      ["secondary_constructor", "method"],
    ]),
    containers: new Set(["source_file", "class_declaration", "object_declaration", "companion_object", "class_body"]),
    classlike: new Set(["class_declaration", "object_declaration"]),
    nameFields: ["name"],
    resolveName: kotlinName,
  };
}

function swiftSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["function_declaration", "function"],
      ["protocol_declaration", "interface"],
      ["init_declaration", "method"],
      ["deinit_declaration", "method"],
      ["subscript_declaration", "method"],
    ]),
    // class_declaration covers Swift classes, structs, enums, AND extensions.
    containers: new Set(["source_file", "class_declaration", "class_body", "enum_class_body"]),
    classlike: new Set(["class_declaration"]),
    nameFields: ["name"],
  };
}

function csharpSpec(): LanguageSpec {
  return {
    atomic: new Map<string, SymbolKind>([
      ["method_declaration", "method"],
      ["constructor_declaration", "method"],
      ["destructor_declaration", "method"],
      ["operator_declaration", "method"],
      ["property_declaration", "field"],
      ["indexer_declaration", "field"],
      ["interface_declaration", "interface"],
      ["struct_declaration", "struct"],
      ["enum_declaration", "enum"],
      ["record_declaration", "class"],
      ["delegate_declaration", "type"],
    ]),
    containers: new Set([
      "compilation_unit", "namespace_declaration", "file_scoped_namespace_declaration",
      "class_declaration", "declaration_list",
    ]),
    classlike: new Set(["class_declaration"]),
    nameFields: ["name"],
  };
}
