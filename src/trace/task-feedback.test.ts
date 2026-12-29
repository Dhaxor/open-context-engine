import { it, expect, describe } from "vitest";
import { ContextLedger } from "./ledger";
import { liveEvidence, updatedFocus, updateSummary, diagnosticPaths } from "./task-feedback";
import { compileEvidence, type Candidate } from "./task-context";

describe("adaptive evidence", () => {
  it("learns only controlled paths from diagnostics", () => {
    const paths = diagnosticPaths(
      "fail in (src/orders.test.ts:2:15)\n../private.txt .git/config .env /root/pass.py\nSee ./parser.spec.js, lib\\win.ts:45",
    );
    expect(paths).toEqual(["src/orders.test.ts", "parser.spec.js", "lib/win.ts"]);
    const feedback = liveEvidence([], 1, new Set());
    feedback.failures = paths;
    feedback.observed = ["missing.ts", "service.ts"];
    const base = ["handler.ts", "s.ts", "other.ts", "v.ts", "a.ts"];
    expect(updatedFocus(base, feedback, new Set([...base, "service.ts", "src/orders.test.ts"]))).toEqual([
      "handler.ts",
      "src/orders.test.ts",
      "service.ts",
      "s.ts",
      "other.ts",
    ]);
    expect(diagnosticPaths("x".repeat(40000) + " x.ts")).toEqual([]);
  });
  it("follows pinned reads after compaction and excludes paths explicitly evicted", () => {
    const ledger = new ContextLedger({} as any);
    ledger.setTurn(2);
    ledger.noteFileRead("pin", "map.ts", "do not expose raw contents");
    ledger.noteFileRead("evict", "auth.ts", "sensitive data");
    ledger.noteFileRead("old", "dropped.ts", "old");
    ledger.pin("f:pin");
    ledger.setTurn(8);
    ledger.noteFileRead("again", "auth.ts", "another copy");
    ledger.noteFileRead("live", "cache.ts", "already present");
    ledger.evict("f:evict");
    const state = ledger.feedback([{ role: "tool", toolCallId: "live", content: "already present" }] as any);
    expect(state.read).toEqual(new Set(["map.ts", "cache.ts"]));
    expect(state.pinned).toEqual(["map.ts"]);
    expect(state.observed).toEqual(["cache.ts"]);
    expect(state.suppressed).toEqual(new Set(["auth.ts"]));
    const files = ["auth.ts", "about.ts", "cache.ts", "map.ts", "dropped.ts"];
    expect(updatedFocus(files.slice(0, 2), state, new Set(files))).toEqual([
      "about.ts",
      "map.ts",
      "cache.ts",
    ]);
    ledger.restore("f:evict");
    expect(ledger.feedback([]).suppressed.size).toBe(0);
  });
  it("reports changes across compilation without retaining a copy of code or prior paths", () => {
    const summary = (...rows: string[]) =>
      compileEvidence(
        "map orders",
        rows.map((item) => {
          const [path, revision] = item.split(":");
          return {
            kind: "source",
            path,
            revision,
            reason: "Source excerpt",
            weight: 10,
            text: "Sample code",
          } as Candidate;
        }),
      ).summary;
    const feedback = liveEvidence([], 1, new Set());
    feedback.suppressed.add("legacy.ts");
    feedback.read.add("map.ts");
    expect(
      updateSummary(summary("legacy.ts:a", "map.ts:1"), summary("map.ts:2", "auth.ts:b"), feedback),
    ).toEqual({ retained: 1, removed: 1, changed: 1, added: 1, suppressed: 1, read: 1 });
  });
});
