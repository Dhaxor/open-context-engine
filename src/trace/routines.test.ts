import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskWriter } from "./scheduler";
import { RoutineError, type Routine, type RoutineSpec, type RoutineAction } from "./routines";
const hour = 3600000;
const spec: RoutineSpec = {
  name: "Fix parser",
  goal: "Exercise the parser",
  hours: 6,
  runs: 3,
  limit: 1,
  budget: 10000,
  durable: true,
};
let dir: string;
let writer: TaskWriter;
let binding: string;
let finished: ((pass: boolean) => void)[];
let launches: Routine[];
let unavailable: string | undefined;
let custom: ((r: Routine, guard: () => void) => Promise<void>) | undefined;
function open(recover = true, enabled = true) {
  writer = new TaskWriter(dir);
  writer.routines.open(
    {
      unavailable: () => unavailable,
      context: () => ({
        branch: "main",
        model: "fixture",
        mode: "suggest",
        priced: true,
        resume: enabled,
        binding,
        checks: ["node --test"],
        plugins: [],
      }),
      launch: async (r, guard, finish) => {
        guard();
        launches.push(r);
        finished.push(finish);
        await custom?.(r, guard);
      },
    },
    recover,
  );
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-routines-"));
  binding = "a".repeat(64);
  launches = [];
  unavailable = undefined;
  finished = [];
  custom = undefined;
  vi.useFakeTimers();
  open();
});
afterEach(async () => {
  await writer.routines.stop();
  writer.close();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});
const manage = (c?: RoutineAction) => writer.routines.manage(c);
function create(extra: Partial<RoutineSpec> = {}) {
  const p = manage({ op: "preview", spec: { ...spec, ...extra } }).proposal!;
  return manage({ op: "confirm", ticket: p.ticket }).rows[0];
}
const control = (op: "pause" | "resume" | "run" | "cancel" | "remove", r = manage().rows[0]) =>
  manage({ op, id: r.id, ticket: r.ticket }).rows[0];
async function restart(recover = true) {
  await writer.routines.stop();
  writer.close();
  open(recover);
}
describe("recurring implementation", () => {
  it("issues each occurrence once, waits for completion and skips missed intervals", async () => {
    create({ first: Date.now() + hour });
    await vi.advanceTimersByTimeAsync(hour - 1);
    expect(launches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(launches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * hour);
    expect(launches).toHaveLength(1);
    finished[0](true);
    expect(manage().rows[0].next).toBe(Date.now() + 6 * hour);
    await vi.advanceTimersByTimeAsync(6 * hour);
    expect(launches).toHaveLength(2);
    finished[0](true);
    expect(manage().rows[0].state).toBe("running");
    finished[1](true);
    control("run");
    await writer.routines.tick();
    finished[2](true);
    expect(manage().rows[0]).toMatchObject({ state: "complete", used: 3 });
    expect(new Set(launches.map((r) => r.session)).size).toBe(3);
    await vi.advanceTimersByTimeAsync(7 * hour);
    expect(launches).toHaveLength(3);
    control("remove");
    expect(manage().rows).toHaveLength(0);
  });
  it("uses exact one-time previews and rejects changed bindings and invalid inputs", () => {
    for (const extra of [
      { hours: 2 },
      { runs: 31 },
      { first: Date.now() - 1 },
      { goal: "" },
      { maxUSD: -1 },
      { commands: ["no"] },
      { budget: 0 },
    ]) {
      expect(() => create(extra as any)).toThrow();
    }
    const p = manage({ op: "preview", spec }).proposal!;
    binding = "b".repeat(64);
    expect(() => manage({ op: "confirm", ticket: p.ticket })).toThrow(/changed/);
    binding = "a".repeat(64);
    expect(() => manage({ op: "confirm", ticket: p.ticket })).toThrow(/expired/);
    const other = manage({ op: "preview", spec }).proposal!;
    vi.setSystemTime(Date.now() + 120000);
    expect(() => manage({ op: "confirm", ticket: other.ticket })).toThrow(/expired/);
    const r = create();
    control("pause", r);
    expect(() => control("run", r)).toThrow(/changed/);
    binding = "b".repeat(64);
    expect(() => control("resume")).toThrow(/settings/);
  });
  it.each([true, false])("restart opt-in is checked per routine and launch (flag %s)", async (flag) => {
    create({ durable: false, first: Date.now() + hour });
    create({ first: Date.now() + hour });
    await restart(flag);
    vi.setSystemTime(Date.now() + 24 * hour);
    await writer.routines.tick();
    expect(launches.length).toBe(flag ? 1 : 0);
    if (flag) finished[0](true);
    expect(manage().rows[1].state).toBe("paused");
    await writer.routines.tick();
    expect(launches.length).toBe(flag ? 1 : 0);
  });
  it("cannot replay an issued slot after a crash or rearm a cancelled series", async () => {
    create();
    await writer.routines.tick();
    await restart();
    expect(manage().rows[0]).toMatchObject({ used: 1, state: "paused" });
    await writer.routines.tick();
    expect(launches.length).toBe(1);
    control("resume");
    await writer.routines.tick();
    expect(launches[1].used).toBe(2);
    control("cancel");
    finished[1](true);
    await restart();
    expect(manage().rows[0].state).toBe("cancelled");
    expect(() => control("resume")).toThrow();
  });
  it("halts the series on a changed launch binding, failed checks or operator pause", async () => {
    create();
    binding = "b".repeat(64);
    await writer.routines.tick();
    expect(launches).toHaveLength(0);
    binding = "a".repeat(64);
    control("resume");
    await writer.routines.tick();
    finished[0](false);
    expect(manage().rows[0].state).toBe("paused");
    control("resume");
    control("run");
    await writer.routines.tick();
    control("pause");
    finished[1](true);
    expect(manage().rows[0]).toMatchObject({ state: "paused", used: 2 });
  });
  it("does not use a run while capacity or daily spending prevents work", async () => {
    create();
    unavailable = "No session slots";
    await writer.routines.tick();
    expect(manage().rows[0]).toMatchObject({ state: "paused", used: 0, detail: unavailable });
    expect(launches).toHaveLength(0);
    unavailable = undefined;
    control("resume");
    await writer.routines.tick();
    expect(launches[0].used).toBe(1);
  });
  it("rejects a stale cancellation after dispatch without interrupting the active run", async () => {
    const waiting = create();
    await writer.routines.tick();
    expect(() => control("cancel", waiting)).toThrow(/changed/);
    finished[0](true);
    expect(manage().rows[0]).toMatchObject({ state: "waiting", used: 1 });
  });
  it("serializes dispatch and guards cancellation while a checkout is being built", async () => {
    let proceed!: () => void;
    const gate = new Promise<void>((yes) => {
      proceed = yes;
    });
    const sent = vi.fn();
    custom = async (_r, guard) => {
      await gate;
      guard();
      sent();
    };
    create();
    const a = writer.routines.tick(),
      b = writer.routines.tick();
    await Promise.resolve();
    expect(launches).toHaveLength(1);
    control("cancel");
    proceed();
    await Promise.all([a, b]);
    expect(sent).not.toHaveBeenCalled();
    expect(manage().rows[0].state).toBe("cancelled");
  });
  it("avoids exposing underlying checkout failures and preserves operator messages", async () => {
    custom = async () => {
      throw Error("sensitive path");
    };
    create();
    await writer.routines.tick();
    expect(manage().rows[0].detail).not.toContain("sensitive");
    custom = async () => {
      throw new RoutineError("No slot");
    };
    control("resume");
    control("run");
    await writer.routines.tick();
    expect(manage().rows[0].detail).toBe("No slot");
  });
});
