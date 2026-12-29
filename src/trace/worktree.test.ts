import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import { WorktreeManager, branchNameFor } from "./worktree";

const run = promisify(execFile);

let gitAvailable = true;
beforeAll(async () => {
  try { await run("git", ["--version"]); } catch { gitAvailable = false; }
});

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
});

/** A real repository with one commit — worktrees need a HEAD to branch from. */
async function repo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-repo-"));
  created.push(dir);
  await run("git", ["init"], { cwd: dir });
  // git 2.25 has no `init -b`, so the default branch is set explicitly.
  await run("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: dir });
  await run("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await run("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
  await run("git", ["add", "-A"], { cwd: dir });
  await run("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

function manager(repoRoot: string): WorktreeManager {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "trace-wt-"));
  created.push(base);
  return new WorktreeManager({ repoRoot, baseDir: base });
}

describe("branchNameFor", () => {
  it("turns a session title into a safe branch name", () => {
    expect(branchNameFor("Why does search degrade?")).toBe("trace/why-does-search-degrade");
    expect(branchNameFor("  Fix   the AUTH flow  ")).toBe("trace/fix-the-auth-flow");
  });

  it("never produces an empty name", () => {
    expect(branchNameFor("???")).toBe("trace/session");
    expect(branchNameFor("")).toBe("trace/session");
  });

  it("avoids collisions with existing branches", () => {
    expect(branchNameFor("fix", ["trace/fix"])).toBe("trace/fix-2");
    expect(branchNameFor("fix", ["trace/fix", "trace/fix-2"])).toBe("trace/fix-3");
  });

  it("bounds the length", () => {
    expect(branchNameFor("x".repeat(200)).length).toBeLessThanOrEqual(46);
  });
});

describe("WorktreeManager", () => {
  it("compares the actual trees to find changes to existing tests, even across a rename", async () => {
    if (!gitAvailable) return;
    const dir = await repo();
    const trees = manager(dir);
    fs.writeFileSync(path.join(dir, "old test.js"), "pass()\n");
    fs.writeFileSync(path.join(dir, "gone.js"), "gone()\n");
    const before = (await trees.snapshot(dir,true)).revision;
    fs.renameSync(path.join(dir,"old test.js"),path.join(dir,"renamed.js"));
    fs.unlinkSync(path.join(dir,"gone.js"));
    fs.writeFileSync(path.join(dir,"a.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(dir,"added.test.js"), "newTest()\n");
    const candidate = (await trees.snapshot(dir,true)).revision;
    // Reading only the current Git index or disk would miss the original files.
    fs.writeFileSync(path.join(dir,"old test.js"), "pass()\n");
    expect(await trees.existingEdits(dir,before,candidate)).toEqual(["a.ts","gone.js","old test.js"]);
    expect(await trees.existingEdits(dir,before,before)).toEqual([]);
    await expect(trees.existingEdits(dir,before,"head:--unknown:target")).rejects.toThrow(/revision/i);
  });
  it("checks both directions of the Git registration even for relative pointers", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const first = (await wt.create("trace/first")).worktree!;
    const second = (await wt.create("trace/second")).worktree!;
    await wt.assertLinked(first.path, first.branch);
    await expect(wt.assertLinked(first.path, second.branch)).rejects.toMatchObject({ issue: "branch" });
    const marker = path.join(first.path, ".git");
    const admin = path.resolve(first.path, fs.readFileSync(marker, "utf8").trimEnd().slice(8));
    // Git for Windows hides .git, so CREATE_ALWAYS cannot replace it in place.
    fs.renameSync(marker, marker + ".original");
    fs.writeFileSync(marker, "gitdir: " + path.relative(first.path, admin) + "\n");
    fs.writeFileSync(path.join(admin, "gitdir"), path.relative(admin, marker) + "\n");
    await wt.assertLinked(first.path, first.branch);
    fs.copyFileSync(path.join(second.path, ".git"), marker);
    await expect(wt.assertLinked(first.path, second.branch)).rejects.toMatchObject({ issue: "registration" });
  });

  it("does not recreate a missing checkout or accept an oversized Git pointer", async () => {
    if (!gitAvailable) return;
    const wt = manager(await repo());
    const work = (await wt.create("trace/check")).worktree!;
    const marker = path.join(work.path, ".git");
    fs.renameSync(marker, marker + ".original");
    fs.writeFileSync(marker, "gitdir: " + "x".repeat(8192));
    await expect(wt.assertLinked(work.path, work.branch)).rejects.toMatchObject({ issue: "registration" });
    fs.renameSync(work.path, work.path + "-parked");
    await expect(wt.assertLinked(work.path, work.branch)).rejects.toMatchObject({ issue: "missing" });
    expect(fs.existsSync(work.path)).toBe(false);
  });

  it("reports a plain directory as not a repository", async () => {
    if (!gitAvailable) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-plain-"));
    created.push(dir);
    // Not being a git repo is normal — it just means one session, not an error.
    expect(await manager(dir).isRepo()).toBe(false);
  });

  it("recognises a repository and lists its main worktree", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    expect(await wt.isRepo()).toBe(true);

    const list = await wt.list();
    expect(list).toHaveLength(1);
    expect(list[0].main).toBe(true);
    expect(list[0].branch).toBe("main");
    expect(fs.existsSync(list[0].path)).toBe(true);
  });

  it("creates a worktree on a new branch", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);

    const result = await wt.create("trace/fix-auth");
    expect(result.ok).toBe(true);
    expect(result.worktree!.branch).toBe("trace/fix-auth");
    // A real, separate checkout — that is the whole point.
    expect(fs.existsSync(path.join(result.worktree!.path, "a.ts"))).toBe(true);

    const list = await wt.list();
    expect(list.map(w => w.branch).sort()).toEqual(["main", "trace/fix-auth"]);
    expect(list.find(w => w.branch === "trace/fix-auth")!.main).toBe(false);
  });

  it("isolates edits between worktrees", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const { worktree } = await wt.create("trace/parallel");

    fs.writeFileSync(path.join(worktree!.path, "a.ts"), "export const a = 999;\n");
    // Two agents editing one checkout is a race with no winner; this is why.
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf8")).toContain("= 1");
    expect(await wt.changedFiles(worktree!.path)).toEqual(["a.ts"]);
    expect(await wt.changedFiles(root)).toEqual([]);
  });

  it("reuses an existing worktree instead of failing", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const first = await wt.create("trace/again");
    const second = await wt.create("trace/again");
    // Reconnecting to a session must not error because its checkout exists.
    expect(second.ok).toBe(true);
    expect(second.worktree!.path).toBe(first.worktree!.path);
    expect(await wt.list()).toHaveLength(2);
  });

  it("returns an error rather than throwing on a bad branch name", async () => {
    if (!gitAvailable) return;
    const wt = manager(await repo());
    const result = await wt.create("not a valid ref..");
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("removes a clean worktree and its branch", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const { worktree } = await wt.create("trace/temp");

    const result = await wt.remove(worktree!.path, { deleteBranch: "trace/temp" });
    expect(result.ok).toBe(true);
    expect(await wt.list()).toHaveLength(1);
    const { stdout } = await run("git", ["branch", "--list", "trace/temp"], { cwd: root });
    expect(stdout.trim()).toBe("");
  });

  it("refuses to remove a worktree with uncommitted work unless forced", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const { worktree } = await wt.create("trace/dirty");
    fs.writeFileSync(path.join(worktree!.path, "a.ts"), "changed\n");

    // Losing unreviewed edits because a tab was closed would be unforgivable.
    expect((await wt.remove(worktree!.path)).ok).toBe(false);
    expect((await wt.remove(worktree!.path, { force: true })).ok).toBe(true);
  });

  it("reviews a session's uncommitted work", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const { worktree } = await wt.create("trace/review-me");
    fs.writeFileSync(path.join(worktree!.path, "a.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(worktree!.path, "new.ts"), "export const b = 3;\n");

    const review = await wt.review(worktree!.path);
    // An agent's edits are normally uncommitted; a review that only showed
    // commits would show nothing at all for a typical session.
    expect(review.files).toContain("a.ts");
    expect(review.diff).toContain("export const a = 2;");
    expect(review.stat.added).toBeGreaterThan(0);
    // New files are invisible to `git diff` — they have to be listed separately.
    expect(review.untracked).toEqual(["new.ts"]);
  });

  it("reports an empty review for an untouched session", async () => {
    if (!gitAvailable) return;
    const wt = manager(await repo());
    const { worktree } = await wt.create("trace/idle");
    const review = await wt.review(worktree!.path);
    expect(review.files).toEqual([]);
    expect(review.untracked).toEqual([]);
    expect(review.stat).toEqual({ files: 0, added: 0, removed: 0 });
  });

  it("lands a session's work onto the main branch", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const { worktree } = await wt.create("trace/feature");
    fs.writeFileSync(path.join(worktree!.path, "a.ts"), "export const a = 42;\n");
    fs.writeFileSync(path.join(worktree!.path, "added.ts"), "export const c = 1;\n");

    const result = await wt.land({
      worktreePath: worktree!.path,
      branch: "trace/feature",
      target: "main",
      message: "Trace session: feature",
    });
    expect(result.ok).toBe(true);
    // The uncommitted work is committed first, or the merge would ignore it.
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf8")).toContain("= 42");
    expect(fs.existsSync(path.join(root, "added.ts"))).toBe(true);
  });

  it("keeps the session visible in history as one unit", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const { worktree } = await wt.create("trace/unit");
    fs.writeFileSync(path.join(worktree!.path, "a.ts"), "changed\n");
    await wt.land({ worktreePath: worktree!.path, branch: "trace/unit", target: "main", message: "Trace session: unit" });

    const { stdout } = await run("git", ["log", "--merges", "--oneline"], { cwd: root });
    // --no-ff: the session does not dissolve into the target branch.
    expect(stdout).toContain("Trace session: unit");
  });

  it("reports a merge conflict rather than leaving a broken tree silently", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const { worktree } = await wt.create("trace/conflict");
    fs.writeFileSync(path.join(worktree!.path, "a.ts"), "from the session\n");

    // Move main on the same line so the merge cannot fast-forward cleanly.
    fs.writeFileSync(path.join(root, "a.ts"), "from main\n");
    await run("git", ["commit", "-am", "main moves"], { cwd: root });

    const result = await wt.land({ worktreePath: worktree!.path, branch: "trace/conflict", target: "main", message: "m" });
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("reads the main checkout's branch as a default merge target", async () => {
    if (!gitAvailable) return;
    expect(await manager(await repo()).currentBranch()).toBe("main");
  });

  it("survives git being unavailable", async () => {
    const broken = new WorktreeManager({
      repoRoot: "/nowhere",
      exec: async () => { throw new Error("git: command not found"); },
    });
    expect(await broken.isRepo()).toBe(false);
    expect(await broken.list()).toEqual([]);
    expect(await broken.changedFiles("/nowhere")).toEqual([]);
    expect((await broken.create("trace/x")).ok).toBe(false);
    await expect(broken.prune()).resolves.toBeUndefined();
  });

  it("parses porcelain output including a detached head", async () => {
    const wt = new WorktreeManager({
      repoRoot: "/repo",
      exec: async () => ({
        stdout: [
          "worktree /repo", "HEAD abc123", "branch refs/heads/main", "",
          "worktree /tmp/wt-detached", "HEAD def456", "detached", "",
        ].join("\n"),
        stderr: "",
      }),
    });
    const list = await wt.list();
    expect(list).toHaveLength(2);
    // Paths come back normalised to native form: "/repo" on POSIX, "<drive>:\repo"
    // on Windows — the same form path.join produces, so lookups compare equal.
    expect(list[0]).toMatchObject({ path: path.resolve("/repo"), branch: "main", main: true });
    expect(list[1]).toMatchObject({ path: path.resolve("/tmp/wt-detached"), branch: undefined, main: false });
  });
});

