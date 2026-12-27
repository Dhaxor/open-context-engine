import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeRecoveryError } from "./recovery-issue";
import { AgentHub } from "./hub";
import { SessionRegistry } from "./registry";
import type { TraceSession } from "./session";
import type { WorktreeManager } from "./worktree";

let dir: string;
const servers: SessionRegistry[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-schedule-"));
  vi.useFakeTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) await server.closeAll();
  rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  let linked = true;
  let branch = "",
    revision = "original",
    settings = "settings",
    transcript = "messages",
    mode = "auto-edit";
  const prompt = vi.fn(async () => {});
  const seen: Array<string | null | undefined> = [];
  const worktrees = {
    assertLinked: async () => {
      if (!linked) throw new WorktreeRecoveryError("missing");
    },
    list: async () => (branch ? [{ main: false, path: "/work", branch }] : []),
    create: async (b: string) => {
      branch = b;
      return { ok: true, worktree: { path: "/work", branch } };
    },
    snapshot: async () => ({ revision }),
    inspectChanges: async () => ({ revision, files: ["index.js"], diff: "", behind: false }),
  };
  function open(enabled = true, reserveModels?: string, toolRates?: string) {
    const server = new SessionRegistry({
      resumeScheduled: enabled,
      toolRates,
      ...(reserveModels && {dailyUSD: 1, reserveUSD: 0.5, reserveModels}),
      taskDir: dir,
      verification: { commands: ["node --version"] },
      worktrees: worktrees as unknown as WorktreeManager,
      build: async ({ scheduled }) => {
        seen.push(scheduled?.conversation);
        const session = {
          ...(reserveModels && {hub:new AgentHub({rates:"trace=1=2"},"base",undefined,"openai")}),
          prompt,
          meta: () => ({ mode }),
          isRunning: () => false,
          recoveryContext: (settings: string) => ({
            settings,
            transcript,
            mode,
            conversation: "conversation-A",
          }),
        } as unknown as TraceSession;
        return { session, settingsKey: settings, close: async () => {} };
      },
    });
    vi.spyOn(server, "verify").mockResolvedValue({ revision, checks: [], passed: true, stale: false });
    servers.push(server);
    return server;
  }
  async function schedule(server: SessionRegistry, durable = true) {
    const entry = await server.create("fixture");
    const info = await server.task("start", entry.id, {
      scheduledAt: Date.now() + 60000,
      goal: "Update the export",
      durable,
    });
    return info.tasks[0].id;
  }
  async function restart(change?: string) {
    const first = open();
    const id = await schedule(first);
    await first.closeAll();
    if (change === "settings") settings = "other";
    if (change === "branch") branch = "trace/other";
    if (change === "checkout") revision = "edited";
    if (change === "mode") mode = "suggest";
    if (change === "conversation") transcript = "newer";
    if (change === "record") {
      const file = join(dir, id + ".json");
      const t = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...t, goal: "Something else" }));
    }
    return { id, server: open() };
  }
  return {
    open,
    schedule,
    restart,
    prompt,
    seen,
    unmount: () => { linked = false; },
    move: () => {
      revision = "edited";
    },
  };
}
test("the writer lease excludes a second server, and refreshes its initially stale view after release", async () => {
  const f = fixture(),
    first = f.open(),
    second = f.open();
  await f.schedule(first);
  await expect(second.restoreSchedules()).rejects.toThrow(/Another Trace/);
  await first.closeAll();
  expect(await second.restoreSchedules()).toBe(1);
  expect(f.seen).toEqual([undefined, "conversation-A"]);
  await vi.advanceTimersByTimeAsync(59999);
  expect(f.prompt).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await second.tasks.settle();
  expect(f.prompt).toHaveBeenCalledOnce();
  expect(second.tasks.list()[0].stage).toBe("ready");
});
test("overdue tasks consume their grant before starting, even if an old queue file is restored", async () => {
  const f = fixture();
  const { id, server } = await f.restart();
  const file = join(dir, id + ".json"),
    previous = readFileSync(file);
  vi.setSystemTime(Date.now() + 61000);
  expect(await server.restoreSchedules()).toBe(1);
  await server.tasks.settle();
  await server.closeAll();
  writeFileSync(file, previous);
  const again = f.open();
  expect(await again.restoreSchedules()).toBe(0);
  await again.tasks.settle();
  expect(f.prompt).toHaveBeenCalledOnce();
});
test.each(["settings", "branch", "checkout", "mode", "conversation", "record"])(
  "a changed %s requires manual review",
  async (change) => {
    const f = fixture();
    const { server } = await f.restart(change);
    expect(await server.restoreSchedules()).toBe(0);
    await vi.advanceTimersByTimeAsync(61000);
    expect(server.tasks.list()[0]).toMatchObject({ stage: "paused", durable: false });
    expect(f.prompt).not.toHaveBeenCalled();
  },
);
test("a checkout lost after restart cannot run when the timer fires", async () => {
  const f = fixture();
  const { server } = await f.restart();
  expect(await server.restoreSchedules()).toBe(1);
  f.unmount();
  await vi.advanceTimersByTimeAsync(61000);
  await server.tasks.settle();
  expect(server.tasks.list()[0]).toMatchObject({ stage: "blocked", durable: false });
  expect(server.verify).not.toHaveBeenCalled();
  expect(f.prompt).not.toHaveBeenCalled();
  await server.closeAll();
  expect(await f.open().restoreSchedules()).toBe(0);
});
test("a refused schedule retains the reason until manual recovery", async () => {
  const f = fixture();
  const { server, id } = await f.restart("checkout");
  expect(await server.restoreSchedules()).toBe(0);
  await server.closeAll();
  const next = f.open();
  expect(await next.restoreSchedules()).toBe(0);
  expect(next.tasks.get(id)).toMatchObject({ stage: "paused", durable: false, recoveryIssue: "changed" });
  await next.task("recover", id, {});
  expect(next.tasks.get(id)?.recoveryIssue).toBeUndefined();
  expect(next.tasks.get(id)?.stage).toBe("paused");
  expect(f.prompt).not.toHaveBeenCalled();
});
test("changing a tool rate revokes an unattended schedule", async () => {
  const f = fixture();
  const first = f.open(true, "trace:openai:base=0.40", "mcp__docs__search=0");
  const id = await f.schedule(first);
  await first.closeAll();
  const next = f.open(true, "trace:openai:base=0.40","mcp__docs__search=0.50");
  expect(await next.restoreSchedules()).toBe(0);
  await vi.advanceTimersByTimeAsync(61000);
  expect(next.tasks.get(id)).toMatchObject({stage:"paused",durable:false});
  expect(f.prompt).not.toHaveBeenCalled();
});
test("changing a model reservation revokes an unattended schedule", async () => {
  const f = fixture();
  const first = f.open(true, "trace:openai:base=0.40");
  const id = await f.schedule(first);
  await first.closeAll();
  const next = f.open(true, "trace:openai:base=0.10");
  expect(await next.restoreSchedules()).toBe(0);
  await vi.advanceTimersByTimeAsync(61000);
  expect(next.tasks.get(id)).toMatchObject({stage:"paused", durable:false});
  expect(f.prompt).not.toHaveBeenCalled();
});

