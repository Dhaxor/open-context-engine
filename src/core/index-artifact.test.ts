import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import Database from "better-sqlite3";
import { getLoadablePath } from "sqlite-vec";
import { OpenContext } from "./context";
import { EmbeddingProvider } from "./embedder";
import { readStoreIdentity } from "./sqlite-store";
import { OpenContextConfig } from "./types";
import { installArtifact, readArtifactManifest, packArtifact, pullArtifact, pushArtifact } from "./index-artifact";

/** Team index sync: export on one "machine", install on another, reconcile. */

const DIM = 4;

function countingEmbedder(): { embedder: EmbeddingProvider; calls: () => number } {
  let calls = 0;
  return {
    embedder: {
      embed: async (texts: string[]) => { calls += texts.length; return texts.map(t => [t.length % 5, 0.2, 0.3, 0.4]); },
      getDimension: () => DIM,
      getModel: () => "mock-model",
    },
    calls: () => calls,
  };
}

let dirs: string[] = [];

async function tmpDir(prefix: string): Promise<string> {
  const d = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

beforeEach(() => { dirs = []; });
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dirs) await fs.promises.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function makeWorkspace(files: Record<string, string>): Promise<string> {
  const ws = await tmpDir("oce-team-ws-");
  for (const [rel, contents] of Object.entries(files)) {
    await fs.promises.mkdir(path.join(ws, path.dirname(rel)), { recursive: true });
    await fs.promises.writeFile(path.join(ws, rel), contents);
  }
  return ws;
}

async function makeContext(ws: string, embedder: EmbeddingProvider): Promise<OpenContext> {
  return OpenContext.create({
    workspaceRoot: ws,
    storePath: path.join(ws, ".store"),
    embedding: { provider: "ollama", model: "mock-model", dimension: DIM, batchSize: 32 },
    embedder,
    policy: false,
  });
}

const FILES = {
  "src/auth.ts": "export function authenticate(user: string) {\n  return user.length > 0;\n}\n",
  "src/billing.ts": "export function charge(amount: number) {\n  return amount * 100;\n}\n",
};

describe("embedding model identity across real and stand-in embedders", () => {
  // The CLI's `status` and `push-index --no-index` open the store with a
  // stand-in embedder for the configured provider. It must carry the same
  // identity the real provider stamped, or the open reads as a model change:
  // push-index would wipe the index it was asked to export, and status would
  // call every index stale.
  it("a stand-in for the configured provider neither wipes nor flags the index", async () => {
    const ws = await makeWorkspace(FILES);
    const built = await makeContext(ws, countingEmbedder().embedder);
    await built.indexWorkspace();
    const chunks = built.getStatus().totalChunks;
    expect(chunks).toBeGreaterThan(0);
    built.close();

    // The real provider for the same configuration (constructing it makes no
    // network call).
    const real = await OpenContext.create({
      workspaceRoot: ws,
      storePath: path.join(ws, ".store"),
      embedding: { provider: "ollama", model: "mock-model", dimension: DIM, batchSize: 32 },
      policy: false,
    });
    expect(real.getStatus().totalChunks).toBe(chunks);
    real.close();

    const standIn: EmbeddingProvider = {
      embed: async () => { throw new Error("does not embed"); },
      getDimension: () => DIM,
      getModel: () => "mock-model",
    };
    const reader = await OpenContext.create({
      workspaceRoot: ws,
      storePath: path.join(ws, ".store"),
      embedding: { provider: "ollama", model: "mock-model", dimension: DIM, batchSize: 32 },
      embedder: standIn,
      readOnly: true,
      policy: false,
    });
    expect(reader.getStatus().totalChunks).toBe(chunks);
    expect(reader.getStatus().staleReason).toBeUndefined();
    reader.close();
  });
});

