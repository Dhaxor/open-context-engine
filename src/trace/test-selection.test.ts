import { it, expect } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { rankTests } from "./test-selection";
import { WorkspaceTools, type Impact } from "./intelligence";

const source = (name: string): Impact => ({
  path: name + ".ts",
  incoming: [],
  outgoing: [],
  truncated: false,
  symbols: [],
  tests: [{ path: name + ".test.ts", via: "imports" }],
});

it("prefers a module's own test over incidental imports without displacing measured coverage",()=>{
  const input=source("clock");
  input.tests.unshift({path:"async.test.ts",via:"imports"});
  expect(rankTests([input],[],[])[0].path).toBe("clock.test.ts");
  expect(rankTests([input],[{path:input.path,total:3,hit:1,stale:false,namedTests:["async.test.ts"]}],[])[0].path).toBe("async.test.ts");
});
it("ranks related failures and aggregate coverage gaps while distinguishing direct test evidence", () => {
  const ranked = rankTests(
    [source("math"), source("str"), source("empty")],
    [
      { path: "math.ts", total: 2, hit: 1, stale: false, namedTests: ["special.spec.ts"] },
      { path: "empty.ts", total: 2, hit: 0, stale: true, namedTests: ["stale.test.ts"] },
    ],
    [{ file: "str.ts", recovered: false, check: "node", fingerprint: "abc", timestamp: 1 }],
  );
  expect(ranked.map((t) => t.path)).toEqual([
    "special.spec.ts",
    "str.test.ts",
    "math.test.ts",
    "empty.test.ts",
  ]);
  expect(ranked[0].via).toBe("LCOV");
  expect(ranked[1].reasons[0]).toMatch(/unresolved/);
  expect(ranked[2].reasons).toEqual(["source has uncovered lines"]);
  expect(ranked[3].reasons).toEqual([]);
});
it("uses exact indexed test names in LCOV only for fresh files with executed lines", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-selection-"));
  try {
    const paths = ["api.ts", "routes.test.ts", "unit.test.ts", "client.ts"];
    for (const p of paths) fs.writeFileSync(path.join(root, p), "const api=1;");
    fs.mkdirSync(path.join(root, "coverage"));
    const report = path.join(root, "coverage", "lcov.info");
    fs.writeFileSync(
      report,
      [
        "TN:routes.test.ts",
        "SF:api.ts",
        "DA:1,1",
        "end_of_record",
        "DA:4,99",
        "TN:unit.test.ts",
        "SF:api.ts",
        "DA:1,0",
        "end_of_record",
        "TN:../unknown.test.ts",
        "SF:api.ts",
        "DA:1,9",
        "end_of_record",
        "TN:client.ts",
        "SF:api.ts",
        "DA:1,3",
        "end_of_record",
      ].join("\n"),
    );
    const db = {
      getGraphEdgesTo: () => [],
      getGraphEdgesFrom: () => [],
      getChunksByPath: () => [],
      bm25Search: () => [],
    };
    const tools = new WorkspaceTools(
      { getWorkspaceRoot: () => root, getStore: () => db, getIndexedPaths: () => paths, getPolicy: () => undefined } as any,
      {} as any,
      root,
    );
    expect(tools.coverage(["api.ts"])).toMatchObject([{ hit: 1, total: 1, namedTests: ["routes.test.ts"] }]);
    expect(tools.forecast("fix @api.ts").tests).toMatchObject([
      { path: "routes.test.ts", sources: ["api.ts"] },
    ]);
    expect(tools.brief(["api.ts"])).toContain("Suggested test routes.test.ts");
    fs.utimesSync(path.join(root, "routes.test.ts"), new Date(), new Date(Date.now() + 5000));
    expect(tools.changes(["api.ts"]).tests).toHaveLength(0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
