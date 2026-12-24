import { describe, it, expect } from "vitest";
import { ModelNotFoundError, explainModelError, isMissingModel } from "./model-errors";

const failure = (status: number, message: string, code?: string) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

describe("isMissingModel", () => {
  it("recognises each provider's way of saying it", () => {
    const cases: [string, Error][] = [
      ["gpt-x", failure(404, "404 The model `gpt-x` does not exist or you do not have access to it.", "model_not_found")],
      ["llama-x", failure(400, "400 The model `llama-x` has been decommissioned and is no longer supported.", "model_decommissioned")],
      ["vendor/m:free", failure(404, "404 No endpoints found for vendor/m:free.")],
      ["vendor/m:free", failure(404, "404 This model is unavailable for free. The paid version is available now - use this slug instead: vendor/m")],
      ["vendor/m", failure(400, "400 vendor/m is not a valid model ID")],
      ["gemini-x", failure(404, 'Google: 404 {"error":{"code":404,"message":"models/gemini-x is not found for API version v1beta"}}')],
      ["claude-x", failure(404, 'Anthropic: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-x"}}')],
      ["qwen:7b", failure(404, '404 model "qwen:7b" not found, try pulling it first')],
    ];
    for (const [model, err] of cases) expect(isMissingModel(err, model), err.message).toBe(true);
  });

  it("does not blame the model for other failures", () => {
    const cases = [
      failure(404, "404 404 page not found"), // a base URL with the wrong path
      failure(404, "404 No endpoints found matching your data policy (Free model training)."), // an account setting
      failure(404, "404 No endpoints found that support tool use."),
      failure(401, "401 Incorrect API key provided"),
      failure(429, "429 Rate limit reached for model `m`"),
      failure(400, "400 This model's maximum context length is 8192 tokens (m)"),
      new Error("fetch failed"),
      undefined,
    ];
    for (const err of cases) expect(isMissingModel(err, "m"), String((err as Error)?.message)).toBe(false);
  });
});

describe("explainModelError", () => {
  const missing = (model: string) => failure(404, `404 The model \`${model}\` does not exist`, "model_not_found");

  it("names the model, how to change it, and where the current ones are listed", () => {
    const err = explainModelError(missing("old"), { provider: "openai", model: "old" }, "To use another: --llm-model <name>, or oce setup.") as Error;
    expect(err).toBeInstanceOf(ModelNotFoundError);
    expect(err.message).toBe([
      'OpenAI does not offer the model "old" to your key. It may have been shut down.',
      "To use another: --llm-model <name>, or oce setup.",
      "Current models: https://developers.openai.com/api/docs/models",
    ].join("\n"));
    expect((err as ModelNotFoundError).status).toBe(404);
    expect((err.cause as Error).message).toContain("does not exist");
  });

  it("names the provider behind a custom endpoint, and the address when it is not one we know", () => {
    const groq = explainModelError(missing("old"), { provider: "custom", model: "old", baseUrl: "https://api.groq.com/openai/v1" }) as Error;
    expect(groq.message).toMatch(/^Groq does not offer/);
    expect(groq.message).toContain("https://console.groq.com/docs/models");
    const own = explainModelError(missing("old"), { provider: "custom", model: "old", baseUrl: "http://localhost:1234/v1" }) as Error;
    expect(own.message).toMatch(/^http:\/\/localhost:1234\/v1 does not offer/);
    expect(own.message).not.toContain("Current models");
  });

  it("tells an Ollama user to pull the model", () => {
    const err = explainModelError(failure(404, '404 model "qwen:7b" not found'), { provider: "ollama", model: "qwen:7b" }) as Error;
    expect(err.message).toContain("ollama pull qwen:7b");
    expect(err.message).not.toContain("shut down");
  });

  it("returns every other error untouched", () => {
    const err = failure(500, "500 boom");
    expect(explainModelError(err, { provider: "openai", model: "m" })).toBe(err);
  });
});
