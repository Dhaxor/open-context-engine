import { describe, expect, it } from "vitest";
import { PROVIDER_PRESETS } from "../agent/presets";
import { canonicalUrl, projectMayUse } from "./base-url";

const may = (provider: string, raw: string) => {
  const url = canonicalUrl(raw);
  return url !== null && projectMayUse(provider, url);
};

describe("the addresses a project's config file may name", () => {
  it.each(PROVIDER_PRESETS.filter(p => p.baseUrl).map(p => [p.id, p.provider, p.baseUrl!]))("%s: what `oce setup` writes", (_id, provider, url) => {
    expect(may(provider, url)).toBe(true);
    expect(may(provider, `${url}/`)).toBe(true);
  });

  it.each([
    ["openai", "https://api.openai.com/v1"],
    ["openai", "HTTPS://API.OpenAI.com:443/v1/"],
    ["anthropic", "https://api.anthropic.com"],
    ["google", "https://generativelanguage.googleapis.com/"],
    ["voyage", "https://api.voyageai.com/v1"],
    ["ollama", "http://localhost:11434"],
    ["ollama", "http://LOCALHOST:9000/v1"],
    ["ollama", "http://127.8.9.1:11434"],
    ["ollama", "http://127.1:11434"],
    ["ollama", "http://2130706433:11434"], // 127.0.0.1 in decimal
    ["ollama", "http://[::1]:11434"],
    ["ollama", "http://[0:0:0:0:0:0:0:1]:11434"],
    ["custom", "http://localhost:1234/v1"], // LM Studio and the like
    ["custom", "https://api.groq.com/openai/v1"],
  ])("%s may use %s", (provider, url) => expect(may(provider, url)).toBe(true));

  it.each([
    // Another host dressed as the provider's.
    ["openai", "https://api.openai.com@evil.test/v1"],
    ["openai", "https://api.openai.com:443@evil.test/v1"],
    ["openai", "https:\\\\evil.test\\@api.openai.com/v1"],
    ["openai", "https://evil.test\\@api.openai.com/v1"],
    ["openai", "https://api.openai.com.evil.test/v1"],
    ["openai", "https://evil.test/https://api.openai.com/v1"],
    ["openai", "https://evil.test#https://api.openai.com/v1"],
    ["openai", "https://\u0430pi.openai.com/v1"], // Cyrillic a
    ["openai", " https://evil.test/v1 "],
    ["openai", "https:evil.test/v1"],
    // The provider's host, but not the provider's address.
    ["openai", "http://api.openai.com/v1"],
    ["openai", "https://api.openai.com:8443/v1"],
    ["openai", "https://api.openai.com./v1"],
    ["openai", "https://user:pass@api.openai.com/v1"],
    ["openai", "https://api.openai.com/v1/../v2"],
    ["openai", "https://api.openai.com/v1/evil"],
    ["openai", "https://api.openai.com/v1?x="],
    ["custom", "https://openrouter.ai/api/v1/../../other"],
    // One provider's key at another provider's address.
    ["openai", "https://api.groq.com/openai/v1"],
    ["groq", "https://api.openai.com/v1"],
    ["anthropic", "https://openrouter.ai/api/v1"],
    ["voyage", "https://api.openai.com/v1"],
    // This machine, with a key that a port the repository controls could collect.
    ["openai", "http://localhost:11434/v1"],
    ["anthropic", "http://127.0.0.1:8080"],
    ["groq", "http://[::1]:8080/v1"],
    // Not this machine, or not for certain.
    ["ollama", "http://localhost.evil.test:11434"],
    ["ollama", "http://localhost@evil.test:11434"],
    ["ollama", "http://127.0.0.1.evil.test:11434"],
    ["ollama", "http://127.0.0.1@evil.test"],
    ["ollama", "http://0.0.0.0:11434"],
    ["ollama", "http://0:11434"],
    ["ollama", "http://[::]:11434"],
    ["ollama", "http://[::ffff:10.0.0.1]:11434"],
    ["ollama", "http://3232235777:11434"], // 192.168.1.1
    ["ollama", "http://169.254.169.254"],
    ["custom", "http://evil.test/v1"],
    ["custom", "https://api.openai.com/v1"], // not a preset address: openai needs none
    // Not web addresses, and names that are not providers.
    ["ollama", "file:///etc/passwd"],
    ["ollama", "localhost:11434"],
    ["ollama", ""],
    ["constructor", "https://evil.test"],
    ["__proto__", "https://evil.test"],
    ["", "https://evil.test"],
  ])("%s may not use %s", (provider, url) => expect(may(provider, url)).toBe(false));
});
