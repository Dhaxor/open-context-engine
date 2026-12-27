import { it, expect } from "vitest";
import { readBenchmark, compareBenchmarks } from "./benchmark";
const results = [
  { id: "one", ok: true, reportedTokens: 24, durationMs: 50 },
  { id: "two", ok: false, reportedTokens: 30, durationMs: 75 },
];
const sample = { model: "test", suite: "a".repeat(64), harness: "Trace", results, passed: 999 };
const read = (changes: object = {}) => readBenchmark(JSON.stringify({ ...sample, ...changes }));
it("compares local evidence by id and counts failed runs in resource use", () => {
  const a = read({ private: "secret" });
  expect(JSON.stringify(a)).not.toContain("secret");
  const c = compareBenchmarks(a, read({ results: [...results].reverse() }));
  expect(c.runs[0]).toMatchObject({ passed: 1, time: 125, tokens: 54 });
  expect(c.tasks[0].outcomes).toEqual([true, true]);
});
it("keeps local model builds distinct without breaking older reports", () => {
  const a = read({ modelDigest: "e".repeat(64) });
  expect(a.modelDigest).toBe("e".repeat(64));
  expect(compareBenchmarks(a, a).shared).toBe(1);
  for (const other of [read(), read({ modelDigest: "f".repeat(64) })])
    expect(() => compareBenchmarks(a, other)).toThrow(/digest/);
  for (const modelDigest of ["", null, ["e".repeat(64)], "g".repeat(64)])
    expect(() => read({ modelDigest })).toThrow(/digest/);
});

it("rejects incomparable reports, repeated ids and malformed values", () => {
  expect(() => compareBenchmarks(read(), read({ model: "different" }))).toThrow(/model/);
  expect(() => compareBenchmarks(read(), read({ suite: "b".repeat(64) }))).toThrow(/suite/);
  expect(() => compareBenchmarks(read(), read({ results: results.slice(0, 1) }))).toThrow(/suite/);
  for (const rows of [
    [results[0], results[0]],
    [{ ...results[0], durationMs: -1 }],
    [{ ...results[0], ok: "false" }],
    [],
  ])
    expect(() => read({ results: rows })).toThrow();
});
it("never compares estimated or missing usage as free tokens", () => {
  const { runs } = compareBenchmarks(
    read({ results: results.map((r) => ({ ...r, estimatedTokens: 1 })) }),
    read({ results: results.map((r) => ({ ...r, reportedTokens: undefined })) }),
  );
  expect(runs.map((r) => r.tokens)).toEqual([null, null]);
});

it("includes repair costs even for failures and refuses partial totals", () => {
  const prices = { input: 1, output: 3 };
  const rows = results.map((r, i) => ({ ...r, repairs: i, modelUSD: 0.05 }));
  const all = read({ rates: prices, results: rows });
  const partial = read({ rates: prices, results: [rows[0], results[1]] });
  const { runs } = compareBenchmarks(all, partial);
  expect(runs[0]).toMatchObject({ firstPass: 1, repairs: 1, spend: 0.1 });
  expect(runs[1]).toMatchObject({ firstPass: null, repairs: null, spend: null });
  const oneEstimated = read({ rates: prices, results: [rows[0], { ...rows[1], estimatedTokens: 2 }] });
  expect(compareBenchmarks(all, oneEstimated).runs[1].spend).toBeNull();
  for (const field of [{ modelUSD: -0.5 }, { repairs: -1 }, { repairs: 0.5 }, { repairs: 4 }])
    expect(() => read({ results: [{ ...rows[0], ...field }] })).toThrow();
  expect(() => read({ rates: { input: null, output: 0 } })).toThrow();
});

it("compares efficiency only for identical verified work and leaves complete totals intact", () => {
  const a = read({ results: [...results, { id: "three", durationMs: 200, reportedTokens: 800, ok: true }] });
  const b = read({
    results: [
      { id: "three", durationMs: 1000, reportedTokens: 20, ok: false },
      { ...results[0], durationMs: 100, reportedTokens: 32 },
      { ...results[1], ok: true },
    ],
  });
  const c = compareBenchmarks(a, b);
  expect(c).toMatchObject({ different: 2, shared: 1, timeChange: -0.5, tokenChange: -0.25 });
  expect(c.runs[0]).toMatchObject({ tokens: 854, time: 325 });
  expect(c.tasks[0].results.map((r) => r.durationMs)).toEqual([50, 100]);
});
it("leaves relative changes unknown without matching successes, complete usage and a nonzero baseline", () => {
  const left = read();
  const failed = read({
    results: results.map((r) => ({ ...r, ok: false, failure: "timeout", error: "raw message" })),
  });
  expect(JSON.stringify(failed)).not.toContain("raw message");
  expect(compareBenchmarks(left, failed)).toMatchObject({ shared: 0, timeChange: null, tokenChange: null });
  expect(
    compareBenchmarks(
      left,
      read({ results: [{ ...results[0], durationMs: 0, estimatedTokens: 5 }, results[1]] }),
    ),
  ).toMatchObject({ shared: 1, timeChange: null, tokenChange: null });
});
it("validates failure categories and tool counts before displaying them", () => {
  for (const change of [{ failure: "private text" }, { toolCalls: -5 }, { steps: "4" }])
    expect(() => read({ results: [{ ...results[1], ...change }] })).toThrow();
  expect(() => read({ results: [{ ...results[0], failure: "timeout" }] })).toThrow();
  expect(
    read({ results: [{ ...results[1], failure: "verification", toolCalls: 2 }] }).results[0],
  ).toMatchObject({ failure: "verification", toolCalls: 2 });
});
