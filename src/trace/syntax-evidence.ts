import { languageForPath, ParserPool } from "../core/ast-graph-shared";
import { syntaxLine } from "../core/syntax-line";
import { protectedPath } from "./local-git";

export interface SyntaxEvidence {
  checked: number;
  errors: { file: string; line: number }[];
}

// Read immutable Git objects only. No checkout reads, filters, interpreter,
// language server or repository dependencies participate in this check.
export async function syntaxEvidence(
  raw: string,
  git: (args: string[]) => Promise<string>,
  allowed: (file: string) => boolean,
  signal?: AbortSignal,
): Promise<SyntaxEvidence> {
  const fields = raw.split("\0");
  const candidates: { file: string; oid: string }[] = [];
  if (fields.pop() !== "" || fields.length % 2) throw Error("Incomplete syntax check input.");
  for (let i = 0; i < fields.length; i += 2) {
    const row =
      /^:[0-7]{6} ([0-7]{6}) (?:[0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([AMDT])$/.exec(
        fields[i],
      );
    const file = fields[i + 1];
    if (!row || !file) throw Error("Cannot verify the syntax check input.");
    if (
      row[3] === "D" ||
      !["javascript", "typescript", "tsx", "python"].includes(languageForPath(file) ?? "")
    )
      continue;
    if (
      protectedPath(file) ||
      !allowed(file) ||
      /[\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(file)
    )
      throw Error("Syntax check stopped at a protected or excluded path.");
    if (row[1] !== "100644" && row[1] !== "100755")
      throw Error("Syntax check requires regular files. Check for symlinks or submodules.");
    if (candidates.length >= 64) throw Error("Syntax check covers up to 64 source files. Split this change.");
    candidates.push({ file, oid: row[2] });
  }

  const pool = new ParserPool();
  const errors: SyntaxEvidence["errors"] = [];
  let total = 0;
  try {
    for (const { file, oid } of candidates) {
      signal?.throwIfAborted();
      const size = (await git(["cat-file", "-s", oid])).trim();
      total += Number(size);
      if (!/^\d+$/.test(size) || Number(size) > 131072 || total > 2097152)
        throw Error("Syntax check covers up to 128 KiB per source file and 2 MiB per change.");
      const text = await git(["cat-file", "blob", oid]);
      if (/[\0\ufffd]/.test(text) || Buffer.byteLength(text) !== Number(size))
        throw Error("Syntax check requires complete UTF-8 text.");
      signal?.throwIfAborted();
      const parsed = await pool.parseFile(file, text, { verbatim: true });
      if (!parsed) throw Error("Syntax parser unavailable. Check the installed language grammars.");
      try {
        const line = syntaxLine(parsed);
        if (line !== undefined) errors.push({ file, line });
      } finally {
        parsed.dispose();
      }
    }
    return { checked: candidates.length, errors };
  } finally {
    pool.disposeAll();
  }
}
