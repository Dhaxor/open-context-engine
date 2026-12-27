import { describe, it, expect, afterEach, vi } from "vitest";
import { AnthropicCaller, GoogleCaller, contextWindowFor, defaultMaxTokens } from "./providers";
import { ContextAgent } from "./agent";
import { AgentMessage } from "./types";

/** SSE body builder for mocked Gemini responses. */
function sse(events: unknown[]): Response {
  const body = events.map(e => `data: ${JSON.stringify(e)}`).join("\n\n") + "\n\n";
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AnthropicCaller", () => {
  it.each([
    [undefined, "https://api.anthropic.com"], ["https://proxy.test", "https://proxy.test"],
    ["https://proxy.test/v1", "https://proxy.test"], ["https://proxy.test/v1/", "https://proxy.test"],
    ["https://proxy.test/v1////", "https://proxy.test"],
    ["https://proxy.test/v1/anthropic", "https://proxy.test/v1/anthropic"],
  ])("finds the messages endpoint at %s", async (address, base) => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: any) => { urls.push(String(url)); return sse([{ type: "message_stop" }]); });
    await new AnthropicCaller("claude-sonnet-5", "ak", address).call([{ role: "user", content: "hi" }], [], "system");
    expect(urls).toEqual([`${base}/v1/messages`]);
  });
});

describe("GoogleCaller", () => {
  it("streams text, collects function calls, and reports usage", async () => {
    let captured: any;
    vi.stubGlobal("fetch", async (url: any, init: any) => {
      captured = { url: String(url), body: JSON.parse(init.body) };
      return sse([
        { candidates: [{ content: { parts: [{ text: "Looking" }] } }] },
        { candidates: [{ content: { parts: [{ text: " it up." }, { functionCall: { name: "codebase-retrieval", args: { information_request: "auth" } } }] } }] },
        { candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 15 } },
      ]);
    });

    const caller = new GoogleCaller("gemini-3-flash", "gk");
    const chunks: string[] = [];
    const resp = await caller.call(
      [{ role: "user", content: "how does auth work?" }],
      [{ name: "codebase-retrieval", description: "search", parameters: { type: "object", properties: {} }, handler: async () => "" }],
      "system prompt here",
      (e) => { if (e.type === "text" && e.text) chunks.push(e.text); },
    );

    expect(resp.text).toBe("Looking it up.");
    expect(chunks.join("")).toBe("Looking it up.");
    expect(resp.toolCalls).toHaveLength(1);
    expect(resp.toolCalls[0].name).toBe("codebase-retrieval");
    expect(resp.toolCalls[0].arguments).toEqual({ information_request: "auth" });
    expect(resp.toolCalls[0].id).toBeTruthy();
    expect(resp.stopReason).toBe("tool_use");
    expect(resp.usage).toEqual({ inputTokens: 120, outputTokens: 15 });

    // Request shape: model in URL, key in header path, system instruction + tools present.
    expect(captured.url).toContain("/models/gemini-3-flash:streamGenerateContent");
    expect(captured.body.systemInstruction.parts[0].text).toBe("system prompt here");
    expect(captured.body.tools[0].functionDeclarations[0].name).toBe("codebase-retrieval");
  });

  it("round-trips tool results as functionResponse keyed by NAME", async () => {
    let captured: any;
    vi.stubGlobal("fetch", async (_url: any, init: any) => {
      captured = JSON.parse(init.body);
      return sse([{ candidates: [{ content: { parts: [{ text: "done" }] }, finishReason: "STOP" }] }]);
    });
    const history: AgentMessage[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_x", name: "read-file", arguments: { path: "a.ts" } }] },
      { role: "tool", content: "file body", toolCallId: "call_x", toolName: "read-file" },
    ];
    await new GoogleCaller("gemini-3-flash", "gk").call(history, [], "s");
    const roles = captured.contents.map((c: any) => c.role);
    expect(roles).toEqual(["user", "model", "user"]);
    expect(captured.contents[1].parts[0].functionCall.name).toBe("read-file");
    expect(captured.contents[2].parts[0].functionResponse).toEqual({ id: "call_x", name: "read-file", response: { result: "file body" } });
  });

  it("returns each call with the id and thought signature it arrived with", async () => {
    // Gemini 3 and later answer 400 on the second step of a tool loop when the
    // signature is missing, so losing it breaks every multi-step question.
    const bodies: any[] = [];
    vi.stubGlobal("fetch", async (_url: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      return sse(bodies.length === 1
        ? [{ candidates: [{ content: { parts: [
          { functionCall: { id: "fc-1", name: "look", args: { q: "a" } }, thoughtSignature: "sig-1" },
          { functionCall: { id: "fc-2", name: "look", args: { q: "b" } } },
        ] } }] }]
        : [{ candidates: [{ content: { parts: [{ text: "done" }] }, finishReason: "STOP" }] }]);
    });
    const agent = new ContextAgent({
      provider: "google", model: "gemini-helium", apiKey: "gk",
      tools: [{ name: "look", description: "d", parameters: { type: "object", properties: {} }, handler: async (args: any) => `saw ${args.q}` }],
    });
    expect(await agent.run("q")).toBe("done");

    const [, model, results] = bodies[1].contents;
    expect(model.parts).toEqual([
      { functionCall: { id: "fc-1", name: "look", args: { q: "a" } }, thoughtSignature: "sig-1" },
      { functionCall: { id: "fc-2", name: "look", args: { q: "b" } } },
    ]);
    // Both results answer the one model turn above, in one user turn.
    expect(bodies[1].contents).toHaveLength(3);
    expect(results.role).toBe("user");
    expect(results.parts.map((p: any) => [p.functionResponse.id, p.functionResponse.response.result])).toEqual([["fc-1", "saw a"], ["fc-2", "saw b"]]);
  });

  it("throws a status-carrying error on HTTP failure (retry classification)", async () => {
    vi.stubGlobal("fetch", async () => new Response("quota", { status: 429 }));
    await expect(new GoogleCaller("gemini-3-flash", "gk").call([{ role: "user", content: "q" }], [], "s"))
      .rejects.toMatchObject({ status: 429 });
  });
});

