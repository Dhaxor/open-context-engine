import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import { sha256 } from "../core/utils";
import {
  privateLine,
  reviewPath,
  parseReview,
  parseFeedback,
  type Feedback,
  type ReviewLine,
  type ReviewFile,
} from "./review-file";

const key = (v: unknown) => sha256(JSON.stringify(v));
export function excerpts(diff: string, paths: string[], allowed: (path: string) => boolean) {
  const lines: ReviewLine[] = [];
  const names = new Set(paths);
  const covered = new Set<string>();
  let hidden = 0;
  // Only accept ordinary, unquoted same-path text changes. Derive the file
  // from Git's header, never from a line inside a user-controlled hunk.
  for (const section of diff.split(/^diff --git /m).slice(1)) {
    const rows = section.split("\n");
    // Even an unlabelled continuation line can be part of a private key.
    if (/-----(BEGIN|END) [^\r\n]*PRIVATE KEY-----/i.test(section)) continue;
    const start = rows.findIndex((s) => s.startsWith("@@ "));
    if (start < 3) continue;
    const old = rows[start - 2].replace(/\t$/, ""),
      current = rows[start - 1].replace(/\t$/, "");
    const file = current.startsWith("+++ b/") ? current.slice(6) : old.slice(6);
    if (
      !names.has(file) ||
      !reviewPath(file) ||
      !allowed(file) ||
      rows[0] !== "a/" + file + " b/" + file ||
      !(old === "--- a/" + file || old === "--- /dev/null") ||
      !(current === "+++ b/" + file || current === "+++ /dev/null") ||
      rows.slice(1, start).some((s) => /\b(?:120000|160000)\b/.test(s))
    )
      continue;
    covered.add(file);
    let before = 0,
      after = 0;
    for (const row of rows.slice(start)) {
      const range = row.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (range) {
        before = Number(range[1]);
        after = Number(range[2]);
        continue;
      }
      const side = row[0];
      if (side !== "-" && side !== "+" && side !== " ") continue;
      const number = side === "-" ? before : after;
      if (side !== "+") before++;
      if (side !== "-") after++;
      const text = row.slice(1);
      if (lines.length >= 2000 || text.length > 1500 || privateLine(text)) {
        hidden++;
        continue;
      }
      lines.push({ file, number, side, text });
    }
  }
  return { lines, hidden, excluded: names.size - covered.size };
}
type Reply = { id: string; author: string; notes: Array<{ index: number; body: string; resolved: boolean }> };
export type Discussion = {
  reviewer: string;
  // Append-only. A departed reviewer’s number is never reassigned.
  reviewers?: string[];
  threads: Array<{
    index: number;
    resolved: boolean;
    messages: Array<{ by: "host" | "guest"; slot?: number; body: string; at: number }>;
  }>;
};
type RecordRow = {
  id: string;
  anchors: number[];
  digest: string;
  replies: Reply[];
  version: string;
  discussion?: Discussion;
};
export type LiveWrite =
  | { op: "pair"; source: string; selection: number[]; reviewer: string; group?: boolean }
  | { op: "admit"; id: string; version: string; reviewer: string }
  | {
      op: "post";
      id: string;
      version: string;
      index: number;
      body: string;
      by: "host" | "guest";
      slot?: number;
    };
export function reviewSelection(content: { lines: ReviewLine[] }, indexes: unknown) {
  const picked = selection.safeParse(indexes);
  if (!picked.success || new Set(picked.data).size !== picked.data.length)
    throw Error("Select 1–200 different lines.");
  const anchors = picked.data.sort((a, b) => a - b);
  const file = parseReview({
    format: "trace.review.v1",
    id: randomUUID(),
    lines: anchors.map((i) => content.lines[i]),
  });
  return { file, anchors };
}
export type ReviewAction =
  | { op: "export"; selection: number[]; source: string }
  | { op: "inspect"; file: unknown }
  | { op: "accept"; file: Feedback; version: string }
  | { op: "toggle"; id: string; version: string; reply: string; index: number }
  | { op: "resolve"; id: string; version: string; index: number }
  | { op: "forget"; id: string; version: string };
