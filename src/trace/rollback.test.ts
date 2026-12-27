import { afterEach, expect, test, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { rollbackTask, restoreFiles, restoreDigest, recoverRestore } from "./rollback";
import { SessionRegistry } from "./registry";
import { TaskWriter } from "./scheduler";
import type { Task } from "./tasks";
import type { TraceSession } from "./session";
import { randomUUID } from "node:crypto";
import { WorktreeManager } from "./worktree";
import type { EditProposal } from "../agent/types";

const fresh = "new file ü.txt";
const deleted = "removed.txt";
const changed = "example.txt";
const edit = (file: string, oldContents: string | null, newContents: string | null): EditProposal => ({
  kind: oldContents === null ? "create" : newContents === null ? "remove" : "str-replace",
  path: file,
  id: "example",
  diff: "",
  oldContents: oldContents ?? "",
  newContents: newContents ?? "",
});
const edits = [
  edit(changed, "first\n", "second\n"),
  edit(fresh, null, "new\n"),
  edit(changed, "second\n", "third\n"),
  edit(deleted, "old\n", null),
];

test("previews the net change, including empty files and repeated edits", () => {
  expect(
    restoreFiles(
      [...edits, edit("empty", null, ""), edit("temp", null, ""), edit("temp", "", null)],
      [changed, deleted, fresh, "empty"],
    ),
  ).toEqual([
    { file: changed, action: "restore" },
    { file: deleted, action: "recreate" },
    { file: fresh, action: "remove" },
    { file: "empty", action: "remove" },
  ]);
});
test.each([".git/config", "n/../outside", ".env", "a\nb", "a\\b", "/absolute", ".open-context/config.json"])(
  "rejects unsafe paths like %s",
  (file) => {
    expect(() => restoreFiles([edit(file, null, "a")], [file])).toThrow();
  },
);
test("rejects gaps, unknown files, duplicate paths and binary edits", () => {
  expect(() => restoreFiles([edit(changed, "a", "b"), edit(changed, "c", "d")], [changed])).toThrow(
    /continuous/,
  );
  expect(() => restoreFiles(edits, [changed, deleted, "manual.txt"])).toThrow();
  expect(() => restoreFiles(edits, [changed, deleted, deleted])).toThrow();
  expect(() => restoreFiles([edit("a", null, "ab\0")], ["a"])).toThrow();
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { force: true, recursive: true, maxRetries: 3 });
});
async function fixture() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "trace rollback "));
  dirs.push(cwd);
  const file = (name: string) => path.join(cwd, name);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  fs.writeFileSync(file(changed), "first\n");
  fs.writeFileSync(file(deleted), "old\n");
  git("add", "-A");
  git(
    "-c",
    "user.name=Trace",
    "-c",
    "user.email=trace@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "seed",
  );
  const wt = new WorktreeManager({ repoRoot: cwd });
  const current = async () => (await wt.snapshot(cwd, true)).revision;
  const original = await current();
  fs.writeFileSync(file(fresh), "new\n");
  fs.writeFileSync(file(changed), "third\n");
  fs.unlinkSync(file(deleted));
  const verified = await current();
  const beforeWrite = vi.fn();
  return { input: { cwd, original, verified, current, beforeWrite, edits: [...edits] }, git, file };
}

test("restores a real tree and refuses a replay of the old approval", async () => {
  const { input, git, file } = await fixture();
  const head = git("rev-parse", "HEAD");
  expect((await rollbackTask(input)).sort()).toEqual([fresh, deleted, changed].sort());
  expect(input.beforeWrite).toHaveBeenCalledOnce();
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toBe("");
  expect(fs.readFileSync(file(changed), "utf8")).toBe("first\n");
  expect(fs.readFileSync(file(deleted), "utf8")).toBe("old\n");
  expect(fs.existsSync(file(fresh))).toBe(false);
  await expect(rollbackTask(input)).rejects.toThrow(/changed/);
}, 30000);

test.each(["staged", "unrelated", "wrong history", "new target", "alias", "moved during review"])(
  "leaves all paths alone for %s",
  async (kind) => {
    const { input, git, file } = await fixture();
    if (kind === "staged") git("add", "--", changed);
    if (kind === "unrelated") fs.writeFileSync(file("mine.txt"), "keep");
    if (kind === "wrong history") input.edits[0] = edit(changed, "different", "second\n");
    if (kind === "new target")
      input.original = input.original.split(":").slice(0, 2).join(":") + ":" + "a".repeat(40);
    if (kind === "alias") {
      const other = fs.mkdtempSync(path.join(os.tmpdir(), "trace-link-"));
      dirs.push(other);
      fs.linkSync(file(changed), path.join(other, "alias.txt"));
    }
    if (kind === "moved during review")
      input.current = vi.fn().mockResolvedValueOnce(input.verified).mockResolvedValueOnce(input.original);
    const before = git("status", "--porcelain");
    await expect(rollbackTask(input)).rejects.toThrow();
    expect(input.beforeWrite).not.toHaveBeenCalled();
    expect(git("status", "--porcelain")).toEqual(before);
    expect(fs.readFileSync(file(changed), "utf8")).toBe("third\n");
    expect(fs.readFileSync(file(fresh), "utf8")).toBe("new\n");
    expect(fs.existsSync(file(deleted))).toBe(false);
  },
  30000,
);

