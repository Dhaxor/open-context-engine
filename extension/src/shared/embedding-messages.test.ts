import { describe, expect, it } from "vitest";
import { explainEmbeddingError, keywordNotice } from "./embedding-messages";

describe("keywordNotice", () => {
  it("offers the way to semantic search for each reason", () => {
    expect(keywordNotice({ kind: "no-key", provider: "openai" })).toMatchObject({
      message: expect.stringContaining("set an OpenAI API key"), action: "Set API Key",
    });
    const missing = keywordNotice({ kind: "local-missing" });
    expect(missing.action).toBe("Choose Provider");
    expect(missing.message).toContain("@huggingface/transformers");
    expect(missing.message).toContain("Ollama");
  });

  it("names the provider that built a kept index, not the one selected now", () => {
    const other = keywordNotice({ kind: "no-key", provider: "voyage" }, { builtWith: "ollama:nomic-embed-text" });
    expect(other.message).toContain("choose ollama as the embedding provider");
    expect(other.action).toBe("Choose Provider");
    const same = keywordNotice({ kind: "no-key", provider: "voyage" }, { builtWith: "voyage:voyage-code-3" });
    expect(same.message).toContain("set the Voyage API key");
    expect(same.action).toBe("Set API Key");
  });
});

describe("explainEmbeddingError", () => {
  it("turns Ollama's setup failures into the step that is missing", () => {
    const explain = (m: string) => explainEmbeddingError(m, "ollama", "nomic-embed-text");
    expect(explain("Embedding provider unavailable (3 consecutive batch failures). Last error: fetch failed")).toContain("Ollama is not answering");
    expect(explain('HTTP 404: {"error":"model \\"nomic-embed-text\\" not found, try pulling it first"}')).toContain('Run "ollama pull nomic-embed-text"');
    expect(explain("something else")).toBe("something else");
    expect(explainEmbeddingError("fetch failed", "voyage", "voyage-code-3")).toBe("fetch failed");
  });
});
