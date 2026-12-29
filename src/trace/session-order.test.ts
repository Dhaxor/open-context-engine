import { it, expect } from "vitest";
import { groupSessions } from "./session-order";
it("surfaces approvals before live work and retains the primary checkout identity when reordered", () => {
  const entries = ["main", "old", "waiting", "current", "running", "tests", "recent"].map((id, i) => ({
    id,
    active: id === "current",
    needsApproval: id === "waiting",
    running: id === "running",
    status: "ready",
    createdAt: new Date(i * 1000).toISOString(),
    activityAt: id === "old" ? new Date(20000).toISOString() : undefined,
  }));
  const { active, recent } = groupSessions(entries, [
    { session: "tests", stage: "checking", log: [] },
    { session: "old", stage: "blocked", log: [], attached: false },
  ]);
  expect(active.map((r) => r.s.id)).toEqual(["waiting", "current", "running", "tests"]);
  expect(recent.map((r) => r.s.id)).toEqual(["old", "recent", "main"]);
  expect(recent[2].index).toBe(0);
  expect(active[1].working).toBe(false);
});
it("ranks blocked, plan and acceptance decisions separately from ready results", () => {
  const stages = ["ready", "paused", "blocked", "paused"] as const;
  const entries = stages.map((_, n) => ({ id: String(n), active: false, running: false, status: "ready" }));
  const groups = groupSessions(
    entries,
    stages.map((stage, n) => ({
      stage,
      session: String(n),
      log: [],
      awaitingCriteria: n === 1,
      plan: n === 3 ? ({ awaiting: true } as any) : undefined,
    })),
  );
  expect(groups.active.map((x) => x.attention)).toEqual(["Review criteria", "Blocked", "Review plan"]);
  expect(groups.recent.map((x) => x.s.id)).toEqual(["0"]);
});
