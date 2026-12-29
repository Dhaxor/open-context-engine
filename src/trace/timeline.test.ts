import { describe, it, expect } from "vitest";
import { reduce, initialState } from "./view-model";
import type { TraceEvent } from "./protocol";
import type { Task } from "./tasks";
import { timeline, frameAt, currentRoute } from "./timeline";

function fold(events: TraceEvent[], replayed = false) {
  return events.reduce(
    (s, event, n) =>
      reduce(s, {
        type: "event",
        envelope: {
          seq: n + 1,
          ts: new Date((n + 1) * 1000).toISOString(),
          sessionId: "example",
          event,
          ...(replayed ? { replayed: true } : {}),
        },
      }),
    initialState,
  );
}
const events: TraceEvent[] = [
  { type: "turn_start", turn: 1, prompt: "Fix the report" },
  { type: "plan", steps: [{ step: "Review currency", status: "in_progress" }] },
  { type: "tool_call", call: { id: "read", name: "read-file", arguments: { path: "rates.ts" } } },
  { type: "tool_result", id: "read", name: "read-file", chars: 12, ok: true },
  {
    type: "approval_request",
    request: {
      id: "q",
      title: "one",
      kind: "edit",
      risk: 0.5,
      preview: "private preview",
      call: { id: "c", name: "edit", arguments: { input: "private argument" } },
    },
  },
  { type: "approval_resolved", id: "q", decision: "deny" },
  { type: "retry", attempt: 1, delayMs: 500, reason: "model unavailable" },
  { type: "edit", edit: { id: "f", path: "report.ts", kind: "create", diff: "+ report" } },
  { type: "text", text: "Ready" },
  { type: "text", text: " now" },
  {
    type: "checkpoint",
    checkpoint: {
      turn: 1,
      ts: new Date(11000).toISOString(),
      hash: "abc",
      short: "abc",
      prev: "",
      seq: 1,
      filesTouched: 1,
      label: "First",
    },
  },
];
describe("Trace timeline", () => {
  it("preserves decisions, earlier evidence, independent edit times and a real checkpoint without replaying commands", () => {
    const raw = fold(events);
    const view = timeline(raw);
    expect(view.map((e) => e.title)).toEqual([
      "Fix the report",
      "Plan updated",
      "read-file · rates.ts",
      "Approval requested · edit",
      "Denied",
      "Retry 1",
      "Created report.ts",
      "Agent response",
      "Checkpoint abc",
    ]);
    expect(view.map((e) => e.at)).toEqual([1000, 2000, 3000, 5000, 6000, 7000, 8000, 9000, 11000]);
    expect(view[7].description).toBe("Ready now");
    expect(JSON.stringify(view)).not.toMatch(/private/);
    const denied = frameAt(view, 4);
    expect(denied.edits.size).toBe(0);
    expect(denied.sources.get("rates.ts")).toBe(2);
    expect(denied.before).toBeUndefined();
    expect(denied.after).toBe(8);
    expect(frameAt(view, 8).edits.get("report.ts")).toBe(6);
    expect(frameAt(view, 8).before).toBe(8);
    expect(timeline(raw)[0]).toBe(view[0]);
    expect(raw.turns[0].blocks.map((b) => b.kind)).toEqual(["tool", "edit", "text"]);
  });
  it("keeps live work, failed checks and repairs ordered by time, tied to the checked revision", () => {
    const task = {
      title: "Repair",
      goal: "Fix the report",
      stage: "ready",
      detail: "Review required",
      revision: "new",
      log: [
        { time: 500, stage: "queued", detail: "waiting" },
        { time: 4400, stage: "repairing", detail: "retry" },
        { time: 12000, stage: "ready", detail: "review" },
      ],
      checks: [{ name: "Unit", passed: true, duration: 8 }],
      attempts: [
        {
          at: 4300,
          revision: "old",
          passed: false,
          checks: [{ name: "Unit", duration: 7, passed: false }],
          files: 2,
        },
        {
          at: 11900,
          revision: "new",
          passed: true,
          checks: [{ name: "Unit", duration: 8, passed: true }],
          files: 1,
        },
      ],
      acceptance: {
        baseline: true,
        criteria: [{ label: "Proof was reviewed", kind: "review" }],
        result: {
          revision: "new",
          changes: ["fixed"],
          proofs: [{ state: "confirmed", detail: "looks good" }],
        },
      },
    } as Task;
    const { steps, active, verified } = currentRoute(fold(events).turns[0], task);
    expect(steps.goal?.title).toBe("Task · Repair");
    expect(steps.checks?.title).toBe("Run 2 · Passed");
    expect(verified).toBe(true);
    expect(active).toBe("result");
    const changed = currentRoute(undefined, {
      ...task,
      stage: "blocked",
      checks: undefined,
      revision: undefined,
    });
    expect(changed.steps.checks).toBeUndefined();
    expect(changed.verified).toBe(false);
    const items = timeline(fold(events), task);
    expect(items[0].kind).toBe("goal");
    const failed = items.findIndex((e) => e.revision === "old");
    expect(items[failed].status).toBe("error");
    expect(items[failed + 1].kind).toBe("repair");
    expect(items.at(-1)).toMatchObject({ title: "Ready for review", revision: "new" });
    expect(items.find((e) => e.title === "Proof was reviewed")).toMatchObject({
      kind: "decision",
      description: "confirmed · looks good",
    });
    expect(items.find((e) => e.title === "Baseline comparison")?.description).toContain("fixed");
  });
  it("keeps the latest edit and response ahead of the checkpoint and clears them on a new goal", () => {
    const state = fold(events);
    const { steps, active, verified } = currentRoute(state.turns[0]);
    expect(steps.work?.kind).toBe("edit");
    expect(steps.result?.description).toBe("Ready now");
    expect(active).toBe("result");
    expect(verified).toBe(false);
    const next = fold([...events, { type: "turn_start", turn: 2, prompt: "Second goal" }]);
    expect(Object.keys(currentRoute(next.turns.at(-1)).steps)).toEqual(["goal"]);
    expect(timeline(next)).toHaveLength(10);
  });
  it("shows a missing proof before a later success or a baseline summary and ignores superseded evidence", () => {
    const task = {
      title: "Check",
      goal: "Cover offline",
      stage: "paused",
      revision: "reviewed",
      log: [{ time: 1, stage: "paused", detail: "waiting" }],
      checks: [{ name: "Command", passed: true, duration: 8 }],
      acceptance: {
        criteria: [{ label: "Offline" }, { label: "Online" }],
        result: {
          revision: "reviewed",
          proofs: [
            { state: "missing", detail: "no proof" },
            { state: "passed", detail: "done" },
          ],
          changes: ["fixed"],
        },
      },
    } as unknown as Task;
    const route = currentRoute(undefined, task);
    expect(route.steps.checks).toMatchObject({ title: "Offline", status: "error" });
    expect(route.verified).toBe(false);
    const rerun = currentRoute(undefined, { ...task, revision: "rechecked" });
    expect(rerun.steps.checks?.title).toEqual("Command");
    expect(rerun.verified).toBe(false);
    expect(rerun.attention).toMatch(/lacks/);
    const waived = structuredClone(task);
    waived.acceptance!.result!.proofs[0].state = "exception";
    const routeWithException = currentRoute(undefined, waived);
    expect(routeWithException.attention).toMatch(/exception/);
    expect(routeWithException.verified).toBe(false);
    const failed = currentRoute(undefined, {
      ...task,
      checks: [{ name: "First", passed: false, duration: 1 }, ...task.checks!],
    });
    expect(failed.steps.checks?.title).toBe("First");
    expect(failed.verified).toBe(false);
    const progress = currentRoute(undefined, {
      ...task,
      stage: "checking",
      log: [{ stage: "checking", time: 2, detail: "working" }],
    });
    expect(progress.active).toBe("checks");
    expect(progress.verified).toBe(false);
  });
  it("does not fabricate wall times for restored messages", () => {
    const records = timeline(fold([events[0], events[2], events.at(-1)!], true));
    expect(records[0]).toMatchObject({ replayed: true, at: undefined });
    expect(records[1].at).toBeUndefined();
    expect(records[2].at).toBe(11000);
  });
});
