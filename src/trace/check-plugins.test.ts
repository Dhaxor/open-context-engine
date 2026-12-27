import { expect, test, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionRegistry } from "./registry";
import type { TraceSession } from "./session";
import { TaskWriter } from "./scheduler";
import { catalog, evaluatePlugin, readPlugins, type Package, type PluginChange } from "./check-plugins";
import { WorktreeManager } from "./worktree";
import { verifyChanges } from "./verification";

const dirs: string[] = [];
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "trace-plugins-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const example = {
  id: "limits",
  version: 1,
  title: "Scope",
  description: "Limit changes",
  rules: [{ type: "limit", metric: "files", max: 3 }],
};
function write(file: string, ...plugins: unknown[]) {
  writeFileSync(file, JSON.stringify({ format: "trace.checks/1", plugins }));
}
function change(p: Package, revision = "empty", op: PluginChange["op"] = "install"): PluginChange {
  return {
    id: p.manifest.id,
    revision,
    digest: p.digest,
    op,
    grants: op === "disable" || op === "remove" ? [] : p.permissions,
  };
}

test("catalog rejects unsupported rules, hidden fields, oversized files and shadowing", () => {
  const file = join(folder(), "plugins.json");
  for (const invalid of [
    [{ ...example, command: "run" }],
    [{ ...example, rules: [{ type: "script" }] }],
    [{ ...example, rules: [{ type: "syntax", command: "node" }] }],
    [{ ...example, id: "change-size" }],
    [{ ...example, title: "x\u202ey" }],
    [example, example],
    [{ ...example, title: "x".repeat(270000) }],
  ]) {
    write(file, ...invalid);
    expect(catalog(file).warning).toBeTruthy();
    expect(catalog(file).catalog).toEqual(catalog().catalog);
  }
});

test("grants, exact consent, version upgrades, restart and removal with missing catalog", () => {
  const dir = folder(),
    file = join(dir, "feed.json");
  write(file, example);
  const p = catalog(file).catalog.at(-1)!;
  const writer = new TaskWriter(dir),
    book = writer.plugins;
  try {
    const req = change(p);
    expect(() => book.change({ ...req, grants: [] }, file)).toThrow(/permissions/);
    expect(() => book.change({ ...req, grants: ["summary", "paths"] }, file)).toThrow(/permissions/);
    write(file, { ...example, title: "Changed" });
    expect(() => book.change(req, file)).toThrow(/package changed/);
    write(file, example);
    const installed = book.change(req, file);
    expect(() => book.change(req, file)).toThrow(/Installed plugins changed/);
    expect(readPlugins(dir)).toEqual(installed);
    expect(readPlugins(folder()).installed).toEqual([]);
    expect(() => book.change(change(p, installed.revision, "update"), file)).toThrow(/newer/);
    write(file, { ...example, version: 2, rules: [...example.rules, { type: "avoid", literals: ["TODO"] }] });
    const updated = catalog(file).catalog.at(-1)!;
    expect(book.list()).toEqual(installed);
    const update = change(updated, installed.revision, "update");
    expect(() => book.change({ ...update, grants: req.grants }, file)).toThrow(/permissions/);
    const next = book.change(update, file);
    expect(next.installed[0].manifest.version).toBe(2);
    unlinkSync(file);
    const disabled = book.change(change(updated, next.revision, "disable"), file);
    expect(disabled.installed[0].enabled).toBe(false);
    const enabled = book.change(change(updated, disabled.revision, "enable"), file);
    expect(enabled.installed[0].enabled).toBe(true);
    expect(book.change(change(updated, enabled.revision, "remove"), file).installed).toEqual([]);
    expect(() => book.change(req, file)).toThrow(/Installed plugins changed/);
  } finally {
    writer.close();
  }
  expect(readPlugins(dir).installed).toEqual([]);
});

