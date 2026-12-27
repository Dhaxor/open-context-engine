/**
 * Shared tree-sitter parse infrastructure.
 *
 * Both AstChunker and AstGraphExtractor need to parse a file into a
 * tree-sitter syntax tree, and we want exactly one parse per file per
 * indexing pass. This module owns the parser module init, the per-language
 * WASM cache, and the file extension → grammar id mapping. It also exposes
 * a tiny `parseFile` helper that returns the tree + a dispose thunk; callers
 * pass the parsed result to whichever consumers need it and call dispose
 * once, in a finally, BEFORE the next file is parsed.
 *
 * Why this matters: tree-sitter syntax trees live in WASM linear memory off
 * the JS heap, are 2-10x the source size, and don't show up in V8 heap
 * profilers. Leaking even a handful per indexing pass on a 10k-file repo is
 * how the engine becomes "mysteriously slow after a re-index".
 */
import * as fs from "fs";
import * as path from "path";
import { setFlagsFromString } from "v8";
import { createRequire } from "module";
import { createLogger, errText } from "./log";

const astLog = createLogger("tree-sitter");
import type {
  Parser as TsParser,
  Language as TsLanguage,
  Tree as TsTree,
} from "web-tree-sitter";

const requireFromHere = createRequire(__filename);

const EXTENSION_MAP: Record<string, string> = {
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".py": "python", ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".cs": "c_sharp",
  ".c": "c",
  // .h goes to the C++ grammar: it parses plain C headers fine AND handles
  // C++ classes, while the C grammar chokes on the latter.
  ".h": "cpp",
  ".cpp": "cpp", ".cc": "cpp", ".cxx": "cpp", ".hpp": "cpp", ".hh": "cpp", ".hxx": "cpp", ".ipp": "cpp",
  ".rb": "ruby",
  ".php": "php",
  ".kt": "kotlin", ".kts": "kotlin",
  ".swift": "swift",
};

export function languageForPath(filePath: string): string | null {
  return EXTENSION_MAP[path.extname(filePath).toLowerCase()] ?? null;
}

/** V8's optimizing compiler is kept away from grammars with a function bigger
 *  than this. The lexers in use are either under 52 KB, which it handles in
 *  well under a second, or over 80 KB, which take it seconds to minutes. */
const MAX_OPTIMIZED_FUNCTION_BYTES = 64 * 1024;

let ownsProcess = false;

/**
 * Let this module change V8 flags, to keep V8's optimizing compiler away from
 * grammars with a huge lexer.
 *
 * Some grammars (TypeScript, TSX, JavaScript, C++, Ruby, Kotlin, Swift) have
 * their lexer in one enormous WASM function. A few lines of source make it hot,
 * and V8 then optimizes it in the background. For TypeScript that takes seconds
 * of CPU on Node 22 and 1.3 GB of memory on Node 24. For Swift it takes a minute
 * on Node 22, and Node 24 runs out of memory and dies. The compile cannot be
 * interrupted, so the process cannot exit until it ends.
 *
 * V8 flags apply to the whole process, so only a program that owns its process
 * may call this. The library must not, and neither may the VS Code extension,
 * which shares its process with other extensions.
 */
export function allowV8Flags(): void { ownsProcess = true; }

/** Whether allowV8Flags() was called. Worker threads load this module afresh
 *  and need to be told. */
export function v8FlagsAllowed(): boolean { return ownsProcess; }

/** Size of the largest function in a WASM binary. */
export function largestFunctionBytes(wasm: Uint8Array): number {
  const CODE_SECTION = 10;
  let at = 8; // past the magic number and version
  const readSize = (): number => { // unsigned LEB128
    let value = 0, scale = 1, byte: number;
    do {
      byte = wasm[at++];
      value += (byte & 0x7f) * scale;
      scale *= 128;
    } while (byte & 0x80);
    return value;
  };
  while (at < wasm.length) {
    const section = wasm[at++];
    const size = readSize();
    if (section !== CODE_SECTION) { at += size; continue; }
    let largest = 0;
    for (let left = readSize(); left > 0 && at < wasm.length; left--) {
      const body = readSize();
      largest = Math.max(largest, body);
      at += body;
    }
    return largest;
  }
  return 0;
}

/** The import in `f<typeof import("./b")>()`. The TypeScript grammar takes the
 *  `<` for "less than" there and loses what stands below. */
