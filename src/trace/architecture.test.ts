import { test, expect } from "vitest";
import { architecture, packageMetadata, type ProjectGraph } from "./architecture";
import { WorkspaceTools } from "./intelligence";
import { computeBlobName } from "../core/utils";

function graph(index: number): ProjectGraph {
  return {
    index,
    workspace: "/repo-" + index,
    files: ["package.json", "src/a.ts", "lib/b.ts"],
    packages: [],
    partial: false,
    edges: [],
  };
}
test("keeps directional evidence distinct across projects, drops private and duplicate edges", () => {
  const a = graph(0),
    b = graph(1);
  const row = {
    sourcePath: "src/a.ts",
    targetPath: "lib/b.ts",
    kind: "imports" as const,
    targetSymbol: "render",
    confidence: 1,
  };
  a.edges = [row, row, { ...row, targetPath: ".env" }, { ...row, kind: "called_by" }];
  b.edges = [row];
  const map = architecture([a, b]);
  expect(map.links).toEqual([
    { from: 1, to: 2, source: "src/a.ts", target: "lib/b.ts", kind: "imports", symbol: "render" },
    { from: 4, to: 5, source: "src/a.ts", target: "lib/b.ts", kind: "imports", symbol: "render" },
  ]);
  expect(map.modules.map((m) => m.degree)).toEqual([0, 1, 1, 0, 1, 1]);
});
test("only unique providers can generate inferred package links", () => {
  const a = graph(0),
    b = graph(1),
    c = graph(2);
  a.packages = [
    packageMetadata(
      "package.json",
      JSON.stringify({
        name: "frontend",
        dependencies: { "@team/api": "workspace:*" },
        devDependencies: { "@team/api": "*" },
      }),
    ),
  ];
  b.packages = [packageMetadata("package.json", '{"name":"@team/api"}')];
  expect(architecture([a, b]).links).toEqual([
    { from: 0, to: 3, source: "package.json", target: "package.json", kind: "package", symbol: "@team/api" },
  ]);
  c.packages = b.packages;
  expect(architecture([a, b, c]).links).toEqual([]);
});
test("a stale source cannot supply package evidence or a symbol location", () => {
  const text = '{"name":"@team/api"}';
  const hashes = new Map<string, string>();
  const store = {
    getFileHashes: () => hashes,
    graphSample: () => [],
    getChunksByPath: () => [{ symbolName: "create", startLine: 42 }],
  };
  const tools = new WorkspaceTools(
    { getStore: () => store, getIndexedPaths: () => ["package.json", ".git/config"] } as any,
    {} as any,
    "",
  );
  tools.document = (file) => ({ path: file, text, revision: "", editable: false });
  expect(tools.projectGraph(0, "a")).toMatchObject({ files: ["package.json"], packages: [], partial: true });
  expect(() => tools.architectureLocation("package.json", "create")).toThrow(/changed/);
  hashes.set("package.json", computeBlobName("package.json", text));
  expect(tools.projectGraph(0, "a").packages[0].name).toEqual("@team/api");
  expect(tools.architectureLocation("package.json", "create")).toEqual({ line: 42 });
});
