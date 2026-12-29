import {referenceParts,type ReferenceFile} from "./references";
import { AgentMessage, StreamEvent, ToolCall, ToolDefinition } from "./types";
import { counts, usageReport, type UsageReport } from "./token-usage";

export interface LLMResponse extends UsageReport {
  text: string;
  toolCalls: ToolCall[];
  stopReason: "stop" | "tool_use" | "length" | "error";
}

export interface LLMCaller {
  referenceEndpoint?():string;
  call(messages: AgentMessage[], tools: ToolDefinition[], system: string, onStream?: (e: StreamEvent) => void, signal?: AbortSignal, references?: ReferenceFile[]): Promise<LLMResponse>;
}

function genId(): string {
  return "call_" + Math.random().toString(36).slice(2, 12);
}

import { checkInferenceCall } from "../core/inference-policy";
export class OpenAICaller implements LLMCaller {
  private readonly inputBase = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
  referenceEndpoint(){return this.baseUrl || this.inputBase;}
  constructor(private model: string, private apiKey: string, private baseUrl?: string, private maxTokens: number = 4096, private temperature?:number) {}

  async call(messages: AgentMessage[], tools: ToolDefinition[], system: string, onStream?: (e: StreamEvent) => void, signal?: AbortSignal, references?: ReferenceFile[]): Promise<LLMResponse> {
    checkInferenceCall("compatible",this.model,this.baseUrl);
    const { default: OpenAI } = await import("openai");
    // ContextAgent owns retries. Each attempt must go through the task's reservation hook.
    const client = new OpenAI({ apiKey: this.apiKey, baseURL: references ? this.referenceEndpoint() : this.baseUrl, maxRetries: 0, ...(references || /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):/.test(this.baseUrl??"") ?{logLevel:"off" as const,fetchOptions:{redirect:"error" as const}}:{}) });
    const toolDefs = tools.map(t => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters as any } }));
    const oaiMessages: any[] = [{ role: "system", content: system }];
    for (const m of messages) {
      if (m.role === "user") oaiMessages.push({ role: "user", content: references && m===messages.at(-1)?referenceParts("openai",m.content,references):m.content });
      else if (m.role === "assistant") {
        const msg: any = { role: "assistant", content: m.content || null };
        if (m.toolCalls?.length) msg.tool_calls = m.toolCalls.map(tc => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.arguments) } }));
        oaiMessages.push(msg);
      } else if (m.role === "tool") {
        oaiMessages.push({ role: "tool", tool_call_id: m.toolCallId!, content: m.content });
      }
    }
    const req: any = { model: this.model, messages: oaiMessages, tools: toolDefs.length ? toolDefs : undefined, stream: true, stream_options: { include_usage: true } };
    if (this.temperature !== undefined) req.temperature = this.temperature;
    if (usesMaxCompletionTokens(this.model)) req.max_completion_tokens = this.maxTokens;
    else req.max_tokens = this.maxTokens;
    const stream = (await client.chat.completions.create(req, { signal })) as unknown as AsyncIterable<any>;
    let text = "";
    const toolAccum: Record<number, { id: string; name: string; args: string }> = {};
    let stopReason: LLMResponse["stopReason"] = "stop";
    let report: UsageReport = {};
    let finished = false;
    for await (const chunk of stream) {
      // OpenAI sends a final usage-only chunk. Some compatible servers attach
      // the same data to the final choice. Interim counters are not final.
      if (chunk.choices[0]?.finish_reason) finished = true;
      if (finished && chunk.usage != null)
        report = usageReport(chunk.usage.prompt_tokens, chunk.usage.completion_tokens, chunk.usage.total_tokens);
      const delta = chunk.choices[0]?.delta;
      if (delta?.content) { text += delta.content; onStream?.({ type: "text", text: delta.content }); }
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const acc = toolAccum[idx] ?? (toolAccum[idx] = { id: "", name: "", args: "" });
          if (tc.id) acc.id = tc.id;
          if (tc.function?.name) acc.name += tc.function.name;
          if (tc.function?.arguments) acc.args += tc.function.arguments;
        }
      }
      const finish = chunk.choices[0]?.finish_reason;
      if (finish === "tool_calls") stopReason = "tool_use";
      else if (finish === "length") stopReason = "length";
      else if (finish === "stop") stopReason = "stop";
    }
    const toolCalls: ToolCall[] = Object.values(toolAccum).map(a => ({ id: a.id || genId(), name: a.name, arguments: safeJson(a.args) }));
    return { text, toolCalls, stopReason, ...report };
  }
}

export class AnthropicCaller implements LLMCaller {
  referenceEndpoint(){return this.baseUrl;}
  constructor(private model: string, private apiKey: string, private baseUrl: string = "https://api.anthropic.com", private maxTokens: number = 4096) {}