describe("index artifact export/install", () => {
  it("round-trips: exported index searches identically after install elsewhere", async () => {
    const producer = countingEmbedder();
    const ws1 = await makeWorkspace(FILES);
    const ctx1 = await makeContext(ws1, producer.embedder);
    await ctx1.indexWorkspace();
    const artifact = path.join(await tmpDir("oce-team-art-"), "index.db.gz");
    const manifest = await ctx1.exportIndex(artifact);
    ctx1.close();

    expect(manifest.chunkCount).toBeGreaterThan(0);
    expect(manifest.embeddingModel).toBe("mock-model");
    expect(manifest.dimension).toBe(DIM);

    // "Teammate": same files, fresh machine, empty store.
    const ws2 = await makeWorkspace(FILES);
    const installed = await installArtifact(artifact, path.join(ws2, ".store"), { model: "mock-model", dimension: DIM });
    expect(installed.chunkCount).toBe(manifest.chunkCount);

    const consumer = countingEmbedder();
    const ctx2 = await makeContext(ws2, consumer.embedder);
    try {
      // Reconcile: identical files → hashes match → nothing re-embeds.
      const r = await ctx2.incrementalIndex();
      expect(r.newlyIndexed).toEqual([]);
      expect(r.alreadyIndexed.length).toBe(2);
      expect(consumer.calls()).toBe(0);
      const hits = await ctx2.search("authenticate user");
      expect(hits).toContain("src/auth.ts");
    } finally {
      ctx2.close();
    }
  });

  it("reconciles only locally changed files after install", async () => {
    const producer = countingEmbedder();
    const ws1 = await makeWorkspace(FILES);
    const ctx1 = await makeContext(ws1, producer.embedder);
    await ctx1.indexWorkspace();
    const artifact = path.join(await tmpDir("oce-team-art-"), "index.db.gz");
    await ctx1.exportIndex(artifact);
    ctx1.close();

    const ws2 = await makeWorkspace({
      ...FILES,
      "src/billing.ts": "export function charge(amount: number) {\n  return amount * 200; // local change\n}\n",
      "src/new.ts": "export const fresh = 1;\n",
    });
    await installArtifact(artifact, path.join(ws2, ".store"), { model: "mock-model", dimension: DIM });
    const consumer = countingEmbedder();
    const ctx2 = await makeContext(ws2, consumer.embedder);
    try {
      const r = await ctx2.incrementalIndex();
      expect(r.newlyIndexed.sort()).toEqual(["src/billing.ts", "src/new.ts"]);
      expect(r.alreadyIndexed).toEqual(["src/auth.ts"]);
      expect(consumer.calls()).toBeGreaterThan(0);
    } finally {
      ctx2.close();
    }
  });

  it.each([[true, "incomplete"], [false, "ready"]])("says what a run had not stored yet when it was exported (%s): %s", async (lacks, state) => {
    const ws1 = await makeWorkspace(FILES);
    const ctx1 = await makeContext(ws1, countingEmbedder().embedder);
    await ctx1.indexWorkspace();
    ctx1.getStore().setMetaValue("index_run", JSON.stringify({ id: "x", pid: process.pid, host: os.hostname(), at: Date.now() - 600_000, lacks }));
    const artifact = path.join(await tmpDir("oce-team-art-"), "index.gz");
    await ctx1.exportIndex(artifact);
    ctx1.close();
    const ws2 = await makeWorkspace(FILES);
    await installArtifact(artifact, path.join(ws2, ".store"), { model: "mock-model", dimension: DIM });
    const ctx2 = await makeContext(ws2, countingEmbedder().embedder);
    try {
      expect([ctx2.getIndexHealth().state, ctx2.getStore().getMetaValue("index_run")]).toEqual([state, null]);
      await ctx2.incrementalIndex();
      expect(ctx2.getIndexHealth().state).toBe("ready");
    } finally { ctx2.close(); }
  });

  it("rejects an artifact from a different embedding space", async () => {
    const producer = countingEmbedder();
    const ws1 = await makeWorkspace(FILES);
    const ctx1 = await makeContext(ws1, producer.embedder);
    await ctx1.indexWorkspace();
    const artifact = path.join(await tmpDir("oce-team-art-"), "index.db.gz");
    await ctx1.exportIndex(artifact);
    ctx1.close();

    const store = path.join(await tmpDir("oce-team-store-"), ".store");
    await expect(installArtifact(artifact, store, { model: "voyage-code-3", dimension: 1024 }))
      .rejects.toThrow(/built with mock-model \(4d\)/);
  });

  it("takes the vector length from the artifact when it is not known here", async () => {
    const ws1 = await makeWorkspace(FILES);
    const ctx1 = await makeContext(ws1, countingEmbedder().embedder);
    await ctx1.indexWorkspace();
    ctx1.getStore().startRun(); // exported while an MCP server is at it
    const artifact = path.join(await tmpDir("oce-team-art-"), "index.db.gz");
    await ctx1.exportIndex(artifact);
    ctx1.getStore().endRun();
    const store = path.join(await tmpDir("oce-team-ws2-"), ".store");
    await expect(installArtifact(artifact, store, { provider: "ollama", model: "mock-model", dimension: 0 }))
      .resolves.toMatchObject({ dimension: DIM });
    ctx1.getStore().startRun();
    expect(readStoreIdentity(store)).toEqual({ populated: true, hasVectors: true, provider: "ollama", model: "mock-model", dimension: DIM });
    ctx1.close();
    await expect(installArtifact(artifact, store, { provider: "ollama", model: "other", dimension: 0 }))
      .rejects.toThrow(/built with ollama:mock-model \(4d\) but this workspace is configured for ollama:other\. /);
  });

  it("refuses an artifact from another provider serving the same model name", async () => {
    // The store rebuilds on any provider:model difference, so installing it
    // would only replace the local index with one the next open discards.
    const ws1 = await makeWorkspace(FILES);
    const ctx1 = await makeContext(ws1, countingEmbedder().embedder); // ollama:mock-model
    await ctx1.indexWorkspace();
    const artifact = path.join(await tmpDir("oce-team-art-"), "index.db.gz");
    await ctx1.exportIndex(artifact);
    ctx1.close();

    const store = path.join(await tmpDir("oce-team-ws2-"), ".store");
    await expect(installArtifact(artifact, store, { provider: "openai", model: "mock-model", dimension: DIM }))
      .rejects.toThrow(/built with ollama:mock-model \(4d\) but this workspace is configured for openai:mock-model/);
    await expect(installArtifact(artifact, store, { provider: "ollama", model: "mock-model", dimension: DIM }))
      .resolves.toMatchObject({ embeddingProvider: "ollama" });
  });

  it("backs up an existing database before install", async () => {
    const producer = countingEmbedder();
    const ws1 = await makeWorkspace(FILES);
    const ctx1 = await makeContext(ws1, producer.embedder);
    await ctx1.indexWorkspace();
    const artifact = path.join(await tmpDir("oce-team-art-"), "index.db.gz");
    await ctx1.exportIndex(artifact);
    ctx1.close();

    const ws2 = await makeWorkspace(FILES);
    const own = countingEmbedder();
    const ctx2 = await makeContext(ws2, own.embedder);
    await ctx2.indexWorkspace();
    ctx2.close();

    await installArtifact(artifact, path.join(ws2, ".store"), { model: "mock-model", dimension: DIM });
    expect(fs.existsSync(path.join(ws2, ".store", "context.db.pre-pull"))).toBe(true);
  });

  it("readArtifactManifest rejects a non-artifact database", async () => {
    const ws = await makeWorkspace(FILES);
    const producer = countingEmbedder();
    const ctx = await makeContext(ws, producer.embedder);
    await ctx.indexWorkspace();
    ctx.close();
    await expect(readArtifactManifest(path.join(ws, ".store", "context.db"))).rejects.toThrow(/no manifest/);
  });
});

