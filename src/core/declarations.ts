import { languageForPath } from "./ast-graph-shared";
import { commentsAndStrings } from "./source-text";
import type { Chunk } from "./types";

const KEYWORD = "const|let|var|val|static|type|typealias|class|struct|enum|interface|trait|module|def|fn|func|function|macro_rules!";
/** Modifiers and attributes: `public`, `pub(crate)`, `@Input()`. */
const BEFORE = "(?:(?:@[\\w.:]+|\\w+)(?:\\([^()]*\\))?\\s+)*";
/** These are no local variables, however deep they stand. */
const NEVER_LOCAL = /\b(?:const val|static final|final static|static readonly)\b|^\s*#\s*define\b/;
const CLASS_LINE = /\b(?:class|struct|trait|object|extension|enum|record|module|interface|actor)\b/;
const SCRIPT = /^(?:typescript|tsx|javascript)$/;
/** A row of the body of a C function: `if (x) {`, `} else {`, `a = b;`. */
const STATEMENT = /^\s*(?:\}\s*)?(?:(?:if|for|while|switch|do|else|return|goto|break)\b|\*?[\w.>[\]-]+\s*[-+*|&^]?=(?!=).*;)/;
/** `const cart = require("./cart")` says where it is used, not where it is made.
 *  `require("express").Router()` makes something. */
