import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRequire } from "module";
import { OpenContext } from "./context";
import { OpenContextConfig } from "./types";
import { EmbeddingProvider } from "./embedder";
import { indexGap } from "./index-gap";
import { SqliteStore, readStoreIdentity } from "./sqlite-store";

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
  vi.restoreAllMocks();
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

describe("a run that was killed", () => {
  it("leaves an index that is not called ready, until one gets to its end", async () => {
    const first = await create(working);
    await first.incrementalIndex();
    const note = (run: object) => first.getStore().setMetaValue("index_run", JSON.stringify({ id: "x", pid: process.pid, host: os.hostname(), at: Date.now() - 600_000, ...run }));
    note({}); // it had nothing left to store
    const second = await create(working, { onMismatch: "refuse" });
    expect(second.getIndexHealth()).toEqual({ state: "ready", failedFiles: 0, ran: false });
    note({ lacks: true });
    expect(second.getIndexHealth()).toEqual({ state: "incomplete", failedFiles: 0, reason: expect.stringMatching(/stopped before its end/), ran: false });
    expect(indexGap(second)).toMatch(/^Note: the index is incomplete, so something missing here may still exist\. Reason: the last index run was stopped/);
    // The next one is stopped as well, before it has looked at any file.
    const third = await create(working);
    third.getStore().startRun();
    third.close();
    expect(second.getIndexHealth().state).toBe("incomplete");
    await first.incrementalIndex();
    expect(second.getIndexHealth()).toEqual({ state: "ready", failedFiles: 0, ran: false });
  });

  it("is no different when only its index was closed", async () => {
    const reader = await create(working);
    await reader.incrementalIndex();
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 2;\n");
    let closed = () => {};
    const first = await create({ ...working, embed: () => new Promise((_, reject) => { closed = () => reject(new Error("closed")); first.close(); }) });
    const run = first.indexWorkspace().catch(() => {});
    await vi.waitFor(() => expect(reader.getIndexHealth()).toMatchObject({ state: "incomplete", reason: expect.stringMatching(/stopped before its end/) }));
    closed();
    await run;
    await reader.incrementalIndex();
    expect(reader.getIndexHealth().state).toBe("ready");
  });

  it.each([
    ["while it looks for files", "incrementalIndex", "collectFiles", "ready"],
    ["and everything it read was in the index", "indexWorkspace", "embed", "ready"],
    ["and a file was new", "indexWorkspace", "embed", "incomplete"],
    ["and a file was new, without embeddings", "incrementalIndex", "replaceFiles", "incomplete"],
    ["after the new file was in", "indexWorkspace", "recordGitState", "ready"],
  ] as const)("is closed %s", async (_, how, at, state) => {
    const config = at === "replaceFiles" ? { keywordOnly: "explicit" as const } : {};
    const reader = await create(working, config);
    await reader.incrementalIndex();
    if (_.includes("new")) fs.writeFileSync(path.join(dir, "b.ts"), "export const b = 2;\n");
    const ctx = await create({ ...working }, config) as any;
    const owner = { collectFiles: ctx.fileFilter, embed: ctx.embedder, replaceFiles: ctx.store, recordGitState: ctx }[at];
    owner[at] = async () => { ctx.close(); throw new Error("closed"); };
    await expect(ctx[how]()).rejects.toThrow();
    expect(reader.getIndexHealth().state).toBe(state);
  });
});

it.each([["with", {}], ["without", { keywordOnly: "explicit" as const }]])("a run after a first full one that was stopped does the rest, %s embeddings", async (_, config) => {
  for (let i = 0; i < 119; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), `export function f${i}() { return ${i}; }\n`);
  const first = await create(working, config);
  await expect(first.indexWorkspace((status, done) => { if (status === "indexing" && done >= 48) throw new Error("stopped"); })).rejects.toThrow("stopped");
  const stored = first.getStatus().indexedFiles;
  expect(stored).toBeGreaterThanOrEqual(48);
  first.close();
  const stages = new Set<string>();
  const second = await create(working, config);
  const { alreadyIndexed, newlyIndexed } = await second.incrementalIndex(status => stages.add(status));
  expect([alreadyIndexed.length, newlyIndexed.length]).toEqual([stored, 120 - stored]);
  expect([...stages]).not.toContain("linking");
});

