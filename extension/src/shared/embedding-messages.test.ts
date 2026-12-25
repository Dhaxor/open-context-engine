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

  it("tells what Ollama is missing, and to index again once it is there", () => {
    const off = keywordNotice({ kind: "ollama-off", model: "nomic-embed-text" });
    expect(off).toMatchObject({ message: expect.stringContaining("Ollama is not answering"), action: "Index Workspace" });
    expect(keywordNotice({ kind: "ollama-no-model", model: "nomic-embed-text" }).message).toContain('run "ollama pull nomic-embed-text", then "Open Context: Index Workspace"');
  });

  it("does not advise the model that has just failed, and asks for the run that is missing", () => {
    expect(keywordNotice({ kind: "ollama-failed", model: "nomic-embed-text", error: "out of memory" }).message).toContain("out of memory. For semantic search, solve that in Ollama or");
    expect(keywordNotice({ kind: "ollama-failed", model: "other", error: "x" }).message).toContain("set openContext.embedding.model to nomic-embed-text or");
    expect(keywordNotice({ kind: "not-built" })).toMatchObject({ message: expect.stringContaining('run "Open Context: Index Workspace"'), action: "Index Workspace" });
  });

  it("says that a run replaces the index another process has built", () => {
    const { message, action } = keywordNotice({ kind: "rebuilt" }, { builtWith: "openai:text-embedding-3-small", opensWith: { provider: "openai", model: "text-embedding-3-small" }, change: { provider: "openai", model: "text-embedding-3-small" } });
    expect(message).toContain("The index of this folder was built with other settings, for example by oce index. This folder also has a semantic index built with openai:text-embedding-3-small.");
    expect(message).toContain('Or run "Open Context: Index Workspace": that builds a new index in its place.');
    expect(action).toBe("Index Workspace");
  });

  it("asks for the run once the other process has finished", () => {
    expect(keywordNotice({ kind: "rebuilt", building: true }).message)
      .toContain('Another process, such as oce index, is building the index of this folder. For semantic search, run "Open Context: Index Workspace" when that has finished.');
  });

  const noKey = (provider: "voyage" | "openai") => ({ kind: "no-key", provider }) as const;

  it("asks for the key alone only when that opens the kept index", () => {
    const same = keywordNotice(noKey("voyage"), { builtWith: "voyage:voyage-code-3", opensWith: { provider: "voyage", model: "voyage-code-3" } });
    expect(same.message).toContain("To search it, set the Voyage API key.");
    expect(same.action).toBe("Set API Key");
  });

  it("names the model first when the kept index has another one of the same provider", () => {
    const model = "text-embedding-3-large";
    const other = keywordNotice(noKey("openai"), { builtWith: `openai:${model}`, opensWith: { provider: "openai", model }, change: { model } });
    expect(other.message).toContain(`To search it, set openContext.embedding.model to ${model}, then set the OpenAI API key.`);
    expect(other.action).toBe("Choose Provider"); // a key saved now would clear the index
  });

  it("asks only for what is missing when another process has built the index", () => {
    const large = { builtWith: "openai:text-embedding-3-large", opensWith: { provider: "openai", model: "text-embedding-3-large" } };
    expect(keywordNotice({ kind: "rebuilt" }, { ...large, change: { model: "text-embedding-3-large" } }).message).toContain("To search it, set openContext.embedding.model to text-embedding-3-large. Or run");
    expect(keywordNotice({ kind: "rebuilt" }, { ...large, change: { provider: "openai", model: "text-embedding-3-large" } }).message).toContain("then set an OpenAI API key if there is none yet. Or run");
  });

  it("names the provider that built a kept index, not the one selected now", () => {
    const other = keywordNotice(noKey("voyage"), { builtWith: "ollama:nomic-embed-text", opensWith: { provider: "ollama", model: "nomic-embed-text" }, change: { provider: "ollama" } });
    expect(other.message).toContain("choose ollama as the embedding provider");
    expect(other.action).toBe("Choose Provider");
  });

  it("goes by the size of an index that does not name its model", () => {
    const old = keywordNotice(noKey("voyage"), { opensWith: { provider: "openai", model: "text-embedding-3-small" }, change: { provider: "openai" } });
    expect(old.message).toContain("its size fits text-embedding-3-small");
    expect(old.message).toContain("To search it, choose openai");
    expect(old.message).toContain("Or set a Voyage API key: that builds a new index in its place.");
    expect(old.action).toBe("Choose Provider");
  });

  it("names the package an index built with `local` needs", () => {
    const opensWith = { provider: "local", model: "all-MiniLM-L6-v2" };
    for (const notice of [
      keywordNotice(noKey("voyage"), { builtWith: "local:Xenova/all-MiniLM-L6-v2", opensWith, change: { provider: "local" } }),
      keywordNotice({ kind: "local-missing" }, { builtWith: "local:Xenova/all-MiniLM-L6-v2", opensWith }),
    ]) {
      expect(notice.message).toContain("npm install @huggingface/transformers");
      expect(notice.message).not.toContain("choose Ollama"); // that clears the index
      expect(notice.action).toBe("Choose Provider");
    }
  });

  it("says so when no setting opens the kept index", () => {
    const notice = keywordNotice(noKey("voyage"), { builtWith: "ollama:mxbai-embed-large" });
    expect(notice.message).toContain("no settings that can search it");
    expect(notice.message).toContain("builds a new index in its place");
    expect(notice.action).toBe("Choose Provider");
  });
});

describe("explainEmbeddingError", () => {
  it("turns Ollama's setup failures into the step that is missing", () => {
    const explain = (m: string) => explainEmbeddingError(m, "ollama", "nomic-embed-text");
    expect(explain("Embedding provider unavailable (3 consecutive batch failures). Last error: fetch failed")).toContain("Ollama is not answering");
    expect(explain("Ollama is not running at http://localhost:11434")).toContain("Ollama is not answering");
    expect(explain('HTTP 404: {"error":"model \\"nomic-embed-text\\" not found, try pulling it first"}')).toContain('Run "ollama pull nomic-embed-text"');
    expect(explain("something else")).toBe("something else");
    expect(explainEmbeddingError("fetch failed", "voyage", "voyage-code-3")).toBe("fetch failed");
  });
});
