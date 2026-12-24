import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resolveConfig, validateConfig, staticEmbedder, withStoreOptions } from "./config";
import { createCliIo } from "./io";
import { SqliteStore, SqliteStoreOptions } from "../core/sqlite-store";
import { __setTransformersInstalledForTests } from "../core/embedder";

/**
 * resolveConfig is the front door every store command walks through: file
 * config, environment, flags, and the keyword-only fallback that decides
 * whether a brand-new user's first command works at all.
 */

const ENV_KEYS = ["OPENAI_API_KEY", "VOYAGE_API_KEY", "OLLAMA_BASE_URL", "OCE_EMBEDDING_PROVIDER", "OCE_EMBEDDING_BASE_URL", "OCE_EMBEDDING_API_KEY"] as const;
let saved: Record<string, string | undefined> = {};
let dir: string;

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-cli-cfg-"));
  __setTransformersInstalledForTests(true);
});
afterEach(() => {
  __setTransformersInstalledForTests(null);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function ioWith(warnings: string[]) {
  return createCliIo({ out: () => {}, err: (s) => { warnings.push(s); } });
}

describe("resolveConfig", () => {
  it("uses local embeddings when their package is installed, with a one-time voyage hint", () => {
    const warnings: string[] = [];
    const io = ioWith(warnings);
    const first = resolveConfig({ workspace: dir }, io);
    expect(first.keywordOnly).toBeUndefined();
    expect(first.embedding.provider).toBe("local");
    expect(first.embedding.model).toBe("Xenova/all-MiniLM-L6-v2");
    expect(warnings.filter(w => w.includes("local MiniLM"))).toHaveLength(1);
    resolveConfig({ workspace: dir }, io);
    expect(warnings.filter(w => w.includes("local MiniLM"))).toHaveLength(1); // once per process
  });

  it("falls back to keyword-only (with one notice) when sqlite-vec cannot load", () => {
    const warnings: string[] = [];
    const io = ioWith(warnings);
    const cfg = resolveConfig({ workspace: dir }, io);
    // The test environment may or may not resolve sqlite-vec; either way the
    // default is local-first, and a degraded store must never crash.
    if (cfg.keywordOnly === "fallback") {
      expect(cfg.embedding.provider).toBe("local");
      expect(warnings.filter(w => w.includes("sqlite-vec"))).toHaveLength(1);
    } else {
      expect(cfg.keywordOnly).toBeUndefined();
    }
  });

  it("provider none is an explicit keyword-only choice with no notice", () => {
    const warnings: string[] = [];
    const config = resolveConfig({ workspace: dir, provider: "none" }, ioWith(warnings));
    expect(config.keywordOnly).toBe("explicit");
    expect(warnings).toHaveLength(0);
  });

  it("flags win over the environment, and the environment over files", () => {
    process.env.OPENAI_API_KEY = "env-key";
    fs.mkdirSync(path.join(dir, ".open-context"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".open-context", "config.json"), JSON.stringify({
      embedding: { provider: "ollama", model: "file-model", baseUrl: "http://file:11434" },
    }));
    const config = resolveConfig({ workspace: dir, provider: "openai", model: "text-embedding-3-small", apiKey: "flag-key" }, ioWith([]));
    expect(config.embedding.provider).toBe("openai");
    expect(config.embedding.apiKey).toBe("flag-key");
    const fromEnv = resolveConfig({ workspace: dir, provider: "openai" }, ioWith([]));
    expect(fromEnv.embedding.apiKey).toBe("env-key");
  });

  it("reads provider, model, and baseUrl from the workspace config file", () => {
    fs.mkdirSync(path.join(dir, ".open-context"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".open-context", "config.json"), JSON.stringify({
      embedding: { provider: "ollama", model: "nomic-embed-text", baseUrl: "http://127.0.0.1:11500" },
    }));
    const config = resolveConfig({ workspace: dir }, ioWith([]));
    expect(config.embedding.provider).toBe("ollama");
    expect(config.embedding.model).toBe("nomic-embed-text");
    expect(config.embedding.baseUrl).toBe("http://127.0.0.1:11500");
    expect(config.keywordOnly).toBeUndefined();
  });

  it("missing OPENAI_API_KEY fails loudly when embeddings are actually required", () => {
    expect(() => resolveConfig({ workspace: dir, provider: "openai" }, ioWith([]))).toThrow(/OPENAI_API_KEY is required/);
    expect(() => validateConfig({ workspaceRoot: dir, embedding: { provider: "ollama", model: "m", baseUrl: undefined as any } })).toThrow(/OLLAMA_BASE_URL is required/);
  });

  it("numeric store options parse from flags and default from files", () => {
    const config = resolveConfig({ workspace: dir, provider: "none", chunkSize: "40", maxFileSize: "5000" }, ioWith([]));
    expect(config.chunkSize).toBe(40);
    expect(config.maxFileSize).toBe(5000);
    expect(config.chunkOverlap).toBeUndefined();
  });

  it("the static embedder reports the configured identity and refuses to embed", async () => {
    const standIn = staticEmbedder({ provider: "voyage", model: "voyage-code-3", dimension: 1024, batchSize: 32 });
    expect(standIn.getDimension()).toBe(1024);
    expect(standIn.getModel()).toBe("voyage-code-3");
    await expect(standIn.embed(["x"])).rejects.toThrow(/does not embed/);
  });

  it("withStoreOptions decorates a command with the shared store flags", () => {
    const { Command } = require("commander");
    const cmd = withStoreOptions(new Command("x"));
    const names = cmd.options.map(o => o.long);
    expect(names).toEqual(["--store-path", "--chunk-size", "--chunk-overlap", "--max-file-size"]);
  });
});

describe("choosing the embedding provider", () => {
  /** An index on disk, as a run with these settings would have left it. */
  async function indexed(opts: SqliteStoreOptions, dimension = 4, populated = true): Promise<void> {
    const store = new SqliteStore(path.join(dir, ".open-context"), dimension, opts);
    await store.initialize();
    if (populated) {
      const vector = opts.keywordOnly ? undefined : new Array(dimension).fill(0.5);
      store.add({ id: "a", path: "a.ts", startLine: 1, endLine: 1, contents: "const a = 1;", vector });
    }
    store.close();
  }
  const read = (opts: object = {}) => resolveConfig({ workspace: dir, ...opts }, ioWith([]));
  const index = (opts: object = {}) => resolveConfig({ workspace: dir, ...opts }, ioWith([]), { mayRebuild: true });

  it("falls back to keyword search when nothing else is available, and says how to change that", async () => {
    // Fresh modules: the notice is printed once per process.
    vi.resetModules();
    const config = await import("./config");
    const embedder = await import("../core/embedder");
    embedder.__setTransformersInstalledForTests(false);
    const said: string[] = [];
    const first = config.resolveConfig({ workspace: dir }, ioWith(said), { mayRebuild: true });
    expect(first.embedding.provider).toBe("none");
    expect(first.keywordOnly).toBe("fallback");
    config.resolveConfig({ workspace: dir }, ioWith(said));
    expect(said).toHaveLength(1);
    expect(said[0].trim().split("\n")).toHaveLength(1);
    expect(said[0]).toContain(embedder.transformersInstall().command);
    expect(said[0]).toMatch(/keyword search.*MB.*oce index/);
  });

  it("uses the provider, model and dimension the index was built with", async () => {
    await indexed({ embeddingModel: "ollama:qwen3-embedding:0.6b" }, 7);
    for (const config of [read(), index()]) {
      expect(config.embedding).toMatchObject({ provider: "ollama", model: "qwen3-embedding:0.6b", dimension: 7 });
      expect(config.keywordOnly).toBeUndefined();
    }
  });

  it.each([
    ["a flag", () => ({ provider: "openai", apiKey: "k" })],
    ["the environment", () => { process.env.OCE_EMBEDDING_PROVIDER = "openai"; process.env.OPENAI_API_KEY = "k"; return {}; }],
    ["the config file", () => {
      fs.writeFileSync(path.join(dir, ".open-context", "config.json"), JSON.stringify({ embedding: { provider: "openai" } }));
      return { apiKey: "k" };
    }],
  ])("lets %s win over what the index was built with", async (_source, choose) => {
    await indexed({ embeddingModel: "ollama:nomic-embed-text" });
    const opts = choose();
    expect(read(opts).embedding).toMatchObject({ provider: "openai", model: "text-embedding-3-small" });
    expect(index(opts).embedding).toMatchObject({ provider: "openai", model: "text-embedding-3-small" });
  });

  it("only lets the commands that build an index replace one", () => {
    expect(read().onMismatch).toBe("refuse");
    expect(index().onMismatch).toBe("verify");
  });

  it("moves a fallback index up to local embeddings on an index run, never on a read", async () => {
    await indexed({ keywordOnly: "fallback" });
    expect(read()).toMatchObject({ keywordOnly: "fallback", embedding: { provider: "none" } });
    expect(index().embedding.provider).toBe("local");
    expect(index().keywordOnly).toBeUndefined();

    __setTransformersInstalledForTests(false);
    expect(index()).toMatchObject({ keywordOnly: "fallback", embedding: { provider: "none" } });
  });

  it("keeps an index the user made keyword-only that way until they choose otherwise", async () => {
    await indexed({ keywordOnly: "explicit" });
    expect(read()).toMatchObject({ keywordOnly: "explicit", embedding: { provider: "none" } });
    expect(index()).toMatchObject({ keywordOnly: "explicit", embedding: { provider: "none" } });
    expect(index({ provider: "local" }).embedding.provider).toBe("local");
  });

  it("gives no say to a semantic index with nothing in it", async () => {
    // What a first run without the package left behind, up to 0.9.0.
    await indexed({ embeddingModel: "local:Xenova/all-MiniLM-L6-v2" }, 384, false);
    __setTransformersInstalledForTests(false);
    expect(index()).toMatchObject({ keywordOnly: "fallback", embedding: { provider: "none" } });
    expect(read()).toMatchObject({ keywordOnly: "fallback", embedding: { provider: "none" } });
  });

  it("takes the vector length of a model it does not list only from an index with vectors", async () => {
    const model = { provider: "ollama", model: "my-model" };
    // oce 0.9.0 guessed 1024 and failed.
    await indexed({ embeddingModel: "ollama:my-model" }, 1024, false);
    expect(index(model).embedding.dimension).toBe(0); // so the model is asked
    expect(read(model).embedding.dimension).toBe(0);
    expect(read().embedding).toMatchObject({ ...model, dimension: 0 });
    await indexed({ embeddingModel: "ollama:my-model" }, 768);
    expect(index(model).embedding.dimension).toBe(768);
    expect(read(model).embedding.dimension).toBe(768);
  });

  it("goes along with an index that another process is building", async () => {
    process.env.VOYAGE_API_KEY = "k";
    const store = new SqliteStore(path.join(dir, ".open-context"), 1024, { embeddingModel: "voyage:voyage-code-3" });
    await store.initialize();
    store.startRun();
    for (const resolve of [read, index]) expect(resolve().embedding.provider).toBe("voyage");
    delete process.env.VOYAGE_API_KEY;
    for (const resolve of [read, index]) expect(() => resolve()).toThrow(/being built by process \d+ with voyage:voyage-code-3[^]*VOYAGE_API_KEY[^]*not changed/);
    store.close();
    expect(index().embedding.provider).toBe("local");

    const said: string[] = [];
    resolveConfig({ workspace: dir }, ioWith(said), { mayRebuild: true }).onWait!({ id: "x", pid: 4321, host: "", at: 0 });
    expect(said.join("")).toMatch(/^Waiting for process 4321.*, which is indexing this folder\.\n$/m);
  });

  it("names the recorded provider and the way out when it cannot be used here", async () => {
    await indexed({ embeddingModel: "voyage:voyage-code-3" }, 1024);
    for (const resolve of [read, index]) {
      expect(() => resolve()).toThrow(/built with voyage:voyage-code-3[^]*VOYAGE_API_KEY[^]*not changed[^]*oce index --provider none/);
    }
    process.env.VOYAGE_API_KEY = "k";
    expect(read().embedding).toMatchObject({ provider: "voyage", apiKey: "k" });
  });

  it("asks for the package when the index needs local embeddings and it is gone", async () => {
    await indexed({ embeddingModel: "local:Xenova/all-MiniLM-L6-v2" }, 384);
    expect(read().embedding).toMatchObject({ provider: "local", model: "Xenova/all-MiniLM-L6-v2", dimension: 384, batchSize: 16 });
    __setTransformersInstalledForTests(false);
    expect(() => read()).toThrow(/built with local:Xenova[^]*npm install[^]*@huggingface\/transformers[^]*not changed/);
  });

  it("stops before touching anything when local embeddings are asked for without their package", () => {
    __setTransformersInstalledForTests(false);
    expect(() => index({ provider: "local" })).toThrow(/npm install.*@huggingface\/transformers/);
  });

  it("does not guess for an index too old to record its provider", async () => {
    await indexed({}, 1024);
    expect(() => read()).toThrow(/1024 dimensions[^]*--provider/);
    expect(() => index()).toThrow(/not changed/);
    expect(read({ provider: "voyage", apiKey: "k" }).embedding.provider).toBe("voyage");
  });

  it("reads with the index's model when only its provider is named", async () => {
    await indexed({ embeddingModel: "ollama:mxbai-embed-large" }, 9);
    expect(read({ provider: "ollama" }).embedding).toMatchObject({ model: "mxbai-embed-large", dimension: 9 });
    // Building again with only the provider named still means its default model.
    expect(index({ provider: "ollama" }).embedding.model).toBe("nomic-embed-text");
  });

  it("does not send one provider the model configured for another", () => {
    fs.mkdirSync(path.join(dir, ".open-context"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".open-context", "config.json"), JSON.stringify({ embedding: { provider: "local", model: "all-MiniLM-L6-v2" } }));
    expect(index({ provider: "voyage", apiKey: "k" }).embedding).toMatchObject({ model: "voyage-code-3", dimension: 1024 });
  });

  describe("with an address in the config file that does not say whose it is", () => {
    const save = (embedding: object) => {
      fs.mkdirSync(path.join(dir, ".open-context"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".open-context", "config.json"), JSON.stringify({ embedding }));
    };
    const baseUrl = "http://127.0.0.1:18431";
    const question = /config\.json: embedding\.baseUrl does not say which provider[^]*"openai", "ollama" or "voyage"/;

    it.each([true, false])("asks for the provider instead of a guess (local embeddings installed: %s)", (installed) => {
      __setTransformersInstalledForTests(installed);
      for (const lone of [{ baseUrl }, { model: "bge-m3", baseUrl }]) {
        save(lone);
        for (const resolve of [read, index]) expect(() => resolve(), JSON.stringify(lone)).toThrow(question);
      }
      save({ baseUrl });
      expect(() => index({ model: "bge-m3" })).toThrow(question);
    });

    it("goes on when somebody chose a provider that has no address", () => {
      save({ baseUrl });
      for (const provider of ["none", "local"]) {
        expect(index({ provider }).embedding.provider).toBe(provider);
        process.env.OCE_EMBEDDING_PROVIDER = provider;
        expect(index().embedding.provider).toBe(provider);
        delete process.env.OCE_EMBEDDING_PROVIDER;
      }
      expect(index({ model: "all-MiniLM-L6-v2" }).embedding.provider).toBe("local");
      save({ provider: "none", baseUrl });
      expect(index().embedding.provider).toBe("none");
    });

    it.each<[string, SqliteStoreOptions, number?]>([
      ["keyword search", { keywordOnly: "fallback" }],
      ["local embeddings", { embeddingModel: "local:Xenova/all-MiniLM-L6-v2" }, 384],
    ])("reads an index made with %s, and asks before it is built again", async (_, made, dimension) => {
      await indexed(made, dimension);
      save({ baseUrl });
      const said: string[] = [];
      expect(resolveConfig({ workspace: dir }, ioWith(said)).embedding.provider).toBe(made.keywordOnly ? "none" : "local");
      expect(said.join("")).toMatch(question);
      expect(() => index()).toThrow(question);
      expect(resolveConfig({ workspace: dir }, ioWith([]), { requireCreds: false, mayRebuild: true }).embedding.provider).toBe("local");
    });

    it("keeps to the keyword search that the user chose for the index", async () => {
      await indexed({ keywordOnly: "explicit" });
      save({ baseUrl });
      expect(index()).toMatchObject({ keywordOnly: "explicit", embedding: { provider: "none" } });
    });
  });

  it("takes the provider from a model named on its own", () => {
    expect(index({ model: "voyage-code-3", apiKey: "k" }).embedding.provider).toBe("voyage");
    expect(index({ model: "Xenova/all-MiniLM-L6-v2" }).embedding).toMatchObject({ provider: "local", dimension: 384 });
  });

  it("neither fails nor comments for commands that do not embed", async () => {
    await indexed({ embeddingModel: "voyage:voyage-code-3" }, 1024);
    const said: string[] = [];
    const config = resolveConfig({ workspace: dir }, ioWith(said), { requireCreds: false });
    expect(config.embedding.provider).toBe("voyage");
    expect(said).toEqual([]);
  });
});
