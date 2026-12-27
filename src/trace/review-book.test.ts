import { it, expect, beforeEach, afterEach } from "vitest";
import Sqlite from "better-sqlite3";
import { excerpts, ReviewBook } from "./review-book";
import { parseFeedback, parseReview, type Feedback } from "./review-file";
import { sha256 } from "../core/utils";
function patch(path: string) {
  return (
    "diff --git a/" +
    path +
    " b/" +
    path +
    "\n--- a/" +
    path +
    "\n+++ b/" +
    path +
    "\n@@ -1,3 +1,5 @@ secret label\n first\n-old\n+new\n+secret = 'REDACT'\n+contact = 'fixture@example.invalid'\n last\n"
  );
}
const diff = patch("src/main.ts") + patch(".env") + patch("blocked.ts");
const selection = excerpts(diff, ["src/main.ts", ".env", "blocked.ts"], (p) => p !== "blocked.ts");
let db: Sqlite.Database, book: ReviewBook;
beforeEach(() => {
  db = new Sqlite(":memory:");
  book = new ReviewBook(db);
});
afterEach(() => db.close());
function setup() {
  const source = book.manage("dir", "rev", selection).source;
  const result = book.manage("dir", "rev", selection, { op: "export", selection: [2, 1], source });
  const file = result.file!;
  const reply: Feedback = {
    format: "trace.feedback.v1",
    id: file.id,
    digest: sha256(JSON.stringify(file)),
    author: "Reviewer",
    notes: [{ index: 1, body: "Use a named return value." }],
  };
  return { file, reply, version: result.packets[0].version };
}
it("filters paths, secrets and hunk headings while preserving actual line numbers", () => {
  expect(selection.lines.map((l) => [l.number, l.text])).toEqual([
    [1, "first"],
    [2, "old"],
    [2, "new"],
    [5, "last"],
  ]);
  expect(selection).toMatchObject({ excluded: 2, hidden: 2 });
  const { file } = setup();
  expect(file.lines.map((l) => l.text)).toEqual(["old", "new"]);
  expect(Object.keys(file)).toEqual(["format", "id", "lines"]);
  expect(JSON.stringify(db.prepare("select * from peer_reviews").all())).not.toMatch(/old|new|main.ts/);
});
it("rejects symlinks, renamed paths, malformed headers, controls and invisible direction changes", () => {
  const p = patch("safe");
  for (const diff of [
    p.replace("--- a/safe", "--- a/hidden"),
    p.replace("+++ b/safe", "+++ b/not-safe"),
    p.replace("---", "new file mode 120000\n---"),
    patch(".ssh/key"),
    patch("../file"),
    patch("bad\u202efile"),
  ])
    expect(excerpts(diff, ["safe", ".ssh/key", "../file", "bad\u202efile"], () => true).lines).toEqual([]);
  expect(excerpts(p.replace("+new", "+x\u001b[0m"), ["safe"], () => true).hidden).toBe(3);
});
it("drops a whole section containing a private key boundary and excludes opaque strings", () => {
  const d = patch("safe");
  expect(excerpts(d.replace("+new", "+-----BEGIN PRIVATE KEY-----"), ["safe"], () => true).lines).toEqual([]);
  expect(excerpts(d.replace("+new", "+" + "x".repeat(64)), ["safe"], () => true).hidden).toBe(3);
});
it("handles new files, deletions, spaces and multiple hunks", () => {
  const diff =
    "diff --git a/a b b/a b\n--- /dev/null\n+++ b/a b\t\n@@ -0,0 +1,1 @@\n+new\ndiff --git a/x b/x\n--- a/x\n+++ /dev/null\n@@ -7 +0,0 @@\n-removed\n@@ -17 +0,0 @@\n-more\n";
  expect(excerpts(diff, ["a b", "x"], () => true).lines.map((l) => l.number)).toEqual([1, 7, 17]);
});
it("rejects unreviewed selections and unsupported fields", () => {
  const { file, reply } = setup();
  const { source } = book.manage("dir", "rev", selection);
  for (const anchors of [[2, 2], [], [-1], [20], [1.1]])
    expect(() =>
      book.manage("dir", "rev", selection, { op: "export", selection: anchors, source }),
    ).toThrow();
  expect(() => book.manage("dir", "rev2", selection, { op: "export", selection: [1], source })).toThrow();
  expect(() => parseReview({ ...file, agent: "run" })).toThrow();
  expect(() => parseReview({ ...file, lines: [{ ...file.lines[0], file: "C:/data" }] })).toThrow();
  expect(() =>
    parseReview({ ...file, lines: Array(200).fill({ ...file.lines[0], text: "x".repeat(1500) }) }),
  ).toThrow();
  expect(() => parseFeedback({ ...reply, notes: [...reply.notes, ...reply.notes] })).toThrow();
  expect(() => parseFeedback({ ...reply, author: "n\nm" })).toThrow();
  expect(() => parseFeedback({ ...reply, command: "send" })).toThrow();
});
it("requires the original checkout, revision, selected text and digest for all replies", () => {
  const { reply } = setup();
  const inspect = { op: "inspect" as const, file: reply };
  expect(() => book.manage("other", "rev", selection, inspect)).toThrow();
  expect(() => book.manage("dir", "changed", selection, inspect)).toThrow();
  expect(() =>
    book.manage("dir", "rev", { ...selection, lines: selection.lines.slice(1) }, inspect),
  ).toThrow();
  for (const file of [
    { ...reply, digest: "0".repeat(64) },
    { ...reply, notes: [{ index: 2, body: "Outside selection" }] },
  ])
    expect(() => book.manage("dir", "rev", selection, { op: "inspect", file })).toThrow();
});
it("previews without mutation, imports once and resolves only the expected reply version", () => {
  const { reply, version } = setup();
  const inspect = book.manage("dir", "rev", selection, { op: "inspect", file: reply });
  expect(inspect.preview).toEqual(reply);
  expect(inspect.packets[0].replies).toHaveLength(0);
  const accept = { op: "accept" as const, file: reply, version };
  const row = book.manage("dir", "rev", selection, accept).packets[0];
  expect(() => book.manage("dir", "rev", selection, accept)).toThrow(/Already/);
  expect(() =>
    book.manage("dir", "rev", selection, { ...accept, file: { ...reply, author: "Another" } }),
  ).toThrow(/changed/);
  const change = {
    op: "toggle" as const,
    version: row.version,
    id: row.id,
    reply: row.replies[0].id,
    index: 1,
  };
  const resolved = new ReviewBook(db).manage("dir", "rev", selection, change).packets[0];
  expect(resolved.replies[0].notes[0].resolved).toBe(true);
  expect(() => book.manage("dir", "rev", selection, change)).toThrow();
  const reopened = book.manage("dir", "rev", selection, { ...change, version: resolved.version }).packets[0];
  expect(reopened.replies[0].notes[0].resolved).toBe(false);
  const other = book.manage("dir", "changed", selection);
  expect(other.archived).toEqual([{ id: row.id, version: reopened.version, replies: reopened.replies }]);
  book.manage("dir", "changed", selection, { op: "forget", ...other.archived[0] });
  expect(() => book.manage("dir", "rev", selection, { op: "inspect", file: reply })).toThrow();
});
