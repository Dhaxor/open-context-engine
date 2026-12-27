import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalog, evaluatePlugin } from "./check-plugins";
import { syntaxEvidence } from "./syntax-evidence";
import { WorktreeManager } from "./worktree";
import { verifyChanges } from "./verification";

const check = { ...catalog().catalog.find((p) => p.manifest.id === "source-syntax")!, enabled: true };
const yes = () => true;
const raw = (file: string, mode = "100644", id = "b".repeat(40)) =>
  ":000000 " + mode + " " + "0".repeat(id.length) + " " + id + " A\0" + file + "\0";

it("requests a dedicated grant and rejects absent diagnostics", () => {
  expect(check.permissions).toEqual(["syntax"]);
  expect(() => evaluatePlugin(check, { additions: [], paths: [] })).toThrow(/Missing syntax/);
  expect(evaluatePlugin(check, { syntax: { checked: 0, errors: [] } }).output).toContain("0 source files");
});

it("checks the exact recorded blobs even if the checkout changes, then requires fresh verification", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "trace-syntax-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git(
      "-c",
      "user.name=Trace",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "initial",
    );
    const trees = new WorktreeManager({ repoRoot: cwd });
    const source = join(cwd, "two words.cjs");
    writeFileSync(source, "// private message\nexports run(value) { return value; }\n");
    writeFileSync(join(cwd, "worker.py"), "def parse(:\n    pass\n");
    writeFileSync(join(cwd, "view.tsx"), "const view = <div />;\n");
    writeFileSync(join(cwd, "never.js"), "throw Error('no evaluation');\n");
    writeFileSync(join(cwd, "notes.md"), "not code");
    const snapshot = await trees.snapshot(cwd, true);
    writeFileSync(source, "module.exports = { run: value => value };\n");
    writeFileSync(join(cwd, "worker.py"), "def parse(text):\n    return text\n");
    const data = await trees.pluginEvidence(cwd, snapshot.base, snapshot.tree, new Set(["syntax"]), yes);
    expect(data).toEqual({
      syntax: {
        checked: 4,
        errors: [
          { file: "two words.cjs", line: 2 },
          { file: "worker.py", line: 1 },
        ],
      },
    });
    const result = evaluatePlugin(check, data);
    expect(result.passed).toBe(false);
    expect(result.output).toContain('"two words.cjs" near line 2');
    expect(result.output).not.toMatch(/private message|exports|no evaluation/);
    await expect(
      verifyChanges(trees, cwd, true, snapshot.revision, { commands: [] }, [check]),
    ).rejects.toThrow(/moved/);
    const fresh = await trees.snapshot(cwd, true);
    const pass = await verifyChanges(trees, cwd, true, fresh.revision, { commands: [] }, [check]);
    expect(pass.passed).toBe(true);
    expect(pass.checks.at(-1)?.output).toContain("4 source files parsed");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

it("rejects unsafe snapshots before reading blobs, even after an otherwise eligible file", async () => {
  const git = vi.fn(async (_args: string[]) => "0");
  for (const candidate of [
    raw("link.py", "120000"),
    raw("sub.js", "160000"),
    raw("hidden.js"),
    raw("file\u202e.js"),
    raw("../secret.js"),
    raw("bad.py", "100644", "--help"),
    raw("two.js").slice(0, -1),
  ]) {
    await expect(
      syntaxEvidence(raw("ok.js") + candidate, git, (file) => file !== "hidden.js"),
    ).rejects.toThrow();
  }
  await expect(syntaxEvidence(raw("ok.js").repeat(65), git, yes)).rejects.toThrow(/64/);
  await expect(syntaxEvidence(raw("ok.js"), git, yes, AbortSignal.abort())).rejects.toThrow();
  expect(git).not.toHaveBeenCalled();
});

it("stops on large, incomplete or binary inputs and skips unrelated files", async () => {
  const size = vi.fn(async () => "131073\n");
  await expect(syntaxEvidence(raw("large.ts"), size, yes)).rejects.toThrow(/128 KiB/);
  expect(size).toHaveBeenCalledTimes(1);
  for (const value of ["\0", "�", ""]) {
    await expect(
      syntaxEvidence(raw("binary.js"), async (args) => (args[1] === "-s" ? "1" : value), yes),
    ).rejects.toThrow(/UTF-8/);
  }
  const skipped = await syntaxEvidence(raw("a.txt"), size, yes);
  expect(skipped).toEqual({ checked: 0, errors: [] });
  expect(size).toHaveBeenCalledTimes(1);
});

it("recognizes SHA-256 Git object ids and reports a missing delimiter", async () => {
  const id = "d".repeat(64);
  const source = "function foo() { return 4;\n";
  const git = vi.fn(async (args: string[]) => (args[1] === "-s" ? String(source.length) : source));
  const data = await syntaxEvidence(raw("hello.mjs", "100755", id), git, yes);
  expect(git).toHaveBeenCalledWith(["cat-file", "blob", id]);
  expect(data.errors[0].file).toBe("hello.mjs");
});
