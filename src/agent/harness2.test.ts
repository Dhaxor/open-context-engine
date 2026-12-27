import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ContextAgent, defaultCodebaseTools } from "./agent";
import { AgentMessage, StreamEvent, ToolDefinition } from "./types";
import { LLMCaller, LLMResponse } from "./providers";
import { AgentPlan, planTool } from "./plan";
import { PermissionManager, describeToolCall } from "./permissions";
import { delegateTool } from "./delegate";
import { collectEnvironment, renderEnvironment } from "./env";
import { SessionStore } from "./session-store";
import { splitForCompaction, renderTranscript } from "./utils";

/** Second-wave harness features: plan, permissions, delegation, environment,
 *  sessions, and summarizing compaction. */

function scripted(responses: LLMResponse[], onCall?: (messages: AgentMessage[], system: string) => void): LLMCaller {
  const queue = [...responses];
  return {
    call: async (messages, _tools, system): Promise<LLMResponse> => {
      onCall?.(messages, system);
      const next = queue.shift();
      if (!next) throw new Error("scripted caller exhausted");
      return next;
    },
  };
}

function agentWith(caller: LLMCaller, tools: ToolDefinition[], extra: Partial<ConstructorParameters<typeof ContextAgent>[0]> = {}): ContextAgent {
  const router = { getCallerForQuery: () => ({ caller, tier: { name: "standard", provider: "custom", model: "scripted" } }) } as any;
  return new ContextAgent({ provider: "custom", model: "scripted", tools, router, ...extra });
}

const final = (text = "done"): LLMResponse => ({ text, toolCalls: [], stopReason: "stop" });
const calls = (cs: { id: string; name: string; arguments?: any }[]): LLMResponse =>
  ({ text: "", toolCalls: cs.map(c => ({ id: c.id, name: c.name, arguments: c.arguments ?? {} })), stopReason: "tool_use" });

it("gives every retry a distinct identity and charges only its own response", async () => {
  let sent = 0;
  const agent = agentWith(scripted([final()], () => {
    if (++sent === 1) throw Object.assign(new Error("retry"), {status: 429});
  }), [], {maxRetries: 1});
  const attempts: object[] = [];
  let settled: object | undefined;
  await agent.run("retry the query", {
    beforeModelCall: attempt => attempts.push(attempt!),
    onModelResponse: (_, __, ___, attempt) => { settled = attempt; },
  });
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).not.toBe(attempts[1]);
  expect(settled).toBe(attempts[1]);
});

it.each([true, false])("a denied tool stops the entire batch, drains started calls and preserves a resumable history (mutating=%s)",async mutates=>{
  const launched:string[]=[];
  const done:string[]=[];
  const gated:string[]=[];
  let requests=0;
  const names=["lookup","denied","must-skip","last"];
  const caller=scripted([calls(names.map(name=>({name,id:name}))),final()],()=>{requests++;});
  const agent=agentWith(caller,names.map(name=>({
    name,mutates,description:name,parameters:{},handler:async()=>{
      launched.push(name);
      await new Promise(resolve=>setTimeout(resolve,10));
      done.push(name);
      return "ok";
    },
  })));
  await expect(agent.run("test prices",{
    beforeToolDispatch(name){
      gated.push(name);
      if(name==="denied")throw Error("No allowance");
    }
  })).rejects.toThrow("No allowance");
  expect(requests).toBe(1);
  expect(gated).toEqual(["lookup","denied"]);
  expect(launched).toEqual(["lookup"]);
  expect(done).toEqual(launched);
  expect(agent.getMessages().filter(m=>m.role==="tool").map(m=>m.toolCallId)).toEqual(names);
  expect(await agent.run("continue")).toBe("done");
});

describe("AgentPlan + planTool", () => {
  it("replaces the plan, notifies listeners, and renders a checklist", async () => {
    const plan = new AgentPlan();
    const seen: any[] = [];
    plan.onUpdate(steps => seen.push(steps));
    const tool = planTool(plan);
    const out = await tool.handler({
      steps: [
        { step: "find the bug", status: "completed" },
        { step: "fix it", status: "in_progress" },
        { step: "add a test", status: "pending" },
      ],
    });
    expect(out).toContain("[x] find the bug");
    expect(out).toContain("[~] fix it");
    expect(out).toContain("[ ] add a test");
    expect(seen).toHaveLength(1);
    expect(plan.getSteps()[1].status).toBe("in_progress");
  });

  it("normalizes junk statuses to pending", async () => {
    const plan = new AgentPlan();
    await planTool(plan).handler({ steps: [{ step: "x", status: "bogus" }] });
    expect(plan.getSteps()[0].status).toBe("pending");
  });
});