const IMPORTED_TYPE = /\bimport(?<=<\s*(?:typeof\s+)?import)\((?:"[^"\n]*"|'[^'\n]*')\)(?=[\s.\w]*>\s*\()/g;

let optimizerOff: Promise<void> | null = null;

/** Compile WASM with the baseline compiler only from now on. Code that already
 *  exists stays eligible for the optimizing compiler. */
async function turnOptimizerOff(mod: typeof import("web-tree-sitter")): Promise<void> {
  // The tree-sitter runtime takes much of the parse time and is cheap to
  // optimize. Node 24 settles for each function, on its first call, whether it
  // may be optimized later, so make those calls before the flags change.
  const json = await loadLanguage("json");
  if (json) {
    const parser = new mod.Parser();
    parser.setLanguage(json);
    parser.parse("[1]")?.delete();
    parser.delete();
  }
  // Both flags are needed, in this order: with tier-up but without dynamic
  // tiering V8 optimizes every function at once. `--liftoff-only` stands for
  // the same two, but V8 only expands it at startup and Node 24 ignores it here.
  setFlagsFromString("--no-wasm-tier-up");
  setFlagsFromString("--no-wasm-dynamic-tiering");
}

let parserInit: Promise<void> | null = null;
let parserModule: typeof import("web-tree-sitter") | null = null;
const langCache: Map<string, Promise<TsLanguage | null>> = new Map();

async function ensureParserInit(): Promise<typeof import("web-tree-sitter")> {
  if (parserModule) return parserModule;
  if (!parserInit) {
    parserInit = (async () => {
      const mod = await import("web-tree-sitter");
      await mod.Parser.init();
      parserModule = mod;
    })();
  }
  await parserInit;
  return parserModule!;
}

export async function loadLanguage(name: string): Promise<TsLanguage | null> {
  let cached = langCache.get(name);
  if (!cached) {
    cached = (async () => {
      try {
        const mod = await ensureParserInit();
        const wasmPath = resolveGrammarWasm(name);
        const bytes = await fs.promises.readFile(wasmPath);
        if (ownsProcess && largestFunctionBytes(bytes) > MAX_OPTIMIZED_FUNCTION_BYTES) await (optimizerOff ??= turnOptimizerOff(mod));
        return await mod.Language.load(bytes);
      } catch (err) {
        astLog.debug(`failed to load grammar '${name}'`, { error: errText(err) });
        return null;
      }
    })();
    langCache.set(name, cached);
  }
  return cached;
}

function resolveGrammarWasm(name: string): string {
  try {
    return requireFromHere.resolve(`tree-sitter-wasms/out/tree-sitter-${name}.wasm`);
  } catch (err) {
    throw new Error(`Grammar wasm not found for language '${name}': ${(err as Error).message}`);
  }
}

export interface ParsedFile {
  language: string;          // grammar id, e.g. "typescript" / "python"
  tree: TsTree;
  dispose(): void;           // releases the WASM-side tree memory
}

/**
 * Parse one file. Returns null when the language isn't supported, the WASM
 * grammar fails to load, or the parse aborts. **Callers must call
 * `dispose()` exactly once** — preferably in a try/finally so the tree never
 * outlives a single file iteration in the indexing loop.
 *
 * A Parser instance is reusable across files; we cache one per language id
 * and `setLanguage` between calls.
 */
export class ParserPool {
  // One Parser per language id. Reused across files within the same indexing
  // pass to avoid repeated Parser construction.
  private parsers: Map<string, TsParser> = new Map();

  async parseFile(filePath: string, contents: string, options?: { verbatim: boolean }): Promise<ParsedFile | null> {
    const language = languageForPath(filePath);
    if (!language) return null;
    const lang = await loadLanguage(language);
    if (!lang) return null;
    const mod = await ensureParserInit();
    let parser = this.parsers.get(language);
    if (!parser) {
      parser = new mod.Parser();
      this.parsers.set(language, parser);
    }
    parser.setLanguage(lang);
    let tree: TsTree | null;
    try {
      tree = parser.parse(options?.verbatim ? contents : contents.replace(IMPORTED_TYPE, found => "x".repeat(found.length)));
    } catch (err) {
      astLog.debug(`parse error on ${filePath}`, { error: errText(err) });
      return null;
    }
    if (!tree) return null;
    let disposed = false;
    return {
      language,
      tree,
      dispose() {
        if (disposed) return;
        disposed = true;
        try { tree!.delete(); } catch {}
      },
    };
  }

  /** Release every cached Parser. Call on workspace teardown, not per-file. */
  disposeAll(): void {
    for (const p of this.parsers.values()) {
      try { p.delete(); } catch {}
    }
    this.parsers.clear();
  }
}
