import { afterEach, beforeEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager } from "./worktree";
import { LocalGit } from "./local-git";
import { SessionRegistry } from "./registry";

let root: string, repo: string, hooks: string, manager: WorktreeManager;
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}
const main = (...args: string[]) => git(repo, ...args);
function hook(name: string, body: string) {
  writeFileSync(join(hooks, name), "#!/bin/sh\nset -e\n" + body + "\n", { mode: 0o755 });
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "trace git hooks-"));
  repo = join(root, "main");
  hooks = join(root, "hooks");
  mkdirSync(repo);
  mkdirSync(hooks);
  main("init", "-q");
  main("symbolic-ref", "HEAD", "refs/heads/main");
  main("config", "user.name", "Fixture");
  main("config", "user.email", "fixture@example.invalid");
  main("config", "commit.gpgSign", "false");
  main("config", "core.autocrlf", "false");
  main("config", "core.hooksPath", hooks.replace(/\\/g, "/"));
  writeFileSync(join(repo, "job.txt"), "base\n");
  main("add", "job.txt");
  main("commit", "-qm", "initial");
  manager = new WorktreeManager({ repoRoot: repo, baseDir: join(root, "sessions") });
});
afterEach(() => rmSync(root, { force: true, recursive: true, maxRetries: 5 }));

async function session() {
  const handle = () => ({ session: { isRunning: () => false } as any, close: async () => {} });
  const registry = new SessionRegistry({
    worktrees: manager,
    verification: { commands: [] },
    build: async () => handle(),
  });
  registry.adopt("primary", handle(), { workspace: repo, title: "main", branch: "main" });
  const { id, workspace } = await registry.create("feature");
  writeFileSync(join(workspace, "job.txt"), "checked\n");
  const { revision, target, tree } = await manager.snapshot(workspace);
  expect(await registry.verify(id, revision)).toMatchObject({ passed: true });
  return { workspace, tree, target, land: () => registry.land(id, { revision }) };
}

const stageExtra = "echo extra > extra.txt\ngit add -- extra.txt";
it.each(["pre-merge-commit", "prepare-commit-msg", "commit-msg", "post-merge"])(
  "preserves both checkouts after %s alters the target",
  async (name) => {
    const { land, workspace, target } = await session();
    hook(name, 'if test "$(git branch --show-current)" = main; then\n' + stageExtra + "\nfi");
    const result = await land();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Merged .*additional changes|Merge .*differs/);
    expect(main("rev-parse", "HEAD^1")).toBe(target);
    expect(main("rev-parse", "HEAD^2")).toBe(git(workspace, "rev-parse", "HEAD"));
    expect(main("show", ":extra.txt")).toBe("extra");
    expect(await land()).toMatchObject({ ok: false, error: expect.stringMatching(/Run checks/) });
  },
  30000,
);

it.each(["pre-commit", "post-commit"])(
  "stops before merging a session changed by %s",
  async (name) => {
    const { workspace, land, target } = await session();
    hook(name, stageExtra);
    expect(await land()).toMatchObject({ ok: false, error: expect.stringMatching(/Session changed/) });
    expect(main("rev-parse", "HEAD")).toBe(target);
    expect(git(workspace, "show", ":extra.txt")).toBe("extra");
    expect(existsSync(join(repo, "extra.txt"))).toBe(false);
  },
  30000,
);

it("rejects a second commit even with the exact same tree", async () => {
  const { workspace, land, target, tree } = await session();
  hook(
    "post-commit",
    'if test "$(git log -1 --format=%s)" != later; then git commit --allow-empty -qm later; fi',
  );
  expect(await land()).toMatchObject({ ok: false, error: expect.stringMatching(/Session changed/) });
  expect(main("rev-parse", "HEAD")).toBe(target);
  expect(git(workspace, "rev-parse", "HEAD^{tree}")).toBe(tree);
  expect(git(workspace, "log", "-1", "--format=%s")).toBe("later");
}, 30000);

it("keeps a new untracked file from a post-merge hook visible", async () => {
  const { workspace, land } = await session();
  hook("post-merge", "echo preserve > late.txt");
  expect(await land()).toMatchObject({ ok: false, error: expect.stringMatching(/additional changes/) });
  expect(readFileSync(join(repo, "late.txt"), "utf8").trim()).toBe("preserve");
  expect(existsSync(workspace)).toBe(true);
}, 30000);

it("does not close a session if Git stops before committing the merge", async () => {
  const { workspace, land, target } = await session();
  main("config", "branch.main.mergeOptions", "--no-commit");
  expect(await land()).toMatchObject({ ok: false, error: expect.stringMatching(/could not be confirmed/) });
  expect(main("rev-parse", "HEAD")).toBe(target);
  expect(main("rev-parse", "MERGE_HEAD")).toBe(git(workspace, "rev-parse", "HEAD"));
}, 30000);

it("accepts message edits and preexisting unrelated untracked files", async () => {
  writeFileSync(join(repo, "notes.txt"), "keep");
  const { land, tree } = await session();
  hook("commit-msg", 'echo reviewed >> "$1"');
  expect(await land()).toMatchObject({ ok: true });
  expect(main("log", "-1", "--format=%B")).toContain("reviewed");
  expect(main("rev-parse", "HEAD^{tree}")).toBe(tree);
  expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("keep");
}, 30000);

async function commit() {
  const panel = new LocalGit(repo, "main", { gitPathAllowed: () => true } as any);
  writeFileSync(join(repo, "job.txt"), "staged\n");
  main("add", "job.txt");
  const state = await panel.status();
  return {
    panel,
    state,
    run: () => panel.perform("commit", { revision: state.revision, message: "change", confirm: "main" }),
  };
}

it.each([
  ["pre-commit", /staged files/],
  ["post-commit", /Additional changes are staged/],
] as const)(
  "reports %s mutation and never offers undo",
  async (name, warning) => {
    const { panel, run } = await commit();
    hook(name, stageExtra);
    expect(await run()).toMatchObject({ warning: expect.stringMatching(warning), head: expect.any(String) });
    expect((await panel.status()).undo).toBeUndefined();
    expect(main("show", ":extra.txt")).toBe("extra");
  },
  20000,
);

it("disables undo if a post-commit hook moves history without changing files", async () => {
  const { panel, run } = await commit();
  hook(
    "post-commit",
    'if test "$(git log -1 --format=%s)" = change; then git commit --allow-empty -qm later; fi',
  );
  expect(await run()).toMatchObject({ warning: expect.stringMatching(/history changed/) });
  expect(main("log", "-1", "--format=%s")).toBe("later");
  expect((await panel.status()).undo).toBeUndefined();
}, 20000);

it("respects a failing signing program and preserves staged edits", async () => {
  const { panel, state, run } = await commit();
  // Only invoke the disposable failing program. No signing identity or keyring.
  hook("refuse", "echo refused > .git/refused\nexit 1");
  main("config", "gpg.format", "openpgp");
  main("config", "gpg.program", join(hooks, "refuse").replace(/\\/g, "/"));
  main("config", "gpg.openpgp.program", join(hooks, "refuse").replace(/\\/g, "/"));
  main("config", "commit.gpgSign", "true");
  await expect(run()).rejects.toThrow(/could not commit/);
  expect(existsSync(join(repo, ".git", "refused"))).toBe(true);
  expect(main("show", ":job.txt")).toBe("staged");
  expect(await panel.status()).toMatchObject({ head: state.head, revision: state.revision });
}, 20000);