  async call(messages: AgentMessage[], tools: ToolDefinition[], system: string, onStream?: (e: StreamEvent) => void, signal?: AbortSignal, references?: ReferenceFile[]): Promise<LLMResponse> {
    checkInferenceCall("anthropic",this.model);
    const anthropicMessages: any[] = [];
    for (const m of messages) {
      if (m.role === "user") anthropicMessages.push({ role: "user", content: references && m===messages.at(-1)?referenceParts("anthropic",m.content,references):m.content });
      else if (m.role === "assistant") {
        const blocks: any[] = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const tc of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
        anthropicMessages.push({ role: "assistant", content: blocks });
      } else if (m.role === "tool") {
        const last = anthropicMessages[anthropicMessages.length - 1];
        const block = { type: "tool_result", tool_use_id: m.toolCallId!, content: m.content };
        if (last && last.role === "user" && Array.isArray(last.content)) last.content.push(block);
        else anthropicMessages.push({ role: "user", content: [block] });
      }
    }
    const body = {
      model: this.model,
      max_tokens: this.maxTokens,
      system,
      messages: anthropicMessages,
      tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
      stream: true,
    };
    // Proxies give their address with or without /v1, as with Ollama.
    let end = this.baseUrl.length;
    while (end > 0 && this.baseUrl[end - 1] === "/") end--;
    const base = this.baseUrl.slice(0, end).replace(/\/v1$/, "");
    const resp = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": this.apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body),
      signal,
      ...(references?{redirect:"error" as const}:{}),
    });
    if (!resp.ok || !resp.body) {
      const text = await resp.text().catch(() => "");
      const err: any = new Error(`Anthropic: ${resp.status} ${text.slice(0, 200)}`);
      err.status = resp.status;
      throw err;
    }
    let text = "";
    const toolCalls: ToolCall[] = [];
    const activeTool: Record<number, { id: string; name: string; input: string }> = {};
    let stopReason: LLMResponse["stopReason"] = "stop";
    // Input fields arrive on message_start and may be updated by a
    // cumulative delta. The initial output counter is not the final answer.
    let input: unknown, read: unknown = 0, written: unknown = 0, output: unknown;
    let stopped = false;
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let evt: any;
        try { evt = JSON.parse(data); } catch { continue; }
        const usage = evt.type === "message_start" ? evt.message?.usage :
          evt.type === "message_delta" ? evt.usage : undefined;
        if (usage && typeof usage === "object") {
          if ("input_tokens" in usage) input = usage.input_tokens;
          if ("cache_read_input_tokens" in usage) read = usage.cache_read_input_tokens;
          if ("cache_creation_input_tokens" in usage) written = usage.cache_creation_input_tokens;
        }
        if (evt.type === "content_block_start" && evt.content_block?.type === "tool_use") {
          activeTool[evt.index] = { id: evt.content_block.id, name: evt.content_block.name, input: "" };
        } else if (evt.type === "content_block_delta") {
          if (evt.delta?.type === "text_delta") { text += evt.delta.text; onStream?.({ type: "text", text: evt.delta.text }); }
          else if (evt.delta?.type === "input_json_delta" && activeTool[evt.index]) {
            activeTool[evt.index].input += evt.delta.partial_json;
          }
        } else if (evt.type === "content_block_stop" && activeTool[evt.index]) {
          const a = activeTool[evt.index];
          toolCalls.push({ id: a.id, name: a.name, arguments: safeJson(a.input) });
          delete activeTool[evt.index];
        } else if (evt.type === "message_delta") {
          if (evt.delta?.stop_reason) {
            const sr = evt.delta.stop_reason;
            stopReason = sr === "tool_use" ? "tool_use" : sr === "max_tokens" ? "length" : "stop";
          }
          output = evt.usage?.output_tokens;
        } else if (evt.type === "message_stop") stopped = true;
      }
    }
    const report = usageReport(counts(input, read, written), stopped ? output : undefined);
    return { text, toolCalls, stopReason, ...report };
  }
}

/**
 * Google Gemini caller — generativelanguage.googleapis.com SSE streaming.
 * Function calls map to/from our ToolCall shape. Tool results round-trip by
 * function NAME plus the call id (minted here for models that send none).
 */
export class GoogleCaller implements LLMCaller {
  referenceEndpoint(){return this.baseUrl;}
  constructor(private model: string, private apiKey: string, private baseUrl: string = "https://generativelanguage.googleapis.com", private maxTokens: number = 4096) {}

