import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import { OpenContext } from "../../../src/core/context";
import { __setTransformersLoaderForTests } from "../../../src/core/embedder";
import type { OpenContextConfig } from "../../../src/core/types";
import { embeddingConfigFor } from "../shared/model-settings";
import { checkLocalEmbeddings, checkOllama, openIndex, opensAsItIs } from "./open-index";

const local = { provider: "local", model: "Xenova/all-MiniLM-L6-v2", dimension: 384, batchSize: 16 } as OpenContextConfig["embedding"];

describe("checkLocalEmbeddings", () => {
  it("tells a missing package from a broken one", async () => {
    // Node's own error for an import that resolves nowhere, as in a VSIX.
    const missing = Object.assign(new Error("Cannot find package '@huggingface/transformers' imported from /ext/dist/extension.js"), { code: "ERR_MODULE_NOT_FOUND" });
    expect(await checkLocalEmbeddings(local, async () => { throw missing; })).toEqual({ kind: "local-missing" });

    const broken = Object.assign(new Error("Cannot find package 'onnxruntime-node' imported from /home/me/node_modules/@huggingface/transformers/dist/transformers.node.mjs"), { code: "ERR_MODULE_NOT_FOUND" });
    expect(await checkLocalEmbeddings(local, async () => { throw broken; })).toMatchObject({ kind: "local-failed", error: expect.stringContaining("onnxruntime-node") });
  });
});

describe("checkLocalEmbeddings with the package installed", () => {
  afterEach(() => __setTransformersLoaderForTests(null));
  /** The package loads; `pipeline` is what loads the model. */
  const check = (model: string, pipeline: () => Promise<unknown>) => {
    __setTransformersLoaderForTests(async () => ({ env: {}, pipeline }));
    return checkLocalEmbeddings({ ...local, model }, async () => ({}));
  };

  it("falls back when the model does not load", async () => {
    // A name of its own for each case: the core keeps a model it has loaded.
    expect(await check("test/offline", async () => { throw new Error("getaddrinfo ENOTFOUND huggingface.co\n    at x"); }))
      .toEqual({ kind: "local-failed", error: "getaddrinfo ENOTFOUND huggingface.co" });
    expect(await check("test/gated", async () => { throw new Error("Unauthorized access to file"); }))
      .toEqual({ kind: "local-failed", error: expect.stringContaining("Set openContext.embedding.model to all-MiniLM-L6-v2") });
  });

  it("has nothing to say when it does", async () => {
    expect(await check("test/works", async () => async (texts: string[]) => ({ tolist: () => texts.map(() => Array(384).fill(0.1)) }))).toBeUndefined();
  });
});

