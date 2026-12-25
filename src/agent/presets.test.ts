import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import {
  PROVIDER_PRESETS, checkReady, findPreset, freePresets, keyFor, presetForEndpoint, resolveProvider,
} from "./presets";

describe("the preset catalogue", () => {
  it("leads with options that cost nothing", () => {
    expect(freePresets().map(p => p.id)).toEqual(["ollama", "google", "openrouter", "groq"]);
    expect(freePresets().every(p => p.cost !== "paid")).toBe(true);
  });

  it("gives every preset a model and a way to get started", () => {
    for (const preset of PROVIDER_PRESETS) {
      expect(preset.model, preset.id).toBeTruthy();
      expect(preset.setup, preset.id).toMatch(/https?:\/\/|Install/);
      expect(preset.note, preset.id).toBeTruthy();
      expect(preset.modelsUrl, preset.id).toMatch(/^https:\/\//);
    }
  });

  it.runIf(process.features.typescript)("loads without a build, as the weekly check of the models does", () => {
    const script = path.join(__dirname, "../../scripts/check-preset-models.mjs");
    const loads = Array.from(fs.readFileSync(script, "utf8").matchAll(/import\("(\.[^"]+)"\)/g), m => pathToFileURL(path.resolve(path.dirname(script), m[1])).href);
    expect(loads.some(url => url.endsWith("/src/agent/presets.ts"))).toBe(true);
    execFileSync(process.execPath, ["--input-type=module", "-e", loads.map(url => `await import(${JSON.stringify(url)});`).join("\n")], { stdio: "pipe" });
  });

  it("never ships a model it knows to be retired", () => {
    const retired = PROVIDER_PRESETS.flatMap(p => p.retired ?? []);
    for (const preset of PROVIDER_PRESETS) expect(retired, preset.id).not.toContain(preset.model);
  });

  it("does not call a provider free when it needs a payment method", () => {
    expect(findPreset("cerebras")!.cost).toBe("paid");
    expect(findPreset("cerebras")!.setup).toContain("payment method");
  });

  it("gives every hosted preset a key variable, and the local one none", () => {
    for (const preset of PROVIDER_PRESETS) {
      if (preset.id === "ollama") expect(preset.keyEnv).toEqual([]);
      else expect(preset.keyEnv.length, preset.id).toBeGreaterThan(0);
    }
  });

  it("routes OpenAI-compatible third parties through the custom caller", () => {
    for (const id of ["groq", "cerebras", "openrouter"]) {
      const preset = findPreset(id)!;
      expect(preset.provider).toBe("custom");
      // Without a base URL the custom caller would talk to OpenAI.
      expect(preset.baseUrl).toMatch(/^https:\/\//);
    }
  });

  it("is case-insensitive and returns nothing for an unknown name", () => {
    expect(findPreset("GROQ")?.id).toBe("groq");
    expect(findPreset("nope")).toBeUndefined();
  });
});

describe("keyFor", () => {
  it("checks the provider's own variables in order", () => {
    const google = findPreset("google")!;
    expect(keyFor(google, { GEMINI_API_KEY: "b" } as any)).toBe("b");
    expect(keyFor(google, { GOOGLE_API_KEY: "a", GEMINI_API_KEY: "b" } as any)).toBe("a");
  });

  it("falls back to the generic override", () => {
    expect(keyFor(findPreset("groq")!, { OCE_LLM_API_KEY: "generic" } as any)).toBe("generic");
  });

  it("returns nothing when no key is present", () => {
    expect(keyFor(findPreset("groq")!, {} as any)).toBeUndefined();
  });
});

describe("resolveProvider", () => {
  it("fills in endpoint, model and key from a preset", () => {
    const resolved = resolveProvider({ provider: "groq", env: { GROQ_API_KEY: "gsk" } as any });
    expect(resolved).toMatchObject({
      provider: "custom",
      model: findPreset("groq")!.model,
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "gsk",
    });
  });

  it("lets explicit flags win over the preset", () => {
    const resolved = resolveProvider({
      provider: "groq", model: "my-model", apiKey: "explicit",
      baseUrl: "https://proxy.internal/v1", env: { GROQ_API_KEY: "gsk" } as any,
    });
    expect(resolved).toMatchObject({ model: "my-model", apiKey: "explicit", baseUrl: "https://proxy.internal/v1" });
  });

  it("passes an unknown provider straight through, unchanged", () => {
    // The four original provider names must behave exactly as before.
    const resolved = resolveProvider({ provider: "anthropic", model: "claude-x", env: {} as any });
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).toBe("claude-x");
    expect(resolved.preset?.id).toBe("anthropic");

    expect(resolveProvider({ provider: "Custom", baseUrl: "http://127.0.0.1:9999/v1", env: {} as any })).toMatchObject({ provider: "custom", apiKey: "none" });
    expect(resolveProvider({ provider: "Custom", baseUrl: findPreset("groq")!.baseUrl, env: { GROQ_API_KEY: "gsk" } as any })).toMatchObject({ provider: "custom", apiKey: "gsk" });
    const raw = resolveProvider({ provider: "some-future-thing", env: {} as any });
    expect(raw.provider).toBe("some-future-thing");
    expect(raw.preset).toBeUndefined();
  });

  it("defaults to openai when nothing is named", () => {
    expect(resolveProvider({ env: {} as any })).toMatchObject({ provider: "openai", model: findPreset("openai")!.model });
  });

  it("gives ollama its local endpoint without a key, even one meant for another provider", () => {
    const resolved = resolveProvider({ provider: "ollama", env: { OCE_LLM_API_KEY: "sk-real" } as any });
    expect(resolved.baseUrl).toBe("http://localhost:11434");
    expect(resolved.apiKey).toBeUndefined();
  });
});

describe("a config `oce setup` saved", () => {
  /** What `oce setup -p <id>` writes: the caller's name, not the preset's. */
  const saved = (id: string, model = findPreset(id)!.model) => {
    const preset = findPreset(id)!;
    return { provider: preset.provider, savedModel: model, baseUrl: preset.baseUrl };
  };

  it("finds the key of the provider it was saved for", () => {
    for (const preset of PROVIDER_PRESETS.filter(p => p.keyEnv.length)) {
      const resolved = resolveProvider({ ...saved(preset.id), env: { [preset.keyEnv[0]]: "k" } as any });
      expect(resolved.preset?.id, preset.id).toBe(preset.id);
      expect(resolved.apiKey, preset.id).toBe("k");
      expect(checkReady(resolved), preset.id).toEqual({ ok: true });
    }
  });

  it("names that provider when its key is missing", () => {
    const result = checkReady(resolveProvider({ ...saved("groq"), env: {} as any }));
    expect((result as { message: string }).message).toContain("GROQ_API_KEY");
  });

  it("moves off an old default the provider has shut down, and says so", () => {
    for (const [id, old] of [
      ["google", "gemini-2.0-flash"],
      ["cerebras", "llama-3.3-70b"],
      ["openrouter", "deepseek/deepseek-chat-v3-0324:free"],
    ]) {
      expect(resolveProvider({ ...saved(id, old), env: {} as any }), id)
        .toMatchObject({ model: findPreset(id)!.model, replaced: old });
    }
  });

  it("keeps every other saved model, including one Groq still serves to enterprise accounts", () => {
    for (const [id, model] of [["groq", "llama-3.3-70b-versatile"], ["openrouter", "openai/gpt-6.1"], ["openai", "gpt-4o"]]) {
      const resolved = resolveProvider({ ...saved(id, model), env: {} as any });
      expect(resolved.model).toBe(model);
      expect(resolved.replaced).toBeUndefined();
    }
  });

  it("never overrides a model named on this run, or one behind another endpoint", () => {
    const env = {} as any;
    expect(resolveProvider({ ...saved("google"), model: "gemini-2.0-flash", env }).model).toBe("gemini-2.0-flash");
    expect(resolveProvider({ provider: "google", savedModel: "gemini-2.0-flash", baseUrl: "https://proxy.internal", env }).model)
      .toBe("gemini-2.0-flash");
  });

  it("leaves an endpoint of the user's own alone", () => {
    const resolved = resolveProvider({ provider: "custom", savedModel: "mine", baseUrl: "http://localhost:1234/v1", apiKey: "k", env: { GROQ_API_KEY: "gsk" } as any });
    expect(resolved).toEqual({ provider: "custom", model: "mine", apiKey: "k", baseUrl: "http://localhost:1234/v1" });
  });

  it("recognises an endpoint however it is spelled", () => {
    for (const url of ["https://api.groq.com/openai/v1/", "HTTPS://API.Groq.com/openai/v1", "https://api.groq.com:443/openai/v1"]) {
      expect(presetForEndpoint(url)?.id, url).toBe("groq");
    }
    expect(presetForEndpoint("https://api.groq.com.evil.example/openai/v1")).toBeUndefined();
    expect(presetForEndpoint(undefined)).toBeUndefined();
  });
});

describe("checkReady", () => {
  it("passes when a key is present", () => {
    expect(checkReady(resolveProvider({ provider: "groq", env: { GROQ_API_KEY: "k" } as any }))).toEqual({ ok: true });
  });

  it("passes for a local runtime, which needs no key", () => {
    expect(checkReady(resolveProvider({ provider: "ollama", env: {} as any }))).toEqual({ ok: true });
  });

  it("passes for a custom server on this machine, and says how to give another one its key", () => {
    const local = resolveProvider({ provider: "custom", model: "m", baseUrl: "http://localhost:1234/v1", env: {} as any });
    expect(checkReady(local)).toEqual({ ok: true });
    expect(local.apiKey).toBe("none"); // the client refuses an empty one
    expect(resolveProvider({ provider: "custom", model: "m", apiKey: "k", baseUrl: "http://localhost:1234/v1", env: {} as any }).apiKey).toBe("k");
    expect(checkReady(resolveProvider({ provider: "custom", model: "m", baseUrl: "https://llm.test/v1", env: {} as any })))
      .toMatchObject({ ok: false, message: expect.stringContaining("--api-key") });
  });

  it("asks for the address of a custom provider before sending its key anywhere", () => {
    const ready = checkReady(resolveProvider({ provider: "custom", model: "m", apiKey: "k", env: {} as any }));
    expect(ready).toMatchObject({ ok: false, message: expect.stringContaining("--llm-base-url") });
    expect(checkReady(resolveProvider({ provider: "custom", model: "m", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1", env: {} as any })).ok).toBe(true);
  });

  it("names the free paths rather than dead-ending on 'set OPENAI_API_KEY'", () => {
    const result = checkReady(resolveProvider({ provider: "openai", env: {} as any }));
    expect(result.ok).toBe(false);
    const message = (result as { message: string }).message;
    // Someone who does not want to pay needs a next step, not a restatement.
    expect(message).toContain("Free options:");
    expect(message).toContain("-p ollama");
    expect(message).toContain("-p google");
    expect(message).toContain("oce setup");
  });

  it("says where to get the key for the provider that was actually asked for", () => {
    const result = checkReady(resolveProvider({ provider: "groq", env: {} as any }));
    const message = (result as { message: string }).message;
    expect(message).toContain("Groq");
    expect(message).toContain("console.groq.com");
    expect(message).toContain("GROQ_API_KEY");
  });
});