const IMPORTED = /=\s*(?:await\s+import|require)\s*\([^()]*\)(?!\s*(?:\.\s*\w+\s*)*\()/;

/** `int count = 0;` needs no keyword. */
const TYPE_FIRST = /^(?:c|cpp|java|c_sharp)$/;
const NO_TYPE = "(?!\\s*(?:return|else|delete|throws?|goto|using|import|package|yield|await|new|case|extends|implements)\\b)";
/** `<…>`, at most three deep. No text fits it in two ways, which would take forever. */
const GENERIC = "<(?:[^<>=;]|<(?:[^<>=;]|<[^<>=;]*>)*>)*>";
/** `private static final Map<String, Integer> `, or the start of `int a, b;` */
const TYPE = `(?:(?:@[\\w.]+(?:\\([^()]*\\))?|(?:::|[*&]+)?\\w[\\w:.]*(?:${GENERIC}[\\w:.]*)?[\\[\\],*&?]*|[*&]+)\\s+)+[*&]*`
  + "(?<!\\b(?:class|struct|union|enum|namespace|typename|friend|return|public|private|protected)\\s+)";

/**
 * The declaration of `symbol` in a chunk that is not a function: among a row of
 * constants, in a file that has no functions, or among the fields of a class.
 * Only the declaration, so that a reader does not have to look for it.
 */
export function declarationIn(chunk: Chunk, symbol: string): Chunk | undefined {
  const isClass = chunk.symbolKind === "class";
  const language = languageForPath(chunk.path);
  const mayDeclare = isClass || (chunk.symbolKind === "enum" && /^c(?:pp)?$/.test(language ?? "")); // `enum { IDLE, BUSY } state;`
  if (!language || (chunk.symbolName && !mayDeclare)) return undefined; // prose declares nothing
  const source = chunk.contents.split("\n");
  const patterns = patternsFor(symbol, language, isClass || chunk.symbolKind === "field");
  const matches = (line: string) => line.length < 1000 && line.includes(symbol) && patterns.some(p => p.test(line))
    && !(SCRIPT.test(language) && IMPORTED.test(line));
  if (!source.some(line => matches(line.replace(/^\s*\/\*.*?\*\//, "")))) return undefined; // nearly always, and much faster than what follows
  const isC = /^c(?:pp)?$/.test(language);
  const code = chunk.contents.replace(commentsAndStrings(chunk.path), found => found.replace(/[^\n]/g, " ")).split("\n")
    .map(line => isC && /^\s*\*\s/.test(line) ? "" : line); // a row of a comment that is cut in two
  // Decorators stand above the class line. The second part of a long class has none.
  const head = isClass ? code.findIndex(line => CLASS_LINE.test(line) && line.includes(chunk.symbolName!)) : -1;
  // Variables of a function or a loop stand deeper than the declarations.
  const depths = code.slice(head + 1).filter(line => !/^[\s})\];,]*$|^\s*\w+\s*:\s*$|^#/.test(line)).map(indent);
  const top = Math.min(...depths);
  // C indents inside `#ifdef`, a namespace and a macro. What stands beside a statement is a local variable.
  const outside = isC && !code.some(line => indent(line) === top && STATEMENT.test(line));
  const level = head >= 0 ? Math.min(...depths.filter(d => d > indent(code[head]))) : isClass || chunk.parentSymbol || outside ? top : 0;
  // `class Cart(` and `val items: List<Item>,` below it.
  const opened = language === "kotlin" && head >= 0 && /\(\s*$/.test(code[head]);
  const headEnd = opened ? code.findIndex((line, i) => i > head && indent(line) <= indent(code[head])) : head;
  const first = code.findIndex((line, i) => i > head && matches(line)
    && (indent(source[i]) === level || i < headEnd || NEVER_LOCAL.test(line) || (/^(?:go|kotlin)$/.test(language) && inGroup(code, i))));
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

/** How a line can look that declares `symbol`. In all of them something has to
 *  follow the name that shows that it is not a type, a value or an argument. */
function patternsFor(symbol: string, language: string, inClass: boolean): RegExp[] {
  const name = escape(symbol);
  const patterns: string[] = [];
  if (TYPE_FIRST.test(language)) {
    patterns.push(`^\\s*#\\s*define\\s+${name}(?![\\w$])`);
    patterns.push(`^\\s*${BEFORE}(?:class|struct|union|enum|interface)\\s+${name}\\b(?:[^;()=]*\\{|\\s*$)`);
    patterns.push(`^${NO_TYPE}\\s*(?:\\[[^\\];]*\\]\\s*)?(?:(?:[\\w\\s]*\\{[^{}]*)?\\}[\\s*]*|${TYPE})${name}\\s*(?:\\[[^\\]]*\\]\\s*)*(?:=(?!=)|;|:\\s*\\d+\\s*;|,[^()]*;\\s*$${language === "cpp" ? "|\\{" : ""})`);
  } else if (language === "php") {
    const variable = `\\$${escape(symbol.replace(/^\$/, ""))}\\s*`;
    patterns.push(`^\\s*${BEFORE}const\\s+(?:[?\\w\\\\|]+\\s+)?${name}\\s*=`);
    patterns.push(inClass ? `^\\s*(?:(?:public|private|protected|static|readonly|var)(?:\\(\\w+\\))?\\s+)+(?:[?\\w\\\\|&()]+\\s+)?${variable}(?:[=;]|$)` : `^${variable}=(?![=>])`);
  } else {
    patterns.push(`^\\s*${BEFORE}(?:${KEYWORD}${language === "swift" ? "|case" : ""})\\s+(?:(?:mut|ref)\\s+)?${name}(?![\\w$])`);
    if (language === "go") patterns.push(`^\\t(?:\\w+, )*${name}(?:, \\w+)*(?:\\s+[^=:({]*)?\\s*(?:=(?!=)|$)`);
    if (language === "python" || language === "ruby" || SCRIPT.test(language)) patterns.push(`^\\s*${name}\\s*(?::[^=]+)?=(?![=>~])`);
    // Outside a class, `Note: read this` can stand in a text that is cut in two.
    if (language === "python") patterns.push(inClass ? `^\\s*${name}:` : `^${name}:\\s*[\\w."']+(?:\\[.*\\])?(?:\\s*\\|.*)?$`);
    if (SCRIPT.test(language)) {
      patterns.push(`^(?:export\\s+)?(?:const|let|var)\\s+\\{(?:[^{}]*[,:])?\\s*${name}\\s*(?:[,=][^{}]*)?\\}`);
      // What ends in a comma is a row of an object.
      if (inClass) patterns.push(`^\\s*${BEFORE}#?${name}\\s*[?!]?\\s*(?::(?!.*,\\s*$)|=(?![=>])|;)`);
    }
  }
  return patterns.map(p => new RegExp(p));
}

function escape(text: string): string { return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function indent(line: string): number { return line.length - line.trimStart().length; }

/** Whether a line stands in `const (`, `var (` or `companion object {`. The chunk can begin after that line. */
function inGroup(code: string[], line: number): boolean {
  const deep = indent(code[line]);
  while (--line >= 0) if (code[line].trim() && indent(code[line]) < deep) return /^(?:const|var) \($|\bcompanion object\b[^}]*\{$/.test(code[line].trim());
  return deep > 0;
}
