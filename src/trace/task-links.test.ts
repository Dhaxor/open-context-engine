import { expect, test } from "vitest";
import { WorkspaceTools } from "./intelligence";
import { computeBlobName } from "../core/utils";
import { taskLinks } from "./task-links";

function fixture(files: Record<string, string>) {
  const hashes = new Map(Object.entries(files).map(([file, text]) => [file, computeBlobName(file, text)]));
  const tools = new WorkspaceTools(
    {
      getIndexedPaths: () => Object.keys(files),
      getPolicy: () => ({ ignore: ["private/**"] }),
      getStore: () => ({
        getFileHashes: () => hashes,
        getCallerSources: () => Object.keys(files),
        getChunksByPath: (file: string) =>
          file === "lib.ts" ? [{ symbolName: "subtotal", startLine: 1 }] : [],
        getGraphEdgesFrom: () => [],
        getGraphEdgesTo: () => [],
      }),
    } as any,
    {} as any,
    "",
  );
  tools.document = (file) => ({ path: file, text: files[file], editable: false, revision: "v1" });
  return tools;
}
test("locates real direct and transitive calls and includes locations in a bounded task packet", async () => {
  const tools = fixture({
    "lib.ts": "export function subtotal(){return 4}",
    "mid.ts": "import {subtotal} from './lib';\nexport function order(){return subtotal()}",
    "main.ts": "import {order} from './mid';\nexport function collect(){order()}",
    "copy.ts": "function subtotal(){return 1} function ignore(){subtotal()}",
    "private/main.ts": "import {subtotal} from '../lib';function hidden(){subtotal()}",
  });
  const run = await tools.planContext("fix subtotal", ["lib.ts"], {}, new AbortController().signal);
  expect(run.prediction.routes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: "mid.ts", line: 2, from: "lib.ts", depth: 1 }),
      expect.objectContaining({ path: "main.ts", line: 2, from: "mid.ts", depth: 2 }),
    ]),
  );
  expect(run.prompt).toContain("mid.ts:2");
  expect(run.prompt).not.toMatch(/private|copy/);
  expect(run.summary.estimated).toBeLessThanOrEqual(run.summary.budget);
});
test("links service consumers even without import edges, excluding stale and ambiguous routes", async () => {
  const files = {
    "api.ts": "app.get('/orders/:id', getOrder)",
    "mobile.ts": "export async function receive(){ return fetch('/orders/{id}') }",
    "private/router.ts": "app.get('/orders/:id', secret)",
  };
  const tools = fixture(files);
  const run = () => taskLinks(tools, "review API", ["api.ts"]);
  expect((await run()).routes).toMatchObject([{ via: "consumer", path: "mobile.ts", line: 1 }]);
  const doubled = fixture({ ...files, "another.ts": files["api.ts"] });
  expect(await taskLinks(doubled, "check", ["api.ts"])).toEqual({ routes: [], partial: true });
  files["mobile.ts"] += " ";
  expect(await run()).toEqual({ routes: [], partial: true });
});
test("respects cancellation and excluded roots before starting a parser", async () => {
  const tools = fixture({ "private/g.ts": "app.get('/api',test)" });
  expect(await taskLinks(tools, "test", ["private/g.ts"])).toEqual({ routes: [], partial: false });
  await expect(taskLinks(tools, "test", [], AbortSignal.abort())).rejects.toThrow();
});
