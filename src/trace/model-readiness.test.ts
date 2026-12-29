import { describe, expect, it, vi } from "vitest";
import type { LLMCaller, LLMResponse } from "../agent/providers";
import { probeSampleEdit } from "./model-readiness";

const path = "example/settings.json";
const read = { id: "r1", name: "read-file", arguments: { path } };
const edit = { id: "e1", name: "str-replace", arguments: { path, old_str: "12", new_str: "24" } };
function answer(...toolCalls: LLMResponse["toolCalls"]): LLMResponse {
  return {
    toolCalls,
    text: "PRIVATE_OUTPUT",
    stopReason: "tool_use",
    usage: { inputTokens: 25, outputTokens: 15 },
  };
}
function attempt(first: LLMResponse = answer(read), second: LLMResponse = answer(edit)) {
  const call = vi.fn<LLMCaller["call"]>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const ctrl = new AbortController();
  return { call, ctrl, run: () => probeSampleEdit({ call }, ctrl.signal) };
}

describe("local sample edit", () => {
  it("scores an exact change privately with two bounded requests and no project tools", async () => {
    const { call, ctrl, run } = attempt();
    const result = await run();
    expect(result).toEqual({ ms: expect.any(Number), tokens: 80, sample: "passed" });
    expect(call).toHaveBeenCalledTimes(2);
    const [messages, tools, , , signal] = call.mock.calls[1];
    expect(signal).toBe(ctrl.signal);
    expect(messages).toHaveLength(3);
    expect(messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "r1",
      content: expect.stringContaining('"pageSize": 12'),
    });
    expect(JSON.stringify(messages)).not.toContain("PRIVATE_OUTPUT");
    expect(tools.map((t) => t.name)).toEqual(["read-file", "str-replace"]);
    for (const t of tools) await expect(t.handler({ path })).rejects.toThrow("no executable tools");
  });
  it("does not invent partial usage", async () => {
    const { run } = attempt(
      { ...answer(read), usage: undefined },
      answer({ ...edit, arguments: { path, old_str: '"pageSize": 12', new_str: '"pageSize": 24' } }),
    );
    expect(await run()).toMatchObject({ sample: "passed", tokens: undefined });
  });
  it("rejects non-sample paths and malformed or multiple requests before the second call", async () => {
    for (const first of [
      answer(),
      answer(edit),
      answer({ ...read, id: "" }),
      answer({ ...read, arguments: { path: "../secret" } }),
      answer({ ...read, arguments: { path, other: true } }),
      answer(read, edit),
      { ...answer(read), stopReason: "length" as const },
    ]) {
      const { run, call } = attempt(first);
      expect(await run()).toMatchObject({ sample: "read", tokens: 40 });
      expect(call).toHaveBeenCalledTimes(1);
    }
  });
  it("requires one exact replacement request", async () => {
    for (const second of [
      answer(),
      answer(read),
      answer(edit, edit),
      answer({ ...edit, arguments: { ...edit.arguments, path: "wrong" } }),
      answer({ ...edit, arguments: { ...edit.arguments, command: "touch x" } }),
      answer({ ...edit, arguments: { ...edit.arguments, new_str: 24 } }),
    ]) {
      expect((await attempt(answer(read), second).run()).sample).toBe("replace");
    }
  });
  it("rejects ambiguous, partial, invented and unrelated changes", async () => {
    for (const [old_str, new_str] of [
      ['"', ""],
      ["123", "24"],
      ["12", "24\n"],
      ["12", "24$&"],
      ['12,\n  "theme": "dark"', '24,\n  "theme": "light"'],
    ]) {
      expect(
        (await attempt(answer(read), answer({ ...edit, arguments: { path, old_str, new_str } })).run())
          .sample,
      ).toBe("verify");
    }
  });
  it("stops before reading, replacing or scoring on cancellation", async () => {
    for (const timing of [0, 1, 2]) {
      const { ctrl, call, run } = attempt();
      if (!timing) ctrl.abort();
      let index = 0;
      call.mockReset().mockImplementation(async () => {
        if (++index === timing) ctrl.abort();
        return answer(index === 1 ? read : edit);
      });
      await expect(run()).rejects.toThrow(/abort/i);
      expect(call).toHaveBeenCalledTimes(timing);
    }
  });
});