describe("verified worktrees", () => {
  it("reviews untracked content and committed edits without touching staging, then rejects drift", async () => {
    if (!gitAvailable) return;
    const root = await repo();
    const wt = manager(root);
    const { worktree } = await wt.create("trace/checked");
    const cwd = worktree!.path;
    fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 3;\n");
    await run("git", ["commit", "-am", "already committed"], { cwd });
    fs.writeFileSync(path.join(cwd, "new file.ts"), "export const ready = true;\n");
    const review = await wt.inspectChanges(cwd, false);
    expect(review.diff).toContain("+export const ready");
    expect(review.diff).toContain("+export const a = 3");
    expect(review.untracked).toEqual(["new file.ts"]);
    expect((await run("git", ["diff", "--cached"], { cwd })).stdout).toBe("");
    const input = { worktreePath: cwd, branch: worktree!.branch!, target: "main", message: "test", revision: review.revision };
    fs.writeFileSync(path.join(cwd, "new file.ts"), "different");
    expect(await wt.land(input)).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(root, "new file.ts"))).toBe(false);
    const next = await wt.inspectChanges(cwd, false);
    expect(await wt.land({ ...input, revision: next.revision })).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(root, "new file.ts"), "utf8")).toBe("different");
  });

  it("never overwrites a separately staged file with the verified working version", async () => {
    if (!gitAvailable) return;
    const root=await repo();
    const wt=manager(root);
    const {worktree}=await wt.create("trace/staged");
    const cwd=worktree!.path;
    fs.writeFileSync(path.join(cwd,"a.ts"),"staged version\n");
    await run("git",["add","a.ts"],{cwd});
    fs.writeFileSync(path.join(cwd,"a.ts"),"working version\n");
    const {revision}=await wt.snapshot(cwd);
    const result=await wt.land({worktreePath:cwd,branch:"trace/staged",target:"main",revision,message:"test"});
    expect(result).toMatchObject({ok:false,error:expect.stringMatching(/separate staged/)});
    expect((await run("git",["show",":a.ts"],{cwd})).stdout).toBe("staged version\n");
    expect(fs.readFileSync(path.join(cwd,"a.ts"),"utf8")).toBe("working version\n");
    expect(fs.readFileSync(path.join(root,"a.ts"),"utf8")).toContain("export const");
  });

  it("gates landing on real exit codes and invalidates verification after an edit", async () => {
    if (!gitAvailable) return;
    const { SessionRegistry } = await import("./registry");
    const root = await repo();
    const wt = manager(root);
    const commands = ["node -e \"console.log('exit: 0');process.exit(2)\""];
    const handle = { session: { isRunning: () => false } as any, close: async () => {} };
    const registry = new SessionRegistry({ worktrees: wt, verification: { commands }, build: async () => handle });
    registry.adopt("primary", handle, { workspace: root, title: "main", branch: "main" });
    const { id, workspace } = await registry.create("feature");
    fs.writeFileSync(path.join(workspace, "new.txt"), "ok\n");
    const { revision } = await wt.inspectChanges(workspace, false);
    expect((await registry.land(id, { revision })).ok).toBe(false);
    expect(await registry.verify(id, revision)).toMatchObject({ passed: false });
    expect((await registry.land(id, { revision })).ok).toBe(false);
    commands[0] = "node --version";
    expect(await registry.verify(id, revision)).toMatchObject({ passed: true });
    fs.writeFileSync(path.join(workspace, "new.txt"), "changed\n");
    expect((await registry.land(id, { revision })).ok).toBe(false);
    expect(await registry.verify(id, revision)).toHaveProperty("error");
    expect(await registry.review(id)).toMatchObject({ verification: undefined });
  });

  it("fails when a check modifies the tree or shell policy forbids it", async () => {
    if (!gitAvailable) return;
    const { verifyChanges } = await import("./verification");
    const root = await repo();
    const wt = manager(root);
    const { revision } = await wt.snapshot(root, true);
    const commands = ["node -e \"require('fs').writeFileSync('generated','x')\""];
    const blocked = await verifyChanges(wt, root, true, revision, { commands, policy: { agent: { shell: { enabled: false } } } as any });
    expect(blocked).toMatchObject({ passed: false, stale: false });
    expect(await verifyChanges(wt, root, true, revision, { commands })).toMatchObject({ passed: false, stale: true });
  });
});

