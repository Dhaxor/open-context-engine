import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialAlerts, AlertQueue, readAlerts, silent, alertSignals, type AlertSignal } from "./alerts";
import { AlertStore } from "./desktop/layout-store";
import { inboxItems } from "./inbox";

const now = Date.UTC(2026, 4, 6, 12);
const options = { ...initialAlerts, mode: "all" as const };
function pulse(type: AlertSignal["type"], session = "s", stamp = type as string): AlertSignal {
  return { project: 1, session, type, stamp };
}
function testQueue() {
  const q = new AlertQueue();
  q.poll([], options, false, now);
  return (rows: AlertSignal[], delay = 0, focused = false, s = options as typeof initialAlerts) =>
    q.poll(rows, s, focused, now + delay);
}
const approval = pulse("approval"),
  active = pulse("running"),
  blocked = pulse("blocked"),
  review = pulse("review"),
  done = pulse("finished");
describe("private alerts", () => {
  it("validates saved modes, strips unknown fields and persists only a fixed profile file", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-alerts-"));
    try {
      const store = new AlertStore(dir);
      expect(store.read()).toBeNull();
      expect(store.save(JSON.stringify({ ...options, detail: "private file name" }))).toBe(true);
      expect(readAlerts(store.read())).toEqual(options);
      expect(readFileSync(join(dir, "studio-alerts.json"), "utf8")).not.toContain("private");
      for (const bad of [
        false,
        "{",
        JSON.stringify({ ...options, quiet: null }),
        JSON.stringify({ ...options, snooze: -1 }),
        JSON.stringify({ ...options, mode: "true" }),
        JSON.stringify({ ...options, quiet: { start: "25:00", end: "7:05" } }),
        " ".repeat(385),
      ])
        expect(store.save(bad)).toBe(false);
      expect(readAlerts(store.read())).toEqual(options);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("respects inclusive local start and exclusive end across midnight", () => {
    const at = (n: number, m = 0) => new Date(2026, 2, 15, n, m).getTime();
    const quiet = { ...options, quiet: { start: "22:00", end: "07:30" } };
    for (const hour of [22, 23, 0, 5, 7]) expect(silent(quiet, at(hour))).toBe(true);
    for (const hour of [8, 12, 21]) expect(silent(quiet, at(hour))).toBe(false);
    expect(silent(quiet, at(7, 30))).toBe(false);
    expect(silent({ ...quiet, quiet: { start: "09:00", end: "13:00" } }, at(12))).toBe(true);
  });
  it("leaves old results and a restored conversation quiet, even in a background window", () => {
    const q = new AlertQueue();
    expect(q.poll([review], options, false, now)).toBeUndefined();
    expect(q.poll([review, pulse("finished", "restored")], options, false, now + 60_000)).toBeUndefined();
  });
  it("does not notify when focused or disabled", () => {
    const poll = testQueue();
    expect(poll([active])).toBeUndefined();
    expect(poll([approval], 100, true)).toBeUndefined();
    expect(poll([approval], 10_000, false)).toBeUndefined();
    expect(poll([blocked], 20_000, false, initialAlerts)).toBeUndefined();
    expect(poll([review], 30_000, false, { ...options, mode: "decisions" })).toBeUndefined();
  });
  it("forgets pending notifications while off and uses a fresh baseline when re-enabled", () => {
    const poll = testQueue();
    expect(poll([review])).toBeDefined();
    expect(poll([approval], 10, false, { ...options, snooze: now + 2000 })).toBeUndefined();
    expect(poll([], 20, false, initialAlerts)).toBeUndefined();
    expect(poll([approval, blocked], 3000)).toBeUndefined();
    expect(poll([active], 3001)).toBeUndefined();
    expect(poll([review], 3002)?.title).toContain("review");
  });
  it("groups simultaneous alerts and escalates a new decision immediately", () => {
    const poll = testQueue();
    const batch = poll([review, pulse("blocked", "z")]);
    expect(batch?.title).toContain("2 updates");
    expect(batch?.target).toBeUndefined();
    expect(poll([approval], 1)?.target).toEqual({ project: 1, session: "s" });
    expect(poll([approval], 120_000)).toBeUndefined();
    expect(poll([approval], 605_000)?.title).toContain("approval");
    expect(poll([approval], 1_500_000)).toBeUndefined();
  });
  it("does not send a reminder when disabled, or for resolved decisions", () => {
    const poll = testQueue();
    expect(poll([approval])).toBeDefined();
    expect(poll([approval], 610_000, false, { ...options, remind: false })).toBeUndefined();
    expect(poll([active], 1_200_000)).toBeUndefined();
    expect(poll([], 2_000_000)).toBeUndefined();
  });
  it("replaces superseded results during snooze and forgets removed tasks", () => {
    const poll = testQueue();
    const settings = { ...options, snooze: now + 3_000 };
    expect(poll([approval, pulse("review", "old")], 0, false, settings)).toBeUndefined();
    expect(poll([blocked], 1_000, false, settings)).toBeUndefined();
    expect(poll([blocked], 3_000, false, settings)?.title).toContain("attention");
    expect(poll([blocked], 5_000)).toBeUndefined();
    expect(poll([review], 6_000)).toBeUndefined();
    expect(poll([review], 19_000)?.title).toContain("ready");
  });
  it("follows the task to the correct project without copying its text", () => {
    const sessions = [
      { id: "s", status: "ready", running: false, turn: 2, createdAt: "now", title: "secret-file.ts" },
    ] as any;
    const rows = inboxItems(4, sessions, [
      {
        id: "t",
        session: "s",
        attached: true,
        stage: "paused",
        awaitingCriteria: true,
        title: "secret task",
        detail: "secret log",
        log: [],
      },
    ] as any);
    expect(rows[0]).toMatchObject({ kind: "approval", detail: "Review acceptance criteria" });
    const signals = alertSignals(4, sessions, rows);
    expect(signals.length).toBe(1);
    const notification = testQueue()(signals);
    expect(notification?.target).toEqual({ project: 4, session: "s", task: "t" });
    expect(JSON.stringify([signals, notification])).not.toContain("secret");
  });
  it("catches a short turn and skips an interrupted one", () => {
    const poll = testQueue(),
      first = { id: "s", turn: 1, status: "ready", running: false };
    const snapshot = (turn: number, event = "turn") =>
      alertSignals(0, [{ ...first, turn, attention: { seq: turn, event } } as any], []);
    expect(poll(snapshot(1))).toBeUndefined();
    expect(poll(snapshot(2), 2)?.title).toContain("finished");
    expect(poll(snapshot(3, "interrupted"), 30_000)).toBeUndefined();
    expect(poll(snapshot(4, "error"), 50_000)?.title).toContain("attention");
  });
  it("sends a single completed turn after progress", () => {
    const poll = testQueue();
    expect(poll([active])).toBeUndefined();
    expect(poll([done], 3_000)?.title).toContain("finished");
    expect(poll([done], 50_000)).toBeUndefined();
  });
});