export type ReviewBoard = ReturnType<typeof excerpts> & {
  source: string;
  packets: RecordRow[];
  archived: Pick<RecordRow, "id" | "version" | "replies" | "discussion">[];
  file?: ReviewFile;
  preview?: Feedback;
};
const selection = z.array(z.number().int().min(0).max(1999)).min(1).max(200);
export class ReviewBook {
  constructor(private db: Database) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS peer_reviews(id TEXT PRIMARY KEY, checkout TEXT NOT NULL, revision TEXT NOT NULL, body TEXT NOT NULL)",
    );
  }
  manage(
    workspace: string,
    revision: string,
    content: ReturnType<typeof excerpts>,
    action?: ReviewAction | LiveWrite,
  ): ReviewBoard {
    const checkout = key(workspace);
    const source = key([revision, content.lines]);
    const packets: RecordRow[] = [],
      archived: ReviewBoard["archived"] = [];
    const records = this.db
      .prepare("SELECT revision,body FROM peer_reviews WHERE checkout=? ORDER BY rowid DESC")
      .all(checkout) as { revision: string; body: string }[];
    for (const record of records) {
      const row: RecordRow = JSON.parse(record.body);
      if (record.revision === source) packets.push(row);
      else
        archived.push({
          id: row.id,
          version: row.version,
          replies: row.replies,
          ...(row.discussion ? { discussion: row.discussion } : {}),
        });
    }
    const board: ReviewBoard = { ...content, source, packets, archived };
    if (action === undefined) return board;
    if (!action) throw Error("Invalid review action.");
    const stale = "Review changed. Refresh the original diff and try again.";
    if (action.op === "export" || action.op === "pair") {
      if (action.source !== source) throw Error(stale);
      if (records.length >= 12) throw Error("Forget an earlier review first. This checkout holds up to 12.");
      const { file, anchors } = reviewSelection(content, action.selection);
      const id = file.id;
      // Keep only the projection and its fingerprint. No second copy of the source.
      const row: RecordRow = { id, anchors, digest: key(file), replies: [], version: randomUUID() };
      if (action.op === "pair")
        row.discussion = {
          reviewer: action.reviewer,
          threads: [],
          ...(action.group ? { reviewers: [action.reviewer] } : {}),
        };
      this.db
        .prepare("INSERT INTO peer_reviews VALUES (?,?,?,?)")
        .run(id, checkout, source, JSON.stringify(row));
      packets.unshift(row);
      board.file = file;
      return board;
    }
    if (action.op === "forget") {
      const list = packets.some((p) => p.id === action.id) ? packets : archived;
      const i = list.findIndex((p) => p.id === action.id && p.version === action.version);
      if (i < 0) throw Error(stale);
      this.db.prepare("DELETE FROM peer_reviews WHERE id=? AND checkout=?").run(action.id, checkout);
      list.splice(i, 1);
      return board;
    }
    let row: RecordRow | undefined;
    if (action.op === "admit") {
      row = packets.find((p) => p.id === action.id);
      if (!row?.discussion?.reviewers || row.version !== action.version) throw Error(stale);
      const roster = row.discussion.reviewers;
      if (roster.length >= 4) throw Error("Four reviewers have already joined.");
      if (
        roster.some(
          (n) => n.normalize("NFKC").toLowerCase() === action.reviewer.normalize("NFKC").toLowerCase(),
        )
      )
        throw Error("That display name is already in use.");
      roster.push(action.reviewer);
    } else if (action.op === "resolve" || action.op === "post") {
      row = packets.find((p) => p.id === action.id);
      if (
        !row?.discussion ||
        row.version !== action.version ||
        !Number.isInteger(action.index) ||
        action.index < 0 ||
        action.index >= row.anchors.length
      )
        throw Error(stale);
      const threads = row.discussion.threads;
      let thread = threads.find((t) => t.index === action.index);
      if (action.op === "resolve") {
        if (!thread) throw Error(stale);
        thread.resolved = !thread.resolved;
      } else {
        const body = action.body.trim();
        if (!body || body.length > 1000 || body.split("\n").some(privateLine))
          throw Error("Check the comment for private text or unsupported characters.");
        if (threads.reduce((n, t) => n + t.messages.length, 0) >= 60)
          throw Error("The discussion has reached its limit of 60 messages.");
        if (!thread) {
          thread = { index: action.index, resolved: false, messages: [] };
          threads.push(thread);
        }
        if (thread.resolved) throw Error("Reopen the thread before replying.");
        if (action.by === "guest" && row.discussion.reviewers) {
          const slot = action.slot;
          if (
            slot === undefined ||
            !Number.isInteger(slot) ||
            slot < 0 ||
            slot >= row.discussion.reviewers.length
          )
            throw Error("Missing reviewer identity.");
          thread.messages.push({ by: action.by, slot, body, at: Date.now() });
        } else thread.messages.push({ by: action.by, body, at: Date.now() });
      }
    } else if (action.op === "toggle") {
      row = packets.find((p) => p.id === action.id);
      const note = row?.replies
        .find((r) => r.id === action.reply)
        ?.notes.find((n) => n.index === action.index);
      if (!row || !note || row.version !== action.version) throw Error(stale);
      note.resolved = !note.resolved;
    } else if (action.op === "inspect" || action.op === "accept") {
      const file = parseFeedback(action.file);
      row = packets.find((p) => p.id === file.id);
      if (
        !row ||
        row.discussion ||
        row.digest !== file.digest ||
        file.notes.some((n) => n.index >= row!.anchors.length)
      )
        throw Error("Feedback does not match an exported selection on this revision.");
      if (row.replies.length >= 8) throw Error("This selection already has eight replies.");
      const id = key(file);
      if (row.replies.some((r) => r.id === id)) throw Error("Already imported this reply.");
      if (action.op === "inspect") {
        board.preview = file;
        return board;
      }
      if (row.version !== action.version) throw Error(stale);
      row.replies.push({
        id,
        author: file.author,
        notes: file.notes.map((n) => ({ ...n, resolved: false })),
      });
    } else throw Error("Unknown review action.");
    row.version = randomUUID();
    this.db
      .prepare("UPDATE peer_reviews SET body=? WHERE id=? AND checkout=?")
      .run(JSON.stringify(row), row.id, checkout);
    return board;
  }
}