describe("an index that another program keeps locked", () => {
  const save = { path: "b.ts", contents: "export const b = 2;\n" };
  /** Locks it; SQLite waits for a moment only, so that the test does not. */
  function lock(ctx: OpenContext): () => void {
    (ctx.getStore() as any).db.pragma("busy_timeout = 1");
    const db = new (createRequire(__filename)("better-sqlite3"))(ctx.getStore().getDbPath());
    db.exec("BEGIN IMMEDIATE");
    return () => { db.exec("ROLLBACK"); db.close(); };
  }

  it("is waited for by a run, a save and a removal, and nothing is embedded twice", async () => {
    const embed = vi.fn(working.embed);
    const ctx = await create({ ...working, embed });
    for (const [write, embeds] of [[() => ctx.indexWorkspace(), 1], [() => ctx.addFiles([save]), 1], [() => ctx.removeFromIndex(["b.ts"]), 0]] as const) {
      embed.mockClear();
      const release = lock(ctx);
      const done = write();
      await new Promise(r => setTimeout(r, 50));
      release();
      await done;
      expect(embed).toHaveBeenCalledTimes(embeds);
    }
    expect(ctx.getStore().getIndexedPaths()).toEqual(["a.ts"]);
    expect(ctx.getIndexHealth().state).toBe("ready");
  });

  it("is waited for on opening", async () => {
    vi.spyOn(SqliteStore.prototype, "initialize").mockRejectedValueOnce(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }));
    expect((await create(working, { onMismatch: "verify" })).getIndexHealth().state).toBe("empty");
  });

  /** A save that waits as long as it may. */
  async function saveInVain(ctx: OpenContext): Promise<void> {
    const release = lock(ctx);
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const saved = expect(ctx.addFiles([save])).rejects.toMatchObject({ code: "SQLITE_BUSY", message: expect.stringMatching(/^Another program is writing to the index in .*\. Close it, or try again later\.$/) });
      await vi.advanceTimersByTimeAsync(20_000);
      await saved;
    } finally {
      vi.useRealTimers();
      release();
    }
  }

  it("does not count for a file that was deleted before the next try", async () => {
    const ctx = await create(working);
    await ctx.incrementalIndex();
    await saveInVain(ctx);
    await ctx.removeFromIndex(["a.txt"]);
    expect(ctx.getIndexHealth()).toMatchObject({ state: "incomplete", failedFiles: 1 });
    await ctx.removeFromIndex(["b.ts"]);
    expect(ctx.getIndexHealth()).toMatchObject({ state: "ready", failedFiles: 0 });
  });

  it("is given up after a while, with an error that says what to do", async () => {
    const ctx = await create(working);
    await saveInVain(ctx);
    expect(ctx.getIndexHealth()).toMatchObject({ failedFiles: 1, reason: expect.stringMatching(/^Another program/) });
    expect(await ctx.addFiles([save], true)).toMatchObject({ newlyIndexed: ["b.ts"], alreadyIndexed: [] });
    expect(ctx.getIndexHealth()).toEqual({ state: "ready", failedFiles: 0, ran: false });
    // What went in the last time is left out, unless it has changed.
    expect(await ctx.addFiles([save, { path: "c.ts", contents: "" }], true)).toMatchObject({ newlyIndexed: ["c.ts"], alreadyIndexed: ["b.ts"] });
    expect(await ctx.addFiles([{ ...save, contents: "" }], true)).toMatchObject({ newlyIndexed: ["b.ts"] });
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
