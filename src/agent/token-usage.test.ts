import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicCaller, GoogleCaller, OpenAICaller, type LLMCaller } from "./providers";
import { estimateTokens, usageReport } from "./token-usage";

afterEach(() => vi.unstubAllGlobals());

async function stream(caller: LLMCaller, ...events: unknown[]) {
  const body = events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n";
  vi.stubGlobal(
    "fetch",
    async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
  );
  return caller.call([{ role: "user", content: "hi" }], [], "system");
}

describe("metering streamed model output", () => {
  const base = "http://127.0.0.1:1";
  const openai = new OpenAICaller("test", "fixture", base);
  const anthropic = new AnthropicCaller("test", "fixture", base);
  const google = new GoogleCaller("test", "fixture", base);
  const final = { choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] };
  const start = {
    type: "message_start",
    message: {
      usage: {
        input_tokens: 5,
        output_tokens: 1,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 6,
      },
    },
  };
  const stop = { type: "message_stop" };
  const delta = (output_tokens: number) => ({ type: "message_delta", usage: { output_tokens } });
  const gemini = { candidates: [{ finishReason: "STOP" }] };

  it("accepts explicit zero only with a nonempty counterpart and checks the checksum", () => {
    expect(usageReport(0, 3, 3).usage).toEqual({ inputTokens: 0, outputTokens: 3 });
    expect(usageReport(3, 0).usage).toEqual({ inputTokens: 3, outputTokens: 0 });
    expect(usageReport(0, 0).usage).toBeUndefined();
    expect(usageReport(Number.MAX_SAFE_INTEGER, 1).usage).toBeUndefined();
    expect(usageReport(12, 10, 80)).toEqual({ tokenFloor: 80 });
    for (const bad of [null, undefined, -1, 2.2, "0", Infinity, NaN, true]) {
      expect(usageReport(bad, 19)).toEqual({ tokenFloor: 19 });
      expect(usageReport(7, bad)).toEqual({ tokenFloor: 7 });
    }
  });

  it("uses the SDK's trailing usage chunk and avoids counting reasoning or cached detail twice", async () => {
    const result = await stream(openai, final, {
      choices: [],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 11,
        total_tokens: 31,
        prompt_tokens_details: { cached_tokens: 3 },
        completion_tokens_details: { reasoning_tokens: 5 },
      },
    });
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 11 });
  });
  it("never bills an interim OpenAI snapshot or an incomplete or inconsistent final report", async () => {
    const interim = {
      choices: [{ delta: { content: "..." }, finish_reason: null }],
      usage: { prompt_tokens: 5, completion_tokens: 1 },
    };
    for (const usage of [
      undefined,
      { prompt_tokens: 8 },
      { completion_tokens: 4 },
      { prompt_tokens: 5, completion_tokens: 3, total_tokens: 42 },
    ]) {
      const result = await stream(openai, interim, { ...final, usage });
      expect(result.usage).toBeUndefined();
      expect(result.text).toBe("...answer");
    }
  });
  it("leaves all HTTP retries to the outer attempt hook", async () => {
    const fetch = vi.fn(async () => new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    await expect(openai.call([], [], "summary")).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("counts Claude cache reads and writes once and replaces cumulative output", async () => {
    const result = await stream(
      anthropic,
      start,
      delta(4),
      { type: "message_delta", usage: { input_tokens: 7, output_tokens: 9 } },
      stop,
    );
    expect(result.usage).toEqual({ inputTokens: 33, outputTokens: 9 });
  });
  it("rejects truncated Claude turns and missing input or final output", async () => {
    for (const events of [
      [start, stop],
      [start, delta(3)],
      [delta(3), stop],
      [start, delta(4), { type: "message_delta" }, stop],
    ]) {
      expect((await stream(anthropic, ...events)).usage).toBeUndefined();
    }
  });
  it("adds Gemini thoughts and tool prompts while avoiding a second cache charge", async () => {
    const result = await stream(google, gemini, {
      usageMetadata: {
        promptTokenCount: 10,
        toolUsePromptTokenCount: 11,
        cachedContentTokenCount: 8,
        thoughtsTokenCount: 13,
        candidatesTokenCount: 5,
        totalTokenCount: 39,
      },
    });
    expect(result.usage).toEqual({ inputTokens: 21, outputTokens: 18 });
  });
  it("preserves a reported floor for token-only tasks without pricing unknown work", async () => {
    const result = await stream(google, {
      ...gemini,
      usageMetadata: { promptTokenCount: 1400, totalTokenCount: 8300 },
    });
    expect(result.usage).toBeUndefined();
    expect(estimateTokens(result, 8)).toBe(8300);
    expect(estimateTokens(result, 40000)).toBe(10000);
  });
});
