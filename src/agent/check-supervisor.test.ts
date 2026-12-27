import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { realpathSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { checkCleanup } from "./command-runner";
import { runCheck } from "../trace/verification";
import type { EffectivePolicy } from "../core/policy";

const platformGuard = process.platform === "win32" || process.platform === "linux";
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "trace check Ω ")));
  writeFileSync(
    join(root, "probe.cjs"),
    `
    const fs = require("node:fs");
    const [part, mode] = process.argv.slice(2);
    if (mode === "output") {
      console.log("stdout " + part);
      console.error("stderr " + part);
      fs.writeFileSync("cwd",process.cwd());
      process.exitCode = 17;
    } else if (mode === "worker") {
      const started = Date.now();
      setInterval(() => {
        if (Date.now()-started>35000 || fs.existsSync("stop")) process.exit();
        fs.appendFileSync(part,"x");
      },35);
    } else {
      const child = require("node:child_process").spawn(process.execPath,[__filename,part,"worker"],{detached:true,windowsHide:true,stdio:"ignore"});
      child.unref();
      const timer = setInterval(()=>{
        if (fs.existsSync("stop") || (fs.existsSync(part) && mode === "finish")) clearInterval(timer);
      },25);
      setTimeout(()=>process.exit(2),35000).unref();
    }
  `,
  );
});
afterEach(async () => {
  writeFileSync(join(root, "stop"), "");
  await sleep(100);
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

test("preserves cwd, quoted arguments, output channels and nonzero exit status", async () => {
  const result = await runCheck(root, 'node probe.cjs "two words" output');
  expect(result.passed).toBe(false);
  expect(result.output).toContain("exit: 17");
  expect(result.output).toContain("--- stdout ---\nstdout two words");
  expect(result.output).toContain("--- stderr ---\nstderr two words");
  expect(result.output).not.toContain("TRACE_JOB_READY");
  expect(readFileSync(join(root, "cwd"), "utf8")).toEqual(root);
}, 20000);

function ticks(name: string) {
  const path = join(root, name);
  return existsSync(path) ? readFileSync(path, "utf8").length : 0;
}
async function until(fn: () => boolean) {
  const start = Date.now();
  while (!fn() && Date.now() - start < 15000) await sleep(50);
  expect(fn()).toBe(true);
}

describe.skipIf(!platformGuard || checkCleanup() === "basic")("finite worktree commands", () => {
  test("finishes a successful check without an orphaned worker", async () => {
    const result = await runCheck(root, "node probe.cjs success finish");
    expect(result.passed, result.output).toBe(true);
    const value = ticks("success");
    expect(value).toBeGreaterThan(0);
    await sleep(350);
    expect(ticks("success")).toBe(value);
  }, 20000);

  test("aborting one check leaves the other running in the same checkout", async () => {
    const a = new AbortController(),
      b = new AbortController();
    const run = (name: string, ctrl: AbortController) =>
      runCheck(root, "node probe.cjs " + name + " wait", null, ctrl.signal).catch((e) => e);
    const first = run("alpha", a),
      second = run("beta", b);
    try {
      await until(() => ticks("alpha") >= 2 && ticks("beta") >= 2);
      a.abort();
      expect((await first).name).toBe("AbortError");
      const left = ticks("alpha"),
        right = ticks("beta");
      await until(() => ticks("beta") >= right + 5);
      expect(ticks("alpha")).toBe(left);
      b.abort();
      expect((await second).name).toBe("AbortError");
    } finally {
      a.abort();
      b.abort();
      await Promise.all([first, second]);
    }
  }, 30000);

  test("a policy timeout drains the detached worker before reporting failure", async () => {
    const maxTimeoutMs = process.platform === "win32" ? 8000 : 3000;
    const policy: EffectivePolicy = {
      agent: { shell: { maxTimeoutMs } },
      warnings: [],
      locked: false,
      sources: ["test"],
    };
    const result = await runCheck(root, "node probe.cjs timeout wait", policy);
    expect(result.passed).toBe(false);
    expect(result.output).toContain("killed (timeout " + maxTimeoutMs + "ms)");
    const count = ticks("timeout");
    expect(count).toBeGreaterThan(0);
    await sleep(350);
    expect(ticks("timeout")).toBe(count);
  }, 20000);
});