describe("checkOllama", () => {
  const ollama = embeddingConfigFor("ollama", "nomic-embed-text");
  let server: http.Server | undefined;
  const answer = async (status: number, body: unknown) => {
    server = http.createServer((_, res) => { res.writeHead(status); res.end(JSON.stringify(body)); });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("OLLAMA_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  };
  afterEach(async () => { vi.unstubAllEnvs(); await new Promise(resolve => server ? server.close(resolve) : resolve(null)); server = undefined; });

  it("is content when Ollama embeds", async () => {
    await answer(200, { embeddings: [Array(768).fill(0.1)] });
    expect(await checkOllama(ollama)).toBeUndefined();
  });

  it("finds the server when its address ends in /v1, as the chat API wants it", async () => {
    await answer(200, { embeddings: [Array(768).fill(0.1)] });
    const asked: (string | undefined)[] = [];
    server!.on("request", req => asked.push(req.url));
    vi.stubEnv("OLLAMA_BASE_URL", `${process.env.OLLAMA_BASE_URL}/v1/`);
    expect(await checkOllama(ollama)).toBeUndefined();
    expect(asked).toEqual(["/api/embed"]);
  });

  it("tells a stopped Ollama from a missing model and from a model that does not fit", async () => {
    await answer(404, { error: 'model "nomic-embed-text" not found, try pulling it first' });
    expect(await checkOllama(ollama)).toEqual({ kind: "ollama-no-model", model: "nomic-embed-text" });
    await new Promise(resolve => server!.close(resolve));
    expect(await checkOllama(ollama)).toEqual({ kind: "ollama-off", model: "nomic-embed-text" });
    await answer(200, { embeddings: [Array(1024).fill(0.1)] });
    expect(await checkOllama(ollama)).toMatchObject({ kind: "ollama-failed", error: expect.stringContaining("1024") });
    // One that this extension does not list may have any size.
    expect(await checkOllama(embeddingConfigFor("ollama", "mxbai-embed-large"))).toBeUndefined();
  });
});

describe("openIndex", () => {
  const config = (workspaceRoot: string, extra: Partial<OpenContextConfig> = {}): OpenContextConfig => ({
    workspaceRoot, policy: false, parallelism: false,
    embedding: { provider: "voyage", model: "voyage-code-3", dimension: 8, batchSize: 8 } as OpenContextConfig["embedding"],
    ...extra,
  });
  const embedder = () => ({ embed: vi.fn(async (texts: string[]) => texts.map(t => Array.from({ length: 8 }, (_, i) => (t.length % (i + 2)) + 1))), getDimension: () => 8, getModel: () => "voyage-code-3" });

  it("searches a keyword index next to a semantic one it can't use, and leaves that one intact", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-open-"));
    fs.writeFileSync(path.join(root, "billing.ts"), "export function chargeInvoice(customer: string) {\n  return customer;\n}\n");

    const semantic = await OpenContext.create(config(root, { embedder: embedder() }));
    await semantic.incrementalIndex();
    const chunks = semantic.getStatus().totalChunks;
    expect(chunks).toBeGreaterThan(0);
    semantic.close();

    const { ctx, kept } = await openIndex(config(root, { keywordOnly: "fallback" }));
    expect(kept).toEqual({ builtWith: "voyage:voyage-code-3" }); // 8 numbers a vector: no real model fits
    await ctx.incrementalIndex();
    expect((await ctx.searchRaw("chargeInvoice")).map(r => r.chunk.path)).toContain("billing.ts");
    ctx.close();

    const later = embedder();
    const reopened = await OpenContext.create(config(root, { embedder: later }));
    expect(reopened.getStatus()).toMatchObject({ searchMode: "hybrid", totalChunks: chunks });
    expect((await reopened.incrementalIndex()).alreadyIndexed).toEqual(["billing.ts"]);
    expect(later.embed).not.toHaveBeenCalled(); // nothing to pay for again
    reopened.close();
  }, 60_000);

  it("finds the settings that open a kept index as it is", async () => {
    /** A folder indexed with these settings, then opened by a window without a key. */
    const keptAfter = async (provider: string, modelKey: string, unstamp = false) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-open-"));
      fs.writeFileSync(path.join(root, "a.ts"), "export const a = 1;\n");
      const embedding = embeddingConfigFor(provider, modelKey);
      const ctx = await OpenContext.create(config(root, { embedding, embedder: { embed: async (texts) => texts.map(() => Array(embedding.dimension).fill(0.1)), getDimension: () => embedding.dimension, getModel: () => embedding.model } }));
      await ctx.incrementalIndex();
      if (unstamp) (ctx.getStore() as any).db.prepare("DELETE FROM meta WHERE key = 'embedding_model'").run();
      ctx.close();
      const { ctx: keyword, kept } = await openIndex(config(root, { keywordOnly: "fallback", embedding: embeddingConfigFor("voyage", "voyage-code-3") }));
      keyword.close();
      if (kept?.opensWith) expect(await opensAsItIs({ workspaceRoot: root }, embeddingConfigFor(kept.opensWith.provider, kept.opensWith.model))).toBe(true);
      return kept;
    };
    expect(await keptAfter("openai", "text-embedding-3-large")).toEqual({ builtWith: "openai:text-embedding-3-large", opensWith: { provider: "openai", model: "text-embedding-3-large" } });
    // The name the setting takes, not the one Hugging Face uses.
    expect(await keptAfter("local", "all-MiniLM-L6-v2")).toEqual({ builtWith: "local:Xenova/all-MiniLM-L6-v2", opensWith: { provider: "local", model: "all-MiniLM-L6-v2" } });
    expect(await keptAfter("openai", "text-embedding-3-small", true)).toEqual({ opensWith: { provider: "openai", model: "text-embedding-3-small" } });
  }, 60_000);

  it("uses the folder's own index when there is nothing to protect", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-open-"));
    const { ctx, kept } = await openIndex(config(root, { keywordOnly: "fallback" }));
    expect(kept).toBeUndefined();
    expect(ctx.getStorePath()).toBe(path.join(root, ".open-context"));
    ctx.close();
  });
});
