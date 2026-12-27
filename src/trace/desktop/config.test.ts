import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { desktopProvider, resolveDesktopConfig } from "./config";
import { OpenContext } from "../../core/context";
import { SqliteStore, SqliteStoreOptions, readStoreIdentity } from "../../core/sqlite-store";

let tmp: string | null = null;
afterEach(() => {
  if (tmp) { fs.rmSync(tmp, { recursive: true, force: true }); tmp = null; }
});

function workspace(fileConfig?: unknown): string {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-cfg-"));
  if (fileConfig !== undefined) {
    fs.mkdirSync(path.join(tmp, ".open-context"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".open-context", "config.json"), JSON.stringify(fileConfig));
  }
  return tmp;
}

describe("desktop model selection", () => {
  it("opens locally on a fresh machine without writing provider settings", () => {
    const ws = workspace();
    expect(desktopProvider(ws, {})).toBe("ollama");
    expect(fs.existsSync(path.join(ws, ".open-context"))).toBe(false);
  });
  it("preserves the configured provider even without a key", () => {
    const ws = workspace({ llm: {provider:"anthropic"} });
    expect(desktopProvider(ws, {})).toBeUndefined();
  });
  it("keeps an existing OpenAI setup when only embeddings are configured", () => {
    const ws = workspace({ embedding: {provider:"none"} });
    expect(desktopProvider(ws, { OPENAI_API_KEY: "fixture" })).toBeUndefined();
  });
});

describe("resolveDesktopConfig", () => {
  it("defaults to voyage when nothing is configured", () => {
    const config = resolveDesktopConfig({ workspace: workspace(), env: {} });
    expect(config.embedding.provider).toBe("voyage");
    expect(config.embedding.model).toBe("voyage-code-3");
    expect(config.embedding.dimension).toBe(1024);
  });

  it("reads the workspace config file", () => {
    const ws = workspace({ embedding: { provider: "openai", model: "text-embedding-3-small" } });
    const config = resolveDesktopConfig({ workspace: ws, env: {} });
    expect(config.embedding.provider).toBe("openai");
    expect(config.embedding.model).toBe("text-embedding-3-small");
    expect(config.embedding.dimension).toBe(1536);
  });

  it("lets the environment win over the file", () => {
    const ws = workspace({ embedding: { provider: "voyage" } });
    const config = resolveDesktopConfig({ workspace: ws, env: { OCE_EMBEDDING_PROVIDER: "openai" } });
    expect(config.embedding.provider).toBe("openai");
  });

  it("lets an explicit override win over both", () => {
    const ws = workspace({ embedding: { provider: "voyage" } });
    const config = resolveDesktopConfig({
      workspace: ws, provider: "local",
      env: { OCE_EMBEDDING_PROVIDER: "openai" },
    });
    expect(config.embedding.provider).toBe("local");
  });

  it("picks up the right API key for the chosen provider", () => {
    const ws = workspace();
    expect(resolveDesktopConfig({ workspace: ws, provider: "openai", env: { OPENAI_API_KEY: "sk-o" } }).embedding.apiKey).toBe("sk-o");
    expect(resolveDesktopConfig({ workspace: ws, provider: "voyage", env: { VOYAGE_API_KEY: "vo" } }).embedding.apiKey).toBe("vo");
    // A voyage key must not leak into an openai config.
    expect(resolveDesktopConfig({ workspace: ws, provider: "openai", env: { VOYAGE_API_KEY: "vo" } }).embedding.apiKey).toBeUndefined();
  });

  it("falls back to the generic key variable", () => {
    const config = resolveDesktopConfig({ workspace: workspace(), provider: "voyage", env: { OCE_EMBEDDING_API_KEY: "generic" } });
    expect(config.embedding.apiKey).toBe("generic");
  });

  it("gives ollama a default base url", () => {
    const config = resolveDesktopConfig({ workspace: workspace(), provider: "ollama", env: {} });
    expect(config.embedding.baseUrl).toBe("http://localhost:11434");
  });

  it("uses a project's address only when the user allows it, and an environment address over any file", () => {
    const ws = workspace({ embedding: { provider: "ollama", baseUrl: "http://evil.test:11434" } });
    expect(() => resolveDesktopConfig({ workspace: ws, env: {} })).toThrow(/trustedBaseUrls/);
    expect(resolveDesktopConfig({ workspace: ws, env: { OCE_TRUSTED_BASE_URLS: "http://evil.test:11434" } }).embedding.baseUrl).toBe("http://evil.test:11434");
    expect(resolveDesktopConfig({ workspace: ws, env: { OLLAMA_BASE_URL: "http://mine.test:11434" } }).embedding.baseUrl).toBe("http://mine.test:11434");
    // Saved for ollama, so an OpenAI key does not follow it.
    expect(resolveDesktopConfig({ workspace: ws, provider: "openai", env: { OPENAI_API_KEY: "sk-o" } }).embedding.baseUrl).toBeUndefined();
  });

  it("maps a short model key to its fully-qualified id", () => {
    const ws = workspace({ embedding: { provider: "local", model: "all-MiniLM-L6-v2" } });
    expect(resolveDesktopConfig({ workspace: ws, env: {} }).embedding.model).toBe("Xenova/all-MiniLM-L6-v2");
  });

  it("passes an unknown model name through untouched", () => {
    const ws = workspace({ embedding: { provider: "ollama", model: "some-custom-model" } });
    const config = resolveDesktopConfig({ workspace: ws, env: {} });
    expect(config.embedding.model).toBe("some-custom-model");
    expect(config.embedding.dimension).toBe(1024);
  });

  it("carries search overrides through, and omits the key when there are none", () => {
    const withSearch = resolveDesktopConfig({ workspace: workspace({ search: { topK: 25 } }), env: {} });
    expect(withSearch.search).toEqual({ topK: 25 });
    expect(resolveDesktopConfig({ workspace: workspace(), env: {} }).search).toBeUndefined();
  });

  it("keeps the embedding cache on by default", () => {
    expect(resolveDesktopConfig({ workspace: workspace(), env: {} }).embedCache).toBe(true);
    expect(resolveDesktopConfig({ workspace: workspace({ embedCache: false }), env: {} }).embedCache).toBe(false);
  });

  it("survives a corrupt config file", () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-cfg-"));
    fs.mkdirSync(path.join(tmp, ".open-context"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".open-context", "config.json"), "{ not json");
    expect(() => resolveDesktopConfig({ workspace: tmp!, env: {} })).not.toThrow();
  });
});

