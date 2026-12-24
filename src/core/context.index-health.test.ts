import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OpenContext } from "./context";
import { OpenContextConfig } from "./types";
import { EmbeddingProvider } from "./embedder";
import { readStoreIdentity } from "./sqlite-store";

const DIM = 4;
const working: EmbeddingProvider = { embed: async (texts) => texts.map(() => [1, 2, 3, 4]), getDimension: () => DIM, getModel: () => "one" };
const down: EmbeddingProvider = { ...working, embed: async () => { throw new Error("provider is down"); } };

let dir: string;
let open: OpenContext[];
beforeEach(async () => {
  open = [];
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oce-health-"));
  fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
});
afterEach(async () => {
  for (const c of open) c.close();
  await fs.promises.rm(dir, { recursive: true, force: true });
});
async function create(embedder: EmbeddingProvider, config: Partial<OpenContextConfig> = {}): Promise<OpenContext> {
  const ctx = await OpenContext.create({
    workspaceRoot: dir, storePath: path.join(dir, ".store"), policy: false, embedder,
    embedding: { provider: "ollama", model: "one", dimension: DIM, batchSize: 32 }, ...config,
  });
  open.push(ctx);
  return ctx;
}

describe("getIndexHealth", () => {
  it("tells an index that was never built from one with nothing to index", async () => {
    fs.rmSync(path.join(dir, "a.ts"));
    const ctx = await create(working);
    expect(ctx.getIndexHealth()).toEqual({ state: "empty", failedFiles: 0, ran: false });
    await ctx.incrementalIndex();
    expect(ctx.getIndexHealth()).toEqual({ state: "empty", failedFiles: 0, ran: true });
  });

  it("follows a file from failed to indexed", async () => {
    const ctx = await create(working);
    await ctx.incrementalIndex();
    expect(ctx.getIndexHealth()).toEqual({ state: "ready", failedFiles: 0, ran: true });
    (ctx as any).embedder = down;
    // What the file watcher calls.
    await ctx.addFiles([{ path: "b.ts", contents: "export const b = 2;\n" }]);
    expect(ctx.getIndexHealth()).toMatchObject({ state: "incomplete", failedFiles: 1, reason: expect.stringContaining("provider is down") });
    (ctx as any).embedder = working;
    await ctx.addFiles([{ path: "b.ts", contents: "export const b = 2;\n" }]);
    expect(ctx.getIndexHealth()).toEqual({ state: "ready", failedFiles: 0, ran: true });
  });

  it("forgets a failed file that was deleted", async () => {
    const ctx = await create(working);
    await ctx.incrementalIndex();
    (ctx as any).embedder = down;
    await ctx.addFiles([{ path: "b.ts", contents: "export const b = 2;\n" }]);
    await ctx.removeFromIndex(["b.ts"]);
    expect(ctx.getIndexHealth().state).toBe("ready");
  });

  it("keeps a run that stopped halfway on record until one finishes", async () => {
    const ctx = await create(working);
    await ctx.incrementalIndex();
    const collect = (ctx as any).fileFilter.collectFiles;
    (ctx as any).fileFilter.collectFiles = async () => { throw new Error("EACCES: permission denied"); };
    await expect(ctx.incrementalIndex()).rejects.toThrow("EACCES");
    await ctx.addFiles([{ path: "b.ts", contents: "export const b = 2;\n" }]);
    expect(ctx.getIndexHealth()).toMatchObject({ state: "incomplete", reason: "EACCES: permission denied" });
    (ctx as any).fileFilter.collectFiles = collect;
    await ctx.incrementalIndex();
    expect(ctx.getIndexHealth().state).toBe("ready");
  });
});

