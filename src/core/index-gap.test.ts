import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs"; import * as http from "node:http"; import * as os from "node:os"; import * as path from "node:path";
import { defaultCodebaseTools } from "../agent/agent";
import { OpenContext } from "./context";
import { SqliteStore, readStoreIdentity } from "./sqlite-store";

const cleanup: (() => void)[] = [];
// Last in, first out: Windows does not delete an index that is still open.
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c(); });

function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-gap-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "a.ts"), "export function alpha() { return 1; }\n");
  return dir;
}

describe("the agent's tools on an index that has no answers", () => {
  it("says the index is empty instead of that nothing was found", async () => {
    const root = workspace();
    const context = await OpenContext.create({ workspaceRoot: root, embedding: { provider: "none", model: "none", dimension: 8, batchSize: 8 } });
    cleanup.push(() => context.close());
    const call = (name: string, args: any) => defaultCodebaseTools(context).find(t => t.name === name)!.handler(args);
    for (const [name, args] of [["codebase-retrieval", { information_request: "alpha" }], ["find-symbol-definition", { symbol: "alpha" }], ["find-symbol-references", { symbol: "alpha" }], ["list-files", {}], ["repo-map", {}]] as const) {
      expect(await call(name, args), name).toMatch(/^The index is empty: .* has not been indexed yet/);
    }
    expect(await call("read-file", { path: "a.ts" })).toContain("alpha");
    await context.indexWorkspace();
    expect(await call("find-symbol-definition", { symbol: "alpha" })).toContain("a.ts");
    expect(await call("find-symbol-definition", { symbol: "beta" })).toMatch(/^No definition found/);
  });
});

describe("a model whose vector length is not known", () => {
  it("is asked for it, so indexing works", async () => {
    const server = http.createServer((req, res) => {
      let body = ""; req.on("data", d => body += d); req.on("end", () => res.end(JSON.stringify({ embeddings: JSON.parse(body).input.map(() => [1, 0, 0, 0, 0]) })));
    });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => server.close());
    const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
    const config = { workspaceRoot: workspace(), embedding: { provider: "ollama", model: "my-model", baseUrl, dimension: 0, batchSize: 8 } } as const;
    const context = await OpenContext.create(config);
    cleanup.push(() => context.close());
    expect((context as any).embedder.getDimension()).toBe(5);
    await context.indexWorkspace();
    expect(context.getIndexHealth().state).toBe("ready");
    expect(context.getChunkCount()).toBeGreaterThan(0);

    // Later the server is off. Its index still opens, and answers from words at once.
    context.close(); server.closeAllConnections(); await new Promise(r => server.close(r));
    const start = Date.now();
    const reopened = await OpenContext.create(config);
    cleanup.push(() => reopened.close());
    const { finalResults, keywordOnlyReason } = await reopened.searchDebug("alpha");
    expect(finalResults.map(r => r.chunk.path)).toEqual(["a.ts"]);
    expect(keywordOnlyReason).toBe(`Ollama is not running at ${baseUrl}`);
    expect(Date.now() - start).toBeLessThan(3000);
  });
  it("does not clear an index for a model that returns another length than expected", async () => {
    const workspaceRoot = workspace();
    const keyword = await OpenContext.create({ workspaceRoot, embedding: { provider: "none", model: "none", dimension: 8, batchSize: 8 } });
    await keyword.indexWorkspace();
    keyword.close();
    const embedder = { embed: async (texts: string[]) => texts.map(() => [1, 0, 0]), getDimension: () => 8, getModel: () => "my-model" };
    await expect(OpenContext.create({ workspaceRoot, embedding: { provider: "ollama", model: "my-model", dimension: 8, batchSize: 8 }, embedder, onMismatch: "verify" }))
      .rejects.toThrow(/keyword index was kept.*my-model returned 3 numbers per text where 8 were expected[\s\S]*--provider none/);
    expect(readStoreIdentity(path.join(workspaceRoot, ".open-context"))).toMatchObject({ populated: true, hasVectors: false });
  });
  it("is asked for it when an empty index only has somebody's guess", async () => {
    const workspaceRoot = workspace();
    // oce 0.9.0 left this behind when the model did not work the first time.
    const left = new SqliteStore(path.join(workspaceRoot, ".open-context"), 1024, { embeddingModel: "ollama:my-model" });
    await left.initialize();
    left.close();
    let dimension = 0;
    const embedder = { embed: async (texts: string[]) => { dimension = 3; return texts.map(() => [1, 0, 0]); }, getDimension: () => dimension, getModel: () => "my-model" };
    const context = await OpenContext.create({ workspaceRoot, embedding: { provider: "ollama", model: "my-model", dimension: 0, batchSize: 8 }, embedder, onMismatch: "verify" });
    cleanup.push(() => context.close());
    expect((await context.indexWorkspace()).failed).toBeUndefined();
    expect(readStoreIdentity(path.join(workspaceRoot, ".open-context"))).toMatchObject({ populated: true, dimension: 3 });
  });
  it("names the model when it cannot be asked", async () => {
    await expect(OpenContext.create({ workspaceRoot: workspace(), embedding: { provider: "ollama", model: "my-model", baseUrl: "http://127.0.0.1:9", dimension: 0, batchSize: 8 } }))
      .rejects.toThrow(/ollama:my-model embeddings are not working\. Reason: /);
  });
});