/** What a machine is set up to search with. */
type Machine = "semantic" | "none" | "no-sqlite-vec";

const TARGETS = {
  semantic: { provider: "ollama", model: "mock-model", dimension: DIM },
  none: { provider: "none", model: "none", dimension: 1024 },
  "no-sqlite-vec": { provider: "ollama", model: "mock-model", dimension: DIM, keywordOnly: "fallback" },
} as const;

async function openAs(machine: Machine, ws: string, overrides: Partial<OpenContextConfig> = {}): Promise<OpenContext> {
  const { provider, model, dimension } = TARGETS[machine];
  return OpenContext.create({
    workspaceRoot: ws,
    storePath: path.join(ws, ".store"),
    embedding: { provider, model, dimension, batchSize: 32 },
    ...(machine === "none" ? {} : { embedder: countingEmbedder().embedder }),
    ...(machine === "no-sqlite-vec" ? { keywordOnly: "fallback" as const } : {}),
    policy: false,
    ...overrides,
  });
}

/** Index FILES the way `machine` would and pack the result. */
async function packAs(machine: Machine) {
  const ctx = await openAs(machine, await makeWorkspace(FILES));
  await ctx.indexWorkspace();
  const artifact = path.join(await tmpDir("oce-team-art-"), "index.db.gz");
  const manifest = await ctx.exportIndex(artifact);
  ctx.close();
  return { artifact, manifest };
}

