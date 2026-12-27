import { afterEach, beforeEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalGit, conflictBlocks } from "./local-git";
import { WorkspaceTools } from "./intelligence";
import { SessionRegistry } from "./registry";
import { WorktreeManager } from "./worktree";
import type { TraceSession } from "./session";

let root: string, cwd: string, local: LocalGit, tools: WorkspaceTools;
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
const baseline = Array.from({ length: 40 }, (_, i) => "line " + i + "\n").join("");
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "trace-local-"));
  cwd = root;
  git("init", "-q");
  git("symbolic-ref", "HEAD", "refs/heads/main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  git("config", "core.autocrlf", "false");
  git("config", "commit.gpgsign", "false");
  write("a file.ts", baseline);
  git("add", "-A");
  git("commit", "-qm", "Start");
  tools = new WorkspaceTools(
    {
      getWorkspaceRoot: () => cwd,
      getIndexedPaths: () => ["a file.ts"],
      getPolicy: () => ({ ignore: ["private*"] }),
      addFiles: async () => ({}),
      getStore: () => ({ resolveGraphTargets() {} }),
    } as any,
    {} as any,
    "",
  );
  local = new LocalGit(cwd, "main", tools);
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const perform = async (action: string, fields: Record<string, unknown> = {}) =>
  local.perform(action, { revision: (await local.status()).revision, file: "a file.ts", ...fields });

it("stages and unstages a single hunk without changing the working copy", async () => {
  const edited = baseline.replace("line 1\n", "first\n").replace("line 35\n", "second\n");
  write("a file.ts", edited);
  expect(await perform("patch")).toMatchObject({ hunks: [expect.any(Number), expect.any(Number)] });
  await perform("stage", { hunk: 1 });
  expect(git("diff", "--cached")).toContain("+second");
  expect(git("diff", "--cached")).not.toContain("+first");
  expect(git("diff")).toContain("+first");
  await perform("unstage", { hunk: 0 });
  expect(git("diff", "--cached")).toBe("");
  expect(readFileSync(join(cwd, "a file.ts"), "utf8")).toBe(edited);
});
it("commits just the reviewed index and undo retains newer working files", async () => {
  write("a file.ts", "staged\n");
  write("-extra.ts", "untracked\n");
  await perform("stage");
  write("a file.ts", "next edit\n");
  await expect(perform("commit", { message: "Example", confirm: "other" })).rejects.toThrow(/Confirm/);
  await perform("commit", { message: "Example", confirm: "main" });
  expect(git("show", "HEAD:a file.ts")).toBe("staged");
  expect(git("ls-files")).toBe("a file.ts");
  const state = await local.status();
  expect(state.undo).toBe(state.head);
  await perform("undo", { confirm: state.head });
  expect(git("show", ":a file.ts")).toBe("staged");
  expect(git("log", "-1", "--format=%s")).toBe("Start");
  expect(readFileSync(join(cwd, "a file.ts"), "utf8")).toBe("next edit\n");
  await expect(perform("undo", { confirm: state.head })).rejects.toThrow();
});
it("refuses stale disk, index, branch and remote tracking states", async () => {
  write("a file.ts", "one\n");
  const before = await local.status();
  write("a file.ts", "two\n");
  await expect(perform("stage", { revision: before.revision })).rejects.toThrow(/changed/);
  const newer = await local.status();
  git("add", "-A");
  await expect(
    perform("commit", { revision: newer.revision, confirm: "main", message: "Update" }),
  ).rejects.toThrow(/changed/);
  await perform("commit", { confirm: "main", message: "Update" });
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  await expect(perform("undo", { confirm: git("rev-parse", "HEAD") })).rejects.toThrow(/remote/);
  git("checkout", "-qb", "topic");
  await expect(local.status()).rejects.toThrow(/original branch/);
});
it("treats paths literally and protects secret or excluded changes even when staged elsewhere", async () => {
  write("file[1].ts", "literal");
  write("file1.ts", "another");
  write(".env", "redacted");
  write("private.ts", "excluded");
  await perform("stage", { file: "file[1].ts" });
  expect(git("diff", "--cached", "--name-only")).toBe("file[1].ts");
  for (const file of [".env", "private.ts", "../../outside", ":(glob)*"]) {
    await expect(perform("patch", { file })).rejects.toThrow();
    await expect(perform("stage", { file })).rejects.toThrow();
  }
  git("add", ".env");
  await expect(perform("commit", { message: "wrong", confirm: "main" })).rejects.toThrow(/Protected/);
});
it("resolves diff3 markers one at a time, keeps outside edits, and requires explicit staging", async () => {
  const content =
    "before\r\n<<<<<<< ours\r\nleft\r\n||||||| base\r\nold\r\n=======\r\nright\r\n>>>>>>> theirs\r\nafter";
  expect(conflictBlocks(content)).toMatchObject([
    { current: "left\r\n", incoming: "right\r\n", base: "old\r\n" },
  ]);
  expect(conflictBlocks(content.slice(0, -26))).toEqual([]);
  git("checkout", "-qb", "other");
  write("a file.ts", "left\n");
  git("commit", "-qam", "Left");
  git("checkout", "main");
  write("a file.ts", "right\n");
  git("commit", "-qam", "Right");
  expect(() => git("merge", "other")).toThrow();
  const file = join(cwd, "a file.ts");
  write("a file.ts", "preserved\n" + readFileSync(file, "utf8"));
  await expect(perform("stage")).rejects.toThrow(/markers/);
  expect(await perform("patch")).toMatchObject({ conflicts: [{ current: "right\n", incoming: "left\n" }] });
  await perform("resolve", { side: "both", block: 0 });
  expect(readFileSync(file, "utf8")).toBe("preserved\nright\nleft\n");
  expect((await local.status()).changes[0].conflict).toBe(true);
  await perform("stage");
  await perform("commit", { confirm: "main", message: "Merge" });
  expect((await local.status()).undo).toBeUndefined();
  expect(git("rev-list", "--parents", "-1", "HEAD").split(" ")).toHaveLength(3);
});
it("opens a distinct session on a local branch, preserves the original checkout and never deletes that ref", async () => {
  const old = git("rev-parse", "HEAD");
  git("branch", "topic");
  write("a file.ts", "dirty\n");
  const session = { workspaceTools: tools, isRunning: () => false } as TraceSession;
  const worktrees = new WorktreeManager({ repoRoot: cwd, baseDir: join(root, ".git", "fixture-worktrees") });
  const options = {
    worktrees,
    build: async () => ({ session: { isRunning: () => false } as TraceSession, close: async () => {} }),
  };
  const reg = new SessionRegistry({ ...options, localGit: true });
  const disabled = new SessionRegistry(options);
  for (const registry of [reg, disabled])
    registry.adopt(
      "first",
      { session, close: async () => {} },
      { workspace: cwd, title: "main", branch: "main" },
    );
  await expect(disabled.sourceControl(session, "status", { id: "first" })).rejects.toThrow(/--git/);
  await expect(reg.sourceControl(session, "status", { id: "wrong" })).rejects.toThrow();
  const { revision } = await local.status();
  const fields = { id: "first", revision, branch: "topic", head: old, confirm: "topic" };
  await expect(reg.sourceControl(session, "branch", { ...fields, head: "0".repeat(40) })).rejects.toThrow(
    /changed/,
  );
  const { id } = (await reg.sourceControl(session, "branch", fields)) as { id: string };
  expect((await worktrees.list()).some((t) => t.branch === "topic")).toBe(true);
  expect(git("branch", "--show-current")).toBe("main");
  expect(readFileSync(join(cwd, "a file.ts"), "utf8")).toBe("dirty\n");
  expect((await reg.land(id)).ok).toBe(false);
  expect((await reg.close(id)).ok).toBe(true);
  expect(git("rev-parse", "topic")).toBe(old);
  expect(await worktrees.list()).toHaveLength(1);
  await reg.closeAll();
});