test("checks inspect real Git tree including unstaged changes, new files and deletions without echoing source", async () => {
  const cwd = folder(),
    manager = new WorktreeManager({ repoRoot: cwd });
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(cwd, "old.test.ts"), "debugger;\n");
  git("add", ".");
  git("-c", "user.name=Trace", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  unlinkSync(join(cwd, "old.test.ts"));
  writeFileSync(join(cwd, "new name.ts"), "++debugger; const bad = ; // private-data\n");
  const list = catalog().catalog.map((p) => ({ ...p, enabled: true }));
  const snapshot = await manager.snapshot(cwd, true);
  const verify = (allowed?: (file: string) => boolean) =>
    verifyChanges(manager, cwd, true, snapshot.revision, { commands: [] }, list, allowed);
  const result = await verify();
  expect(result.passed).toBe(false);
  expect(result.checks.map((c) => c.passed)).toEqual([true, true, false, false, true, false]);
  expect(result.checks[1].output).toContain("churn · 2 / 600");
  expect(result.checks[2].output).toContain("0 companion updates");
  expect(result.checks[3].output).toContain("1 matching");
  expect(result.checks[5].output).toContain('"new name.ts" near line 1');
  expect(JSON.stringify(result)).not.toContain("private-data");
  await expect(verify((file) => file !== "new name.ts")).rejects.toThrow(/excluded/);
  const summary = await manager.pluginEvidence(
    cwd,
    snapshot.base,
    snapshot.tree,
    new Set(["summary"]),
    () => false,
  );
  expect(summary).toEqual({ summary: { files: 2, added: 1, deleted: 1 } });
  writeFileSync(join(cwd, "new.test.ts"), "ok\n");
  writeFileSync(join(cwd, "new name.ts"), "ok\n");
  await expect(verify()).rejects.toThrow(/moved/);
  const fresh = await manager.snapshot(cwd, true);
  expect((await verifyChanges(manager, cwd, true, fresh.revision, { commands: [] }, list)).passed).toBe(true);
  writeFileSync(join(cwd, ".env"), "nope\n");
  const sensitive = await manager.snapshot(cwd, true);
  await expect(verifyChanges(manager, cwd, true, sensitive.revision, { commands: [] }, list)).rejects.toThrow(
    /protected/,
  );
}, 30000);

test("disabled rules do not execute and missing evidence fails closed", () => {
  const pkg = { ...catalog().catalog[0], enabled: true };
  expect(() => evaluatePlugin(pkg, {})).toThrow(/Missing/);
  expect(() => evaluatePlugin({ ...pkg, enabled: false }, {})).toThrow(/disabled/);
  expect(evaluatePlugin(pkg, { summary: { files: 1, added: 501, deleted: 100 } }).passed).toBe(false);
});
test("a second server cannot change checks while verification runs or after a pass", async () => {
  const dir = folder();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const worktrees = {
    snapshot: async () => ({ revision: "r", tree: "t", base: "b" }),
    checkDiff: async () => {
      await pending;
      return { passed: true, output: "ok" };
    },
  } as unknown as WorktreeManager;
  const make = () =>
    new SessionRegistry({
      taskDir: dir,
      verification: { commands: [] },
      worktrees,
      build: async () => {
        throw Error("unused");
      },
    });
  const a = make(),
    b = make();
  const session = { isRunning: () => false, meta: () => ({ turn: 1 }) } as unknown as TraceSession;
  a.adopt("a", { session, close: async () => {} }, { title: "Demo", workspace: dir, branch: "main" });
  const req = change(a.plugins().catalog[0]);
  try {
    const pass = a.verify("a", "r");
    expect(() => a.plugins(req)).toThrow(/active and scheduled/);
    expect(() => b.plugins(req)).toThrow(/Another Trace/);
    finish();
    expect(await pass).toMatchObject({ passed: true });
    expect(() => b.plugins(req)).toThrow(/Another Trace/);
    a.plugins(req);
    expect(b.plugins().installed).toHaveLength(1);
  } finally {
    finish();
    await a.closeAll();
    await b.closeAll();
  }
});