/** A teammate with an index of their own, told apart by a file only they have. */
async function teammate(machine: Machine): Promise<string> {
  const ws = await makeWorkspace({ ...FILES, "src/mine.ts": "export function onlyMine() {\n  return 1;\n}\n" });
  const ctx = await openAs(machine, ws);
  await ctx.indexWorkspace();
  ctx.close();
  return ws;
}

/** The teammate's own index still opens, holds everything, and matches. */
async function expectOwnIndexIntact(machine: Machine, ws: string): Promise<void> {
  const ctx = await openAs(machine, ws, { readOnly: true });
  try {
    expect(ctx.getStatus().staleReason).toBeUndefined();
    expect(ctx.getStatus().indexedFiles).toBe(3);
    expect((await ctx.searchRaw("onlyMine", 5)).map(r => r.chunk.path)).toContain("src/mine.ts");
  } finally {
    ctx.close();
  }
}

/** Edit the database inside an artifact, as an older version might have written it. */
async function rewriteArtifact(artifact: string, sql: string): Promise<void> {
  const file = path.join(await tmpDir("oce-team-edit-"), "context.db");
  await fs.promises.writeFile(file, zlib.gunzipSync(await fs.promises.readFile(artifact)));
  const db = new Database(file);
  db.exec(sql);
  db.close();
  await fs.promises.writeFile(artifact, zlib.gzipSync(await fs.promises.readFile(file)));
}

