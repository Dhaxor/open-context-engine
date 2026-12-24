import type { Chunk } from "./types";

const KEYWORD = "const|let|var|val|static|final|define|typedef|type|class|struct|enum|interface|trait|module|def|fn|func|function";
/** What may stand between the keyword and the name: `static final int MAX`. A
 *  word with a colon behind it is a name itself: `const cart: Cart`. */
const TYPE = "(?:[\\w.:]*\\w(?:<[^=;()]*>)?[\\[\\]*&]*\\s+)?";

/**
 * The declaration of `symbol` in a chunk without a name: a row of constants, or
 * a file that has no functions. Only the declaration, so that a reader does not
 * have to look for it among the others.
 */
export function declarationIn(chunk: Chunk, symbol: string): Chunk | undefined {
  if (chunk.symbolName) return undefined;
  const name = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declares = new RegExp(`(?:^|[\\s#(])(?:${KEYWORD})\\s+${TYPE}${name}(?![\\w$])|^\\s*${name}\\s*(?::[^=]+)?:?=(?![=>])`);
  const lines = chunk.contents.split("\n");
  const first = lines.findIndex(line => declares.test(line) && !/^\s*(?:\/\/|\*|#(?!\s*define))/.test(line));
  if (first < 0) return undefined;
  const indent = (line: string) => line.length - line.trimStart().length;
  let last = first;
  while (last + 1 < lines.length && lines[last + 1].trim() && (indent(lines[last + 1]) > indent(lines[first]) || (indent(lines[last + 1]) === indent(lines[first]) && /^\s*[)\]}]/.test(lines[last + 1])))) last++;
  return {
    ...chunk,
    symbolName: symbol, symbolKind: undefined,
    startLine: chunk.startLine + first, endLine: chunk.startLine + last,
    contents: lines.slice(first, last + 1).join("\n"),
  };
}
