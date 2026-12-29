import { afterEach, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { WorktreeManager } from "./worktree";
import { testPath, approveCriteria, recordBaseline, scoreCriteria, resolved } from "./acceptance";
import { runCheck, verifyChanges } from "./verification";

const base = () => fs.mkdtempSync(path.join(os.tmpdir(), "oce-prove-"));
let tmp: string | undefined;
afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});
async function fixture() {
  const root = (tmp = base()),
    project = path.join(root, "project");
  fs.mkdirSync(project);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: project, encoding: "utf8", stdio: "pipe" });
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "local@example.org");
  const program = "module.exports = 3;\n";
  fs.writeFileSync(path.join(project, "value.js"), program);
  fs.writeFileSync(
    path.join(project, "all.js"),
    "for(const file of require('fs').readdirSync('.')) if(file.endsWith('.test.js'))require('./'+file);\n",
  );
  git("add", "-A");
  git("commit", "-m", "initial");
  const trees = new WorktreeManager({ repoRoot: project, baseDir: path.join(root, "work") });
  const dir = (await trees.create("trace/proof")).worktree!.path;
  const signal = new AbortController().signal;
  const file = "value.test.js";
  const edit = () => {
    fs.writeFileSync(
      path.join(dir, file),
      "if(require('./value')!==2)throw Error('incorrect value');\nconsole.log('value verified');\n",
    );
    fs.writeFileSync(path.join(dir, "value.js"), "module.exports = 2;\n");
  };
  return { trees, dir, signal, file, edit };
}
it("requires a narrow regular test path and rejects magic pathspecs and device names", () => {
  for (const p of [
    "../../a.test.ts",
    ".git/x.test.ts",
    "aux.spec.ts",
    "/a.test.ts",
    "src:*x.spec.js",
    "_gen/test.py",
    "a.spec.ts/..",
    "node_modules/x.test.js",
    "some.ts",
    "foo/.hidden/a.spec.js",
  ])
    expect(testPath(p), p).toBe(false);
  for (const p of ["app/a.test.ts", "test_account.py", "x.spec.tsx", "EditorTest.java", "core/cart_test.go"])
    expect(testPath(p), p).toBe(true);
});

it("measures the same new test on both revisions without touching the agent or main checkout", async () => {
  const { trees, dir, signal, file, edit } = await fixture();
  const criterion = {
    kind: "regression",
    label: "Compute values",
    path: file,
    check: 0,
    symptom: "incorrect value",
    witness: "value verified",
  };
  const commands = ["node all.js"];
  const state = approveCriteria(
    { approved: true, baseline: false, criteria: [criterion], commands },
    commands,
  );
  const before = await trees.snapshot(dir);
  const original = await verifyChanges(trees, dir, false, before.revision, { commands });
  recordBaseline(state, original, commands, before.revision);
  edit();
  const after = await trees.inspectChanges(dir, false);
  const green = await verifyChanges(trees, dir, false, after.revision, { commands });
  expect(green.passed).toBe(true);
  scoreCriteria(state, green, commands, after.revision, after.files);
  expect(resolved(state, after.revision)).toBe(false);
  const replay = await trees.withRegressionTest(
    dir,
    after.revision,
    file,
    signal,
    async () => {},
    async (cwd, blob) => {
      expect(fs.readFileSync(path.join(cwd, "value.js"), "utf8")).toContain("3;");
      const red = await runCheck(cwd, commands[0], undefined, signal);
      expect(red.passed).toBe(false);
      expect(red.output).toContain(criterion.symptom);
      return { file, blob, duration: red.duration, exit: red.exitCode!, matched: true };
    },
  );
  scoreCriteria(state, green, commands, after.revision, after.files, replay);
  expect(resolved(state, after.revision)).toBe(true);
  expect(state.result?.replay?.blob).toMatch(/^[a-f0-9]{40,64}$/);
  expect((await trees.snapshot(dir)).revision).toBe(after.revision);
  expect(await trees.list()).toHaveLength(2);
  for (const diff of [{ matched: false }, { exit: 0 }, { file: "other.spec.ts" }]) {
    scoreCriteria(state, green, commands, after.revision, after.files, { ...replay, ...diff });
    expect(resolved(state, after.revision)).toBe(false);
  }
}, 60000);
it("refuses a changing test or candidate and cleans up interrupted replays", async () => {
  const { trees, dir, signal, file, edit } = await fixture();
  edit();
  const { revision } = await trees.snapshot(dir);
  const replay = (work: (cwd: string) => Promise<void>) =>
    trees.withRegressionTest(dir, revision, file, signal, async () => {}, work);
  await expect(
    replay(async (cwd) => {
      fs.appendFileSync(path.join(cwd, file), "// changed");
    }),
  ).rejects.toThrow(/replay changed/);
  await expect(
    replay(async () => {
      throw Error("Stopped");
    }),
  ).rejects.toThrow(/Stopped/);
  await expect(
    replay(async () => {
      fs.appendFileSync(path.join(dir, file), "// changed");
    }),
  ).rejects.toThrow(/Candidate changed/);
  expect(await trees.list()).toHaveLength(2);
}, 60000);