describe("provider construction matrix", () => {
  it("google no longer throws 'not yet supported'", () => {
    expect(() => new ContextAgent({ provider: "google", model: "gemini-3-flash", apiKey: "gk", tools: [] })).not.toThrow();
  });

  it("ollama builds with no API key at all (fully local)", () => {
    const prev = process.env.OLLAMA_BASE_URL;
    delete process.env.OLLAMA_BASE_URL;
    try {
      expect(() => new ContextAgent({ provider: "ollama", model: "llama3.1", tools: [] })).not.toThrow();
    } finally {
      if (prev !== undefined) process.env.OLLAMA_BASE_URL = prev;
    }
  });

  it("reaches Ollama whether or not the address ends in /v1", async () => {
    // `oce setup` saves the plain server address; the API is under /v1.
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: any) => {
      urls.push(String(url?.url ?? url));
      return sse([{ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }]);
    });
    for (const baseUrl of ["http://box:11434", "http://box:11434/", "http://box:11434/v1", "http://box:11434/v1/"]) {
      await new ContextAgent({ provider: "ollama", model: "m", baseUrl, tools: [] }).run("q");
    }
    expect(urls).toEqual(Array(4).fill("http://box:11434/v1/chat/completions"));
  });

  it("explains a missing model instead of passing the raw 404 on", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { code: 404, message: "models/gemini-old is not found for API version v1beta" } }), { status: 404 }));
    const agent = new ContextAgent({ provider: "google", model: "gemini-old", apiKey: "gk", tools: [], changeModelHint: "Pick another here." });
    await expect(agent.run("q")).rejects.toThrow(/Google Gemini does not offer the model "gemini-old"[\s\S]*Pick another here\.[\s\S]*aistudio\.google\.com\/docs\/models/);
  });
});

describe("defaultMaxTokens", () => {
  it("reaches the request", async () => {
    let body: any;
    vi.stubGlobal("fetch", async (_url: any, init: any) => {
      body = JSON.parse(init.body);
      return sse([{ candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }] }]);
    });
    await new ContextAgent({ provider: "google", model: "gemini-helium", apiKey: "gk", tools: [] }).run("q");
    expect(body.generationConfig.maxOutputTokens).toBe(16_000);
  });

  it("leaves thinking models room to think, and others at the size free tiers accept", () => {
    for (const m of ["gemini-helium", "claude-sonnet-5-6", "claude-haiku-5-5", "z-ai/glm-5.3:free", "qwen-3.8-27b"]) {
      expect(defaultMaxTokens(m), m).toBe(16_000);
    }
    for (const m of ["openai/gpt-oss-120b", "gpt-5.4", "qwen2.5-coder:7b", "llama3.1"]) expect(defaultMaxTokens(m), m).toBe(4096);
  });
});

describe("contextWindowFor → history budgets", () => {
  it("maps model families to their windows", () => {
    expect(contextWindowFor("gemini-3-flash")).toBe(1_000_000);
    expect(contextWindowFor("claude-sonnet-4-6")).toBe(200_000);
    expect(contextWindowFor("gpt-4o")).toBe(128_000);
    expect(contextWindowFor("qwen2.5-coder:7b")).toBe(32_000);
    expect(contextWindowFor("mystery-model")).toBe(128_000);
  });

  it("small-window local models get a proportionally small history budget", async () => {
    // llama (32k window) → 16k budget; a ~20k-token history must compact,
    // where the old fixed 120k default would have let it sail through.
    const agent = new ContextAgent({ provider: "ollama", model: "llama3.1", tools: [], compaction: "drop" });
    const big: AgentMessage[] = [{ role: "user", content: "task" }];
    for (let i = 0; i < 20; i++) big.push({ role: "assistant", content: "x".repeat(4000) });
    agent.loadMessages(big);
    // compact() with "drop" halves the budget → definitely drops something.
    const r = await agent.compact();
    expect(r.dropped).toBeGreaterThan(0);
  });
});
