import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { AgentTask, EvalAgent, parseAgentTasks, runAgentTasks, suiteDigest } from "./agent-runner";

/** A scripted agent that applies a fixed patch — the LLM stands in for fs. */
function patchAgent(patch: Record<string, string> = {}, opts: { failWith?: Error } = {}): (ws: string) => EvalAgent {
  return (ws) => ({
    run: async () => {
      if (opts.failWith) throw opts.failWith;
      for (const [rel, contents] of Object.entries(patch)) {
        fs.writeFileSync(path.join(ws, rel), contents);
      }
      return "done";
    },
    getLastRunStats: () => ({ steps: 3, toolCalls: 2 }),
    close: () => {},
  });
}

const kept: string[] = [];
afterEach(() => {
  for (const d of kept.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

const task = (over: Partial<AgentTask> = {}): AgentTask => ({
  id: "t",
  instruction: "do the thing",
  files: { "a.js": "module.exports = 1;\n", "_verify.js": "const a = require('./a.js');\nif (a !== 2) { console.error('a is ' + a); process.exit(1); }\n" },
  verify: { command: "node _verify.js" },
  ...over,
});

describe("parseAgentTasks", () => {
  it("accepts an array or { tasks } and validates shape", () => {
    const tasks = parseAgentTasks([task({ id: "one" }), { tasks: [task({ id: "two" })] } as never][1]);
    expect(tasks.map(t => t.id)).toEqual(["two"]);
    expect(() => parseAgentTasks([])).toThrow(/array of tasks/);
    expect(() => parseAgentTasks([task({ instruction: "" })])).toThrow(/instruction/);
    expect(() => parseAgentTasks([task({ files: {} })])).toThrow(/files/);
    expect(() => parseAgentTasks([task({ verify: { command: "" } })])).toThrow(/verify/);
  });

  it("refuses paths that escape the workspace", () => {
    expect(() => parseAgentTasks([task({ files: { "../out.js": "x" } })])).toThrow(/relative path inside the workspace/);
    expect(() => parseAgentTasks([task({ files: { "C:\\abs.js": "x" } })])).toThrow(/relative path inside the workspace/);
  });
});

describe("runAgentTasks", () => {
  it("passes when the agent's edit satisfies the grader", async () => {
    const report = await runAgentTasks([task({ id: "good" })], {
      createAgent: async (ws) => patchAgent({ "a.js": "module.exports = 2;\n" })(ws),
    });
    expect(report.passRate).toBe(1);
    expect(report.results[0].ok).toBe(true);
    expect(report.results[0].steps).toBe(3);
  });

  it("fingerprints grading, instructions and permissions and rejects duplicate task ids",()=>{
    const a=task();
    const signature=suiteDigest([a]);
    expect(suiteDigest([task({files:Object.fromEntries(Object.entries(a.files).reverse())})])).toBe(signature);
    for(const b of [task({allowShell:true}),task({instruction:"other"}),task({verify:{command:"exit 0"}}),task({files:{"a.js":"2"}})])
      expect(suiteDigest([b])).not.toBe(signature);
    expect(()=>parseAgentTasks([a,a])).toThrow(/Duplicate/);
    expect(()=>parseAgentTasks([{...a,allowShell:"false"}])).toThrow(/boolean/);
  });
  it("rejects a modified grader before executing it",async()=>{
    const report=await runAgentTasks([task()],{createAgent:async ws=>patchAgent({"_verify.js":"process.exit(0)"})(ws)});
    expect(report.results[0]).toMatchObject({ok:false,error:expect.stringMatching(/_verify.js changed/)});
  });
  it("signals cancellation on timeout",async()=>{
    let stopped=false;
    const report=await runAgentTasks([task({timeoutMs:10})],{createAgent:async()=>({
      run:async (_,options)=>new Promise<string>(resolve=>options?.signal?.addEventListener("abort",()=>{stopped=true;resolve("stopped");})),
      getLastRunStats:()=>undefined
    })});
    expect(stopped).toBe(true);
    expect(report.results[0].error).toMatch(/timed out/);
    expect(report.results[0].failure).toBe("timeout");
  });
  it("fails with the grader output when the agent does nothing", async () => {
    const report = await runAgentTasks([task({ id: "noop" })], { createAgent: async (ws) => patchAgent()(ws) });
    expect(report.passRate).toBe(0);
    expect(report.results[0].ok).toBe(false);
    expect(report.results[0].verifyOutput).toContain("a is 1");
  });

  it("fails the task, not the run, when the agent throws", async () => {
    const report = await runAgentTasks([task({ id: "boom" }), task({ id: "fine" })], {
      createAgent: async (ws, t) => (t.id === "boom"
        ? patchAgent({}, { failWith: new Error("provider exploded") })(ws)
        : patchAgent({ "a.js": "module.exports = 2;\n" })(ws)),
    });
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.results[0].error).toContain("provider exploded");
  });

  it("seeds nested directories and cleans workspaces up", async () => {
    let seen: string | null = null;
    const report = await runAgentTasks([task({ id: "nested", files: { "src/deep/mod.js": "module.exports = 1;\n", "_verify.js": "require('./src/deep/mod.js');\n" }, verify: { command: "node _verify.js" } })], {
      createAgent: async (ws) => { seen = ws; return patchAgent()(ws); },
    });
    expect(report.passRate).toBe(1);
    expect(seen).toBeTruthy();
    expect(fs.existsSync(seen!)).toBe(false); // cleaned
  });
});

it("uses the original checkout for a bounded repair, then runs the actual grader",async()=>{
  const prompts:string[]=[];
  const report=await runAgentTasks([task()],{repairs:1, createAgent:async ws=>({
    run:async prompt=>{
      prompts.push(prompt);
      if(prompts.length>1) fs.writeFileSync(path.join(ws,"a.js"),"module.exports=2;");
      return "done";
    },
    getLastRunStats:()=>({steps:1,toolCalls:1})
  })});
  expect(prompts[1]).toContain("a is 1");
  expect(report.results[0]).toMatchObject({ok:true,repairs:1,steps:2,toolCalls:2});
  expect(report.suite).toBe(suiteDigest([task()],1));
  expect(report.suite).not.toBe(suiteDigest([task()]));
});
it("retains the assertion and local frame in bounded repair feedback",async()=>{
  const prompts:string[]=[];
  const fixture=task({ files:{ "_verify.js":
    'console.error("AssertionError: invalid count\\n4 !== 2\\n    at run (_verify.js:5:8)\\n"+"    at mock (node:internal/modules/cjs/loader:10:1)\\n".repeat(40));process.exit(1)' } });
  const report=await runAgentTasks([fixture],{repairs:2,createAgent:async()=>({
    run:async query=>{prompts.push(query);return "done";}
  })});
  expect(report.results[0]).toMatchObject({ok:false,repairs:1});
  expect(prompts[1]).toContain("AssertionError: invalid count");
  expect(prompts[1]).toContain("_verify.js:5:8");
  expect(prompts[1]).not.toContain("node:internal/");
  expect(report.results[0].verifyOutput!.length).toBeLessThanOrEqual(800);
});

it("uses the first failed verification to distinguish a reply without tools", async () => {
  const prompts: string[] = [];
  const report = await runAgentTasks([task()], { repairs: 1, createAgent: async (ws) => ({
    run: async (prompt) => {
      prompts.push(prompt);
      if (prompt.includes("last response called no tools")) fs.writeFileSync(path.join(ws,"a.js"),"module.exports=2;");
      return "done";
    },
    getLastRunStats: () => ({ steps:1, toolCalls:prompts.length - 1 })
  }) });
  expect(prompts[1]).toContain("a is 1");
  expect(report.results[0]).toMatchObject({ ok:true, repairs:1, steps:2, toolCalls:1 });
});

it("stops on the same grader failure twice and never retries a modified grader",async()=>{
  const report=await runAgentTasks([task(),task({id:"tamper"})],{repairs:3,createAgent:async(ws,t)=>
    patchAgent(t.id==="tamper"?{"_verify.js":"process.exit(0)"}:{})(ws)});
  expect(report.results.map(r=>r.repairs)).toEqual([1,0]);
  expect(report.failed).toBe(2);
  await expect(runAgentTasks([],{repairs:4,createAgent:async ws=>patchAgent()(ws)})).rejects.toThrow(/repairs/);
});
