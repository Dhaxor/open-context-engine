import { describe, expect, it } from "vitest";
import { engineKey, routeTask } from "./routing";
import type { Engine } from "./hub";
import type { TaskReport } from "./reports";
const a: Engine = {
  id: "trace",
  label: "a",
  protocol: "Trace",
  available: true,
  enabled: true,
  calls: 0,
  tokens: 0,
  estimated: 0,
  provider: "local",
};
const b: Engine = { ...a, id: "ollama:b", label: "b", protocol: "Ollama" };
const now = Date.now();
function sample(e: Engine): TaskReport[] {
  return [1, 2, 3].map((i) => ({
    agent: e.id,
    engineKey: engineKey(e),
    finished: now,
    id: e.id + i,
    attempts: [],
    repairs: 0,
    result: i === 3 && e === b ? "blocked" : "ready",
    elapsedMs: e === a ? 1000 : 100,
    tokens: e === a ? 100 : 200,
    estimated: 0,
    cost: e === a ? 0.2 : 0,
  }));
}
describe("task routing", () => {
  const history = [...sample(a), ...sample(b)];
  it("does not credit coordinated work to a single-agent recommendation", () => {
    const mixed = [...sample(a), ...sample(b).map((r) => ({ ...r, team: [b.id, "tester"] }))];
    expect(routeTask([a, b], mixed, "fast", now)).toBeUndefined();
    const profiled = [...sample(a), ...sample(b).map(r=>({...r,profile:{id:"release",version:"rev",name:"Release checks",skills:["Tests"]}}))];
    expect(routeTask([a,b],profiled,"fast",now)).toBeUndefined();
    const undone = [...sample(a), ...sample(b).map((r) => ({ ...r, rolledBackAt: now }))];
    expect(routeTask([a, b], undone, "fast", now)).toBeUndefined();
  });
  it("uses only enabled available agents on their current model and provider", () => {
    for (const change of [
      { enabled: false },
      { available: false },
      { label: "changed" },
      { provider: "other" },
    ])
      expect(routeTask([{ ...a, ...change }, b], history, "fast")).toBeUndefined();
    expect(routeTask([a, b], history.slice(1), "fast")).toBeUndefined();
    expect(routeTask([a, b], history, "fast", now + 31 * 86400000)).toBeUndefined();
  });
  it("distinguishes zero spend, reliability, reported tokens and latency", () => {
    expect(routeTask([a, b], history, "reliable")?.id).toBe(a.id);
    expect(routeTask([a, b], history, "concise")?.id).toBe(a.id);
    expect(routeTask([a, b], history, "economical")?.id).toBe(b.id);
    expect(routeTask([a, b], history, "fast")?.reason).toContain("2/3 ready");
  });
  it("balances time, verified readiness and spend with a visible comparison and current model identity", () => {
    const ranked = routeTask([a, b], history, "balanced", now)!;
    expect(ranked.id).toBe(b.id);
    expect(ranked.comparison[0]).toMatchObject({ runs: 3, ready: 2, ms: 100, cost: 0 });
    expect(routeTask([a, { ...b, digest: "new" }], history, "balanced", now)).toBeUndefined();
    expect(
      routeTask(
        [a, b],
        history.map((r) => ({ ...r, cost: 0 })),
        "balanced",
        now,
      )?.id,
    ).toBe(a.id);
    expect(
      routeTask(
        [a, b],
        history.map((r) => ({ ...r, cost: undefined })),
        "balanced",
        now,
      ),
    ).toBeUndefined();
    expect(
      routeTask(
        [a, b],
        history.map((r) => ({ ...r, elapsedMs: 0 })),
        "balanced",
        now,
      ),
    ).toBeUndefined();
    expect(
      routeTask(
        [a, b],
        history.map((r) => ({ ...r, charges: { primary: { unknown: 1, calls: 1, usd: 0 } } })),
        "balanced",
        now,
      ),
    ).toBeUndefined();
  });
  it("ignores paused work and refuses weak or unmeasured comparisons", () => {
    expect(
      routeTask(
        [a, b],
        history.map((r) => ({ ...r, cost: undefined })),
        "economical",
      ),
    ).toBeUndefined();
    expect(
      routeTask(
        [a, b],
        history.map((r) => ({ ...r, estimated: 1 })),
        "concise",
      ),
    ).toBeUndefined();
    expect(
      routeTask(
        [a, b],
        history.map((r) => ({ ...r, result: "paused" })),
        "fast",
      ),
    ).toBeUndefined();
    const more: TaskReport = { ...history[4], result: "blocked", elapsedMs: 1 };
    expect(routeTask([a, b], [more, ...history], "fast")).toBeUndefined();
  });
});
