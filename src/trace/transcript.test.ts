import { it, expect } from "vitest";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Sqlite from "better-sqlite3";
import { previewTranscript, quoteTranscript, type TranscriptResult, MAX_TRANSCRIPT } from "./transcript";
import { TranscriptBook, readImports } from "./transcript-book";
import { SessionRegistry } from "./registry";
import { TaskWriter } from "./scheduler";
import { parseComposer } from "./composer";

const lines = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\r\n");
const claude = (content: unknown) => ({ type: "user", message: { role: "user", content } });
const codex = { type: "event_msg", payload: { type: "agent_message", message: "All done" } };
const first = { position: 7, role: "assistant" as const, text: "Fixed the worker pool." };
const entry = { source: "OpenCode", title: "Concurrency", messages: [first] };
const action = { op: "save", excerpt: entry };
const list = { op: "list", query: "" };
it("projects OpenCode text, with no synthetic blocks, tools, role escalation or directory metadata", () => {
  const v = previewTranscript(
    JSON.stringify(
      {
        info: { directory: "hidden" },
        messages: [
          { info: { role: "system" }, parts: [{ type: "text", text: "internal" }] },
          {
            info: { role: "user" },
            parts: [
              { type: "text", text: "Run?" },
              { type: "text", text: "hidden", synthetic: true },
            ],
          },
          {
            info: { role: "assistant" },
            parts: [
              { type: "text", text: "Tests" },
              { type: "text", text: "ignored", ignored: true },
              { type: "tool", text: "tool" },
              { type: "text", text: "passed" },
            ],
          },
        ],
      },
      null,
      2,
    ),
  );
  expect(v).toEqual({
    source: "OpenCode",
    excluded: 1,
    hidden: 0,
    messages: [
      { role: "user", position: 2, text: "Run?" },
      { role: "assistant", position: 3, text: "Tests\npassed" },
    ],
  });
});
it("reads display events from Codex exactly once and omits raw response items", () => {
  const v = previewTranscript(
    lines(
      { type: "session_meta", payload: { cwd: "private" } },
      { type: "event_msg", payload: { type: "user_message", message: "Hello" } },
      { type: "response_item", payload: { content: "secret" } },
      codex,
      { type: "event_msg", payload: { type: "task_complete", last_agent_message: "All done" } },
    ),
  );
  expect(v).toEqual({
    source: "Codex",
    excluded: 3,
    hidden: 0,
    messages: [
      { role: "user", position: 2, text: "Hello" },
      { role: "assistant", position: 4, text: "All done" },
    ],
  });
});
it("drops Claude metadata, secondary threads, tool outputs and thinking", () => {
  const v = previewTranscript(
    lines(
      { ...claude("extra"), isMeta: true },
      { ...claude("side"), isSidechain: true },
      { ...claude("summary"), isCompactSummary: true },
      claude("Hello 🦎"),
      claude([{ type: "tool_result", text: "output" }]),
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", text: "hidden" },
            { type: "text", text: "Hi" },
          ],
        },
      },
    ),
  );
  expect(v.source).toBe("Claude Code");
  expect(v.messages.map((m) => m.text)).toEqual(["Hello 🦎", "Hi"]);
});
it("excludes entire sensitive, oversized or misleading messages", () => {
  const bad = [
    "TOKEN=abc",
    "hello\nsomeone@example.invalid",
    "x\u202e",
    "x\0y",
    "x\ud800",
    "-----END PRIVATE KEY-----",
    "t ".repeat(2100),
    "x\n".repeat(8300),
  ];
  const v = previewTranscript(lines(...bad.map(claude), claude("ok")));
  expect(v.hidden).toBe(bad.length);
  expect(v.messages.map((m) => m.text)).toEqual(["ok"]);
});
it("rejects malformed and mixed formats, unsupported records and file or row overflow", () => {
  for (const data of [
    "",
    "{}",
    "[]",
    lines(claude("first"), codex),
    lines(codex) + "\n{",
    lines({ type: "function_call", arguments: "input" }),
    lines({ info: {}, messages: [{}] }),
    " ".repeat(MAX_TRANSCRIPT + 1),
    lines(...Array(2001).fill(codex)),
    lines(codex) + "\n".repeat(50000) + "{}",
  ]) {
    expect(() => previewTranscript(data)).toThrow();
  }
});
it("never produces shell or slash actions or file mentions from imported messages", () => {
  for (const text of ["!ls -a", "/reset", "\n@src/file.ts\nhelp @.env", "@file.js\n\n  /new"]) {
    const quote = quoteTranscript("Claude Code", [{ ...first, text }]);
    expect(parseComposer(quote)).toEqual({ kind: "prompt", text: quote, mentions: [] });
    expect(
      quote
        .split("\n")
        .slice(1)
        .every((x) => x.startsWith(">")),
    ).toBe(true);
  }
  expect(() => quoteTranscript("Codex", [])).toThrow();
  expect(() => quoteTranscript("Codex", [{ ...first, text: "long ".repeat(2500) }])).toThrow();
});
it("enforces a strict independent schema on writes to the project journal", () => {
  const db = new Sqlite(":memory:");
  try {
    const book = new TranscriptBook(db);
    for (const invalid of [
      { ...entry, system: "secret" },
      { ...entry, source: "custom" },
      { ...entry, title: "token=abc" },
      { ...entry, messages: [] },
      ...[
        { role: "system" },
        { tool: "run" },
        { text: "token=value" },
        { text: "\u202ehidden" },
        { position: 0 },
      ].map((fields) => ({ ...entry, messages: [{ ...first, ...fields }] })),
      { ...entry, messages: [first, first] },
      { ...entry, messages: [first, { ...first, position: 2 }] },
      { ...entry, messages: Array.from({ length: 201 }, (_, i) => ({ ...first, position: i + 1 })) },
      {
        ...entry,
        messages: Array.from({ length: 100 }, (_, i) => ({
          ...first,
          position: i + 1,
          text: "a ".repeat(1500),
        })),
      },
    ]) {
      expect(() => book.manage({ op: "save", excerpt: invalid })).toThrow();
    }
    for (const input of [{ op: "open", id: "../../bad" }, { ...action, extra: true }, { op: "run" }, null])
      expect(() => book.manage(input)).toThrow();
    expect(book.manage(list)).toEqual([]);
  } finally {
    db.close();
  }
});
it("persists selections once, searches message content without returning text and removes only the selected copy", () => {
  const db = new Sqlite(":memory:");
  try {
    const book = new TranscriptBook(db);
    const a = book.manage(action) as TranscriptResult;
    expect(book.manage({ ...action, excerpt: { ...entry, title: "New name" } })).toEqual(a);
    const b = book.manage({ ...action, excerpt: { ...entry, source: "Codex" } }) as TranscriptResult;
    expect(new TranscriptBook(db).manage({ op: "open", id: a.summary.id })).toEqual(a);
    expect(book.manage({ ...list, query: "WoRkEr" })).toEqual([b.summary, a.summary]);
    expect(book.manage({ ...list, query: "CODEX" })).toEqual([b.summary]);
    book.manage({ op: "remove", id: a.summary.id });
    expect(() => book.manage({ op: "open", id: a.summary.id })).toThrow(/removed/);
    expect(book.manage(list)).toEqual([b.summary]);
  } finally {
    db.close();
  }
});
it("limits growth, rejects corrupted records and keeps projects separate", () => {
  const db = new Sqlite(":memory:"),
    other = new Sqlite(":memory:");
  try {
    const book = new TranscriptBook(db);
    for (let i = 1; i <= 50; i++)
      book.manage({ ...action, excerpt: { ...entry, messages: [{ ...first, position: i }] } });
    expect(book.manage(list)).toHaveLength(50);
    expect(() => book.manage({ ...action, excerpt: { ...entry, source: "Codex" } })).toThrow(/limit/);
    expect(new TranscriptBook(other).manage(list)).toEqual([]);
    db.prepare("UPDATE transcript_imports SET digest='corrupt' WHERE rowid=1").run();
    expect(() => book.manage(list)).toThrow(/unreadable/);
  } finally {
    db.close();
    other.close();
  }
});
it("reads a project alongside an active task writer without acquiring a lease or creating files on a fresh lookup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trace-archive-"));
  const reg = new SessionRegistry({
    taskDir: dir,
    build: async () => {
      throw Error("Should never start a session");
    },
  });
  try {
    expect(reg.importedHistory(list)).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
    const writer = new TaskWriter(dir);
    try {
      const saved = writer.imports.manage(action) as TranscriptResult;
      expect(reg.importedHistory(list)).toEqual([saved.summary]);
      expect(reg.importedHistory({ op: "open", id: saved.summary.id })).toEqual(saved);
      expect(() => readImports(dir, { op: "remove", id: saved.summary.id })).toThrow();
      expect(() => reg.importedHistory(action)).toThrow(/Another Trace server/);
    } finally {
      writer.close();
    }
    expect(reg.importedHistory(action)).toMatchObject({ summary: { title: "Concurrency" } });
  } finally {
    await reg.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