test("a checkout change after recovery blocks before the first model call", async () => {
  const f = fixture();
  const { server } = await f.restart();
  expect(await server.restoreSchedules()).toBe(1);
  f.move();
  await vi.advanceTimersByTimeAsync(61000);
  await server.tasks.settle();
  expect(server.tasks.list()[0]).toMatchObject({ stage: "blocked", durable: false });
  expect(f.prompt).not.toHaveBeenCalled();
});
test.each(["pause", "cancel", "manual"])("%s does not permit automatic recovery", async (action) => {
  const f = fixture(),
    server = f.open();
  const id = await f.schedule(server, action !== "manual");
  if (action !== "manual") await server.task(action, id, {});
  await server.closeAll();
  expect(await f.open().restoreSchedules()).toBe(0);
  await vi.advanceTimersByTimeAsync(61000);
  expect(f.prompt).not.toHaveBeenCalled();
});
test("changing only the target branch also blocks a scheduled run", async () => {
  const f = fixture();
  const { server } = await f.restart();
  expect(await server.restoreSchedules()).toBe(1);
  server.adopt(
    "main",
    { session: {} as TraceSession, close: async () => {} },
    { branch: "main", title: "main", workspace: "/main" },
  );
  await vi.advanceTimersByTimeAsync(61000);
  await server.tasks.settle();
  expect(server.tasks.list()[0]).toMatchObject({ stage: "blocked", durable: false });
  expect(f.prompt).not.toHaveBeenCalled();
});
test("requires server opt-in even if a client requests recovery", async () => {
  const f = fixture(),
    server = f.open(false);
  await expect(f.schedule(server)).rejects.toThrow(/resume-scheduled/);
  expect(await server.restoreSchedules()).toBe(0);
});