describe("PermissionManager", () => {
  const editCall = { id: "1", name: "str-replace", arguments: { path: "a.ts", old_str: "x", new_str: "y" } };
  const shellCall = { id: "2", name: "run-command", arguments: { command: "rm -rf /tmp/x" } };
  const readCall = { id: "3", name: "codebase-retrieval", arguments: {} };

  function manager(mode: "suggest" | "auto-edit" | "full-auto", decisions: ("allow" | "always" | "deny")[]) {
    const asked: string[] = [];
    const pm = new PermissionManager({
      mode,
      ask: async (req) => { asked.push(req.title); return decisions.shift() ?? "deny"; },
    });
    pm.registerMutatingTools(["str-replace", "create-file", "remove-file", "run-command"]);
    return { pm, asked };
  }

  it("suggest mode asks for every mutating call, never for reads", async () => {
    const { pm, asked } = manager("suggest", ["allow", "deny"]);
    expect((await pm.check(editCall)).behavior).toBe("allow");
    expect((await pm.check(shellCall)).behavior).toBe("deny");
    expect((await pm.check(readCall)).behavior).toBe("allow");
    expect(asked).toHaveLength(2);
  });

  it("auto-edit mode auto-approves edits but asks for shell", async () => {
    const { pm, asked } = manager("auto-edit", ["allow"]);
    expect((await pm.check(editCall)).behavior).toBe("allow");
    expect(asked).toHaveLength(0);
    await pm.check(shellCall);
    expect(asked).toHaveLength(1);
  });

  it("full-auto never asks", async () => {
    const { pm, asked } = manager("full-auto", []);
    expect((await pm.check(shellCall)).behavior).toBe("allow");
    expect(asked).toHaveLength(0);
  });

  it("alwaysAsk tools ask even in full-auto, until answered 'always'", async () => {
    const asked: string[] = [];
    const decisions: ("allow" | "always")[] = ["allow", "always"];
    const pm = new PermissionManager({ mode: "full-auto", alwaysAsk: ["run-command"], ask: async (req) => { asked.push(req.title); return decisions.shift() ?? "deny"; } });
    pm.registerMutatingTools(["str-replace", "run-command"]);
    expect((await pm.check(editCall)).behavior).toBe("allow");
    expect(asked).toHaveLength(0); // full-auto still covers everything else
    await pm.check(shellCall);
    await pm.check(shellCall);
    await pm.check(shellCall); // "always" on the second ask ends the asking
    expect(asked).toHaveLength(2);
  });

  it("'always' persists for the tool within the session", async () => {
    const { pm, asked } = manager("suggest", ["always"]);
    expect((await pm.check(editCall)).behavior).toBe("allow");
    expect((await pm.check(editCall)).behavior).toBe("allow"); // no second ask
    expect(asked).toHaveLength(1);
  });

  it("denies mutating calls when no approver is attached", async () => {
    const pm = new PermissionManager({ mode: "suggest" });
    pm.registerMutatingTools(["run-command"]);
    const d = await pm.check(shellCall);
    expect(d.behavior).toBe("deny");
    expect((d as any).reason).toMatch(/approval/);
  });

  it("integrates with the agent through asHooks", async () => {
    const pm = new PermissionManager({ mode: "suggest", ask: async () => "deny" });
    pm.registerMutatingTools(["danger"]);
    let ran = false;
    const tool: ToolDefinition = { name: "danger", description: "d", parameters: {}, mutates: true, handler: async () => { ran = true; return "boom"; } };
    const agent = agentWith(scripted([calls([{ id: "1", name: "danger" }]), final()]), [tool], { hooks: pm.asHooks() });
    await agent.run("q");
    expect(ran).toBe(false);
    expect(agent.getMessages().find(m => m.role === "tool")?.content).toMatch(/declined/);
  });

  it("describeToolCall renders a diff preview for edits and the command for shell", () => {
    const edit = describeToolCall(editCall as any);
    expect(edit.title).toBe("edit a.ts");
    expect(edit.preview).toContain("-x");
    expect(edit.preview).toContain("+y");
    const shell = describeToolCall(shellCall as any);
    expect(shell.preview).toContain("$ rm -rf /tmp/x");
  });
});

