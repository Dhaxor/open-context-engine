import { describe, expect, it } from "vitest";
import { engineKey, routeTask, routeSimilar, suggestRoute, sameModel } from "./routing";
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
describe("capability-aware advisory routing", () => {
  const features = { chat: true, tools: true };
  const native: Engine = { ...a, local: true, features, provider: "ollama", digest: "d".repeat(64) };
  const peer: Engine = { ...b, local: true, features };
  const external: Engine = { ...a, provider: "hosted", id: "account:other", latency: 1, calls: 1 };
  const opts = { current: native.id, now };
  it("treats a duplicate model as one choice even with a second account or label", () => {
    const alias = { ...peer, label: native.label, id: "ollama:a" };
    const sameWeights = { ...peer, digest: native.digest };
    expect(sameModel(native, alias)).toBe(true);
    expect(sameModel(native, sameWeights)).toBe(true);
    expect(suggestRoute([native, alias, sameWeights], [], "Review this patch", opts)).toBeUndefined();
    expect(suggestRoute([native, alias, peer], [], "Review this patch", opts)?.id).toBe(peer.id);
  });
  it("keeps paid or unknown options out until explicitly requested", () => {
    expect(suggestRoute([external], [], "Explain storage", opts)).toBeUndefined();
    expect(suggestRoute([native, external], [], "Explain the architecture", opts)).toMatchObject({
      id: native.id,
      kind: "explore",
    });
    expect(
      suggestRoute([native, external], [], "Explain the architecture", { ...opts, includeExternal: true })
        ?.id,
    ).toBe(external.id);
    expect(
      suggestRoute([native, { ...peer, latency: 10, calls: 2 }], [], "Explore order routing", opts)?.id,
    ).toBe(peer.id);
    expect(suggestRoute([native, external], [], "Update docs", { ...opts, includeExternal: true })?.id).toBe(
      native.id,
    );
  });
  it("promotes reported capabilities without guessing from names", () => {
    for (const [goal, field] of [
      ["Refactor a migration", "thinking"],
      ["Build a responsive layout", "vision"],
    ]) {
      const rows = [native, { ...peer, features: { ...features, [field]: true } }];
      expect(suggestRoute(rows, [], goal, opts)).toMatchObject({ basis: "Capability match", id: peer.id });
      expect(suggestRoute([native, peer], [], goal, opts)?.reason).toContain("unverified");
    }
    expect(
      suggestRoute(
        [
          { ...peer, features: { chat: true, tools: false } },
          { ...native, available: false },
        ],
        [],
        "Add search",
        opts,
      ),
    ).toBeUndefined();
  });
  it("learns from distinct verified models, without counting waived, rolled back or duplicate results", () => {
    const runs = [...sample(native), ...sample(peer)].map((r) => ({
      ...r,
      category: "explore" as const,
      attempts: [
        {
          revision: "v",
          at: now,
          files: 1,
          passed: true,
          checks: [{ name: "contract", passed: true, duration: 1 }],
        },
      ],
    }));
    const goal = "Explain which files import this module";
    expect(suggestRoute([native, peer], runs, goal, opts)).toMatchObject({
      id: peer.id,
      basis: "Verified history",
    });
    for (const skip of [{ exceptions: 1 }, { rolledBackAt: now }])
      expect(
        suggestRoute(
          [native, peer],
          runs.map((row) => ({ ...row, ...skip })),
          goal,
          opts,
        )?.basis,
      ).toBe("Capability match");
    expect(suggestRoute([native, { ...peer, digest: native.digest }], runs, goal, opts)?.basis).toBe(
      "Capability match",
    );
  });
});

describe("task routing", () => {
  const history = [...sample(a), ...sample(b)];
  it("selects a verified peer by task class without counting exceptions, guesses or unrelated outcomes", () => {
    const rows = history.map((r) => ({
      ...r,
      category: "repair" as const,
      attempts: [
        {
          revision: "r",
          at: now,
          files: 1,
          passed: r.result === "ready",
          checks: [{ name: "test", passed: r.result === "ready", duration: 1 }],
        },
      ],
    }));
    expect(routeSimilar([a, b], rows, "Fix a regression", now)?.id).toBe(a.id);
    expect(routeSimilar([a, b], rows, "Write docs", now)).toBeUndefined();
    expect(
      routeSimilar(
        [a, b],
        rows.map((r) => ({ ...r, exceptions: 1 })),
        "Fix parser",
        now,
      ),
    ).toBeUndefined();
    expect(
      routeSimilar(
        [a, b],
        rows.map((r) => ({ ...r, attempts: [] })),
        "Fix parser",
        now,
      ),
    ).toBeUndefined();
  });
  it("does not credit coordinated work to a single-agent recommendation", () => {
    const mixed = [...sample(a), ...sample(b).map((r) => ({ ...r, team: [b.id, "tester"] }))];
    expect(routeTask([a, b], mixed, "fast", now)).toBeUndefined();
    const profiled = [
      ...sample(a),
      ...sample(b).map((r) => ({
        ...r,
        profile: { id: "release", version: "rev", name: "Release checks", skills: ["Tests"] },
      })),
    ];
    expect(routeTask([a, b], profiled, "fast", now)).toBeUndefined();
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
