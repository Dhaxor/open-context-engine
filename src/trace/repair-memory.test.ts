import { afterEach, expect, it } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { TaskWriter } from "./scheduler";
import { WorktreeManager } from "./worktree";
import { failureSignal, provenLesson, readRepairs, RepairBook, type Lesson } from "./repair-memory";
import type { Verification } from "./verification";
import type { EditProposal } from "../agent/types";

const folders: string[] = [];
const writers = new Set<TaskWriter>();
function scratch() {
  const path = fs.mkdtempSync(join(tmpdir(), "trace memory "));
  folders.push(path);
  return path;
}
function open(dir: string) {
  const writer = new TaskWriter(dir);
  writers.add(writer);
  return writer;
}
afterEach(() => {
  for (const writer of writers) writer.close();
  writers.clear();
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const oid = (c: string) => c.repeat(40);
const problem = (dir = "/work"): Verification => ({
  revision: [oid("a"), oid("b"), oid("a")].join(":"),
  checks: [
    { name: "Git diff --check", duration: 12, passed: true, output: "" },
    {
      name: "node --check src/lib.js",
      duration: 9,
      passed: false,
      output: "SyntaxError " + dir + "/src/lib.js:2\nprivateContent",
    },
  ],
  stale: false,
  passed: false,
});
const signal = failureSignal(problem(), "/work")!;
const entry = (): Lesson => ({
  task: randomUUID(),
  from: signal.from,
  to: oid("c"),
  category: signal.category,
  signature: signal.signature,
  changes: [{ file: "src/lib.js", operation: "Filled a missing expression", start: 2, end: 2 }],
  time: Date.now(),
  checks: 2,
});
const allow = () => true;
it("normalizes checkout roots but distinguishes the suite, failure output and failed tree", () => {
  expect(failureSignal(problem("C:\\other tree"), "C:\\other tree")).toEqual(signal);
  expect(failureSignal(problem("/worker"), "/worker")).toEqual(signal);
  expect(failureSignal({ ...problem(), stale: true }, "/work")).toBeUndefined();
  expect(failureSignal({ ...problem(), passed: true }, "/work")).toBeUndefined();
  for (const kind of ["diagnostic", "command", "tree", "suite"]) {
    const other = problem();
    if (kind === "diagnostic") other.checks[1].output += " 2";
    if (kind === "command") other.checks[1].name += " --other";
    if (kind === "tree") other.revision = other.revision.replace(oid("b"), oid("c"));
    if (kind === "suite") other.checks.shift();
    expect(failureSignal(other, "/work")!.signature).not.toEqual(signal.signature);
  }
});
it("normalizes Windows require stacks without hiding changes to the missing module or caller", () => {
  function missing(root: string, name = "stats", file = "app.js") {
    const check = problem(root);
    const path = root + "\\" + file;
    check.checks[1].output = [
      "Cannot find module './" + name + "'",
      "Require stack:",
      "- " + path,
      "requireStack: [ '" + path.replaceAll("\\", "\\\\") + "' ]",
    ].join("\r\n");
    return failureSignal(check, root)!.signature;
  }
  const first = missing("C:\\project");
  const other = "D:\\workers\\replay task";
  expect(missing(other)).toBe(first);
  expect(missing(other, "config")).not.toBe(first);
  expect(missing(other, "stats", "caller.js")).not.toBe(first);
});
it("requires opt-in, persists decisions, rejects stale approvals and isolates projects", () => {
  const dir = scratch(),
    other = scratch();
  const writer = open(dir),
    book = writer.repairs;
  book.record(entry());
  expect(book.hint(signal, allow)).toBeUndefined();
  const [card] = readRepairs(dir);
  expect(card).not.toHaveProperty("signature");
  expect(card).not.toHaveProperty("task");
  expect(readRepairs(other)).toEqual([]);
  book.decide(card.id, card.version, "approve");
  expect(() => book.decide(card.id, card.version, "forget")).toThrow(/changed/);
  expect(book.hint(signal, () => false)).toBeUndefined();
  expect(book.hint({ ...signal, signature: "other" }, allow)).toBeUndefined();
  writer.close();
  writers.delete(writer);
  const saved = open(dir).repairs;
  expect(saved.hint(signal, allow)?.text).toContain("src/lib.js:2 — Filled a missing expression");
  expect(open(other).repairs.hint(signal, allow)).toBeUndefined();
  const approved = saved.list()[0];
  saved.decide(approved.id, approved.version, "pause");
  expect(saved.hint(signal, allow)).toBeUndefined();
  saved.decide(approved.id, saved.list()[0].version, "forget");
  expect(saved.list()).toEqual([]);
});
it("does not approve or supply evidence based on a capped diagnostic", async () => {
  const failure = problem();
  failure.checks[1].output = "x".repeat(7999);
  expect(failureSignal(failure, "/work")?.truncated).toBe(false);
  failure.checks[1].output += "x";
  const capped = failureSignal(failure, "/work")!;
  expect(capped.truncated).toBe(true);
  const book = open(scratch()).repairs;
  book.record({ ...entry(), signature: capped.signature });
  const [card] = book.list();
  book.decide(card.id, card.version, "approve");
  expect(book.hint(capped, allow)).toBeUndefined();
  const passed = { ...failure, passed: true, checks: failure.checks.map((c) => ({ ...c, passed: true })) };
  await expect(
    provenLesson(randomUUID(), "/work", capped, passed, [], async () => {
      throw Error("Unexpected read");
    }),
  ).resolves.toBeUndefined();
});

async function rangeCase(files: Record<string, [string, string]>, mutateAfterProof = false) {
  const cwd = scratch();
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "diff.interHunkContext", "99");
  for (const [file, [before]] of Object.entries(files)) fs.writeFileSync(join(cwd, file), before);
  git("add", "-A");
  git(
    "-c",
    "user.name=Trace",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "seed",
  );
  const manager = new WorktreeManager({ repoRoot: cwd });
  const revision = async () => (await manager.snapshot(cwd, true)).revision;
  const failure = { ...problem(cwd), revision: await revision() };
  const edits = Object.entries(files).map(([path, [oldContents, newContents]]): EditProposal => {
    fs.writeFileSync(join(cwd, path), newContents);
    return { id: randomUUID(), kind: "str-replace", path, oldContents, newContents, diff: "" };
  });
  const passed = {
    ...failure,
    passed: true,
    revision: await revision(),
    checks: failure.checks.map((c) => ({ ...c, passed: true })),
  };
  let reads = 0;
  return provenLesson(randomUUID(), cwd, failureSignal(failure, cwd)!, passed, edits, async () => {
    if (mutateAfterProof && ++reads === 2) fs.writeFileSync(join(cwd, "manual.txt"), "changed");
    return revision();
  });
}

it("keeps original coordinates after insertions and deletions, even with CRLF and no final newline", async () => {
  const prior = ["first", "second", "remove", "same", "const n = ;", "end"].join("\r\n");
  const next = ["left", "right", "first", "second", "same", "const n = 3;", "end"].join("\r\n");
  const data = await rangeCase({ "example.js": [prior, next] });
  expect(data?.changes).toEqual([
    { file: "example.js", start: 1, end: 1, operation: "Inserted lines" },
    { file: "example.js", start: 3, end: 3, operation: "Removed lines" },
    { file: "example.js", start: 5, end: 5, operation: "Filled a missing expression" },
  ]);
  const book = open(scratch()).repairs;
  book.record(data!);
  const [card] = book.list();
  expect(card.changes).toEqual(data?.changes);
  expect(JSON.stringify(card)).not.toContain("const n");
});
it("preserves each affected file when separated ranges exceed the prompt bound", async () => {
  const split = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => prefix + i + "\nkeep-" + i + "\n").join("");
  for (const count of [8, 9, 17]) {
    const both = await rangeCase({
      "first.js": [split("old", count), split("new", count)],
      "second.js": [split("before", 8), split("after", 8)],
    });
    const parts = both!.changes;
    expect(new Set(parts.map((c) => c.file))).toEqual(new Set(["first.js", "second.js"]));
    expect(parts.length).toBeLessThanOrEqual(16);
    if (count === 8) expect(parts).toHaveLength(16);
    else
      expect(parts[0]).toEqual({
        file: "first.js",
        start: 1,
        end: count * 2 - 1,
        operation: "Combined edits",
      });
    const book = open(scratch()).repairs;
    book.record(both!);
    const [card] = book.list();
    book.decide(card.id, card.version, "approve");
    const match = { ...signal, from: both!.from, signature: both!.signature };
    expect(book.hint(match, allow)).toBeDefined();
    expect(book.hint(match, (file) => file === "first.js")).toBeUndefined();
  }
}, 30000);

