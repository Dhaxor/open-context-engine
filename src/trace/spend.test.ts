import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DailySpend } from "./spend";
import { TaskQueue, type TaskHost } from "./tasks";
import { AgentHub } from "./hub";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-spend-"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});
const spec = {
  session: "one",
  branch: "trace/one",
  workspace: "one",
  title: "test",
  goal: "fix",
  limit: 1,
  budget: 10000,
};
function build(usd: number | undefined = 0.1) {
  const hub = new AgentHub({ rates: "trace=1=2,ollama=3=5" }, "test");
  const host: TaskHost = {
    session: {
      hub,
      isRunning: () => false,
      interrupt: vi.fn(),
      prompt: vi.fn(async (_q, opts) => {
        opts.beforeModelCall();
        opts.onUsage(50);
        opts.onPrice(usd);
      }),
    } as any,
    review: async () => ({ revision: "test", files: ["widget.ts"] }),
    verify: vi.fn(async (revision) => ({
      revision,
      checks: [{ name: "SECRET=private npm test", passed: true, output: "", duration: 1 }],
      passed: true,
      stale: false,
    })),
    assess: vi.fn(async (_agent, _goal, _rev, _signal, meter) => {
      meter.before();
      meter.record(100, false, 0.2);
      return "reviewed";
    }),
  };
  return host;
}
describe("Autopilot spending", () => {
  it("shares UTC totals across processes and forgets no charge at restart", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T23:59:00Z"));
    const a = new DailySpend(dir, 1);
    const b = new DailySpend(dir, 1);
    a.record(0.75);
    b.record(0.25);
    expect(() => a.check()).toThrow(/Daily project/);
    expect(new DailySpend(dir, 1).status()).toMatchObject({ day: "2026-12-31", spent: 1 });
    vi.setSystemTime(new Date("2027-01-01T00:00:01Z"));
    expect(a.status()).toMatchObject({ spent: 0, day: "2027-01-01" });
    b.record(undefined);
    expect(() => a.check()).toThrow(/Missing usage/);
  });
  it("charges reviewer separately and stops before certification", async () => {
    const q = new TaskQueue(dir, 2, 2);
    const t = q.enqueue(build(), { ...spec, maxUSD: 0.25, reviewer: "ollama:x" });
    await q.settle();
    expect(t.stage).toBe("blocked");
    expect(t.revision).toBeUndefined();
    expect(t.tokens).toBe(150);
    expect(t.detail).toMatch(/Task cost limit/);
    expect(q.spending!.status().spent).toBeCloseTo(0.3);
    const reports = new TaskQueue(dir).history.list();
    expect(reports.reports[0].charges).toMatchObject({
      primary: { usd: 0.1, calls: 1 },
      review: { usd: 0.2, calls: 1 },
    });
    expect(JSON.stringify(reports)).not.toContain("private");
  });
  it("rejects an unpriced reviewer before scheduling work", () => {
    const q = new TaskQueue(dir, 1, 0.25);
    expect(() => q.enqueue(build(), { ...spec, reviewer: "acp" })).toThrow(/--rates/);
    expect(q.list()).toEqual([]);
  });
  it("charges concurrent responses even when the earlier response has stopped the queue", async () => {
    const q = new TaskQueue(dir, 2, 0.3);
    let n = 0,
      resume!: () => void;
    const rendezvous = new Promise<void>((resolve) => {
      resume = resolve;
    });
    for (const name of ["one", "two"]) {
      const host = build();
      host.session.prompt = async (_q, opts) => {
        opts!.beforeModelCall!();
        if (++n === 2) resume();
        await rendezvous;
        opts!.onPrice!(0.4);
      };
      q.enqueue(host, { ...spec, session: name, workspace: name });
    }
    await q.settle();
    expect(q.spending!.status().spent).toBeCloseTo(0.8);
    expect(q.list().map((t) => t.stage)).toEqual(["blocked", "blocked"]);
    expect(() => new TaskQueue(dir, 1, 0.3).enqueue(build(), { ...spec, session: "three" })).toThrow(
      /Daily project/,
    );
  });
  it.each(["str-replace", "run-command", "read-file"])(
    "rechecks daily usage before %s even if the tool has no dispatch charge",
    async (tool) => {
      const q = new TaskQueue(dir, 2, 1);
      const other = new DailySpend(dir, 1);
      const host = build();
      const dispatch = vi.fn();
      host.session.prompt = async (_q, o) => {
        o!.beforeModelCall!();
        o!.onPrice!(0.06);
        // A second server finishes between this model response and a tool invocation.
        other.record(undefined);
        o!.beforeToolDispatch!(tool);
        dispatch();
      };
      const t = q.enqueue(host, spec);
      await q.settle();
      expect(dispatch).not.toHaveBeenCalled();
      expect(t.stage).toBe("blocked");
      expect(t.detail).toMatch(/Missing usage/);
      expect(t.toolCharges).toBeUndefined();
      expect(q.spending!.status()).toMatchObject({ spent: 0.06, unknown: true });
    },
  );
  it("uses the reviewer rate and preserves the active agent", async () => {
    const hub = build().session.hub!;
    expect(hub.price(1_000_000, 1_000_000, "ollama:x")).toBe(8);
    expect(hub.price(1_000_000, 1_000_000)).toBe(3);
    expect(hub.price(-1, 2)).toBeUndefined();
    expect(hub.price(0, 0)).toBeUndefined();
    vi.spyOn(hub, "caller").mockReturnValue({
      call: async () => ({
        text: "ok",
        usage: { inputTokens: 100, outputTokens: 200 },
        toolCalls: [],
        stopReason: "stop",
      }),
    });
    const record = vi.fn();
    expect(await hub.consult("ollama:x", "check", undefined, { before: vi.fn(), record })).toBe("ok");
    expect(record).toHaveBeenCalledWith(300, false, 0.0013);
  });
  it("blocks a missing usage response and prevents retries after restart", async () => {
    const q = new TaskQueue(dir, 2, 1);
    const host = build();
    host.session.prompt = async (_q, opts) => opts!.onPrice!(undefined);
    const t = q.enqueue(host, spec);
    await q.settle();
    expect(t.detail).toMatch(/Missing usage/);
    expect(host.verify).not.toHaveBeenCalled();
    expect(() => new TaskQueue(dir, 2, 1).enqueue(build(), { ...spec, session: "other" })).toThrow(
      /Missing usage/,
    );
  });
});
describe("project request reservations", () => {
  it("rejects invalid or unbounded reservation settings", () => {
    expect(() => new TaskQueue(dir, 1, undefined, undefined, 0.1)).toThrow(/daily-usd/);
    for (const invalid of [0, -1, 2, NaN, Infinity])
      expect(() => new DailySpend(dir, 1, invalid)).toThrow(/reserve-usd/);
  });
  it("reserves atomically across workers and settles actual usage even above the hold", () => {
    const a = new DailySpend(dir, 1, 0.6),
      b = new DailySpend(dir, 1, 0.6);
    const reservation = a.reserve();
    expect(b.status()).toMatchObject({ held: 0.6, spent: 0 });
    expect(() => b.reserve()).toThrow(/Insufficient/);
    a.record(0.4, reservation);
    const second = b.reserve();
    expect(a.status()).toMatchObject({ held: 0.6, spent: 0.4 });
    b.record(0.75, second);
    expect(a.status()).toMatchObject({ held: 0, spent: 1.15 });
    expect(() => a.reserve()).toThrow(/Daily project/);
  });
  it("retains unanswered holds on restart, resets at midnight and charges late responses", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T23:59:00Z"));
    const a = new DailySpend(dir, 1, 1);
    const hold = a.reserve();
    const b = new DailySpend(dir, 1, 1);
    expect(() => b.reserve()).toThrow(/Insufficient/);
    vi.setSystemTime(new Date("2027-01-01T00:00:01Z"));
    expect(b.status()).toMatchObject({ day: "2027-01-01", held: 0 });
    a.record(0.12, hold);
    expect(b.status()).toMatchObject({ spent: 0.12, held: 0 });
  });
  it("never releases another worker's hold on an unpriced response", () => {
    const a = new DailySpend(dir, 1, 0.3);
    const one = a.reserve();
    a.reserve();
    a.record(undefined, one);
    expect(a.status()).toMatchObject({ held: 0.3, unknown: true });
    expect(() => a.reserve()).toThrow(/Missing usage/);
  });
  it("stops a second task before its request and leaves the first free to finish", async () => {
    const q = new TaskQueue(dir, 2, 1, undefined, 0.7);
    let release!: () => void, ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = build(),
      other = build();
    let calls = 0;
    first.session.prompt = async (_q, opts) => {
      opts!.beforeModelCall!();
      calls++;
      ready();
      await done;
      opts!.onUsage!(10);
      opts!.onPrice!(0.2);
    };
    other.session.prompt = async (_q, opts) => {
      opts!.beforeModelCall!();
      calls++;
    };
    q.enqueue(first, spec);
    await started;
    const task = q.enqueue(other, { ...spec, session: "other", branch: "trace/other", workspace: "other" });
    try {
      await vi.waitFor(() => expect(task.detail).toMatch(/Insufficient/));
    } finally {
      release();
      await q.settle();
    }
    expect(calls).toBe(1);
    expect(q.spending!.status()).toMatchObject({ held: 0, spent: 0.2 });
    expect(other.verify).not.toHaveBeenCalled();
  });
  it("reserves separately before the reviewer sends a request", async () => {
    const q = new TaskQueue(dir, 1, 1, undefined, 0.8);
    const host = build(0.31);
    const t = q.enqueue(host, { ...spec, reviewer: "ollama:x" });
    await q.settle();
    expect(t.detail).toMatch(/Insufficient/);
    expect(q.spending!.status()).toMatchObject({ held: 0, spent: 0.31 });
  });
});

