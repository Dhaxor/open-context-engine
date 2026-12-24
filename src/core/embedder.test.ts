import { afterEach, describe, expect, it, vi } from "vitest";
import { OllamaEmbeddingProvider, chunkTextsByBatchBudget } from "./embedder";

describe("OllamaEmbeddingProvider", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["http://box:11434", "http://box:11434/", "http://box:11434/v1", "http://box:11434/v1/"])("finds the embeddings of the server at %s", async baseUrl => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => { asked.push(url); return new Response(JSON.stringify({ embeddings: [[1, 2]] }), { headers: { "content-type": "application/json" } }); });
    expect(await new OllamaEmbeddingProvider({ provider: "ollama", model: "m", dimension: 2, baseUrl }).embed(["x"])).toEqual([[1, 2]]);
    expect(asked).toEqual(["http://box:11434/api/embed"]);
  });
});

describe("chunkTextsByBatchBudget", () => {
  it("respects max item count", () => {
    const batches = chunkTextsByBatchBudget(["a", "b", "c", "d", "e"], 2, 100);
    expect(batches).toEqual([["a", "b"], ["c", "d"], ["e"]]);
  });

  it("splits before exceeding the character budget", () => {
    const batches = chunkTextsByBatchBudget(["aaaa", "bbbb", "cc", "dddd"], 10, 8);
    expect(batches).toEqual([["aaaa", "bbbb"], ["cc", "dddd"]]);
  });

  it("allows a single oversized text so callers can still embed one item", () => {
    const batches = chunkTextsByBatchBudget(["abcdefghij", "k"], 10, 5);
    expect(batches).toEqual([["abcdefghij"], ["k"]]);
  });
});