describe("files that another process could not index", () => {
  it("are known to whoever opens the index, until they are in", async () => {
    const first = await create(working);
    await first.incrementalIndex();
    fs.writeFileSync(path.join(dir, "b.ts"), "export const b = 2;\n");
    (first as any).embedder = down;
    await first.incrementalIndex();
    first.close();

    const second = await create(working, { onMismatch: "refuse" });
    const missing = { state: "incomplete", failedFiles: 1, reason: expect.stringContaining("provider is down") };
    expect(second.getIndexHealth()).toEqual({ ...missing, ran: false });
    await second.addFiles([{ path: "a.ts", contents: "export const a = 3;\n" }]);
    expect(second.getIndexHealth()).toEqual({ ...missing, ran: false });
    const third = await create(working, { onMismatch: "refuse" });
    await second.addFiles([{ path: "b.ts", contents: "export const b = 2;\n" }]);
    for (const c of [second, third]) expect(c.getIndexHealth()).toEqual({ state: "ready", failedFiles: 0, ran: false });
  });

  it("are known after a run that stopped, until one gets to its end", async () => {
    const first = await create({ ...working, embed: async () => { throw Object.assign(new Error("401 Unauthorized"), { status: 401 }); } });
    await expect(first.indexWorkspace()).rejects.toThrow(/rejected the API key/);
    first.close();
    const second = await create(working);
    expect(second.getIndexHealth()).toMatchObject({ state: "empty", failedFiles: 1, reason: expect.stringMatching(/rejected the API key/), ran: false });
    await second.incrementalIndex();
    expect((await create(working)).getIndexHealth()).toEqual({ state: "ready", failedFiles: 0, ran: false });
  });
});

describe("onMismatch", () => {
  const other = { embedding: { provider: "ollama" as const, model: "two", dimension: DIM, batchSize: 32 } };
  const model = (name: string, from = working): EmbeddingProvider => ({ ...from, getModel: () => name });
  const identity = () => readStoreIdentity(path.join(dir, ".store"));

  it("verify: replaces the index only once the new provider has answered", async () => {
    const ctx = await create(working);
    await ctx.incrementalIndex();
    ctx.close();
    await expect(create(model("two", down), { ...other, onMismatch: "verify" })).rejects.toThrow(/ollama:two embeddings are not working, so the existing ollama:one index was kept\. Reason: provider is down/);
    expect(identity()).toMatchObject({ populated: true, model: "one" });

    const next = await create(model("two"), { ...other, onMismatch: "verify" });
    expect(next.getChunkCount()).toBe(0);
    await next.incrementalIndex();
    expect(identity()).toMatchObject({ populated: true, model: "two" });
  });

  it("verify: asks nothing of the provider when the index already matches", async () => {
    const ctx = await create(working);
    await ctx.incrementalIndex();
    ctx.close();
    expect((await create(down, { onMismatch: "verify" })).getChunkCount()).toBe(1);
  });

  it("is a rebuild for library users who say nothing, as it always was", async () => {
    const ctx = await create(working);
    await ctx.incrementalIndex();
    ctx.close();
    expect((await create(model("two", down), other)).getChunkCount()).toBe(0);
  });
});

describe("replacing files in the index", () => {
  const paths = (ctx: OpenContext) => ctx.getStore().getIndexedPaths().sort();

  it("keeps what a full index had when the provider goes down", async () => {
    fs.writeFileSync(path.join(dir, "b.ts"), "export const b = 2;\n");
    const ctx = await create(working);
    await ctx.indexWorkspace();
    (ctx as any).embedder = down;
    expect((await ctx.indexWorkspace()).failed).toHaveLength(2);
    expect(paths(ctx)).toEqual(["a.ts", "b.ts"]);
  });

  it("keeps a changed file's old chunks until the new ones are there, and tries it again", async () => {
    const ctx = await create(working);
    await ctx.indexWorkspace();
    fs.writeFileSync(path.join(dir, "a.ts"), "export const changed = 1;\n");
    (ctx as any).embedder = down;
    await ctx.incrementalIndex();
    expect(ctx.getStore().getChunksByPath("a.ts").map(c => c.contents).join()).toContain("const a");
    (ctx as any).embedder = working;
    expect((await ctx.incrementalIndex()).newlyIndexed).toEqual(["a.ts"]);
    expect(ctx.getStore().getChunksByPath("a.ts").map(c => c.contents)).toEqual([expect.stringContaining("changed")]);
  });

  it("drops the chunks of a file that no longer has any", async () => {
    const ctx = await create(working);
    await ctx.indexWorkspace();
    fs.writeFileSync(path.join(dir, "a.ts"), "");
    await ctx.incrementalIndex();
    expect(paths(ctx)).toEqual([]);
  });

  it("drops deleted files on a full index", async () => {
    const ctx = await create(working);
    await ctx.indexWorkspace();
    fs.renameSync(path.join(dir, "a.ts"), path.join(dir, "c.ts"));
    await ctx.indexWorkspace();
    expect(paths(ctx)).toEqual(["c.ts"]);
  });
});