describe("delegateTool", () => {
  it("runs the child and returns its final answer", async () => {
    const child = { run: async (task: string) => `report about: ${task}` };
    const tool = delegateTool({ makeAgent: () => child });
    expect(await tool.handler({ task: "map auth" })).toBe("report about: map auth");
  });

  it("truncates oversized child answers and survives child crashes", async () => {
    const big = delegateTool({ makeAgent: () => ({ run: async () => "x".repeat(10_000) }), maxResultChars: 100 });
    expect((await big.handler({ task: "t" })).length).toBeLessThan(200);
    const boom = delegateTool({ makeAgent: () => ({ run: async () => { throw new Error("child died"); } }) });
    expect(await boom.handler({ task: "t" })).toContain("child died");
  });

  it("is available to the model end-to-end via defaultAgentTools wiring", async () => {
    const childAnswer = "the auth flow starts in src/auth.ts";
    const tool = delegateTool({ makeAgent: () => ({ run: async () => childAnswer }) });
    const agent = agentWith(scripted([calls([{ id: "1", name: "delegate", arguments: { task: "map the auth flow" } }]), final("summary")]), [tool]);
    await agent.run("how does auth work?");
    expect(agent.getMessages().find(m => m.role === "tool")?.content).toBe(childAnswer);
  });
});

describe("environment context", () => {
  it("collects platform + git facts and renders a block", () => {
    const info = collectEnvironment(process.cwd(), { chunks: 42, searchMode: "hybrid" });
    expect(info.platform).toContain(process.platform);
    expect(info.nodeVersion).toBe(process.version);
    const block = renderEnvironment(info);
    expect(block).toContain("## Environment");
    expect(block).toContain("42 chunks");
  });

  it("reaches the system prompt via environmentProvider", async () => {
    const systems: string[] = [];
    const caller = scripted([final()], (_m, system) => systems.push(system));
    const agent = agentWith(caller, [], { environmentProvider: () => "## Environment\n- Planet: earth" });
    await agent.run("q");
    expect(systems[0]).toContain("Planet: earth");
  });
});

describe("SessionStore", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-sess-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("saves, lists (newest first), loads, and resumes into an agent", async () => {
    const store = new SessionStore(dir);
    const agent = agentWith(scripted([{ ...final("hello"), usage: { inputTokens: 3, outputTokens: 5 } }]), []);
    await agent.run("hi there");
    const id = store.newId();
    store.save(id, "hi there", agent.exportSession(), 1);
    await new Promise(r => setTimeout(r, 10)); // distinct updatedAt for ordering
    store.save(store.newId(), "second", agentWith(scripted([final()]), []).exportSession(), 0);

    const metas = store.list();
    expect(metas).toHaveLength(2);
    expect(metas[0].title).toBe("second"); // newest first

    const loaded = store.load(id)!;
    const resumed = agentWith(scripted([final("again")]), []);
    resumed.importSession(loaded.session);
    expect(resumed.getMessages().map(m => m.role)).toEqual(["user", "assistant"]);
    expect(resumed.getTotalUsage()).toEqual({ inputTokens: 3, outputTokens: 5 });
  });

  it("latest() returns the most recent, remove() deletes", () => {
    const store = new SessionStore(dir);
    const a = store.newId();
    store.save(a, "a", JSON.stringify({ version: 1, messages: [] }), 0);
    expect(store.latest()?.id).toBe(a);
    expect(store.remove(a)).toBe(true);
    expect(store.latest()).toBeNull();
  });
});