it("refuses to record a repair if the checkout changes while extracting its ranges", async () => {
  await expect(rangeCase({ "x.js": ["a\nb\nc\n", "e\nb\nf\n"] }, true)).rejects.toThrow(
    /changed during repair/,
  );
});

it("never inherits approval and removes rolled-back hints", () => {
  const book = open(scratch()).repairs;
  const old = entry();
  book.record(old);
  const first = book.list()[0];
  book.decide(first.id, first.version, "approve");
  book.record(entry());
  expect(book.list()[0].approved).toBe(false);
  book.revoke(old.task);
  expect(book.hint(signal, allow)).toBeUndefined();
});

it("deletes older repairs from storage and lists the newest 100 in insertion order", () => {
  // Exercise the real insert and prune transaction without 103 durable disk flushes.
  const Sqlite = require("better-sqlite3") as typeof import("better-sqlite3");
  const db = new Sqlite(":memory:");
  try {
    const book = new RepairBook(db);
    for (let i = 0; i < 103; i++) book.record({ ...entry(), time: i });
    // list() has its own LIMIT. Check storage independently so missed deletes fail.
    expect(db.prepare("SELECT count(*) AS remaining FROM repair_lessons").get()).toEqual({ remaining: 100 });
    expect(book.list().map((card) => card.time)).toEqual(Array.from({ length: 100 }, (_, i) => 102 - i));
  } finally {
    db.close();
  }
});
it.each([".env", ".ssh/config", "../file", "nested/.git/config", "file;cmd", "x\nmessage", "C:\\secrets"])(
  "does not persist an unsafe path %s",
  (file) => {
    const book = open(scratch()).repairs;
    const e = entry();
    e.changes[0].file = file;
    expect(() => book.record(e)).toThrow();
    expect(book.list()).toEqual([]);
  },
);

