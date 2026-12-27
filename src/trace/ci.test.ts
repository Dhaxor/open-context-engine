import { afterEach, describe, it, vi, expect } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { GitHub } from "./github";
import { WorktreeManager } from "./worktree";
import { parseCi, CiMonitor, assertCiFailure } from "./ci";
import { TaskQueue, type TaskHost } from "./tasks";

const head = "a".repeat(40),
  base = "b".repeat(40);
const pr = {
  number: 11,
  state: "OPEN",
  headRefOid: head,
  baseRefOid: base,
  headRefName: "fix",
  baseRefName: "main",
  isCrossRepository: false,
};
const parse = (...checks: unknown[]) => parseCi(11, { ...pr, statusCheckRollup: checks });
const pending = parse({ status: "QUEUED" }),
  red = parse({ status: "COMPLETED", conclusion: "FAILURE", name: "unit tests" });
const config = { commands: ["npm test"] },
  limits = { limit: 1, budget: 10000 };
const confirm = head.slice(0, 8);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
describe("CI evidence", () => {
  it("requires terminal evidence, including legacy contexts", () => {
    expect(parse().status).toBe("pending");
    expect(parse({ state: "ERROR", context: "build" }, { status: "IN_PROGRESS" }).status).toBe("pending");
    expect(parse({ state: "ERROR", context: "build" }, { conclusion: "SKIPPED" })).toMatchObject({
      status: "failed",
      failed: ["build"],
    });
    expect(parse({ state: "SUCCESS" }, { conclusion: "NEUTRAL" }).status).toBe("passed");
    expect(parse({ conclusion: "SKIPPED" }).status).toBe("inconclusive");
    for (const c of [null, {}, { conclusion: "CANCELLED" }, { state: "UNKNOWN" }])
      expect(parse({ state: "FAILURE" }, c).status).toBe("inconclusive");
    expect(() => parse(...Array(101).fill({ state: "SUCCESS" }))).toThrow();
    for (const patch of [
      { state: "CLOSED" },
      { headRefOid: "abc" },
      { number: 12 },
      { statusCheckRollup: null },
    ])
      expect(() => parseCi(11, { ...pr, statusCheckRollup: [], ...patch })).toThrow();
  });
  it("binds approval to both branches, commits and failing checks", () => {
    for (const patch of [
      { number: 3 },
      { branch: "different" },
      { target: "other" },
      { base: head },
      { head: base },
      { sameRepo: false },
      { failed: ["other"] },
    ])
      expect(() => assertCiFailure(red, { ...red, ...patch })).toThrow();
    expect(() => assertCiFailure(red, pending)).toThrow();
  });
});
describe("CI watches", () => {
  it("keeps a default watch read-only and detects a late failure", async () => {
    vi.useFakeTimers();
    const start = vi.fn(),
      read = vi.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(pending).mockResolvedValue(red);
    const m = new CiMonitor(read, start);
    const watch = m.arm((await m.preview(11, head, config)).ticket);
    await vi.advanceTimersByTimeAsync(1);
    await expect(m.pollNow(watch.id)).rejects.toThrow(/five seconds/);
    await vi.advanceTimersByTimeAsync(45000);
    expect(m.list()[0]).toMatchObject({ stage: "failed" });
    expect(start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("dispatches once when polling overlaps and refuses another arm for the same commit", async () => {
    vi.useFakeTimers();
    const start = vi.fn().mockResolvedValue("s1");
    const read = vi.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(pending).mockResolvedValue(red);
    const m = new CiMonitor(read, start);
    const arm = async () => m.arm((await m.preview(11, head, config)).ticket, limits, confirm);
    const w = await arm();
    await vi.advanceTimersByTimeAsync(6000);
    await Promise.all([m.pollNow(w.id), m.pollNow(w.id)]);
    await vi.advanceTimersByTimeAsync(100000);
    expect(start).toHaveBeenCalledExactlyOnceWith(red, limits, expect.any(Function));
    expect(m.list()[0]).toMatchObject({ stage: "dispatched", session: "s1" });
    await expect(arm()).rejects.toThrow(/already/);
    expect(() => m.stop(w.id)).toThrow(/task controls/);
  });
  it("requires a fresh one-use preview, exact confirmation, trusted checks and discrete limits", async () => {
    vi.useFakeTimers();
    const m = new CiMonitor(async () => red, vi.fn());
    const ticket = async () => (await m.preview(11, head, config)).ticket;
    await expect(m.preview(11, base, config)).rejects.toThrow();
    const t = await ticket();
    expect(() => m.arm(t, limits, "xxxx")).toThrow(/Confirm/);
    expect(() => m.arm(t, limits, confirm)).toThrow(/again/);
    for (const l of [
      { ...limits, limit: 4 },
      { ...limits, budget: 49999 },
    ]) {
      const key = await ticket();
      expect(() => m.arm(key, l, confirm)).toThrow(/limits/);
    }
    const noCheck = await m.preview(11, head, { commands: [] });
    expect(() => m.arm(noCheck.ticket, limits, confirm)).toThrow();
    const fork = new CiMonitor(async () => ({ ...red, sameRepo: false }), vi.fn());
    const f = await fork.preview(11, head, config);
    expect(f.unavailable).toMatch(/Fork/);
    expect(() => fork.arm(f.ticket, limits, confirm)).toThrow();
    const stale = await ticket();
    await vi.advanceTimersByTimeAsync(300000);
    expect(() => m.arm(stale, limits, confirm)).toThrow(/again/);
  });
  it("expires after 30 minutes and leaves no timer", async () => {
    vi.useFakeTimers();
    const start = vi.fn(),
      m = new CiMonitor(async () => pending, start);
    m.arm((await m.preview(11, head, config)).ticket, limits, confirm);
    await vi.advanceTimersByTimeAsync(1800000);
    expect(m.list()[0].stage).toBe("expired");
    expect(start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("honors stop or shutdown while a poll is in flight", async () => {
    for (const close of [false, true]) {
      const start = vi.fn();
      let resolve!: (s: typeof red) => void;
      const read = vi
        .fn()
        .mockResolvedValueOnce(pending)
        .mockImplementation(
          () =>
            new Promise((r) => {
              resolve = r;
            }),
        );
      const m = new CiMonitor(read, start);
      const w = m.arm((await m.preview(11, head, config)).ticket, limits, confirm);
      if (!close) m.stop(w.id);
      const closing = m.close();
      resolve(red);
      await closing;
      expect(start).not.toHaveBeenCalled();
      expect(m.list()[0].stage).toBe("stopped");
    }
  });
  it("stops on changed, inconclusive, passed and inaccessible checks", async () => {
    for (const [result, stage] of [
      [{ ...red, base: head }, "blocked"],
      [parse({ conclusion: "CANCELLED" }), "blocked"],
      [parse({ state: "SUCCESS" }), "passed"],
      [null, "blocked"],
    ] as const) {
      const start = vi.fn();
      const read = vi
        .fn()
        .mockResolvedValueOnce(pending)
        .mockImplementation(async () => {
          if (!result) throw Error("offline");
          return result;
        });
      const m = new CiMonitor(read, start);
      const w = m.arm((await m.preview(11, head, config)).ticket, limits, confirm);
      await m.pollNow(w.id);
      expect(m.list()[0].stage).toBe(stage);
      expect(start).not.toHaveBeenCalled();
    }
  });
});
describe("PR repair", () => {
  const spec = {
    ...limits,
    title: "CI",
    branch: "trace/pr",
    workspace: "/tmp/p",
    session: "s1",
    goal: "fix",
    ci: { number: 11, repo: "fixture/source", head, base },
  };
  function worker() {
    const revision = [head, "tree", base].join(":");
    const pass = { revision, passed: true, stale: false, checks: [] };
    const fail = {
      ...pass,
      passed: false,
      checks: [{ passed: false, name: "local", output: "syntax error", duration: 1 }],
    };
    const prompt = vi.fn(async (_text: string, options: { onUsage(n: number): void }) =>
        options.onUsage(100),
      ),
      verify = vi.fn().mockResolvedValue(fail),
      checkCI = vi.fn().mockResolvedValue(undefined);
    const host: TaskHost = {
      session: { isRunning: () => false, prompt, files: () => [], turnCount: () => 0 } as any,
      verify,
      checkCI,
      review: async () => ({ revision, files: prompt.mock.calls.length ? ["parser.ts"] : [] }),
    };
    return { host, prompt, verify, checkCI, pass, fail, queue: new TaskQueue() };
  }
  it("does not spend tokens on passing local checks or stale CI", async () => {
    for (const passLocal of [false, true]) {
      const { host, prompt, verify, checkCI, pass, queue } = worker();
      if (passLocal) verify.mockResolvedValue(pass);
      else checkCI.mockResolvedValueOnce(undefined).mockRejectedValue(Error("changed PR"));
      const task = queue.enqueue(host, spec);
      await queue.settle();
      expect(task.stage).toBe("blocked");
      expect(task.detail).toMatch(passLocal ? /did not reproduce/ : /changed PR/);
      expect(prompt).not.toHaveBeenCalled();
    }
  });
  it("requires a live guard and an untouched pinned checkout", async () => {
    const { host, prompt, verify, queue } = worker();
    expect(() => queue.enqueue({ ...host, checkCI: undefined }, spec)).toThrow();
    expect(() => queue.enqueue(host, { ...spec, limit: 4 })).toThrow();
    host.review = async () => ({ revision: head + ":tree:" + base, files: ["dirty"] });
    const task = queue.enqueue(host, spec);
    await queue.settle();
    expect(task.stage).toBe("blocked");
    expect(verify).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });
  it("repairs once and requires a passing rerun for review", async () => {
    for (const success of [true, false]) {
      const { host, prompt, verify, queue, pass, fail } = worker();
      if (success) verify.mockResolvedValueOnce(fail).mockResolvedValue(pass);
      const task = queue.enqueue(host, spec);
      await queue.settle();
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(verify, task.detail).toHaveBeenCalledTimes(2);
      expect(task.stage).toBe(success ? "ready" : "blocked");
    }
  });
});
it("fetches only the reviewed SHA without moving local refs, FETCH_HEAD or the current checkout", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace git ci "));
  try {
    vi.stubEnv("HOME", dir);
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, ".gitconfig"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
    const main = path.join(dir, "primary"),
      remote = path.join(dir, "source");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    git(dir, "init", main);
    const commit = (cwd: string) =>
      git(
        cwd,
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "fixture",
      );
    commit(main);
    git(dir, "clone", main, remote);
    fs.writeFileSync(path.join(remote, "review.txt"), "added");
    git(remote, "add", "review.txt");
    commit(remote);
    const sha = git(remote, "rev-parse", "HEAD");
    git(
      dir,
      "config",
      "--global",
      "url." + remote.replace(/\\/g, "/") + ".insteadOf",
      "https://github.com/fixture/source.git",
    );
    const wt = new WorktreeManager({ repoRoot: main, baseDir: path.join(dir, "worktrees") });
    const gh = new GitHub("fixture/source");
    const before = git(main, "show-ref"),
      file = path.join(main, ".git", "FETCH_HEAD");
    fs.writeFileSync(file, "preserved");
    expect(await wt.hasCommit(sha)).toBe(false);
    await expect(gh.fetchCommit(main, "--help")).rejects.toThrow(/Invalid/);
    await gh.fetchCommit(main, sha);
    expect(await wt.hasCommit(sha)).toBe(true);
    expect(git(main, "show-ref")).toEqual(before);
    expect(fs.readFileSync(file, "utf8")).toBe("preserved");
    expect(git(main, "status", "--porcelain")).toBe("");
    const result = await wt.create("trace/pr", sha);
    expect(result.worktree?.head).toBe(sha);
    expect(fs.readFileSync(path.join(result.worktree!.path, "review.txt"), "utf8")).toBe("added");
    expect((await wt.create("trace/pr", sha)).ok).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}, 20000);
