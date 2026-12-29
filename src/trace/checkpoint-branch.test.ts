import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { checkpointChanges, describeChanges, replayChanges } from "./checkpoint-branch";
import { CheckpointStore } from "./checkpoints";
import type { EditApplier } from "../agent/edit-tools";
import type { TraceSession } from "./session";
import { WorktreeManager } from "./worktree";
import { SessionRegistry } from "./registry";
function history(before = "version 2\n", file = "entry.txt") {
  const store = new CheckpointStore({ applier: {} as EditApplier });
  const edit = (turn: number, oldContents: string, newContents: string) => {
    store.noteEdit({
      kind: "str-replace",
      path: file,
      id: "e" + turn,
      oldContents,
      newContents,
      diff: "unused",
    });
    store.commit({ turn, hash: "h" + turn, seq: turn, prev: "h" + (turn - 1), label: "turn " + turn });
  };
  edit(1, "version 1\n", "version 2\n");
  edit(2, before, "version 3\n");
  return store.export();
}
const yes = () => true;
describe("Checkpoint branching", () => {
  it("compares exact deltas across a retained range and refuses partial, excluded and discontinuous history", () => {
    const edits = checkpointChanges(history(), "h2", yes, "h1");
    expect(edits).toEqual([{ path: "entry.txt", before: "version 2\n", after: "version 3\n" }]);
    expect(describeChanges(edits, "h2", "h1").files[0].diff).toContain("-version 2");
    expect(() => checkpointChanges(history("hand edit"), "h2", yes)).toThrow(/unrecorded/);
    expect(() => checkpointChanges(history().slice(1), "h2", yes)).toThrow(/no longer/);
    expect(() => checkpointChanges(history(), "h1", yes, "h2")).toThrow(/later/);
    expect(() => checkpointChanges(history(), "h2", () => false)).toThrow(/excluded/);
    for (const file of [".git/config", ".open-context/config.json", "a/../x", "a\\x", ".env", "foo:stream"])
      expect(() => checkpointChanges(history(undefined, file), "h1", yes)).toThrow(/excluded/);
  });
  it("preflights every path before writing and refuses links", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-fork-"));
    try {
      const fresh = { path: "one.txt", before: null, after: "1" };
      const second = { path: "two.txt", before: "base", after: "changed" };
      expect(() => replayChanges(dir, [fresh, second])).toThrow(/differs/);
      expect(fs.readdirSync(dir)).toEqual([]);
      fs.writeFileSync(path.join(dir, "two.txt"), "base");
      fs.linkSync(path.join(dir, "two.txt"), path.join(dir, "link"));
      expect(() => replayChanges(dir, [fresh, second])).toThrow(/linked/);
      fs.unlinkSync(path.join(dir, "link"));
      replayChanges(dir, [fresh, second]);
      expect(fs.readFileSync(path.join(dir, "two.txt"), "utf8")).toBe("changed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("refuses unstated, partial and non-EOL changes, even after a checkout conversion", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-line-endings-"));
    const name = "file.js";
    const actual = path.join(root, name);
    const record = { path: name, before: "first\nsecond\n", after: "changed\n" };
    const converted = new Set([name]);
    try {
      fs.writeFileSync(actual, "first\r\nsecond\r\n");
      expect(() => replayChanges(root, [record])).toThrow(/differs/);
      for (const text of ["first\r\nsecond\n", "first\r\nother\r\n", "first\r\nsecond"]) {
        fs.writeFileSync(actual, text);
        expect(() => replayChanges(root, [record], converted)).toThrow(/differs/);
        expect(fs.readFileSync(actual, "utf8")).toBe(text);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([false, true])(
    "branches only reviewed files on a pinned commit (autocrlf=%s)",
    async (autoCRLF) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-branch-"));
      const cwd = path.join(dir, "main");
      fs.mkdirSync(cwd);
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      git("init");
      git("symbolic-ref", "HEAD", "refs/heads/main");
      git("config", "core.autocrlf", String(autoCRLF));
      git("config", "core.safecrlf", "false");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.org");
      const file = path.join(cwd, "entry.txt");
      fs.writeFileSync(file, "version 1\n");
      git("add", "entry.txt");
      git("commit", "-m", "base");
      fs.writeFileSync(file, "version 3\n");
      fs.writeFileSync(path.join(cwd, "other"), "private");
      const worktrees = new WorktreeManager({ repoRoot: cwd, baseDir: path.join(dir, "copies") });
      const copied: string[][] = [];
      const build = async () => ({
        session: {
          workspaceTools: { gitAllowed: yes, gitPathAllowed: yes },
          cursor: () => 2,
          isRunning: () => false,
          turnCount: () => 0,
          exportTrace: () => ({ checkpoints: history() }),
          messagesThrough: (hash: string) => [hash],
          seedBranch: async (messages: string[]) => {
            copied.push(messages);
          },
        } as unknown as TraceSession,
        close: async () => {},
      });
      const reg = new SessionRegistry({ build, worktrees });
      const source = await build();
      reg.adopt("main", source, { workspace: cwd, branch: "main", title: "root" });
      const preview = async (copy: boolean) =>
        (await reg.checkpointAction(source.session, "preview", "h1", undefined, undefined, copy)) as {
          revision: string;
        };
      const fork = async (revision: string, copy: boolean) =>
        (await reg.checkpointAction(source.session, "branch", "h1", undefined, revision, copy)) as {
          branch: string;
        };
      try {
        const stale = await preview(true);
        git("commit", "--allow-empty", "-m", "changed base");
        await expect(fork(stale.revision, true)).rejects.toThrow(/expired/);
        const fresh = await preview(true);
        await expect(fork(fresh.revision, false)).rejects.toThrow(/expired/);
        const target = await fork(fresh.revision, true);
        const onlyMessages = await fork((await preview(false)).revision, false);
        const list = await worktrees.list();
        const location = (branch: string) => list.find((t) => t.branch === branch)!.path;
        expect(copied).toEqual([["h1"], ["h1"]]);
        expect(fs.readFileSync(path.join(location(target.branch), "entry.txt"), "utf8")).toBe("version 2\n");
        expect(fs.readFileSync(path.join(location(onlyMessages.branch), "entry.txt"), "utf8")).toBe(
          autoCRLF ? "version 1\r\n" : "version 1\n",
        );
        expect(fs.existsSync(path.join(location(target.branch), "other"))).toBe(false);
        expect(fs.readFileSync(file, "utf8")).toBe("version 3\n");
      } finally {
        await reg.closeAll();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    30000,
  );
});