test("can reconstruct the net edits from Git without storing source, and rejects stale or staged evidence", async () => {
  const { input, git } = await fixture();
  const digest = restoreDigest(input.original, edits);
  const check = (proof: string) => recoverRestore(input.cwd, input.verified, input.current, proof);
  const recovered = await check(digest);
  expect(recovered.files).toEqual(expect.arrayContaining(restoreFiles(edits, [changed, fresh, deleted])));
  expect(recovered.original).toBe(input.original);
  await expect(check(restoreDigest(input.original, [edit(changed, "unrelated", "third\n")]))).rejects.toThrow(
    /recorded edits/,
  );
  git("add", changed);
  await expect(check(digest)).rejects.toThrow(/Unstage/);
  expect(input.beforeWrite).not.toHaveBeenCalled();
}, 30000);

test("only an exact task and fresh approval can consume a restore receipt across servers", async () => {
  const { input, git } = await fixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-receipt-"));
  dirs.push(dir);
  const task: Task = {
    id: randomUUID(),
    session: "session",
    workspace: input.cwd,
    branch: "trace/receipt",
    goal: "Review",
    title: "Title",
    stage: "ready",
    detail: "Ready",
    retries: 0,
    limit: 1,
    budget: 2000,
    tokens: 1,
    revision: input.verified,
    log: [],
  };
  const file = path.join(dir, task.id + ".json");
  const writer = new TaskWriter(dir);
  try {
    writer.saveRestore(task, "main", restoreDigest(input.original, edits));
    expect(writer.lookupRestore(task, "renamed")).toBeUndefined();
    expect(writer.lookupRestore({ ...task, goal: "Injected" }, "main")).toBeUndefined();
  } finally {
    writer.close();
  }
  const record = JSON.stringify(task);
  const session = {
    isRunning: () => false,
    checkpoints: () => [],
    taskRestored: vi.fn(),
  } as unknown as TraceSession;
  const handle = { session, close: async () => {} };
  const start = () => {
    const registry = new SessionRegistry({
      verification: { commands: [] },
      taskDir: dir,
      build: async () => handle,
      worktrees: {
        assertLinked: async () => {},
        list: async () => [
          { main: true, branch: "main", path: "/primary" },
          { main: false, branch: task.branch, path: task.workspace },
        ],
        snapshot: async () => ({ revision: await input.current() }),
      } as unknown as WorktreeManager,
    });
    registry.adopt(
      "primary",
      { ...handle, session: { isRunning: () => false } as TraceSession },
      { workspace: "/primary", branch: "main", title: "main" },
    );
    return registry;
  };
  const attach = async (server: SessionRegistry) => (await server.task("recover", task.id, {})).tasks[0];
  let server = start();
  try {
    fs.writeFileSync(file, JSON.stringify({ ...task, goal: "Injected" }));
    expect((await attach(server)).restore).toBeUndefined();
    await server.closeAll();
    fs.writeFileSync(file, record);
    server = start();
    expect(server.taskInfo().tasks[0].restore).toBeUndefined();
    const first = await attach(server);
    expect(first.stage).toEqual("paused");
    expect(first.rollbackTicket).toBeTruthy();
    await server.closeAll();
    server = start();
    const second = await attach(server);
    expect(second.rollbackTicket).not.toBe(first.rollbackTicket);
    const apply = (rollbackTicket?: string) =>
      server.task("rollback", task.id, { rollbackRevision: task.revision, rollbackTicket });
    await expect(apply()).rejects.toThrow();
    await expect(apply(first.rollbackTicket)).rejects.toThrow();
    expect(fs.existsSync(path.join(input.cwd, fresh))).toBe(true);
    expect((await apply(second.rollbackTicket)).tasks[0].stage).toBe("cancelled");
    expect(git("status", "--porcelain")).toBe("");
    expect(session.taskRestored).toHaveBeenCalledOnce();
    await expect(apply(second.rollbackTicket)).rejects.toThrow();
    await server.closeAll();
    const after = new TaskWriter(dir);
    try {
      expect(after.lookupRestore(task, "main")).toBeUndefined();
    } finally {
      after.close();
    }
  } finally {
    await server.closeAll();
  }
}, 60000);
