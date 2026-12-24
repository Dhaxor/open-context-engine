import { languageForPath } from "./ast-graph-shared";
import { commentsAndStrings } from "./source-text";
import type { Chunk } from "./types";

const KEYWORD = "const|let|var|val|static|final|readonly|define|typedef|type|class|struct|enum|interface|trait|module|def|fn|func|function";
/** What may stand between the keyword and the name: `static final int MAX`. A
 *  word with a colon behind it is a name itself: `const cart: Cart`. */
const TYPE = "(?:[\\w.:]*\\w(?:<[^=;()]*>)?[\\[\\]*&?]*\\s+)?";
const BEFORE = "(?:(?:[\\w@]+|pub\\([\\w: ]+\\))\\s+)*";
/** These are no local variables, however deep they stand. */
const NEVER_LOCAL = /\b(?:const val|static final|final static|static readonly|#\s*define)\b|^\s*#\s*define\b/;
/** `int count = 0;` needs no keyword. */
const TYPE_FIRST = /^(?:c|cpp|java|c_sharp)$/;
const NO_TYPE = "(?!\\s*(?:return|else|delete|throw|goto|using|import|package|yield|await|new|case|extends|implements)\\b)";

/**
 * The declaration of `symbol` in a chunk that is not a function: among a row of
 * constants, in a file that has no functions, or among the fields of a class.
 * Only the declaration, so that a reader does not have to look for it.
 */
export function declarationIn(chunk: Chunk, symbol: string): Chunk | undefined {
  const isClass = chunk.symbolKind === "class";
  const language = languageForPath(chunk.path);
  if (!language || (chunk.symbolName && !isClass)) return undefined; // prose declares nothing
  const source = chunk.contents.split("\n");
  const patterns = patternsFor(symbol, language, isClass);
  const matches = (line: string) => line.length < 1000 && line.includes(symbol) && patterns.some(p => p.test(line));
  if (!source.some(matches)) return undefined; // nearly always, and much faster than what follows
  const code = chunk.contents.replace(commentsAndStrings(chunk.path), found => found.replace(/[^\n]/g, " ")).split("\n");
  // Variables of a function or a loop stand deeper than the declarations.
  const depths = code.filter(line => !/^[\s})\];,]*$|^\s*\w+\s*:$/.test(line)).map(indent);
  const level = isClass ? Math.min(...depths.filter(d => d > depths[0])) : chunk.parentSymbol ? Math.min(...depths) : 0;
  const [inGroup, ...others] = patterns;
  const first = code.findIndex((line, i) => matches(line) && (
    (others.some(p => p.test(line)) && (indent(line) === level || NEVER_LOCAL.test(line)))
    || (language === "go" && !chunk.parentSymbol && inGroup.test(line) && groupAt(code, i))));
  if (first < 0) return undefined;

  let last = first;
  while (last + 1 < source.length && source[last + 1].trim() && (indent(source[last + 1]) > indent(source[first]) || (indent(source[last + 1]) === indent(source[first]) && /^\s*[)\]}]/.test(source[last + 1])))) last++;
  return {
    ...chunk,
    ...(isClass ? { parentSymbol: chunk.symbolName } : {}),
    symbolName: symbol, symbolKind: undefined,
    startLine: chunk.startLine + first, endLine: chunk.startLine + last,
    contents: source.slice(first, last + 1).join("\n"),
  };
}

/** How a declaration of `symbol` can look. The first is a line in a group of Go. */
function patternsFor(symbol: string, language: string, isClass: boolean): RegExp[] {
  const name = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    `^\\t(?:\\w+, )*${name}(?:, \\w+)*(?:\\s+[^=:({]*)?\\s*(?:=(?!=)|$)`,
    `^\\s*${BEFORE}#?\\s*(?:${KEYWORD})\\s+${TYPE}${name}(?![\\w$])`,
    `^\\s*${isClass ? BEFORE : ""}#?${name}\\s*[?!]?\\s*(?::[^=]+)?:?=(?![=>])`,
    ...(isClass ? [`^\\s*${BEFORE}#?${name}\\s*[?!]?\\s*:[^=]+;\\s*$`] : []),
    ...(TYPE_FIRST.test(language) ? [`^${NO_TYPE}\\s*(?:[\\w:.]+(?:<[^=;()]*>)?[\\[\\]*&?]*\\s+)+[*&]*${name}\\s*(?:\\[[^\\]]*\\]\\s*)*(?:=(?!=)|;)`] : []),
  ].map(p => new RegExp(p));
}

function indent(line: string): number { return line.length - line.trimStart().length; }

/** Whether a line of Go stands in `const (` or `var (`. The chunk can begin after that line. */
function groupAt(code: string[], line: number): boolean {
  while (--line >= 0) if (/^\S/.test(code[line])) return /^(?:const|var) \($/.test(code[line].trimEnd());
  return true;
}
