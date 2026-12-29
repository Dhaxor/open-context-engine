import type { TaskReport } from "./reports";
import type { Engine } from "./hub";
import { taskKind } from "./task-kind";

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

// Use verified, unwaived outcomes of the same task class. Older unclassified
// runs remain useful to the general policies, but never support this claim.
export function routeSimilar(engines: Engine[], reports: TaskReport[], goal: string, now = Date.now()) {
  const kind = taskKind(goal);
  const preference: Preference = (
    {
      docs: "economical",
      format: "economical",
      explore: "fast",
      repair: "reliable",
      refactor: "reliable",
      test: "reliable",
      review: "reliable",
      interface: "reliable",
      implementation: "balanced",
    } as const
  )[kind];
  const history = reports.filter(
    (r) =>
      r.category === kind &&
      !r.exceptions &&
      (r.result === "blocked" ||
        (r.attempts.at(-1)?.passed === true &&
          r.attempts.at(-1)!.checks.length > 0 &&
          r.attempts.at(-1)!.checks.every((c) => c.passed))),
  );
  const selection = routeTask(engines, history, preference, now);
  if (selection)
    return { ...selection, reason: kind + " · " + policies[preference] + " · " + selection.reason };
  return undefined;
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
          !r.reportOnly &&
          !r.team &&
          !r.exceptions &&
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

export type EngineTraits = {
  local?: boolean;
  features?: {
    chat: boolean;
    tools: boolean;
    vision?: boolean;
    thinking?: boolean;
    context?: number;
  };
};

/** Avoid counting the native model twice when it is also exposed via discovery. */
export function sameModel(a: Engine, b: Engine) {
  if (a.id === b.id) return true;
  if (a.digest && b.digest && a.digest === b.digest) return true;
  const tag = (e: Engine) =>
    e.id.startsWith("ollama:")
      ? e.id.slice(7)
      : e.provider === "ollama" && e.id === "trace"
        ? e.label
        : undefined;
  return !!tag(a) && tag(a) === tag(b);
}

const aims = {
  docs: "Low spend for documentation",
  format: "Local formatting",
  repair: "Reliable fixes",
  interface: "Visual implementation",
  test: "Test coverage",
  refactor: "Reasoning across files",
  explore: "Fast repository exploration",
  review: "Independent review",
  implementation: "Balanced implementation",
} as const;

/**
 * Pure advisory ranking. No model API, filesystem or implicit provider switching.
 * Verified project history leads. Prefer known capabilities when there isn't
 * comparable history. An unknown latency, price or capability never counts as a win.
 */
export function suggestRoute(
  engines: Engine[],
  reports: TaskReport[],
  goal: string,
  options: { current?: string; includeExternal?: boolean; now?: number } = {},
) {
  if (!goal.trim()) return;
  const kind = taskKind(goal);
  const current = engines.find((e) => e.id === options.current);
  const valid = engines.filter(
    (e) =>
      e.available &&
      e.enabled &&
      (e.local || options.includeExternal) &&
      (!e.features || (e.features.chat && e.features.tools)) &&
      !(current && kind === "review" && sameModel(current, e)),
  );
  const unique: Engine[] = [];
  for (const row of valid) {
    const alias = unique.findIndex((item) => sameModel(item, row));
    if (alias < 0) unique.push(row);
    else if (
      row.id === options.current ||
      (unique[alias].id !== options.current && row.features && !unique[alias].features)
    )
      unique[alias] = row;
  }
  const local = unique.filter((e) => e.local);
  const vision = unique.filter((e) => e.features?.vision);
  const reasoning = unique.filter((e) => e.features?.thinking);
  const preferLocal = kind === "format" || kind === "docs";
  const pool = kind === "interface" && vision.length ? vision : preferLocal && local.length ? local : unique;
  if (!pool.length) return;
  const learned = routeSimilar(pool, reports, goal, options.now);
  if (learned) return { ...learned, basis: "Verified history", kind };
  const ranked = pool.map((engine) => {
    const measured = engine.latency !== undefined && engine.latency > 0 && engine.calls > 0;
    const fast = kind === "explore" && measured;
    const capable = kind === "interface" && engine.features?.vision;
    const deliberate = kind === "refactor" && engine.features?.thinking;
    const signals = [
      ...(capable ? ["vision reported by the local runtime"] : []),
      ...(deliberate ? ["reasoning mode reported by the runtime"] : []),
      ...(fast ? ["last response " + engine.latency + " ms"] : []),
      ...(kind === "review" && current ? ["different from " + current.label] : []),
      ...(engine.local ? ["local inference"] : []),
      ...(engine.features?.tools ? ["tool support confirmed"] : []),
    ];
    // No unmeasured claims about intelligence, price or model speed.
    const rank =
      Number(!!deliberate) * 16 +
      Number(fast) * 8 +
      Number(!!engine.local) * 4 +
      Number(!!engine.features?.tools) * 2 +
      Number(options.current === engine.id);
    const latency = fast ? engine.latency! : Infinity;
    return { engine, signals, rank, latency };
  });
  ranked.sort((a, b) =>
    kind === "explore" && a.latency !== b.latency
      ? a.latency - b.latency
      : b.rank - a.rank || a.engine.id.localeCompare(b.engine.id),
  );
  const best = ranked[0];
  if (!best.signals.length) return;
  const limitation =
    kind === "interface" && !vision.length
      ? " · vision unverified"
      : kind === "refactor" && !reasoning.length
        ? " · reasoning mode unverified"
        : "";
  return {
    id: best.engine.id,
    basis: "Capability match",
    kind,
    comparison: [],
    reason: aims[kind] + " · " + best.signals.join(" · ") + limitation,
  };
}
