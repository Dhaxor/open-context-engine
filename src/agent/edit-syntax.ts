import { createHash } from "node:crypto";
import { languageForPath, ParserPool } from "../core/ast-graph-shared";
import { syntaxLine } from "../core/syntax-line";

// Advisory only. A successful write must stay in the checkpoint even when
// syntax needs work. Never execute the edited file or include its text.
export class EditSyntax {
  // A failed correction is still our edit. Only carry the warning forward
  // if the file is byte-for-byte what this tool set wrote last time.
  private readonly pending = new Map<string, string>();

  forget(file: string) {
    this.pending.delete(file);
  }

  async note(file: string, text: string, previous?: string): Promise<string> {
    const last = this.pending.get(file);
    this.forget(file);
    const fingerprint = (value: string) => createHash("sha256").update(value, "utf16le").digest("hex");
    const retry =
      !!last && previous !== undefined && previous.length <= 131072 && fingerprint(previous) === last;
    const message = await editSyntaxNote(file, text, retry ? undefined : previous);
    if (message) {
      if (this.pending.size >= 32) this.forget(this.pending.keys().next().value!);
      this.pending.set(file, fingerprint(text));
    }
    return message;
  }
}

async function editSyntaxNote(file: string, text: string, previous?: string): Promise<string> {
  const language = languageForPath(file);
  if (language !== "javascript" && language !== "python") return "";
  if (text.length > 131072 || (previous?.length ?? 0) > 131072 || text === previous) return "";
  const pool = new ParserPool();
  try {
    const after = await pool.parseFile(file, text);
    if (!after) return "";
    let line: number;
    try {
      if (after.tree.rootNode.descendantCount > 50000) return "";
      const issue = syntaxLine(after);
      if (issue === undefined) return "";
      line = issue;
    } finally {
      after.dispose();
    }
    // A grammar limitation or pre-existing error is not evidence of a regression.
    if (previous !== undefined) {
      const before = await pool.parseFile(file, previous);
      if (!before) return "";
      try {
        if (before.tree.rootNode.hasError) return "";
      } finally {
        before.dispose();
      }
    }
    return (
      "\nPossible syntax error near line " +
      line +
      ". The file was saved. Read that region and correct the syntax before finishing."
    );
  } catch {
    return "";
  } finally {
    pool.disposeAll();
  }
}
