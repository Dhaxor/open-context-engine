import * as path from "node:path";
import type { Connection, LearnedCheck, Impact } from "./intelligence";
export interface CoverageEvidence {
  path: string;
  hit: number;
  total: number;
  stale: boolean;
  namedTests?: string[];
}

// An LCOV TN only identifies a test when it names an indexed test file.
// A file with a previous failure raises priority, never proof of causation.
export function rankTests(maps: Impact[], coverage: CoverageEvidence[], outcomes: LearnedCheck[]) {
  const rows = new Map<string, Connection & { points: number; reasons: Set<string>; sources: Set<string> }>();
  for (const map of maps) {
    const measured = coverage.find((c) => c.path === map.path && !c.stale);
    const failures = outcomes.filter((o) => o.file === map.path);
    const related = new Map(map.tests.map((t) => [t.path, t]));
    for (const p of measured?.namedTests ?? []) if (!related.has(p)) related.set(p, { path: p, via: "LCOV" });
    for (const test of related.values()) {
      const measuredLink = !!measured?.namedTests?.includes(test.path);
      const reasons = new Set<string>();
      let points = test.via === "name match" ? 1 : test.via === "calls" ? 6 : 4;
      if (measuredLink) {
        points += 12;
        reasons.add("LCOV names this test");
      }
      if (failures.some((f) => !f.recovered)) {
        points += 3;
        reasons.add("unresolved check on related source");
      } else if (failures.length) {
        points++;
        reasons.add("previous repair on related source");
      }
      if (measured && measured.total > measured.hit) {
        points += 2;
        reasons.add("source has uncovered lines");
      }
      // Break ties between imports of a shared module. A neighbouring test
      // named for this source is more targeted than another incidental import.
      // A name alone never outranks an observed call or coverage link.
      const file = path.posix.parse(map.path),
        spec = path.posix.parse(test.path);
      if (
        file.dir === spec.dir &&
        file.name !== "index" &&
        spec.name.replace(/(?:[._-](?:test|spec))$/i, "").replace(/^test_/, "") === file.name
      ) {
        points += test.via === "name match" ? 1 : 3;
      }
      const row = rows.get(test.path) ?? { ...test, points, reasons, sources: new Set<string>() };
      if (row.points < points) {
        row.points = points;
        row.via = test.via;
        row.symbol = test.symbol;
      }
      for (const reason of reasons) row.reasons.add(reason);
      row.sources.add(map.path);
      rows.set(test.path, row);
    }
  }
  const score = (r: { points: number; sources: Set<string> }) => r.points + Math.min(3, r.sources.size - 1);
  return [...rows.values()]
    .sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path))
    .map(({ points, reasons, sources, ...test }) => ({
      ...test,
      reasons: [...reasons],
      sources: [...sources],
    }));
}
