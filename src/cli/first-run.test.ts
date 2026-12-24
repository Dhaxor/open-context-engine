import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildProgram } from "./index";
import { createCliIo } from "./io";
import { __setTransformersInstalledForTests, __setTransformersLoaderForTests } from "../core/embedder";
import { SqliteStore, readStoreIdentity } from "../core/sqlite-store";

/**
 * What a new user does: no flags, no key, no optional package. And what must
 * never follow from it: a command that reads the index clearing it.
 */

let dir: string;
let out: string;
let err: string;
const env = { ...process.env };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-first-run-"));
  out = ""; err = "";
  fs.writeFileSync(path.join(dir, "auth.ts"), "export function validateToken(token: string) {\n  return token.length > 10;\n}\n");
  for (const name of ["VOYAGE_API_KEY", "OPENAI_API_KEY", "OCE_EMBEDDING_PROVIDER", "OLLAMA_BASE_URL"]) delete process.env[name];
  __setTransformersInstalledForTests(false);
  __setTransformersLoaderForTests(async () => ({
    env: {}, pipeline: async () => async (texts: string[]) => ({ tolist: () => texts.map(t => new Array(384).fill(0).map((_, i) => ((t.length * (i + 1)) % 7) + 1)) }),
  }));
});
afterEach(() => {
  process.env = { ...env };
  __setTransformersInstalledForTests(null);
  __setTransformersLoaderForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<string> {
  out = "";
  const io = createCliIo({ out: (s) => { out += s; }, err: (s) => { err += s; } });
  await buildProgram(io).parseAsync([...args, "-w", dir], { from: "user" });
  return out;
}
const storeDir = () => path.join(dir, ".open-context");
const identity = () => readStoreIdentity(storeDir());

/** Row ids of the indexed chunks: a rebuild that puts the same files back
 *  would otherwise look like an index nobody touched. */
async function chunkRows(): Promise<unknown> {
  const store = new SqliteStore(storeDir(), 1, { readOnly: true, keywordOnly: "fallback" });
  await store.initialize();
  try {
    return (store as any).db.prepare("SELECT rowid, id FROM chunks ORDER BY rowid").all();
  } finally {
    store.close();
  }
}

/** An index with vectors, stamped with a provider that is not around. */
async function semanticIndex(embeddingModel: string, dimension: number): Promise<void> {
  const store = new SqliteStore(storeDir(), dimension, { embeddingModel });
  await store.initialize();
  store.add({ id: "old", path: "auth.ts", startLine: 1, endLine: 3, contents: "function validateToken() {}", symbolName: "validateToken", vector: new Array(dimension).fill(0.1) });
  store.close();
}

/** Every command that reads the index, with no provider named. */
const READS: string[][] = [["search", "validateToken"], ["map", "--no-index"], ["status"]];

describe("a first run with no flags, no key and no optional package", () => {
  it("indexes and searches", async () => {
    expect(await run("index")).toMatch(/New: 1 .*Chunks: 1/);
    expect(await run("search", "validateToken")).toContain("auth.ts");
    expect(await run("map")).toContain("validateToken");
    expect(identity()).toEqual({ populated: true, hasVectors: false, keywordOnly: "fallback" });
  });

  it("recovers a workspace where 0.9.0 left an empty semantic index", async () => {
    const store = new SqliteStore(storeDir(), 384, { embeddingModel: "local:Xenova/all-MiniLM-L6-v2" });
    await store.initialize();
    store.close();
    expect(await run("index")).toMatch(/Chunks: 1/);
    expect(await run("search", "validateToken")).toContain("auth.ts");
  });

  it("moves up to semantic search on the next index run after the package is installed", async () => {
    await run("index");
    const before = await chunkRows();
    __setTransformersInstalledForTests(true);
    for (const args of READS) await run(...args);
    expect(await chunkRows()).toEqual(before);
    expect(identity()?.keywordOnly).toBe("fallback");

    expect(await run("index")).toMatch(/Chunks: 1/);
    expect(identity()).toMatchObject({ populated: true, hasVectors: true, provider: "local" });
    expect(await run("search", "validateToken")).toContain("auth.ts");
  });

  it("keeps the keyword index when the installed package does not work", async () => {
    await run("index");
    __setTransformersInstalledForTests(true);
    __setTransformersLoaderForTests(async () => { throw new Error("libonnxruntime.so.1: cannot open shared object file"); });
    await expect(run("index")).rejects.toThrow(/existing keyword index was kept.*libonnxruntime/);
    expect(await run("search", "validateToken")).toContain("auth.ts");
  });
});

describe("commands that read never clear an index", () => {
  it.each([true, false])("built with an explicit -p none (local embeddings installed: %s)", async (installed) => {
    await run("index", "-p", "none");
    const before = await chunkRows();
    __setTransformersInstalledForTests(installed);
    for (const args of READS) await run(...args);
    expect(await run("search", "validateToken")).toContain("auth.ts");
    expect(await chunkRows()).toEqual(before);

    // Not even an index run changes what the user chose.
    await run("index");
    expect(identity()).toMatchObject({ populated: true, keywordOnly: "explicit" });
  });

  it.each([
    ["voyage:voyage-code-3", 1024, /voyage:voyage-code-3[^]*VOYAGE_API_KEY[^]*not changed/],
    ["local:Xenova/all-MiniLM-L6-v2", 384, /local:Xenova\/all-MiniLM-L6-v2[^]*npm install[^]*not changed/],
  ])("built with %s, which is not available now", async (embeddingModel, dimension, message) => {
    await semanticIndex(embeddingModel, dimension);
    const before = await chunkRows();
    await expect(run("search", "validateToken")).rejects.toThrow(message);
    await expect(run("map")).rejects.toThrow(message);
    await run("status");
    expect(out).toContain(embeddingModel.replace(":", "/"));
    await expect(run("index")).rejects.toThrow(message);
    expect(await chunkRows()).toEqual(before);
    expect(identity()?.hasVectors).toBe(true);

    // The way out that the message names.
    expect(await run("index", "--provider", "none")).toMatch(/Chunks: 1/);
    expect(await run("search", "validateToken")).toContain("auth.ts");
  });

  it("when the command names another provider than the index was built with", async () => {
    await semanticIndex("ollama:nomic-embed-text", 768);
    const before = await chunkRows();
    for (const provider of ["none", "local"]) {
      __setTransformersInstalledForTests(true);
      await expect(run("search", "validateToken", "-p", provider)).rejects.toThrow(/not changed/);
    }
    expect(await chunkRows()).toEqual(before);
  });

  it("and status names a rebuild that works, also when the index does not say what built it", async () => {
    __setTransformersInstalledForTests(true);
    const store = new SqliteStore(storeDir(), 1024);
    await store.initialize();
    store.add({ id: "old", path: "auth.ts", startLine: 1, endLine: 3, contents: "function validateToken() {}", symbolName: "validateToken", vector: new Array(1024).fill(0.1) });
    store.close();
    const command = (await run("status")).match(/stale .* run 'oce ([^']+)' to rebuild/)![1];
    await run(...command.split(" "));
    expect(await run("status")).not.toContain("stale");
    expect(await run("search", "validateToken")).toContain("auth.ts");
  });

  it("while an index run given another provider still rebuilds", async () => {
    await semanticIndex("ollama:nomic-embed-text", 768);
    __setTransformersInstalledForTests(true);
    expect(await run("index", "-p", "local")).toMatch(/New: 1 .*Chunks: 1/);
    expect(identity()).toMatchObject({ populated: true, provider: "local", dimension: 384 });
  });
});