async function monitored(durable = false) {
  const f = fixture();
  const server = f.open();
  const entry = await server.create("monitor");
  const scheduledAt = Date.now() + 60000;
  const row = await server.task("start", entry.id, {
    goal: "Make the change",
    scheduledAt,
    durable,
    repeat: { hours: 1, remaining: 2 },
  });
  const id = row.tasks[0].id;
  await vi.advanceTimersByTimeAsync(60001);
  await server.tasks.settle();
  expect(server.tasks.get(id)).toMatchObject({ stage: "queued", monitoring: true, durable });
  expect(f.prompt).toHaveBeenCalledOnce();
  expect(server.reports().warning).toBeUndefined();
  return { f, server, id };
}

test("follow-up checks are bounded and share the revision without model calls", async () => {
  const { f, server, id } = await monitored();
  await vi.advanceTimersByTimeAsync(3600000);
  await server.tasks.settle();
  expect(server.tasks.get(id)).toMatchObject({ stage: "queued", repeat: { remaining: 1 } });
  await vi.advanceTimersByTimeAsync(3600000 * 4);
  await server.tasks.settle();
  expect(server.tasks.get(id)).toMatchObject({ stage: "ready", monitoring: false });
  expect(server.verify).toHaveBeenCalledTimes(3);
  expect(f.prompt).toHaveBeenCalledOnce();
  expect(server.reports().reports[0].attempts).toHaveLength(3);
});

test("recovery runs one overdue check then waits a full interval before the next", async () => {
  const { f, server, id } = await monitored(true);
  await server.closeAll();
  vi.setSystemTime(Date.now() + 10 * 3600000);
  const second = f.open();
  expect(await second.restoreSchedules()).toBe(1);
  await second.tasks.settle();
  expect(second.verify).toHaveBeenCalledOnce();
  expect(second.tasks.get(id)).toMatchObject({ stage: "queued", durable: true, repeat: { remaining: 1 } });
  await second.closeAll();
  const third = f.open();
  expect(await third.restoreSchedules()).toBe(1);
  await vi.advanceTimersByTimeAsync(3599999);
  expect(third.verify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await third.tasks.settle();
  expect(third.tasks.get(id)).toMatchObject({ stage: "ready", durable: false });
  await third.closeAll();
  expect(await f.open().restoreSchedules()).toBe(0);
  expect(f.prompt).toHaveBeenCalledOnce();
});

test.each(["failure", "stale", "moved", "cancel", "pause"])("monitoring stops on %s", async (reason) => {
  const { f, server, id } = await monitored(true);
  if (reason === "moved") f.move();
  if (reason === "cancel" || reason === "pause") await server.task(reason, id, {});
  if (reason === "failure" || reason === "stale")
    vi.mocked(server.verify).mockResolvedValueOnce({
      revision: "original",
      checks: [],
      passed: reason === "stale",
      stale: reason === "stale",
    });
  await vi.advanceTimersByTimeAsync(3600000 * 5);
  await server.tasks.settle();
  expect(server.tasks.get(id)).toMatchObject({
    stage: reason === "cancel" ? "cancelled" : reason === "pause" ? "paused" : "blocked",
    durable: false,
  });
  expect(server.verify).toHaveBeenCalledTimes(["failure", "stale"].includes(reason) ? 2 : 1);
  if (reason !== "cancel") {
    await expect(server.task("resume", id, { goal: "change the task" })).rejects.toThrow(/new task/);
    await server.task("resume", id, {});
    await server.tasks.settle();
    expect(server.tasks.get(id)?.stage).toBe(reason === "moved" ? "blocked" : "queued");
  }
  expect(f.prompt).toHaveBeenCalledOnce();
  await server.closeAll();
  expect(await f.open().restoreSchedules()).toBe(0);
});

test.each([
  null,
  {},
  { hours: 0, remaining: 1 },
  { hours: 1, remaining: 31 },
  { hours: 6, remaining: 2.5 },
  { hours: 1, remaining: 0 },
  { hours: 1, remaining: 1, extra: true },
])("rejects an invalid repeat %j", async (repeat) => {
  const server = fixture().open();
  const entry = await server.create("bad schedule");
  await expect(server.task("start", entry.id, { goal: "test", repeat: repeat as any })).rejects.toThrow(
    /follow-up/,
  );
  expect(server.tasks.list()).toHaveLength(0);
});
