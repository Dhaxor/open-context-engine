import { expect, it } from "vitest";
import { folderLabels, leadFile, viewAt } from "./graph-view";
import type { Link } from "./architecture";

const links: Link[] = [
  { from: 0, to: 1, source: "a", target: "b", kind: "imports" },
  { from: 0, to: 1, source: "a", target: "b", kind: "imports", symbol: "post" },
  { from: 1, to: 1, source: "b", target: "c", kind: "imports" },
  { from: 0, to: 1, source: "d", target: "c", kind: "imports" },
  { from: 2, to: 1, source: "a", target: "b", kind: "package" },
];
it("labels equal file names and repeated parent directories without hiding their difference", () => {
  const files = [
    "index.ts",
    "a/page.ts",
    "a/b/index.ts",
    "c/b/index.ts",
    "f/g/other.ts",
    "x/b/index.ts",
    "c/b/index.ts",
  ];
  const labels = folderLabels(files.map((file, id) => ({ id, file, kinds: [], count: 2 })));
  expect(files.map((file) => labels.get(file))).toEqual(["./", "a/", "a/b/", "c/b/", "…/g/", "x/b/", "c/b/"]);
  expect(folderLabels([{ id: 1, kinds: [], count: 1 }]).size).toBe(0);
});
it("keeps link evidence while grouping neighbors by project and direction", () => {
  const { related, inbound, outbound } = viewAt(links, { id: 1 });
  expect(related).toEqual(links);
  expect(inbound.map((x) => [x.id, x.count])).toEqual([
    [0, 3],
    [2, 1],
  ]);
  expect(outbound).toEqual([]);
});
it("retains intra-module links at file zoom and distinguishes identical paths in other projects", () => {
  const file = leadFile(links, 1);
  expect(file).toBe("b");
  const map = viewAt(links, { id: 1, file });
  expect(map.inbound.map((x) => [x.id, x.file, x.count])).toEqual([
    [0, "a", 2],
    [2, "a", 1],
  ]);
  expect(map.outbound).toMatchObject([{ file: "c", count: 1 }]);
  expect(map.related).toHaveLength(4);
  expect(viewAt(links, { id: 2, file: "b" }).related).toHaveLength(0);
  expect(leadFile(links, 3)).toBeUndefined();
});