describe("keyword-only and semantic artifacts", () => {
  it.each<[Machine, Machine]>([
    ["none", "none"],
    ["none", "no-sqlite-vec"],
    ["no-sqlite-vec", "none"],
    ["no-sqlite-vec", "no-sqlite-vec"],
  ])("a keyword-only index built with %s is reused by a teammate on %s", async (from, to) => {
    const { artifact } = await packAs(from);
    const ws = await makeWorkspace(FILES);
    await installArtifact(artifact, path.join(ws, ".store"), TARGETS[to]);
    const ctx = await openAs(to, ws);
    try {
      const r = await ctx.incrementalIndex();
      expect(r.newlyIndexed).toEqual([]);
      expect(r.alreadyIndexed).toHaveLength(2);
      expect((await ctx.searchRaw("authenticate", 5))[0].chunk.path).toBe("src/auth.ts");
    } finally {
      ctx.close();
    }
  });

  it("ignores a leftover model name when both sides are keyword-only", async () => {
    // `-p none` over a config file that still names an embedding model.
    const { artifact } = await packAs("none");
    const store = path.join(await tmpDir("oce-team-store-"), ".store");
    await expect(installArtifact(artifact, store, { provider: "none", model: "voyage-3-large", dimension: 2048 })).resolves.toBeTruthy();
  });

  it("does not stamp an index without vectors as if it had them", async () => {
    const { manifest } = await packAs("no-sqlite-vec"); // configured for ollama:mock-model
    expect(manifest.embeddingProvider).toBe("none");
  });

  it.each<Machine>(["none", "no-sqlite-vec"])("refuses a keyword-only artifact built with %s on a semantic workspace", async (from) => {
    const { artifact } = await packAs(from);
    const ws = await teammate("semantic");
    await expect(installArtifact(artifact, path.join(ws, ".store"), TARGETS.semantic))
      .rejects.toThrow(/keyword-only index \(no embeddings\).*semantic search with ollama:mock-model/);
    await expectOwnIndexIntact("semantic", ws);
  });

  it("refuses a keyword-only artifact that an older version stamped as semantic", async () => {
    // Its manifest matches this workspace exactly. Only the store inside shows
    // that installing it would trade a good index for one the next open wipes.
    const { artifact, manifest } = await packAs("no-sqlite-vec");
    const claimed = JSON.stringify({ ...manifest, embeddingProvider: "ollama", embeddingModel: "mock-model" });
    await rewriteArtifact(artifact, `UPDATE meta SET value = '${claimed}' WHERE key = 'artifact_manifest'`);
    const ws = await teammate("semantic");
    await expect(installArtifact(artifact, path.join(ws, ".store"), TARGETS.semantic)).rejects.toThrow(/keyword-only index/);
    await expectOwnIndexIntact("semantic", ws);
  });

  it.each<[Machine, RegExp]>([
    ["none", /ollama:mock-model \(4d\) embeddings.*set to keyword-only search/],
    ["no-sqlite-vec", /ollama:mock-model \(4d\) embeddings.*can only search by keyword/],
  ])("refuses a semantic artifact on a teammate with %s", async (to, message) => {
    const { artifact } = await packAs("semantic");
    const ws = await teammate(to);
    await expect(installArtifact(artifact, path.join(ws, ".store"), TARGETS[to])).rejects.toThrow(message);
    await expectOwnIndexIntact(to, ws);
  });

  it("refuses an artifact whose store schema the next open would clear", async () => {
    const { artifact } = await packAs("semantic");
    await rewriteArtifact(artifact, "UPDATE meta SET value = '2' WHERE key = 'schema_version'");
    const ws = await teammate("semantic");
    await expect(installArtifact(artifact, path.join(ws, ".store"), TARGETS.semantic)).rejects.toThrow(/would discard the artifact's index: store schema/);
    await expectOwnIndexIntact("semantic", ws);
  });

  it("refuses a semantic artifact that has no vectors in it", async () => {
    const { artifact } = await packAs("semantic");
    const ws = await teammate("semantic");
    const file = path.join(await tmpDir("oce-team-novec-"), "context.db");
    await fs.promises.writeFile(file, zlib.gunzipSync(await fs.promises.readFile(artifact)));
    const db = new Database(file);
    db.loadExtension(getLoadablePath());
    db.exec("DELETE FROM chunks_vec");
    db.close();
    await fs.promises.writeFile(artifact, zlib.gzipSync(await fs.promises.readFile(file)));
    await expect(installArtifact(artifact, path.join(ws, ".store"), TARGETS.semantic)).rejects.toThrow(/artifact is damaged.*lost its embeddings.*oce clean/);
    await expectOwnIndexIntact("semantic", ws);
  });

  it("does not export an index opened with settings it was not built with", async () => {
    const ws = await teammate("none");
    const ctx = await openAs("semantic", ws, { readOnly: true });
    try {
      await expect(ctx.exportIndex(path.join(ws, "out.db.gz"))).rejects.toThrow(/cannot be used with the configured embeddings \(ollama:mock-model\)/);
    } finally {
      ctx.close();
    }
    expect(fs.existsSync(path.join(ws, "out.db.gz"))).toBe(false);
    await expectOwnIndexIntact("none", ws);
  });
});

describe("replacing an existing index", () => {
  it.each<[string, (artifact: string) => Promise<void>]>([
    ["is cut short", (artifact) => fs.promises.truncate(artifact, Math.floor(fs.statSync(artifact).size / 2))],
    ["is a login page", (artifact) => fs.promises.writeFile(artifact, "<!DOCTYPE html><title>Sign in</title>")],
    ["is something else in a gzip file", (artifact) => fs.promises.writeFile(artifact, zlib.gzipSync("text ".repeat(500)))],
  ])("leaves it alone when the artifact %s", async (_what, spoil) => {
    const { artifact } = await packAs("semantic");
    await spoil(artifact);
    const ws = await teammate("semantic");
    await expect(installArtifact(artifact, path.join(ws, ".store"), TARGETS.semantic)).rejects.toThrow(/not a complete index artifact.*Your own index was not changed/);
    await expectOwnIndexIntact("semantic", ws);
  });

  it("says so at once when the index may only be read", async () => {
    if (process.getuid?.() === 0) return; // root may write to any file
    const { artifact } = await packAs("semantic");
    const ws = await teammate("semantic");
    const db = path.join(ws, ".store", "context.db");
    await fs.promises.chmod(db, 0o444);
    await expect(installArtifact(artifact, path.join(ws, ".store"), TARGETS.semantic)).rejects.toThrow(/(permission denied|not permitted).*existing index is unchanged/);
    await fs.promises.chmod(db, 0o644);
    await expectOwnIndexIntact("semantic", ws);
  });

  it("gives up when the copy makes no progress", async () => {
    const { artifact } = await packAs("semantic");
    let now = Date.now(), steps = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(Database.prototype, "backup").mockImplementation(async (_dest: string, options?: Database.BackupOptions) => {
      const left = [30, 20, 10]; // some progress, slower than the limit as a whole
      for (;;) {
        steps++;
        now += 2_000;
        options!.progress({ totalPages: 40, remainingPages: left.shift() ?? 10 });
      }
    });
    await expect(installArtifact(artifact, path.join(await tmpDir("oce-team-store-"), ".store"), TARGETS.semantic)).rejects.toThrow(/another process is writing to the index/);
    expect(steps).toBe(6);
  });

  it("is safe from a process that has the old one open and works without embeddings", async () => {
    const { artifact } = await packAs("semantic");
    const ws = await makeWorkspace(FILES);
    const running = await openAs("none", ws); // "oce watch", started before anybody set a provider
    try {
      await running.indexWorkspace();
      await installArtifact(artifact, path.join(ws, ".store"), TARGETS.semantic);
      await fs.promises.appendFile(path.join(ws, "src/auth.ts"), "export const added = 1;\n");
      await expect(running.incrementalIndex()).rejects.toThrow(/rebuilt by another process.*Nothing was written/);
      const contents = "import { authenticate } from \"./auth\";\nexport function brandNew() {\n  return authenticate(\"a\");\n}\n";
      await fs.promises.writeFile(path.join(ws, "src/new.ts"), contents);
      await expect(running.addFiles([{ path: "src/new.ts", contents }])).rejects.toThrow(/rebuilt by another process/);
      const db = new Database(path.join(ws, ".store", "context.db"), { readonly: true });
      expect(db.prepare("SELECT * FROM graph_edges WHERE source_path = 'src/new.ts'").all()).toEqual([]);
      db.close();
    } finally {
      running.close();
    }
    const mine = await openAs("semantic", ws);
    try {
      expect((await mine.incrementalIndex()).newlyIndexed.sort()).toEqual(["src/auth.ts", "src/new.ts"]);
    } finally {
      mine.close();
    }
  });

  it("leaves it alone when the replacement itself fails", async () => {
    const { artifact } = await packAs("semantic");
    const ws = await teammate("semantic");
    // Another process in the middle of a write, for longer than an install waits.
    const writer = new Database(path.join(ws, ".store", "context.db"));
    writer.exec("BEGIN IMMEDIATE");
    try {
      await expect(installArtifact(artifact, path.join(ws, ".store"), TARGETS.semantic))
        .rejects.toThrow(/another process is writing.*existing index is unchanged/);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
    await expectOwnIndexIntact("semantic", ws);
  }, 30_000);

  it("works while another connection has it open, and backs up what is still in the WAL", async () => {
    const { artifact } = await packAs("semantic");
    const ws = await makeWorkspace({ ...FILES, "src/mine.ts": "export function onlyMine() {\n  return 1;\n}\n" });
    const db = path.join(ws, ".store", "context.db");
    const running = await openAs("semantic", ws); // an editor or MCP server, still running
    try {
      await running.indexWorkspace();
      expect(fs.statSync(db + "-wal").size).toBeGreaterThan(0);
      await installArtifact(artifact, path.join(ws, ".store"), TARGETS.semantic);

      const backup = new Database(db + ".pre-pull", { readonly: true });
      expect(backup.prepare("SELECT path FROM files ORDER BY path").pluck().all()).toEqual(["src/auth.ts", "src/billing.ts", "src/mine.ts"]);
      backup.close();
      // The running side sees the new index and can go on writing to it.
      expect(running.getIndexedFiles().map(f => f.path).sort()).toEqual(["src/auth.ts", "src/billing.ts"]);
      expect((await running.incrementalIndex()).newlyIndexed).toEqual(["src/mine.ts"]);
    } finally {
      running.close();
    }
    const after = new Database(db);
    expect(after.pragma("quick_check", { simple: true })).toBe("ok");
    after.close();
    await expectOwnIndexIntact("semantic", ws);
  });

  it("replaces a file that is not a database at all", async () => {
    const { artifact } = await packAs("semantic");
    const store = path.join(await tmpDir("oce-team-store-"), ".store");
    await fs.promises.mkdir(store);
    await fs.promises.writeFile(path.join(store, "context.db"), "garbage ".repeat(2000));
    await installArtifact(artifact, store, TARGETS.semantic);
    expect((await readArtifactManifest(path.join(store, "context.db"))).fileCount).toBe(2);
    expect(await fs.promises.readFile(path.join(store, "context.db.pre-pull"), "utf8")).toMatch(/^garbage/);
  });
});

describe("packArtifact", () => {
  it("leaves the last good artifact alone when it cannot finish a new one", async () => {
    const dir = await tmpDir("oce-pack-");
    const dest = path.join(dir, "main.db.gz");
    await fs.promises.writeFile(dest, "last good");
    await expect(packArtifact(path.join(dir, "no-snapshot.db"), dest)).rejects.toThrow(/ENOENT/);
    expect(await fs.promises.readFile(dest, "utf8")).toBe("last good");
    expect(await fs.promises.readdir(dir)).toEqual(["main.db.gz"]);
  });

  it("replaces the artifact and leaves nothing else behind", async () => {
    const dir = await tmpDir("oce-pack-");
    const snapshot = path.join(await tmpDir("oce-pack-src-"), "context.db");
    await fs.promises.writeFile(snapshot, "new index");
    const dest = path.join(dir, "nested", "main.db.gz");
    await packArtifact(snapshot, dest);
    await packArtifact(snapshot, dest);
    expect(zlib.gunzipSync(await fs.promises.readFile(dest)).toString()).toBe("new index");
    expect(await fs.promises.readdir(path.dirname(dest))).toEqual(["main.db.gz"]);
  });

  it.skipIf(process.platform === "win32")("keeps the permissions of the file it replaces, and a symlink to it", async () => {
    const dir = await tmpDir("oce-pack-");
    const snapshot = path.join(dir, "context.db");
    await fs.promises.writeFile(snapshot, "new index");
    const real = path.join(dir, "v1.db.gz"), link = path.join(dir, "latest.db.gz");
    await fs.promises.writeFile(real, "old");
    await fs.promises.chmod(real, 0o600);
    await fs.promises.symlink(real, link);
    await packArtifact(snapshot, link);
    expect((await fs.promises.lstat(link)).isSymbolicLink()).toBe(true);
    expect((await fs.promises.stat(real)).mode & 0o777).toBe(0o600);
    expect(zlib.gunzipSync(await fs.promises.readFile(real)).toString()).toBe("new index");
  });
});

describe.skipIf(process.platform === "win32")("packArtifact, when the destination cannot simply be swapped", () => {
  let dir: string, snapshot: string;
  beforeEach(async () => {
    dir = await tmpDir("oce-pack-");
    snapshot = path.join(await tmpDir("oce-pack-src-"), "context.db");
    await fs.promises.writeFile(snapshot, "new index");
  });
  const contents = async (file: string) => zlib.gunzipSync(await fs.promises.readFile(file)).toString();

  it("gives the new file its owner and readers before there is code in it", async () => {
    const dest = path.join(dir, "main.db.gz");
    await fs.promises.writeFile(dest, "old", { mode: 0o640 });
    const chown = vi.spyOn(fs.promises, "chown").mockImplementation(async (file) => {
      const { size, mode } = await fs.promises.stat(file);
      expect({ size, mode: mode & 0o777 }).toEqual({ size: 0, mode: 0o600 });
    });
    try { await packArtifact(snapshot, dest); } finally { chown.mockRestore(); }
    expect(await contents(dest)).toBe("new index");
    expect((await fs.promises.stat(dest)).mode & 0o777).toBe(0o640);
  });

  it("writes the file itself when its group is not ours to give", async () => {
    const dest = path.join(dir, "main.db.gz");
    await fs.promises.writeFile(dest, "old");
    const { ino } = await fs.promises.stat(dest);
    const chown = vi.spyOn(fs.promises, "chown").mockRejectedValue(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    try { await packArtifact(snapshot, dest); } finally { chown.mockRestore(); }
    expect(await contents(dest)).toBe("new index");
    expect((await fs.promises.stat(dest)).ino).toBe(ino);
    expect(await fs.promises.readdir(dir)).toEqual(["main.db.gz"]);
  });

  it("copies over a file that cannot be renamed over, such as a mounted one", async () => {
    const dest = path.join(dir, "main.db.gz");
    await fs.promises.writeFile(dest, "old");
    const rename = vi.spyOn(fs.promises, "rename").mockRejectedValue(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
    try { await packArtifact(snapshot, dest); } finally { rename.mockRestore(); }
    expect(await contents(dest)).toBe("new index");
    expect(await fs.promises.readdir(dir)).toEqual(["main.db.gz"]);
  });

  it("follows a link whose file is not there yet", async () => {
    const link = path.join(dir, "latest.db.gz"), real = path.join(dir, "v2.db.gz");
    await fs.promises.symlink(real, link);
    await packArtifact(snapshot, link);
    expect((await fs.promises.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await contents(real)).toBe("new index");
  });

  it("writes into a named pipe", async () => {
    const pipe = path.join(dir, "pipe");
    execFileSync("mkfifo", [pipe]);
    const read = fs.promises.readFile(pipe);
    await packArtifact(snapshot, pipe);
    expect(zlib.gunzipSync(await read).toString()).toBe("new index");
    expect((await fs.promises.lstat(pipe)).isFIFO()).toBe(true);
  });
});

describe("artifact transport", () => {
  it("push/pull to and from local paths", async () => {
    const dir = await tmpDir("oce-transport-");
    const src = path.join(dir, "a.gz");
    await fs.promises.writeFile(src, "payload");
    await pushArtifact(src, path.join(dir, "nested", "b.gz"));
    await pullArtifact(path.join(dir, "nested", "b.gz"), path.join(dir, "c.gz"));
    expect(await fs.promises.readFile(path.join(dir, "c.gz"), "utf8")).toBe("payload");
  });

  it("pull over HTTP honors the bearer token", async () => {
    const http = await import("http");
    const dir = await tmpDir("oce-transport-http-");
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer tok") { res.writeHead(401).end(); return; }
      res.writeHead(200).end("artifact-bytes");
    });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as import("net").AddressInfo).port;
    try {
      const dest = path.join(dir, "pulled.gz");
      await expect(pullArtifact(`http://127.0.0.1:${port}/x.gz`, dest)).rejects.toThrow(/401/);
      await pullArtifact(`http://127.0.0.1:${port}/x.gz`, dest, { token: "tok" });
      expect(await fs.promises.readFile(dest, "utf8")).toBe("artifact-bytes");
    } finally {
      server.close();
    }
  });
});
