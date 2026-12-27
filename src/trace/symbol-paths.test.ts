import { expect, test } from "vitest";
import type { Link } from "./architecture";
import { references, symbolPaths } from "./symbol-paths";

function link(source: string, target: string, symbol = "render", group = 0): Link {
  return { from: group, to: group, source, target, kind: "imports", symbol };
}
const target = { to: 0, target: "lib", symbol: "render" };
test("traces exact symbols, separates identical projects and ignores inferred links", () => {
  const edges = [
    link("ui", "lib"),
    link("other", "lib", "parse"),
    link("main", "ui", "mount"),
    link("sibling", "lib", "render", 1),
    { ...link("package", "ui"), kind: "package" as const },
    link("ui", "lib"),
  ];
  expect(references(edges, 0)).toEqual([
    { to: 0, target: "ui", symbol: "mount" },
    { to: 0, target: "lib", symbol: "parse" },
    target,
  ]);
  const result = symbolPaths(edges, target);
  expect(result.paths.map((path) => path.map((edge) => edge.source))).toEqual([["ui"], ["main", "ui"]]);
  expect(result.partial).toBe(false);
});
test("keeps one shortest path, avoids cycles and stops at three edges", () => {
  const edges = [
    link("a", "lib"),
    link("b", "a"),
    link("b", "lib"),
    link("lib", "b"),
    link("c", "b"),
    link("d", "c"),
    link("e", "d"),
  ];
  expect(symbolPaths(edges, target).paths.map((p) => p.map((e) => e.source))).toEqual([
    ["a"],
    ["b"],
    ["c", "b"],
    ["d", "c", "b"],
  ]);
  expect(symbolPaths(edges, { ...target, symbol: "absent" }).paths).toEqual([]);
});
test("labels truncated results", () => {
  const result = symbolPaths(
    Array.from({ length: 101 }, (_, i) => link(String(i), "lib")),
    target,
  );
  expect(result.partial).toBe(true);
  expect(result.paths).toHaveLength(100);
});
