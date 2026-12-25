const PYTHON = /#.*|[A-Za-z]{0,2}("""|''')[\s\S]*?\1|[A-Za-z]{0,2}(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g;
const SCRIPT = /\/\/.*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const OTHER = /\/\/.*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])'/g; // 'a is a lifetime in Rust

/** Finds the comments and strings in the code of a file. They can name anything. */
export function commentsAndStrings(path: string): RegExp {
  return path.endsWith(".py") ? PYTHON : /\.(?:rs|java)$/.test(path) ? OTHER : SCRIPT;
}