describe("summarizing compaction", () => {
  function longHistory(turns: number): AgentMessage[] {
    const msgs: AgentMessage[] = [{ role: "user", content: "original task: refactor the retriever" }];
    for (let i = 0; i < turns; i++) {
      msgs.push({ role: "assistant", content: `working on part ${i} ` + "detail ".repeat(200) });
      msgs.push({ role: "user", content: `feedback ${i} ` + "notes ".repeat(200) });
    }
    return msgs;
  }

  it("splitForCompaction keeps the first user message and a bounded tail", () => {
    const msgs = longHistory(10);
    const { firstUser, middle, tail } = splitForCompaction(msgs, 500);
    expect(firstUser?.content).toContain("original task");
    expect(middle.length).toBeGreaterThan(0);
    expect(tail.length).toBeGreaterThan(0);
    expect(middle.length + tail.length).toBe(msgs.length - 1);
  });

  it("renderTranscript clips tool dumps", () => {
    const t = renderTranscript([
      { role: "tool", content: "y".repeat(5000), toolName: "read-file", toolCallId: "1" },
    ], 100);
    expect(t.length).toBeLessThan(300);
    expect(t).toContain("…");
  });

  it("charges the summary and stops before the next model call on a metering failure", async () => {
    let calls = 0;
    const caller = scripted([final("summary"),final("unused")], () => calls++);
    const agent = agentWith(caller, [], { historyTokenBudget: 800, compaction: "summarize" });
    agent.loadMessages(longHistory(8));
    await expect(agent.run("continue", {onModelResponse: (_, __, role) => {
      if (role === "summary") throw Error("threshold reached");
    }})).rejects.toThrow("threshold reached");
    expect(calls).toBe(1);
  });

  it("compacts over-budget history into a context note via the model", async () => {
    // Caller 1st response = the summary; 2nd = the actual answer.
    const systems: string[] = [];
    const caller = scripted([
      final("SUMMARY-NOTE: refactor decisions so far"),
      final("real answer"),
    ], (_m, system) => systems.push(system));
    const agent = agentWith(caller, [], { historyTokenBudget: 800, compaction: "summarize" });
    agent.loadMessages(longHistory(8));

    const events: StreamEvent[] = [];
    const answer = await agent.run("continue", { onStream: e => events.push(e) });
    expect(answer).toBe("real answer");

    const compacted = events.find(e => e.type === "history_compacted");
    expect(compacted?.summarized).toBe(true);
    expect(compacted?.droppedMessages).toBeGreaterThan(0);
    const note = agent.getMessages().find(m => m.content.includes("[Context note"));
    expect(note?.content).toContain("SUMMARY-NOTE");
    // The summarizer was steered by the compression system prompt.
    expect(systems[0]).toContain("compress conversation history");
  });

  it("falls back to drop-oldest when the summarizer fails", async () => {
    let callNum = 0;
    const caller: LLMCaller = {
      call: async () => {
        callNum++;
        if (callNum === 1) throw new Error("summarizer down");
        return final("answer");
      },
    };
    const agent = agentWith(caller, [], { historyTokenBudget: 800, compaction: "summarize", maxRetries: 0 });
    agent.loadMessages(longHistory(8));
    const events: StreamEvent[] = [];
    const answer = await agent.run("continue", { onStream: e => events.push(e) });
    expect(answer).toBe("answer");
    const compacted = events.find(e => e.type === "history_compacted");
    expect(compacted?.summarized).toBe(false);
  });

  it("compaction: 'drop' preserves the legacy behavior (no extra LLM call)", async () => {
    let llmCalls = 0;
    const caller: LLMCaller = { call: async () => { llmCalls++; return final("ok"); } };
    const agent = agentWith(caller, [], { historyTokenBudget: 800, compaction: "drop" });
    agent.loadMessages(longHistory(8));
    await agent.run("continue");
    expect(llmCalls).toBe(1);
  });

  it("manual compact() summarizes on demand", async () => {
    const caller = scripted([final("condensed note")]);
    const agent = agentWith(caller, [], { compaction: "summarize" });
    agent.loadMessages(longHistory(6));
    const result = await agent.compact();
    expect(result.summarized).toBe(true);
    expect(agent.getMessages().some(m => m.content.includes("condensed note"))).toBe(true);
  });
});

