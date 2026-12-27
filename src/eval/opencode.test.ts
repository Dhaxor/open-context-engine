import { describe, it, expect } from "vitest";
import { openCodeConfig, readOpenCode, localEndpoint } from "./opencode";
const begin = { type: "step_start" };
const tokens = { input: 92, output: 21, reasoning: 4, cache: { read: 5, write: 3 }, total: 125 };
const end = (id: string, counts: unknown = tokens, reason = "stop") => ({
  type: "step_finish",
  part: { id, tokens: counts, reason },
});
const tool = (name: string) => ({ type: "tool_use", part: { tool: name } });
const log = (...events: object[]) =>
  events.map((row) => JSON.stringify({ sessionID: "ses_local", ...row })).join("\n") + "\n";
describe("OpenCode evaluation", () => {
  it("uses a single local provider with additive workspace tool permissions", () => {
    for (const shell of [true, false]) {
      const c = openCodeConfig("qwen3:0.6b", "http://127.0.0.1:11434", shell);
      expect(c.permission).toEqual({
        "*": "deny",
        bash: shell ? "allow" : "deny",
        external_directory: "deny",
        read: "allow",
        edit: "allow",
        glob: "allow",
        grep: "allow",
      });
      expect(c.share).toBe("disabled");
      expect(c.enabled_providers).toEqual(["localbench"]);
      expect(c.provider.localbench.options).toEqual({
        includeUsage: true,
        baseURL: "http://127.0.0.1:11434/v1",
      });
    }
  });
  it("rejects provider overrides, nonlocal origins, URL components and option injection", () => {
    for (const base of [
      "http://localhost:80",
      "http://127.0.0.1:0",
      "http://127.0.0.1:123456",
      "http://127.0.0.1:65536",
      "http://example.org:80",
      "http://127.0.0.1:81/path",
      "http://127.0.0.1:82?token=x",
      "http://host@127.0.0.1:82",
    ]) {
      expect(() => localEndpoint(base)).toThrow();
    }
    expect(localEndpoint("http://127.0.0.1:5000/v1/")).toBe("http://127.0.0.1:5000/v1");
    for (const model of ["", "--auto", "path/name", "x\ny", "x ".repeat(150), "{env:OTHER}"])
      expect(() => openCodeConfig(model, "http://127.0.0.1:11434", false)).toThrow();
  });
  it("sums only completed steps, including reasoning and cache counts once", () => {
    const data = log(
      begin,
      tool("read"),
      end("first", tokens, "tool-calls"),
      begin,
      tool("edit"),
      end("last"),
    );
    expect(readOpenCode(data, false)).toMatchObject({
      steps: 2,
      toolCalls: 2,
      usage: { inputTokens: 200, outputTokens: 50 },
    });
  });
  it("does not price missing, partial, invalid or conflicting token evidence", () => {
    for (const bad of [
      null,
      {},
      { ...tokens, input: -1 },
      { ...tokens, output: 0 },
      { ...tokens, total: 1 },
      { ...tokens, reasoning: 1.25 },
      { ...tokens, cache: { read: 0 } },
    ]) {
      expect(
        readOpenCode(log(begin, end("a", tokens, "tool-calls"), begin, end("b", bad)), false).usage,
      ).toBeUndefined();
    }
  });
  it("rejects duplicate responses, foreign sessions and unfinished runs", () => {
    for (const data of [
      "",
      "bad",
      log(begin),
      log(end("1")),
      log(end("1"), begin),
      log(begin, begin, end("1"), end("2")),
      log(begin, end("1"), begin, end("2")),
      log(begin, end("1", tokens, "tool-calls"), begin, end("1")),
      log(tool("read"), begin, end("1")),
      log(begin, end("1"), tool("read")),
      log(begin, end("1", tokens, "tool-calls")),
      log(begin, end("1"), begin, end("1")),
      log(begin, { type: "error" }, end("1")),
      log(begin, { ...end("1"), sessionID: "ses_other" }),
    ]) {
      expect(() => readOpenCode(data, false)).toThrow();
    }
  });
  it("fails closed for unexpected tools and enforces the task shell policy", () => {
    const shell = log(begin, tool("bash"), end("1"));
    expect(() => readOpenCode(shell, false)).toThrow();
    expect(readOpenCode(shell, true).toolCalls).toBe(1);
    for (const t of ["task", "webfetch", "mcp_tool", "ask"])
      expect(() => readOpenCode(log(begin, tool(t), end("1")), true)).toThrow();
  });
});