it("attributes only the repair delta between real Git snapshots, without recording code or diagnostics", async () => {
  const cwd = scratch();
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  const file = join(cwd, "index.js");
  fs.writeFileSync(file, "module.exports = 1;\n");
  git("add", "-A");
  git(
    "-c",
    "user.name=Trace",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "seed",
  );
  const wt = new WorktreeManager({ repoRoot: cwd });
  const current = async () => (await wt.snapshot(cwd, true)).revision;
  const oldContents = "// privateCode\nmodule.exports = ;\n",
    newContents = "// privateCode\nmodule.exports = 123;\n";
  fs.writeFileSync(file, oldContents);
  fs.writeFileSync(join(cwd, "unrelated.txt"), "preserve");
  const failure = { ...problem(cwd), revision: await current() };
  const failed = failureSignal(failure, cwd)!;
  const edit: EditProposal = {
    kind: "str-replace",
    path: "index.js",
    id: "edit",
    diff: "",
    oldContents,
    newContents,
  };
  fs.writeFileSync(file, newContents);
  const passed = {
    ...failure,
    passed: true,
    revision: await current(),
    checks: failure.checks.map((c) => ({ ...c, passed: true, output: "" })),
  };
  const lesson = await provenLesson(randomUUID(), cwd, failed, passed, [edit], current);
  expect(lesson?.changes).toEqual([
    { file: "index.js", start: 2, end: 2, operation: "Filled a missing expression" },
  ]);
  const journal = scratch();
  open(journal).repairs.record(lesson!);
  const db = fs.readFileSync(join(journal, "schedules.sqlite")).toString("latin1");
  expect(db).not.toMatch(/privateContent|privateCode|node --check|module.exports/);
  expect(
    await provenLesson(randomUUID(), cwd, failed, { ...passed, stale: true }, [edit], current),
  ).toBeUndefined();
  expect(
    await provenLesson(
      randomUUID(),
      cwd,
      failed,
      { ...passed, checks: passed.checks.slice(1) },
      [edit],
      current,
    ),
  ).toBeUndefined();
  await expect(
    provenLesson(randomUUID(), cwd, failed, passed, [{ ...edit, oldContents: "wrong" }], current),
  ).rejects.toThrow(/history/);
  fs.writeFileSync(join(cwd, "unrelated.txt"), "manual edit");
  await expect(provenLesson(randomUUID(), cwd, failed, passed, [edit], current)).rejects.toThrow(/changed/);
  await expect(
    provenLesson(randomUUID(), cwd, failed, { ...passed, revision: await current() }, [edit], current),
  ).rejects.toThrow(/history/);
}, 60000);

it("fails closed on a modified decision and can purge it on rollback", () => {
  const dir = scratch(),
    writer = open(dir),
    sample = entry();
  writer.repairs.record(sample);
  const Sqlite = require("better-sqlite3") as typeof import("better-sqlite3");
  const db = new Sqlite(join(dir, "schedules.sqlite"));
  try {
    db.exec("UPDATE repair_lessons SET approved=1");
  } finally {
    db.close();
  }
  expect(() => writer.repairs.hint(signal, allow)).toThrow(/changed/);
  expect(() => readRepairs(dir)).toThrow(/changed/);
  writer.repairs.revoke(sample.task);
  expect(writer.repairs.list()).toEqual([]);
});
