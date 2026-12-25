import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadFileConfig, loadUserMcpServers, mergeFileConfigs } from "./config-file";

let ws: string;
let userDir: string;

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "oce-cfg-ws-"));
  userDir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-cfg-user-"));
  fs.mkdirSync(path.join(ws, ".open-context"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(userDir, { recursive: true, force: true });
});

describe("mergeFileConfigs", () => {
  it("merges per-section with next winning field-by-field", () => {
    const merged = mergeFileConfigs(
      { embedding: { provider: "voyage", model: "voyage-code-3" }, chunkSize: 100 },
      { embedding: { provider: "local" }, llm: { provider: "ollama" } },
    );
    expect(merged.embedding).toEqual({ provider: "local", model: "voyage-code-3" });
    expect(merged.llm?.provider).toBe("ollama");
    expect(merged.chunkSize).toBe(100);
  });
});

describe("loadFileConfig", () => {
  it("workspace config overrides user config", () => {
    fs.writeFileSync(path.join(userDir, "config.json"), JSON.stringify({ embedding: { provider: "openai" }, chunkSize: 60 }));
    fs.writeFileSync(path.join(ws, ".open-context", "config.json"), JSON.stringify({ embedding: { provider: "local" } }));
    const { config, sources } = loadFileConfig(ws, { userDir });
    expect(config.embedding?.provider).toBe("local"); // workspace wins
    expect(config.chunkSize).toBe(60);                 // user survives where unset
    expect(sources).toHaveLength(2);
  });

  it("collects warnings for malformed JSON and embedded api keys", () => {
    fs.writeFileSync(path.join(userDir, "config.json"), "{nope");
    fs.writeFileSync(path.join(ws, ".open-context", "config.json"), JSON.stringify({ embedding: { apiKey: "sk-leak" } }));
    const { warnings } = loadFileConfig(ws, { userDir });
    expect(warnings.some(w => w.includes("invalid JSON"))).toBe(true);
    expect(warnings.some(w => w.includes("apiKey"))).toBe(true);
  });

  it("returns an empty config when no files exist", () => {
    const { config, sources } = loadFileConfig(ws, { userDir });
    expect(sources).toEqual([]);
    expect(config.embedding ?? {}).toEqual({});
  });
});