  async call(messages: AgentMessage[], tools: ToolDefinition[], system: string, onStream?: (e: StreamEvent) => void, signal?: AbortSignal, references?: ReferenceFile[]): Promise<LLMResponse> {
    checkInferenceCall("google",this.model);
    // Tool results must carry the function NAME (Gemini keys on it, not ids).
    const idToName = new Map<string, string>();
    const contents: any[] = [];
    for (const m of messages) {
      if (m.role === "user") {
        contents.push({ role: "user", parts: references && m===messages.at(-1)?referenceParts("google",m.content,references):[{ text: m.content }] });
      } else if (m.role === "assistant") {
        const parts: any[] = [];
        if (m.content) parts.push({ text: m.content });
        for (const tc of m.toolCalls ?? []) {
          idToName.set(tc.id, tc.name);
          // Gemini 3 and later reject the next request (400) unless the call
          // comes back with the signature it arrived with.
          parts.push({
            functionCall: { id: tc.id, name: tc.name, args: tc.arguments },
            ...(tc.signature ? { thoughtSignature: tc.signature } : {}),
          });
        }
        if (parts.length) contents.push({ role: "model", parts });
      } else if (m.role === "tool") {
        const name = m.toolName ?? idToName.get(m.toolCallId ?? "") ?? "tool";
        const part = { functionResponse: { ...(m.toolCallId ? { id: m.toolCallId } : {}), name, response: { result: m.content } } };
        // Results of parallel calls answer one model turn, so they share one
        // user turn.
        const last = contents[contents.length - 1];
        if (last?.role === "user" && last.parts[0]?.functionResponse) last.parts.push(part);
        else contents.push({ role: "user", parts: [part] });
      }
    }
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      ...(tools.length ? { tools: [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters })) }] } : {}),
      generationConfig: { maxOutputTokens: this.maxTokens },
    };
    const url = `${this.baseUrl.replace(/\/$/, "")}/v1beta/models/${this.model}:streamGenerateContent?alt=sse`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiKey },
      body: JSON.stringify(body),
      signal,
      ...(references?{redirect:"error" as const}:{}),
    });
    if (!resp.ok || !resp.body) {
      const text = await resp.text().catch(() => "");
      const err: any = new Error(`Google: ${resp.status} ${text.slice(0, 200)}`);
      err.status = resp.status;
      throw err;
    }
    let text = "";
    const toolCalls: ToolCall[] = [];
    let stopReason: LLMResponse["stopReason"] = "stop";
    let report: UsageReport = {};
    let finished = false;
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let evt: any;
        try { evt = JSON.parse(data); } catch { continue; }
        const cand = evt.candidates?.[0];
        for (const part of cand?.content?.parts ?? []) {
          if (typeof part.text === "string" && part.text) {
            text += part.text;
            onStream?.({ type: "text", text: part.text });
          }
          if (part.functionCall) {
            toolCalls.push({
              id: part.functionCall.id || genId(), name: part.functionCall.name, arguments: part.functionCall.args ?? {},
              ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
            });
          }
        }
        if (cand?.finishReason === "MAX_TOKENS") stopReason = "length";
        if (cand?.finishReason) finished = true;
        if (finished && evt.usageMetadata != null) {
          const { promptTokenCount, toolUsePromptTokenCount = 0, candidatesTokenCount,
            thoughtsTokenCount = 0, totalTokenCount } = evt.usageMetadata;
          // Cached input is already part of the prompt. Tool prompts and
          // thoughts are separate categories in Gemini's reported total.
          report = usageReport(counts(promptTokenCount, toolUsePromptTokenCount),
            counts(candidatesTokenCount, thoughtsTokenCount), totalTokenCount);
        }
      }
    }
    if (toolCalls.length) stopReason = "tool_use";
    return { text, toolCalls, stopReason, ...report };
  }
}

function safeJson(s: string): Record<string, any> {
  if (!s) return {};
  try { return JSON.parse(s); } catch { return { _raw: s }; }
}

/** Models that think before they answer. Thinking is charged to the same output
 *  cap as the answer. */
const THINKING_MODELS = /gemini-|claude-(fable|mythos|opus|sonnet|haiku)-5|glm-5|qwen-3\.8/i;

/**
 * Output cap per call when none is configured. 4096 is room for an answer, but
 * a thinking model can spend all of it before the first word. It is not raised
 * for every model because some free tiers count the cap against the quota
 * before the call runs.
 */
export function defaultMaxTokens(model: string): number {
  return THINKING_MODELS.test(model) ? 16_000 : 4096;
}

/** Rough context-window sizes per model family, used to derive sane history
 *  budgets without a tokenizer dependency (estimates stay chars/4). A low
 *  figure only compacts history sooner; a high one makes requests fail. */
const MODEL_CONTEXT_WINDOWS: [RegExp, number][] = [
  [/gemini/i, 1_000_000],
  [/claude/i, 200_000],
  [/gpt-5/i, 272_000],
  [/o[134](-|$)/i, 200_000],
  [/gpt-4o|gpt-4\.1|gpt-4-turbo/i, 128_000],
  // Cerebras's spelling; its trial accounts get 64K of the model's 128K.
  [/^qwen-3\.8/i, 64_000],
  [/llama|qwen|mistral|deepseek|phi|gemma|codestral/i, 32_000],
];

export function contextWindowFor(model: string): number {
  for (const [re, size] of MODEL_CONTEXT_WINDOWS) {
    if (re.test(model)) return size;
  }
  return 128_000;
}

function usesMaxCompletionTokens(model: string): boolean {
  const m = model.toLowerCase();
  return /^(gpt-[5-9]|o\d)/.test(m);
}