it("requires a fresh review when the merge target advances", async () => {
  if (!gitAvailable) return;
  const root = await repo();
  const wt = manager(root);
  const { worktree } = await wt.create("trace/late-target");
  const cwd = worktree!.path;
  fs.writeFileSync(path.join(cwd, "child.ts"), "export const b = 2;\n");
  const { revision } = await wt.inspectChanges(cwd, false);
  await run("git", ["commit", "--allow-empty", "-m", "advance main"], { cwd: root });
  const result = await wt.land({ worktreePath: cwd, branch: worktree!.branch!, target: "main", message: "land", revision });
  expect(result.ok).toBe(false);
  expect(await wt.inspectChanges(cwd, false)).toMatchObject({ behind: true, canLand: false });
  expect(fs.existsSync(path.join(root, "child.ts"))).toBe(false);
  expect(fs.existsSync(path.join(cwd, "child.ts"))).toBe(true);
});

it.each(["clean", "edited ignore", "late file"])("closes an indexed session after landing with %s", async scenario => {
  if (!gitAvailable) return;
  const { SessionRegistry } = await import("./registry");
  const { ensureStoreDir } = await import("../core/store-dir");
  const root = await repo();
  const wt = manager(root);
  let onClose = () => {};
  const handle = { session: { isRunning: () => false } as any, close: async () => onClose() };
  const registry = new SessionRegistry({ worktrees: wt, verification: { commands: [] }, build: async () => handle });
  registry.adopt("primary", handle, { workspace: root, title: "main", branch: "main" });
  const entry = await registry.create("indexed");
  const cwd = entry.workspace;
  const dir = path.join(cwd, ".open-context");
  ensureStoreDir(dir);
  fs.writeFileSync(path.join(dir, "context.db"), "local only");
  fs.writeFileSync(path.join(cwd, "new.txt"), "ok\n");
  const edit = scenario === "edited ignore" ? path.join(dir, ".gitignore") : path.join(dir, "config.json");
  onClose = () => { if (scenario !== "clean") fs.writeFileSync(edit, "keep me"); };
  const { revision } = await wt.snapshot(cwd);
  expect(await registry.verify(entry.id, revision)).toMatchObject({ passed: true });
  expect(await registry.land(entry.id, { revision })).toMatchObject({ ok: true });
  expect(fs.existsSync(cwd)).toBe(scenario !== "clean");
  if (scenario !== "clean") expect(fs.readFileSync(edit, "utf8")).toBe("keep me");
  else expect((await run("git", ["branch", "--list", "trace/indexed"], { cwd: root })).stdout.trim()).toBe("");
}, 20000);

it("can snapshot a repository which ignores the entire generated store", async () => {
  if (!gitAvailable) return;
  const { ensureStoreDir } = await import("../core/store-dir");
  const root = await repo();
  fs.writeFileSync(path.join(root,".gitignore"),".open-context/\n");
  ensureStoreDir(path.join(root,".open-context"));
  fs.writeFileSync(path.join(root,"change.ts"),"export const added = 1;\n");
  expect((await manager(root).inspectChanges(root, true)).files).toEqual([".gitignore","change.ts"]);
});

it("restores the generated ignore file when Git refuses removal", async () => {
  if (!gitAvailable) return;
  const { ensureStoreDir, GITIGNORE } = await import("../core/store-dir");
  const root = await repo();
  const wt = manager(root);
  const { worktree } = await wt.create("trace/locked");
  const cwd = worktree!.path;
  const dir = path.join(cwd, ".open-context");
  ensureStoreDir(dir);
  await run("git", ["worktree", "lock", cwd], { cwd: root });
  expect((await wt.remove(cwd)).ok).toBe(false);
  expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe(GITIGNORE);
  await run("git", ["worktree", "unlock", cwd], { cwd: root });
});