describe("Model-specific spending", () => {
  it("migrates old holds and combines fallback, family and exact amounts across processes", () => {
    const db = new (require("better-sqlite3"))(join(dir, "spend.sqlite"));
    db.exec("CREATE TABLE holds(id TEXT PRIMARY KEY,day TEXT NOT NULL,amount REAL NOT NULL)");
    db.prepare("INSERT INTO holds VALUES('existing',?,0.1)").run(new Date().toISOString().slice(0, 10));
    db.close();
    const a = new DailySpend(dir, 1, 0.2, "trace=0.3,trace:openai:base=0.4");
    const b = new DailySpend(dir, 1, 0.2);
    const base = a.reserve("trace:openai:base");
    a.reserve("trace:openai:other");
    b.reserve("ollama:tag");
    expect(() => b.reserve("ollama:tag")).toThrow(/Insufficient/);
    expect(b.status().reservations).toEqual([
      { key: "trace:openai:base", usd: 0.4 },
      { key: "trace:openai:other", usd: 0.3 },
      { key: "ollama:tag", usd: 0.2 },
      { key: "unattributed", usd: 0.1 },
    ]);
    a.record(0.05, base);
    expect(b.status().held).toBeCloseTo(0.6);
  });
  it("never treats a blank price as free", () => {
    expect(() => new AgentHub({ rates: "trace= =0" }, "base")).toThrow(/rates/);
    expect(() => new AgentHub({ rates: "trace=0= " }, "base")).toThrow(/rates/);
  });
  it("rejects invalid override settings without making any requests", () => {
    for (const value of ["", "trace=0", "x=2", "x=NaN", "=0.5", "bad key=0.5", "x=0.1,x=0.2", "x=1=2"])
      expect(() => new DailySpend(dir, 1, 0.1, value)).toThrow(/reserve-models/);
    expect(() => new DailySpend(dir, 1, undefined, "x=0.1")).toThrow(/reserve-usd/);
    expect(() => new TaskQueue(dir, 1, undefined, undefined, undefined, "x=0.1")).toThrow(/reserve-usd/);
  });
  it("matches concurrent requests by identity and retains an unanswered retry across restart", async () => {
    const host = build();
    const key = "trace:openai:deep";
    const q = new TaskQueue(dir, 1, 2, undefined, 0.2, key + "=0.6");
    host.session.prompt = async (_query, opts) => {
      const a = {},
        b = {};
      opts!.beforeModelCall!(key, a);
      opts!.beforeModelCall!("trace:openai:small", b);
      opts!.onPrice!(0.15, "delegate", a);
      expect(q.spending!.status().held).toBeCloseTo(0.2);
      opts!.beforeModelCall!(key, {});
      opts!.onPrice!(0.05, "primary", b);
    };
    const task = q.enqueue(host, spec);
    await q.settle();
    expect(task.stage).toBe("ready");
    const reopened = new TaskQueue(dir, 1, 2);
    expect(reopened.spending!.status()).toMatchObject({ held: 0.6, spent: 0.2 });
    expect(reopened.history.list().reports[0].models).toEqual([
      { key, calls: 1, unknown: 0, usd: 0.15 },
      { key: "trace:openai:small", calls: 1, unknown: 0, usd: 0.05 },
    ]);
  });
  it("blocks an unpriced routed tier before a metered provider call", async () => {
    const q = new TaskQueue(dir, 1, 1, undefined, 0.5);
    const host = build();
    host.session.hub = new AgentHub({ rates: "trace:openai:base=1=2" }, "base", undefined, "openai");
    let sent = false;
    host.session.prompt = async (_q, opts) => {
      opts!.beforeModelCall!("trace:openai:deep", {});
      sent = true;
    };
    const task = q.enqueue(host, spec);
    await q.settle();
    expect(task.detail).toMatch(/Missing model price/);
    expect(sent).toBe(false);
    expect(q.spending!.status().held).toBe(0);
  });
});
describe("task tool charges", () => {
  const key = "mcp__docs__search";
  const queue = (rates?: string, limit?: number) =>
    new TaskQueue(dir, 2, limit, undefined, undefined, undefined, rates);
  it("requires exact names and distinguishes a free rate from a missing price", () => {
    expect(queue(key + "=0,web-search=0.005,run-command=1").toolRates.map((r) => r.usd)).toEqual([
      0, 0.005, 1,
    ]);
    for (const value of [
      "",
      key + "=",
      key + "= ",
      key + "=-1",
      key + "=1e6",
      key + "=NaN",
      key + "=1=2",
      "*=1",
      key + "=0," + key + "=1",
      "mcp__s__a\n=1",
      "read-file=1",
      key + "=0.000000001",
    ])
      expect(() => queue(value)).toThrow(/tool-rates/);
  });
  it("shares the daily allowance with outstanding model holds across journals and UTC days", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T23:59:59Z"));
    const a = new DailySpend(dir, 1, 0.5),
      b = new DailySpend(dir, 1, 0.5);
    const hold = a.reserve("trace");
    const rate = { key, usd: 0.4 };
    b.debitTool(rate);
    expect(() => a.debitTool(rate)).toThrow(/Insufficient daily/);
    expect(() => b.reserve("trace")).toThrow(/Insufficient/);
    expect(new DailySpend(dir, 1).status()).toMatchObject({
      spent: 0.4,
      held: 0.5,
      toolCharges: [{ ...rate, calls: 1 }],
    });
    a.record(0.2, hold);
    b.debitTool(rate);
    expect(a.status().spent).toBeCloseTo(1);
    expect(a.status().toolCharges).toEqual([{ key, usd: 0.8, calls: 2 }]);
    vi.advanceTimersByTime(2000);
    expect(a.status().spent).toBe(0);
    expect(a.status().toolCharges).toBeUndefined();
    b.record(undefined);
    expect(() => a.debitTool(rate)).toThrow(/Missing usage/);
  });
  it("applies the task ceiling before dispatch, leaves no rejected charge and saves a separate breakdown", async () => {
    const q = queue(key + "=0.15,web-search=0");
    const host = build();
    const dispatched: string[] = [];
    host.session.prompt = async (_q, o) => {
      o!.beforeModelCall!();
      o!.onPrice!(0.1);
      for (const name of ["web-search", key, key]) {
        o!.beforeToolDispatch!(name);
        dispatched.push(name);
      }
    };
    const t = q.enqueue(host, { ...spec, maxUSD: 0.32 });
    await q.settle();
    expect(t.detail).toMatch(/Insufficient task/);
    expect(t.stage).toBe("blocked");
    expect(dispatched).toEqual(["web-search", key]);
    const report = queue().history.list().reports[0];
    expect(report.cost).toBeCloseTo(0.25);
    expect(report.models).toMatchObject([{ key: "trace", usd: 0.1, calls: 1 }]);
    expect(report.toolCharges).toEqual([
      { key: "web-search", calls: 1, usd: 0 },
      { key, calls: 1, usd: 0.15 },
    ]);
    expect(host.verify).not.toHaveBeenCalled();
  });
  it("allows one of two competing workers to dispatch with a shared allowance", async () => {
    const q = queue(key + "=0.6", 1);
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    let queued = 0,
      started = 0;
    for (const name of ["a", "b"]) {
      const host = build();
      host.session.prompt = async (_q, o) => {
        o!.beforeModelCall!();
        o!.onPrice!(0.01);
        if (++queued === 2) release();
        await both;
        o!.beforeToolDispatch!(key);
        started++;
      };
      q.enqueue(host, { ...spec, session: name, branch: "trace/" + name, workspace: name });
    }
    await q.settle();
    expect(started).toBe(1);
    expect(
      q
        .list()
        .map((t) => t.stage)
        .sort(),
    ).toEqual(["blocked", "ready"]);
    expect(q.spending!.status().spent).toBeCloseTo(0.62);
  });
  it.each(["daily", "task", "rate", "none"])(
    "handles missing external prices for %s limits",
    async (mode) => {
      const q = queue(mode === "rate" ? "run-command=0" : undefined, mode === "daily" ? 1 : undefined);
      const host = build();
      let ran = false;
      host.session.prompt = async (_q, o) => {
        o!.beforeToolDispatch!("read-file");
        o!.beforeToolDispatch!(key);
        ran = true;
      };
      const t = q.enqueue(host, { ...spec, maxUSD: mode === "task" ? 1 : undefined });
      await q.settle();
      expect(ran).toBe(mode === "none");
      if (!ran) expect(t.detail).toContain("--tool-rates");
      expect(t.toolCharges).toBeUndefined();
    },
  );
});
