import type { TaskReport } from "./reports";
import type { Engine } from "./hub";

export const policies = {
  balanced: "Balance readiness, time and spend",
  reliable: "Highest readiness",
  fast: "Shortest run time",
  economical: "Lowest spend",
  concise: "Fewest tokens",
};
export type Preference = keyof typeof policies;
export function engineKey(engine: Pick<Engine, "id" | "label" | "protocol" | "provider" | "digest">) {
  return JSON.stringify([
    engine.id,
    engine.protocol,
    engine.label,
    engine.provider,
    ...(engine.digest ? [engine.digest] : []),
  ]);
}
function median(numbers: number[]) {
  const sorted = [...numbers].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

// A recommendation compares this project's outcomes only. The agent IDs
// always come from the current allowlist, never from a local report file.
export function routeTask(
  engines: Engine[],
  reports: TaskReport[],
  preference: Preference,
  now = Date.now(),
) {
  const scores = engines.flatMap((engine) => {
    if (!engine.available || !engine.enabled) return [];
    const key = engineKey(engine);
    const sample = reports
      .filter(
        (r) =>
          !r.team &&
          !r.profile &&
          r.rolledBackAt === undefined &&
          r.engineKey === key &&
          r.agent === engine.id &&
          r.finished <= now &&
          r.finished >= now - 30 * 86400000 &&
          (r.result === "ready" || r.result === "blocked"),
      )
      .sort((a, b) => b.finished - a.finished)
      .slice(0, 30);
    const ready = sample.filter((r) => r.result === "ready");
    if (sample.length < 3 || ready.length < 2) return [];
    const ratio = ready.length / sample.length;
    // A fast or cheap failure is never a successful sample.
    if (preference !== "reliable" && ratio < 2 / 3) return [];
    const cost = ready.every(
      (r) => r.cost !== undefined && !Object.values(r.charges ?? {}).some((c) => c?.unknown),
    )
      ? median(ready.map((r) => r.cost!))
      : undefined;
    const ms = ready.every((r) => r.elapsedMs > 0) ? median(ready.map((r) => r.elapsedMs)) : undefined;
    if ((preference === "economical" || preference === "balanced") && cost === undefined) return [];
    if (preference === "balanced" && ms === undefined) return [];
    if (preference === "concise" && ready.some((r) => r.estimated || !r.tokens)) return [];
    if (preference === "fast" && ready.some((r) => !r.elapsedMs)) return [];
    const metric =
      preference === "reliable"
        ? -ratio
        : preference === "fast"
          ? median(ready.map((r) => r.elapsedMs))
          : preference === "economical"
            ? median(ready.map((r) => r.cost!))
            : median(ready.map((r) => r.tokens));
    return [{ engine, metric, ratio, ready: ready.length, runs: sample.length, cost, ms }];
  });
  if (scores.length < 2) return;
  if (preference === "balanced") {
    // Scale by the slowest and most expensive eligible successes. Equal
    // prices (including all-zero local rates) cannot break a tie.
    const slowest = Math.max(...scores.map((s) => s.ms!));
    const highest = Math.max(...scores.map((s) => s.cost!));
    for (const score of scores)
      score.metric =
        0.6 * (1 - score.ratio) + (0.2 * score.ms!) / slowest + (highest ? (0.2 * score.cost!) / highest : 0);
  }
  scores.sort(
    (a, b) =>
      a.metric - b.metric || b.ratio - a.ratio || b.runs - a.runs || a.engine.id.localeCompare(b.engine.id),
  );
  const { engine, metric, ready, runs } = scores[0];
  const reason =
    preference === "balanced"
      ? " · 60% readiness, 20% time, 20% spend"
      : preference === "reliable"
        ? ""
        : " · median " +
          (preference === "fast"
            ? (metric / 1000).toFixed(1) + "s"
            : preference === "economical"
              ? "$" + metric.toFixed(4)
              : metric.toLocaleString() + " tokens") +
          " on ready tasks";
  return {
    id: engine.id,
    comparison: scores.map(({ engine, ready, runs, ms, cost }) => ({
      id: engine.id,
      label: engine.label,
      protocol: engine.protocol,
      ready,
      runs,
      ms,
      cost,
    })),
    reason: ready + "/" + runs + " ready" + reason + " · " + scores.length + " eligible agents",
  };
}
