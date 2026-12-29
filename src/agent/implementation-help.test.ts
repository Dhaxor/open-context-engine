import { describe, it, expect } from "vitest";
import { ContextAgent, defaultAgentTools, type ToolDefinition } from "./agent";
import type { OpenContext } from "../core/context";
import type { LLMCaller } from "./providers";

function defaultMenu() {
  const context = { getWorkspaceRoot: () => "/test" } as unknown as OpenContext;
  return defaultAgentTools({ context, includeEdits: true });
}

function harness(tools: ToolDefinition[], systemPrompt?: string) {
  const requests: ToolDefinition[][] = [];
  const caller: LLMCaller = {
    call: async (_messages, offered) => {
      requests.push(offered);
      return { text: "done", toolCalls: [], stopReason: "stop" };
    },
  };
  const agent = new ContextAgent({ provider: "ollama", model: "local", tools, systemPrompt });
  return {
    requests,
    turn: (implementation: boolean) => agent.run("Look at the repository", { caller, implementation }),
  };
}

const payload = (tools: ToolDefinition[]) =>
  JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters })));

function withoutHelp(tool: ToolDefinition) {
  return JSON.parse(
    JSON.stringify(tool.parameters, (key, value) => (key === "description" ? undefined : value)),
  );
}

describe("short implementation tool descriptions", () => {
  it("reduces the local request without changing the tool contract or later chat", async () => {
    const tools = defaultMenu();
    const initial = payload(tools);
    const { turn, requests } = harness(tools);
    await turn(true);
    await turn(false);
    const [task, chat] = requests;
    expect(payload(task).length).toBeLessThan(initial.length * 0.75);
    expect(payload(chat)).toBe(initial);
    expect(payload(tools)).toBe(initial);
    expect(task.map((t) => t.name)).toEqual(tools.map((t) => t.name));
    for (const [i, offered] of task.entries()) {
      expect(withoutHelp(offered)).toEqual(withoutHelp(tools[i]));
      expect(offered.handler).toBe(tools[i].handler);
      expect(offered.validate).toBe(tools[i].validate);
      expect(offered.mutates).toBe(tools[i].mutates);
      expect(offered.inspection).toBe(tools[i].inspection);
    }
    const replace = task.find((t) => t.name === "str-replace")!;
    expect(replace.description).toContain("unique exact text");
    expect(replace.description).toContain("replace_all=true");
    expect(replace.validate?.({ path: "demo", old_str: "" })).toBeTruthy();
  });

  it("honors custom systems and in-place changes to built-in instructions and schemas", async () => {
    const tools = defaultMenu();
    const prompt = harness(tools, "Use my team instructions");
    await prompt.turn(true);
    expect(payload(prompt.requests[0])).toBe(payload(tools));
    const search = tools.find((t) => t.name === "codebase-retrieval")!;
    search.description = "Use only for tests.";
    const create = tools.find((t) => t.name === "create-file")!;
    const fields = create.parameters.properties as Record<string, { description: string }>;
    fields.path.description = "Use the fixtures folder only.";
    const remove = tools.find((t) => t.name === "remove-file")!;
    remove.handler = async () => "Disabled";
    const replacement = { ...tools.find((t) => t.name === "list-files")!, description: "Third-party tool" };
    const updated = tools.map((t) => (t.name === replacement.name ? replacement : t));
    const test = harness(updated);
    await test.turn(true);
    for (const tool of [search, create, remove, replacement]) {
      expect(test.requests[0].find((t) => t.name === tool.name)).toBe(tool);
    }
  });
});
