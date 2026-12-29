import type { LLMCaller, LLMResponse } from "../agent/providers";
import type { AgentMessage, ToolDefinition } from "../agent/types";
import { counts } from "../agent/token-usage";

/** A two-turn capability check, separate from the project and from measured task grades.
 * Only the strings below exist. A model-supplied path is never resolved or opened. */
const file = "example/settings.json";
const original = '{\n  "pageSize": 12,\n  "theme": "dark"\n}\n';
const expected = original.replace("12", "24");
const system = "Use exactly one function call at a time. Read the file before editing it.";
const question: AgentMessage = {
  role: "user",
  content:
    "Read example/settings.json with read-file. Then use str-replace to set pageSize to 24. Preserve everything else exactly. /no_think",
};

function sampleTool(name: string, description: string, required: string[]): ToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties: Object.fromEntries(required.map((k) => [k, { type: "string" }])),
      required,
      additionalProperties: false,
    },
    handler: async () => {
      throw Error("The sample has no executable tools.");
    },
  };
}
const tools = [
  sampleTool("read-file", "Read the whole file at path.", ["path"]),
  sampleTool("str-replace", "Replace a unique literal old_str with new_str in the file at path.", [
    "path",
    "old_str",
    "new_str",
  ]),
];
export type SampleEdit = { sample: "read" | "replace" | "verify" | "passed"; ms: number; tokens?: number };

function single(response: LLMResponse, name: string) {
  const [call] = response.toolCalls;
  if (
    response.stopReason === "length" ||
    response.stopReason === "error" ||
    response.toolCalls.length !== 1 ||
    call?.name !== name ||
    !call.arguments ||
    typeof call.arguments !== "object" ||
    Array.isArray(call.arguments) ||
    call.arguments.path !== file ||
    typeof call.id !== "string" ||
    !call.id ||
    call.id.length > 256
  )
    return;
  return call;
}

export async function probeSampleEdit(caller: LLMCaller, signal: AbortSignal): Promise<SampleEdit> {
  const start = Date.now();
  let tokens: number | undefined = 0;
  const finish = (sample: SampleEdit["sample"]): SampleEdit => ({ sample, ms: Date.now() - start, tokens });
  const ask = async (messages: AgentMessage[]) => {
    signal.throwIfAborted();
    const answer = await caller.call(messages, tools, system, undefined, signal);
    signal.throwIfAborted();
    tokens = counts(tokens, answer.usage?.inputTokens, answer.usage?.outputTokens);
    return answer;
  };
  const read = single(await ask([question]), "read-file");
  if (!read || Object.keys(read.arguments).length !== 1) return finish("read");
  const change = single(
    await ask([
      question,
      { role: "assistant", content: "", toolCalls: [read] },
      { role: "tool", content: original, toolName: read.name, toolCallId: read.id },
    ]),
    "str-replace",
  );
  if (!change || Object.keys(change.arguments).length !== 3) return finish("replace");
  const { old_str: before, new_str: after } = change.arguments;
  if (typeof before !== "string" || !before || typeof after !== "string") return finish("replace");
  const at = original.indexOf(before);
  if (at < 0 || at !== original.lastIndexOf(before)) return finish("verify");
  const result = original.slice(0, at) + after + original.slice(at + before.length);
  return finish(result === expected ? "passed" : "verify");
}