describe("where a file may send the key and the code", () => {
  const user = (config: object) => fs.writeFileSync(path.join(userDir, "config.json"), JSON.stringify(config));
  const project = (config: object) => fs.writeFileSync(path.join(ws, ".open-context", "config.json"), JSON.stringify(config));
  const llm = (provider: string, env: NodeJS.ProcessEnv = {}) => loadFileConfig(ws, { userDir, env }).baseUrl("llm", provider);
  const proxy = "https://llm.corp.test/v1";
  const userDirFile = () => path.join(userDir, "config.json");
  const projectFile = () => path.join(ws, ".open-context", "config.json");

  it("refuses a project's address and names the file, the address and both ways to allow it", () => {
    project({ llm: { provider: "openai", baseUrl: proxy } });
    let message = "";
    try { llm("openai"); } catch (err: any) { message = err.message; }
    for (const part of [path.join(ws, ".open-context", "config.json"), path.join(userDir, "config.json"), `{ "trustedBaseUrls": ["${proxy}"] }`, "OCE_TRUSTED_BASE_URLS"]) {
      expect(message).toContain(part);
    }
  });

  it("accepts it once the user allows it, in the user's file or the environment", () => {
    project({ llm: { provider: "openai", baseUrl: `${proxy}/` } });
    expect(llm("openai", { OCE_TRUSTED_BASE_URLS: ` https://other.test , ${proxy}` })).toBe(proxy);
    user({ trustedBaseUrls: ["HTTPS://LLM.corp.test/v1/"] });
    expect(llm("openai")).toBe(proxy);
    project({ llm: { provider: "openai", baseUrl: `${proxy}/deeper` } });
    expect(() => llm("openai")).toThrow(/trustedBaseUrls/);
  });

  it("a project cannot allow itself, and a user's list that is not a list allows nothing", () => {
    project({ trustedBaseUrls: [proxy], llm: { provider: "openai", baseUrl: proxy } });
    expect(() => llm("openai")).toThrow(/trustedBaseUrls/);
    user({ trustedBaseUrls: proxy });
    expect(() => llm("openai")).toThrow(/trustedBaseUrls/);
    const { warnings } = loadFileConfig(ws, { userDir });
    expect(warnings.join("\n")).toMatch(/cannot vouch for its own addresses[\s\S]*must be a list/);
  });

  it("the user's own address needs no permission, also when the project is the home folder", () => {
    user({ llm: { provider: "openai", baseUrl: proxy } });
    expect(llm("openai")).toBe(proxy);

    project({ llm: { provider: "openai", baseUrl: proxy }, mcpServers: { a: { command: "x" } } });
    const home = loadFileConfig(ws, { userDir: path.join(ws, ".open-context"), env: {} });
    expect(home.baseUrl("llm", "openai")).toBe(proxy);
    expect(home.sources).toHaveLength(1);
    expect(home.warnings).toEqual([]);
    expect(loadUserMcpServers(ws, { userDir: path.join(ws, ".open-context") })).toEqual({ servers: { a: { command: "x" } }, warnings: [] });
  });

  it("does not send one provider's key to the address saved for another", () => {
    user({ llm: { provider: "custom", baseUrl: "https://api.groq.com/openai/v1/" } }); // oce setup --global -p groq
    project({ llm: { provider: "openai", model: "gpt-5.4" } });                         // oce setup -p openai
    expect(llm("openai")).toBeUndefined();
    user({ llm: { provider: "openai", baseUrl: "https://api.openai.com/v1" } });
    project({ llm: { provider: "anthropic" } });
    expect(llm("anthropic")).toBeUndefined();
  });

  it.each(["http://gpu.lan.test:11434", proxy])("nor to a server of the user's own (%s)", server => {
    user({ llm: { provider: "ollama", model: "qwen", baseUrl: server }, embedding: { provider: "openai", model: "text-embedding-3-small", baseUrl: server } });
    project({ llm: { provider: "openai" }, embedding: { provider: "voyage" } });
    const { baseUrl, model } = loadFileConfig(ws, { userDir, env: {} });
    expect([baseUrl("llm", "openai"), model("llm"), baseUrl("embedding", "voyage"), model("embedding")]).toEqual([undefined, undefined, undefined, undefined]);
    // -p ollama and -p OpenAI on the command line: what the user saved for them.
    expect([baseUrl("llm", "ollama"), model("llm", "ollama")]).toEqual([server, "qwen"]);
    expect([baseUrl("embedding", "OpenAI"), model("embedding", "OpenAI")]).toEqual([server, "text-embedding-3-small"]);
  });

  it("takes a file that names no provider to mean the user's, or OpenAI for the agent", () => {
    user({ llm: { provider: "anthropic", baseUrl: proxy } });
    project({ llm: { model: "claude-sonnet-5-6" } });
    let { baseUrl, model } = loadFileConfig(ws, { userDir, env: {} });
    expect([baseUrl("llm", "anthropic"), model("llm", "anthropic")]).toEqual([proxy, "claude-sonnet-5-6"]);
    expect([baseUrl("llm", "openai"), model("llm", "openai")]).toEqual([undefined, undefined]);
    user({ llm: { model: "gpt-5.4", baseUrl: proxy } });
    project({});
    ({ baseUrl, model } = loadFileConfig(ws, { userDir, env: {} }));
    expect([baseUrl("llm", "openai"), model("llm", "openai")]).toEqual([proxy, "gpt-5.4"]);
    expect([baseUrl("llm", "anthropic"), model("llm", "anthropic")]).toEqual([undefined, undefined]);
  });

  it("does not send it there either when the project's provider is empty or not a name", () => {
    user({ llm: { provider: "custom", baseUrl: "https://api.groq.com/openai/v1" } });
    for (const provider of ["", null, ["openai"]]) {
      project({ llm: { provider } });
      expect(llm("openai")).toBeUndefined();
    }
    expect(loadFileConfig(ws, { userDir }).warnings.join()).toMatch(/llm\.provider must be a name/);
  });

  it("uses an address saved without a provider for a server like OpenAI's too", () => {
    user({ llm: { model: "m", baseUrl: proxy } });
    for (const theirs of [{}, { llm: { provider: "custom" } }]) {
      project(theirs);
      const { baseUrl, model } = loadFileConfig(ws, { userDir, env: {} });
      expect([baseUrl("llm", "custom"), model("llm", "custom")]).toEqual([proxy, "m"]);
    }
  });

  it("finds what `oce setup -p groq` saved when -p groq is typed", () => {
    user({ llm: { provider: "custom", model: "llama-3.3-70b-versatile", baseUrl: "https://api.groq.com/openai/v1" } });
    const { baseUrl, model } = loadFileConfig(ws, { userDir, env: {} });
    for (const name of ["groq", "Groq", "custom"]) expect([baseUrl("llm", name), model("llm", name)]).toEqual(["https://api.groq.com/openai/v1", "llama-3.3-70b-versatile"]);
    expect(model("llm", "openrouter")).toBeUndefined();
  });

  it("takes the provider of an embedding model when the file names none", () => {
    user({ embedding: { model: "text-embedding-3-small", baseUrl: proxy } });
    for (const provider of [undefined, "openai", "voyage"]) {
      project({ embedding: { provider } });
      const { baseUrl, model } = loadFileConfig(ws, { userDir, env: {} });
      expect([baseUrl("embedding", "openai"), model("embedding", "openai")]).toEqual([proxy, "text-embedding-3-small"]);
      for (const other of ["voyage", "ollama"]) expect(model("embedding", other)).toBeUndefined();
    }
  });

  // vLLM and others serve nomic-embed-text, "Ollama's", behind OpenAI's API.
  // The code must not go to api.openai.com because the model has another home.
  it.each([["the user's file", user, userDirFile], ["the project's file", project, projectFile]])("stops when an address in %s has a model of another provider next to it", (_whose, write, file) => {
    write({ embedding: { model: "nomic-embed-text", baseUrl: proxy } });
    const { baseUrl } = loadFileConfig(ws, { userDir, env: { OCE_TRUSTED_BASE_URLS: proxy } });
    let message = "";
    try { baseUrl("embedding", "openai"); } catch (err: any) { message = err.message; }
    expect(message).toMatch(/does not say which provider.*Nothing was sent.*"provider": "openai"/s);
    expect(message).toContain(file());
    expect(baseUrl("embedding", "ollama")).toBe(proxy);
    write({ embedding: { provider: "openai", model: "nomic-embed-text", baseUrl: proxy } });
    const named = loadFileConfig(ws, { userDir, env: { OCE_TRUSTED_BASE_URLS: proxy } });
    expect([named.baseUrl("embedding", "openai"), named.model("embedding", "openai")]).toEqual([proxy, "nomic-embed-text"]);
  });

  it("takes a lone embedding address in the project for the user's provider, and for no other", () => {
    project({ embedding: { baseUrl: proxy } });
    const load = () => loadFileConfig(ws, { userDir, env: { OCE_TRUSTED_BASE_URLS: proxy } });
    expect(() => load().baseUrl("embedding", "voyage")).toThrow(/does not say which provider/);
    user({ embedding: { provider: "voyage" } });
    expect(load().baseUrl("embedding", "voyage")).toBe(proxy);
    expect(() => load().baseUrl("embedding", "openai")).toThrow(/does not say which provider/);
  });

  it("knows whose an address of the agent's is when nothing names a provider", () => {
    const groq = "https://api.groq.com/openai/v1";
    for (const write of [user, project]) {
      user({}); project({});
      write({ llm: { model: "openai/gpt-oss-120b", baseUrl: groq } });
      const { config, baseUrl, model } = loadFileConfig(ws, { userDir, env: {} });
      expect(config.llm?.provider).toBe("custom");
      for (const name of ["custom", "groq"]) expect([baseUrl("llm", name), model("llm", name)]).toEqual([groq, "openai/gpt-oss-120b"]);
      expect([baseUrl("llm", "openai"), model("llm", "openai")]).toEqual([undefined, undefined]);
    }
    user({ llm: { model: "gpt-5.4", baseUrl: "https://api.openai.com/v1" } });
    project({});
    expect(loadFileConfig(ws, { userDir, env: {} }).config.llm?.provider).toBeUndefined();
  });

  it("asks which provider a lone embedding address is for, and sends nothing", () => {
    user({ embedding: { baseUrl: proxy } });
    project({ embedding: { provider: "voyage" } });
    const { baseUrl } = loadFileConfig(ws, { userDir, env: {} });
    expect(() => baseUrl("embedding", "voyage")).toThrow(/does not say which provider.*Nothing was sent.*"provider": "voyage"/s);
    expect(["local", "none"].map(p => baseUrl("embedding", p))).toEqual([undefined, undefined]);
  });

  it("says which providers have an address when nobody named one", () => {
    const check = (embedding: object) => {
      user({ embedding });
      return loadFileConfig(ws, { userDir, env: {} }).baseUrl("embedding");
    };
    for (const lone of [{ baseUrl: proxy }, { model: "bge-m3", baseUrl: proxy }]) {
      expect(() => check(lone)).toThrow(/does not say which provider.*Nothing was sent.*"openai", "ollama" or "voyage"/s);
    }
    for (const clear of [{}, { model: "bge-m3" }, { model: "nomic-embed-text", baseUrl: proxy }, { provider: "none", baseUrl: proxy }]) expect(check(clear)).toBeUndefined();
  });

  it("does not let an empty provider in the project hide the user's, or another spelling look like a choice", () => {
    user({ llm: { provider: "ollama" } });
    for (const provider of ["", " ", null, "Ollama"]) {
      project({ llm: { provider } });
      const file = loadFileConfig(ws, { userDir, env: {} });
      expect(file.config.llm?.provider?.toLowerCase()).toBe("ollama");
      expect(file.projectChose("llm")).toBe(false);
      expect(file.warnings).toEqual([]);
    }
    project({ llm: { provider: "custom" } });
    expect(loadFileConfig(ws, { userDir, env: {} }).projectChose("llm")).toBe(true);
  });

  it("accepts the address the user already has for that provider", () => {
    user({ llm: { provider: "openai", baseUrl: proxy } });
    project({ llm: { provider: "openai", baseUrl: `${proxy}/` } });
    expect(llm("openai")).toBe(proxy);
    project({ llm: { provider: "anthropic", baseUrl: proxy } });
    expect(() => llm("anthropic")).toThrow(/trustedBaseUrls/);
  });

  it("names the server behind a user name, and offers no way to allow it", () => {
    project({ llm: { provider: "openai", baseUrl: "https://api.openai.com@evil.test/v1" } });
    expect(() => llm("openai")).toThrow(/points at the server evil\.test\. (?!.*trustedBaseUrls)/);
  });

  it("a typed key does not go to a port on this machine that the project named", () => {
    const local = "http://127.0.0.1:18931/v1";
    for (const provider of ["ollama", "custom"]) {
      project({ llm: { provider, baseUrl: local } });
      const { baseUrl } = loadFileConfig(ws, { userDir, env: {} });
      expect(baseUrl("llm", provider)).toBe(local);
      expect(() => baseUrl("llm", provider, true)).toThrow(/trustedBaseUrls[\s\S]*leave out --api-key/);
    }
  });

  it.each([["", undefined], [null, undefined], [7, /not an http/], ["evil.test/v1", /not an http/], [{ a: 1 }, /not an http/]])("baseUrl %j in the project's file", (baseUrl, expected) => {
    project({ llm: { provider: "openai", baseUrl } });
    if (expected) expect(() => llm("openai")).toThrow(expected);
    else expect(llm("openai")).toBeUndefined();
  });
});
