import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import { sha256 } from "../core/utils";
import {
  sources,
  MAX_SELECTION,
  validText as clean,
  validTitle,
  type TranscriptExcerpt,
  type TranscriptResult,
  type TranscriptSummary,
} from "./transcript";
import { join } from "node:path";
import { existsSync } from "node:fs";
const source = z.enum(sources);
const message = z.strictObject({
  position: z.number().int().positive().max(50000),
  role: z.enum(["user", "assistant"]),
  text: z.string().refine(clean),
});
export const excerpt = z
  .strictObject({
    source,
    title: z.string().refine(validTitle),
    messages: z.array(message).min(1).max(200),
  })
  .refine(
    (v) =>
      v.messages.every((m, i) => i === 0 || v.messages[i - 1].position < m.position) &&
      new TextEncoder().encode(JSON.stringify(v)).length <= MAX_SELECTION,
  );
const id = z.string().uuid();
const request = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("save"), excerpt }),
  z.strictObject({ op: z.literal("list"), query: z.string().max(120) }),
  z.strictObject({ op: z.literal("open"), id }),
  z.strictObject({ op: z.literal("remove"), id }),
]);
const digest = (v: TranscriptExcerpt) => sha256(JSON.stringify([v.source, v.messages]));
type Row = { id: string; saved: number; digest: string; record: string };
function read(r: Row): TranscriptResult {
  try {
    const v = excerpt.parse(JSON.parse(r.record));
    if (digest(v) !== r.digest || !Number.isSafeInteger(r.saved)) throw Error();
    return {
      summary: {
        id: id.parse(r.id),
        saved: r.saved,
        source: v.source,
        title: v.title,
        count: v.messages.length,
      },
      messages: v.messages,
    };
  } catch {
    throw Error("Saved import is unreadable. Check the project journal.");
  }
}
export class TranscriptBook {
  constructor(private db: Database) {
    if (db.readonly) return;
    db.exec(
      "CREATE TABLE IF NOT EXISTS transcript_imports(id TEXT PRIMARY KEY,saved INTEGER NOT NULL,digest TEXT UNIQUE NOT NULL,record TEXT NOT NULL)",
    );
  }
  manage(input: unknown): TranscriptResult | TranscriptSummary[] | null {
    const parsed = request.safeParse(input);
    if (!parsed.success)
      throw Error("Check the selected text and title. Save up to 200 messages and 256 KiB.");
    const a = parsed.data;
    switch (a.op) {
      case "list": {
        const term = a.query.trim().toLowerCase();
        const result: TranscriptSummary[] = [];
        for (const row of this.db
          .prepare("SELECT * FROM transcript_imports ORDER BY saved DESC,rowid DESC LIMIT 50")
          .iterate()) {
          const { summary, messages } = read(row as Row);
          if (
            !term ||
            [summary.source, summary.title, ...messages.map((m) => m.text)].some((t) =>
              t.toLowerCase().includes(term),
            )
          )
            result.push(summary);
        }
        return result;
      }
      case "open": {
        const row = this.db.prepare("SELECT * FROM transcript_imports WHERE id=?").get(a.id) as
          | Row
          | undefined;
        if (!row) throw Error("This import was removed. Return to the list.");
        return read(row);
      }
      case "save": {
        const key = digest(a.excerpt);
        const existing = this.db.prepare("SELECT * FROM transcript_imports WHERE digest=?").get(key) as
          | Row
          | undefined;
        if (existing) return read(existing);
        if (this.db.prepare("SELECT 1 FROM transcript_imports LIMIT 1 OFFSET 49").get())
          throw Error("Project limit reached. Remove an import to make space.");
        const row = { id: randomUUID(), saved: Date.now(), digest: key, record: JSON.stringify(a.excerpt) };
        this.db
          .prepare(
            "INSERT INTO transcript_imports(id,saved,digest,record) VALUES(@id,@saved,@digest,@record)",
          )
          .run(row);
        return read(row);
      }
      case "remove":
        this.db.prepare("DELETE FROM transcript_imports WHERE id=?").run(a.id);
        return null;
    }
  }
}

export function readImports(dir: string, input: unknown) {
  const parsed = request.safeParse(input);
  if (!parsed.success || !["list", "open"].includes(parsed.data.op)) throw Error("Invalid import query.");
  const missing = () => {
    if (parsed.data.op === "list") return [];
    throw Error("Import unavailable.");
  };
  const path = join(dir, "schedules.sqlite");
  if (!existsSync(path)) return missing();
  const Sqlite = require("better-sqlite3") as typeof import("better-sqlite3");
  const db = new Sqlite(path, { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_imports'").get())
      return missing();
    return new TranscriptBook(db).manage(input);
  } finally {
    db.close();
  }
}
