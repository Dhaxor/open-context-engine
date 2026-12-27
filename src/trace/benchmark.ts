// Never import raw goals, grader commands or model output into the workspace.
// A local result is self-reported data, not a signature or an authorization.
type Result = {
  id: string;
  ok: boolean;
  failure?: "timeout" | "agent" | "verification";
  steps?: number;
  toolCalls?: number;
  durationMs: number;
  reportedTokens?: number;
  estimatedTokens?: number;
  repairs?: number;
  modelUSD?: number;
};
export type Benchmark = {
  suite: string;
  model: string;
  modelDigest?: string;
  harness: string;
  results: Result[];
  rates?: { input: number; output: number };
};
const number = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
const label = (s: unknown): s is string =>
  typeof s === "string" && !!s.trim() && s.length <= 200 && !/[\x00-\x1f]/.test(s);
export function readBenchmark(text: string): Benchmark {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw Error("Select a valid JSON report.");
  }
  if (
    !body ||
    !label(body.suite) ||
    !/^[0-9a-f]{64}$/.test(body.suite) ||
    !label(body.harness) ||
    !label(body.model) ||
    !Array.isArray(body.results) ||
    body.results.length < 1 ||
    body.results.length > 1000
  )
    throw Error("Expected an eval-agent report with a suite, harness, model and 1–1,000 results.");
  if (
    body.modelDigest !== undefined &&
    (typeof body.modelDigest !== "string" || !/^[a-f0-9]{64}$/.test(body.modelDigest))
  )
    throw Error("Invalid model digest.");
  const rates = body.rates;
  if (
    rates !== undefined &&
    (!rates || ![rates.input, rates.output].every((n) => Number.isFinite(n) && n >= 0 && n <= 1e6))
  )
    throw Error("Invalid model rates.");
  const ids = new Set<string>();
  const results = body.results.map((r: Result) => {
    if (
      !r ||
      !label(r.id) ||
      ids.has(r.id) ||
      typeof r.ok !== "boolean" ||
      (r.failure !== undefined && (r.ok || !["timeout", "agent", "verification"].includes(r.failure))) ||
      [r.steps, r.toolCalls].some((n) => n !== undefined && (!number(n) || n > 1e7)) ||
      !number(r.durationMs) ||
      r.durationMs > 86400000 ||
      (r.repairs !== undefined && (!number(r.repairs) || r.repairs > 3)) ||
      (r.modelUSD !== undefined && (!Number.isFinite(r.modelUSD) || r.modelUSD < 0 || r.modelUSD > 1e10)) ||
      [r.reportedTokens, r.estimatedTokens].some((n) => n !== undefined && (!number(n) || n > 1e10))
    )
      throw Error("Invalid or duplicate task result.");
    ids.add(r.id);
    return {
      id: r.id,
      ok: r.ok,
      failure: r.failure,
      steps: r.steps,
      toolCalls: r.toolCalls,
      durationMs: r.durationMs,
      reportedTokens: r.reportedTokens,
      estimatedTokens: r.estimatedTokens,
      repairs: r.repairs,
      modelUSD: rates && r.reportedTokens && !r.estimatedTokens ? r.modelUSD : undefined,
    };
  });
  return {
    suite: body.suite,
    harness: body.harness,
    model: body.model,
    modelDigest: body.modelDigest,
    results,
    rates: rates && { input: rates.input, output: rates.output },
  };
}
export function compareBenchmarks(a: Benchmark, b: Benchmark) {
  if (a.model !== b.model) throw Error("Choose reports for the same model.");
  if (a.modelDigest !== b.modelDigest)
    throw Error("Model versions differ or a digest is missing. Choose two reports for the same model build.");
  const second = new Map(b.results.map((r) => [r.id, r]));
  if (a.suite !== b.suite || a.results.length !== second.size || a.results.some((r) => !second.has(r.id)))
    throw Error("Choose the same task suite, permissions and graders for both runs.");
  const stats = (report: Benchmark) => ({
    harness: report.harness,
    passed: report.results.filter((r) => r.ok).length,
    firstPass: report.results.every((r) => r.repairs !== undefined)
      ? report.results.filter((r) => r.ok && r.repairs === 0).length
      : null,
    repairs: report.results.every((r) => r.repairs !== undefined)
      ? report.results.reduce((s, r) => s + r.repairs!, 0)
      : null,
    spend: report.results.every((r) => r.modelUSD !== undefined)
      ? report.results.reduce((s, r) => s + r.modelUSD!, 0)
      : null,
    rates: report.rates,
    time: report.results.reduce((s, r) => s + r.durationMs, 0),
    tokens: report.results.every((r) => r.reportedTokens && !r.estimatedTokens)
      ? report.results.reduce((s, r) => s + r.reportedTokens!, 0)
      : null,
  });
  const tasks = a.results.map((left) => {
    const right = second.get(left.id)!;
    return { id: left.id, outcomes: [left.ok, right.ok], results: [left, right] };
  });
  const shared = tasks.filter((t) => t.outcomes.every(Boolean));
  // A failed task can be fast and cheap. Report the complete cost above,
  // but compare efficiency only across the same successful work.
  const verified = shared.length
    ? [a, b].map((report, i) => stats({ ...report, results: shared.map((t) => t.results[i]) }))
    : null;
  const change = (left: number | null, right: number | null) =>
    left === null || right === null || !right ? null : (left - right) / right;
  return {
    runs: [stats(a), stats(b)],
    model: a.model,
    tasks,
    shared: shared.length,
    different: tasks.filter((t) => t.outcomes[0] !== t.outcomes[1]).length,
    timeChange: verified ? change(verified[0].time, verified[1].time) : null,
    tokenChange: verified ? change(verified[0].tokens, verified[1].tokens) : null,
  };
}