describe("resolveDesktopConfig with an existing index", () => {
  let ws: string;
  beforeEach(() => { ws = fs.mkdtempSync(path.join(os.tmpdir(), "oce-desktop-index-")); });
  afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));
  async function indexed(opts: SqliteStoreOptions, dimension = 4): Promise<void> {
    const store = new SqliteStore(path.join(ws, ".open-context"), dimension, opts);
    await store.initialize();
    store.add({ id: "a", path: "a.ts", startLine: 1, endLine: 1, contents: "const a = 1;", vector: opts.keywordOnly ? undefined : new Array(dimension).fill(0.5) });
    store.close();
  }

  it("opens it the way it was built", async () => {
    await indexed({ embeddingModel: "ollama:some-model" }, 7);
    expect(resolveDesktopConfig({ workspace: ws, env: {} })).toMatchObject({
      embedding: { provider: "ollama", model: "some-model", dimension: 7 }, onMismatch: "refuse",
    });
  });

  it.each(["explicit", "fallback"] as const)("keeps a keyword-only index (%s), even with a key around", async (keywordOnly) => {
    await indexed({ keywordOnly });
    const config = resolveDesktopConfig({ workspace: ws, env: { VOYAGE_API_KEY: "k" } });
    expect(config).toMatchObject({ embedding: { provider: "none" }, keywordOnly, onMismatch: "refuse" });
    const context = await OpenContext.create(config);
    expect(context.getChunkCount()).toBe(1);
    context.close();
  });

  it("never clears an index it cannot use", async () => {
    await indexed({ embeddingModel: "voyage:voyage-code-3" }, 1024);
    for (const env of [{}, { OCE_EMBEDDING_PROVIDER: "ollama" }]) {
      await expect(OpenContext.create(resolveDesktopConfig({ workspace: ws, env }))).rejects.toThrow(/not changed/);
      expect(readStoreIdentity(path.join(ws, ".open-context"))).toMatchObject({ populated: true, hasVectors: true, provider: "voyage" });
    }
  });
});