describe("workspace implementation turns", () => {
  const read = {name:"read-file", inspection:true, description:"read", parameters:{}, handler:async()=>"Error: source text"};
  const edit = {name:"str-replace",mutates:true,description:"edit",parameters:{},handler:async()=>"Error: no match",failed:(value:string)=>value.startsWith("Error:")};
  it("preserves guidelines, current environment and the caller's tool set in the short task prompt",async()=>{
    const seen:string[]=[];
    const extra = {...edit,name:"create-file"};
    const agent=agentWith(scripted([]),[read,edit,extra],{
      guidelinesProvider:()=>"repository instructions",environmentProvider:()=>"pinned lines",
    });
    const caller:LLMCaller={call:async(_messages,tools,system)=>{
      seen.push(system);
      expect(tools.map(t=>t.name)).toEqual(["read-file","str-replace","create-file"]);
      return final();
    }};
    await agent.run("work",{caller,implementation:true});
    await agent.run("question",{caller});
    expect(seen[0]).toContain("working checkout");
    expect(seen[0]).toContain("repository instructions");
    expect(seen[0]).toContain("pinned lines");
    expect(seen[0].length).toBeLessThan(seen[1].length/2);
    expect(seen[1]).not.toContain("working checkout");
    const custom=agentWith(scripted([]),[read,edit,extra],{systemPrompt:"specialist"});
    await custom.run("work",{caller,implementation:true});
    expect(seen[2]).toBe("specialist");
  });
  it("keeps module guidance local to an unambiguous implementation request",async()=>{
    const seen:string[]=[];
    const caller:LLMCaller={call:async(_messages,_tools,system)=>{ seen.push(system); return final(); }};
    const tools=[read,edit,{...edit,name:"create-file"}];
    const agent=agentWith(scripted([]),tools);
    for (const query of ["Create lib.js", "Use CommonJS for privateThing", "Update a.cjs", "Provide an ES module", "Convert CJS to ESM", "Edit lib.js"])
      await agent.run(query,{caller,implementation:true});
    expect(seen[1]).toContain("module.exports");
    expect(seen[1]).not.toContain("privateThing");
    expect(seen[2]).toBe(seen[1]);
    expect(seen[3]).toContain("export default");
    expect(seen[4]).toBe(seen[0]);
    expect(seen[5]).toBe(seen[0]);
    await agent.run("Explain CommonJS",{caller});
    expect(seen[6]).not.toContain("module.exports");
    const custom=agentWith(scripted([]),tools,{systemPrompt:"specialist"});
    await custom.run("Use CommonJS",{caller,implementation:true});
    expect(seen[7]).toBe("specialist");
  });
  it("distinguishes missing files from source code beginning with an error message",async()=>{
    for(const value of [null,"Not found: demo.ts","Error: compiler output"]){
      const tools=defaultCodebaseTools({readFile:async()=>value} as any);
      const agent=agentWith(scripted([calls([{id:"a",name:"read-file",arguments:{path:"demo.ts"}}]),final()]),tools);
      await agent.run("work");
      expect(!!agent.getLastRunStats()?.inspectionOnly).toBe(value!==null);
    }
  });
  it("classifies only successful workspace inspection across the complete turn",async()=>{
    const cases=[["read-file"],["read-file","str-replace"],["str-replace","read-file"],["other"],["missing"]];
    for(const names of cases){
      const agent=agentWith(scripted([...names.map((name,i)=>calls([{id:String(i),name}])),final()]),[read,edit,{...read,name:"other",inspection:undefined}]);
      await agent.run("work");
      const stats=agent.getLastRunStats()!;
      expect(!!stats.inspectionOnly).toBe(names.length===1 && names[0]==="read-file");
      expect(stats.toolErrors).toBe(names.includes("str-replace")||names.includes("missing")?1:0);
    }
  });
  it("does not request approval or count a malformed mutation as inspection", async()=>{
    let asked=false;
    const agent=agentWith(scripted([calls([{id:"bad", name:edit.name}]),final()]),[{...edit,validate:()=>"missing argument"}],{
      hooks:{preToolCall:()=>{asked=true;return {behavior:"allow"}}}
    });
    const events:StreamEvent[]=[];
    await agent.run("work",{onStream:e=>events.push(e)});
    expect(asked).toBe(false);
    expect(agent.getLastRunStats()?.toolErrors).toBe(1);
    expect(events.find(e=>e.type==="tool_result")?.toolResult?.error).toBe(true);
  });
});
