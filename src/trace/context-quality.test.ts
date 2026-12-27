import { it, expect } from "vitest";
import { contextQuality } from "./context-quality";
import type { ContextEntry } from "./protocol";
const entry = (label: string, lines: string, opts: Partial<ContextEntry> = {}): ContextEntry => ({
  id: label + lines,
  bucket: "retrieval",
  label,
  lines,
  tokens: 12,
  pinned: false,
  evicted: false,
  turn: 1,
  ...opts,
});
it("accounts for nested ranges, adjacent sources and repeats without expanding large ranges", () => {
  const score = contextQuality(
    [
      entry("lib/a.ts", "1-100", { score: 0.9 }),
      entry("lib/a.ts", "11-20"),
      entry("lib/a.ts", "96-105", { score: 0.5 }),
      entry("lib/a.ts", "106-109"),
      entry("lib/b.ts", "1-10"),
    ],
    "try @./lib/a.ts and @lib/b.ts",
  );
  expect(score).toMatchObject({
    files: 2,
    total: 134,
    repeated: 15,
    uniqueness: 89,
    meanRelevance: 0.7,
    requested: 2,
    matched: 2,
    overlaps: ["lib/a.ts"],
  });
});
it("separates ledger evidence from excluded chunks and memory, leaving missing scores unknown", () => {
  expect(
    contextQuality(
      [
        entry("a.ts", "1-10", { evicted: true, score: 1 }),
        entry("b.ts", "", { bucket: "memory" }),
        entry("src\\c.ts", "", { bucket: "files" }),
      ],
      "read @a.ts, @a.ts @b.ts and @src/c.ts.",
    ),
  ).toEqual({
    files: 1,
    requested: 3,
    matched: 1,
    missing: ["a.ts", "b.ts"],
    overlaps: [],
    repeated: 0,
    total: 0,
    meanRelevance: null,
    uniqueness: null,
  });
});
