import { describe, expect, it } from "vitest";
import { benchmarkRates, EvalUsage } from "./adapter";

describe("benchmark model spend", () => {
  it("only prices metered calls, including explicit zero rates", () => {
    const empty = new EvalUsage(benchmarkRates("trace=0=0"));
    expect(empty.stats().modelUSD).toBeUndefined();
    empty.record({ inputTokens: 50, outputTokens: 5 });
    expect(empty.stats()).toMatchObject({ reportedTokens: 55, modelUSD: 0 });
    const meter = new EvalUsage(benchmarkRates("trace=0.5=2"));
    meter.record({ inputTokens: 100, outputTokens: 1 });
    meter.record({ inputTokens: 50, outputTokens: 2 });
    expect(meter.stats()).toMatchObject({ reportedTokens: 153, modelUSD: 0.000081 });
    meter.record(undefined, 12);
    expect(meter.stats()).toEqual({ reportedTokens: undefined, estimatedTokens: 12, modelUSD: undefined });
  });
  it("does not accept partial usage, invalid counts or negative prices", () => {
    for (const inputTokens of [0, -1, NaN, 0.1]) {
      const meter = new EvalUsage(benchmarkRates("trace=1=1"));
      meter.record({ inputTokens, outputTokens: 0 });
      meter.record({ inputTokens: 2, outputTokens: 3 });
      expect(meter.stats().modelUSD).toBeUndefined();
      expect(meter.stats().reportedTokens).toBeUndefined();
    }
    for (const rates of ["trace=-1=0", "trace=2", "trace=1=3=4", "trace=Infinity=0", "trace=2000000=0", ""]) {
      expect(() => benchmarkRates(rates)).toThrow();
    }
  });
});
