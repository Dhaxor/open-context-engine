import { describe, expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TaskQueue, type TaskHost } from "./tasks";
import { TaskWriter } from "./scheduler";
import { parseProfile, bindProfile } from "./profile";
import { parseTaskPlan } from "./task-plan";
import type { TraceSession } from "./session";
import type { ReviewMeter } from "./hub";

const first = {
  id: "code",
  title: "Implement parser",
  role: "implementation",
  instruction: "Handle trailing spaces.",
  needs: [],
};
const testing = {
  id: "check",
  title: "Add tests",
  role: "tests",
  instruction: "Exercise trailing spaces.",
  needs: ["code"],
};
const docs = {
  id: "docs",
  title: "Document behavior",
  role: "docs",
  instruction: "Include an example.",
  needs: ["check", "code"],
};
const raw = JSON.stringify({ steps: [docs, testing, first] });
describe("dependency graph", () => {
  test("sorts a diamond stably and accepts fenced JSON", () => {
    const independent = { ...first, id: "other" };
    const result = parseTaskPlan(
      "```json\n" + JSON.stringify({ steps: [docs, testing, independent, first] }) + "\n```",
    );
    expect(result.map((s) => s.id)).toEqual(["other", "code", "check", "docs"]);
  });
  test.each(
    [
      [first, first],
      [testing],
      [{ ...first, needs: ["check"] }, testing],
      [{ ...first, needs: ["code"] }],
      [first, { ...testing, needs: ["code", "code"] }],
      [{ ...first, agent: "external" }],
      [{ ...first, command: "run" }],
      [{ ...first, role: "root" }],
      [{ ...first, instruction: " " }],
      [{ ...first, id: "../x" }],
      [],
      Array.from({ length: 7 }, (_, i) => ({ ...first, id: "step" + i })),
    ].map((steps) => ({ steps })),
  )("rejects an unsafe graph %#", (spec) => {
    expect(() => parseTaskPlan(JSON.stringify(spec))).toThrow();
  });
});

const spec = {
  title: "Parser",
  session: "one",
  branch: "trace/parser",
  workspace: "/fixture",
  goal: "Fix parser",
  budget: 5000,
  limit: 1,
  agent: "trace",
  planning: { review: true, tests: "test-agent", docs: "writer" },
};
function fixture() {
  const engines = ["trace", "test-agent", "writer"].map((id) => ({
    id,
    enabled: true,
    available: true,
    protocol: "fixture",
    label: id,
  }));
  let revision = "start",
    transcript = "empty";
  const planTask = vi.fn(async (_prompt: string, _signal: AbortSignal, meter: ReviewMeter) => {
    meter.before();
    meter.record(120, false, 0.01);
    return raw;
  });
  const prompt = vi.fn(async (_text: string, opts: any) => {
    opts.beforeModelCall();
    opts.onUsage(30);
    opts.onPrice(0.02, "primary");
    revision += "x";
    transcript += "x";
  });
  const session = {
    prompt,
    planTask,
    isRunning: () => false,
    interrupt: vi.fn(),
    meta: () => ({ mode: "auto-edit" }),
    hub: { selected: "trace", current: engines[0], list: () => ({ engines }), priced: vi.fn(() => true) },
  };
  const verify = vi.fn(async (rev: string) => ({
    revision: rev,
    passed: true,
    stale: false,
    checks: [] as any[],
  }));
  const host: TaskHost = {
    session: session as unknown as TraceSession,
    prepare: vi.fn(async () => {}),
    recoveryContext: () => ({ mode: "auto-edit", settings: "local", transcript }),
    verify,
    review: async () => ({ revision, files: ["parser.ts"] }),
  };
  return {
    host,
    engines,
    planTask,
    prompt,
    session,
    verify,
    edit: () => {
      revision = "manual";
    },
    talk: () => {
      transcript = "chat";
    },
  };
}
test.each(["change-size","source-syntax"])("a failed %s plugin blocks Autopilot before a paid repair",async id=>{
  const f=fixture(), q=new TaskQueue();
  f.verify.mockImplementation(async revision=>({revision,stale:false,passed:false,checks:[
    {name:`plugin.${id}.v1`,plugin:"abc",passed:false,output:"Blocked",duration:1}
  ]}));
  const t=q.enqueue(f.host,{...spec,planning:undefined});
  await q.settle();
  expect(t.stage).toBe("blocked");
  expect(f.prompt).toHaveBeenCalledTimes(1);
  expect(t.log.at(-1)?.detail).toMatch(/Plugin check blocked/);
});

test.each(["direct","plan","replaced"] as const)("task profile · %s",async mode=>{
  const dir=mkdtempSync(join(tmpdir(),"profile-plan-"));
  const writer=new TaskWriter(dir);
  try{
   const f=fixture();
   const q=new TaskQueue(dir,2,undefined,writer);
   const planning=mode==="direct"?undefined:spec.planning;
   const body=parseProfile({name:"Proof",format:"trace.profile/1",budget:spec.budget,limit:spec.limit,agent:spec.agent,planning,skills:[{name:"Acceptance",text:"Check trailing tabs."}]});
   const engines=f.host.session.hub!.list().engines;
   const item=writer.profiles.save(body,bindProfile(body,engines,2),engines,2);
   const profile={id:item.id,version:item.version,name:body.name,skills:["Acceptance"]};
   expect(()=>q.enqueue(f.host,{...spec,planning,profile,limit:5})).toThrow(/settings/);
   const t=q.enqueue(f.host,{...spec,planning,profile});
   await q.settle();
   expect(JSON.stringify(q.list())).not.toContain("Check trailing tabs.");
   expect(readFileSync(join(dir,t.id+".json"),"utf8")).not.toContain("Check trailing tabs.");
   if(planning){
    expect(f.planTask.mock.calls[0][0]).toContain("Check trailing tabs.");
    if(mode==="replaced")writer.profiles.save({...body,skills:[]},item.bindings,engines,2,item);
    q.control(t.id,"approve-plan","",t.plan!.ticket);
    await q.settle();
   }
   if(mode==="replaced"){
     expect(f.prompt).not.toHaveBeenCalled();
     expect(t.stage).toBe("blocked");
   }else{
     expect(t.stage).toBe("ready");
     expect(f.prompt).toHaveBeenCalledTimes(planning?3:1);
     for(const [text] of f.prompt.mock.calls)expect(text).toContain("Check trailing tabs.");
   }
  }finally{writer.close();rmSync(dir,{recursive:true,force:true});}
});

test.each(["direct","specialists","fallback"])("routes skills and attached examples through steps and repairs (%s)",async mode=>{
  const planned=mode!=="direct";
  const dir=mkdtempSync(join(tmpdir(),"stage-plan-"));
  const writer=new TaskWriter(dir);
  try {
    const f=fixture(), q=new TaskQueue(dir,2,undefined,writer);
    const planning=mode==="fallback"?{review:true}:planned?spec.planning:undefined;
    const stages=planned?["plan","implementation","tests","docs","repair"]:["implementation","repair"];
    const body=parseProfile({format:"trace.profile/1",name:"Stages",agent:spec.agent,planning,
      budget:spec.budget,limit:spec.limit,skills:stages.map(s=>({
        name:s,stages:[s],text:"guide-"+s,references:[{name:"case.md",text:"example-"+s}]
      }))});
    const item=writer.profiles.save(body,bindProfile(body,f.host.session.hub!.list().engines,2),f.host.session.hub!.list().engines,2);
    f.verify.mockImplementationOnce(async revision=>({revision,passed:false,stale:false,
      checks:[{name:"test",duration:2,passed:false,output:"bad"}]}));
    const t=q.enqueue(f.host,{...spec,planning,profile:{id:item.id,version:item.version,name:body.name,skills:stages}});
    await q.settle();
    if(planned){
      expect(f.prompt).not.toHaveBeenCalled();
      q.control(t.id,"approve-plan","",t.plan!.ticket);
      await q.settle();
    }
    expect(t).toMatchObject({stage:"ready",retries:1});
    if(mode==="fallback")expect(f.prompt.mock.calls.slice(0,3).map(call=>call[1].taskAgent)).toEqual(["trace","trace","trace"]);
    const prompts=[...f.planTask.mock.calls,...f.prompt.mock.calls].map(call=>call[0]);
    expect(prompts).toHaveLength(stages.length);
    for(const [i,message] of prompts.entries()){
      for(const stage of stages){
        expect(message.includes("guide-"+stage)).toBe(stage===stages[i]);
        expect(message.includes("example-"+stage)).toBe(stage===stages[i]);
      }
    }
    expect(JSON.stringify(t)).not.toMatch(/guide-|example-|case\.md/);
  }finally{writer.close();rmSync(dir,{recursive:true,force:true});}
});

test("pausing a conflict releases slots and leaves no proposal in the journal",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"review-"));
  try {
    const f=fixture();
    const q=new TaskQueue(dir,2);
    f.planTask.mockResolvedValue(JSON.stringify({steps:[first,{...docs,needs:[]},testing]}));
    f.host.parallel=async batch=>batch.reviewConflict!({
      file:"private.ts", tree:"start", left:"a", right:"b", tail:"",
      hunks:[{before:"",current:"private text",base:"prior",incoming:"new"}]
    },new AbortController().signal);
    const t=q.enqueue(f.host,{...spec,planning:{...spec.planning,width:2}});
    await q.settle();
    q.control(t.id,"approve-plan","",t.plan!.ticket);
    await vi.waitFor(()=>expect(q.list()[0].conflict?.count).toBe(1));
    const {conflict,slots}=q.list()[0];
    expect(slots).toBe(2);
    expect(JSON.stringify(q.list())).not.toContain("private text");
    const journal=readFileSync(join(dir,t.id+".json"),"utf8");
    expect(journal).not.toContain(conflict!.ticket);
    expect(journal).not.toContain("private text");
    q.control(t.id,"pause");
    await q.settle();
    expect(q.list()[0].slots).toBe(0);
    expect(q.list()[0].conflict).toBeUndefined();
    expect(t.stage).toBe("paused");
    expect(()=>q.conflicts.resolve(t.id,conflict!.ticket,["base"])).toThrow();
    expect(f.verify).not.toHaveBeenCalled();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("reserves parallel capacity and charges out-of-order replies to their own steps", async () => {
  const f = fixture(),
    other = fixture();
  const q = new TaskQueue(undefined, 2);
  const planned = { ...spec, planning: { ...spec.planning, width: 2 } };
  const independent = { ...docs, needs: [] };
  f.planTask.mockImplementation(async (_prompt,_signal,meter)=>{
    meter.before();
    meter.record(120,false,0.01);
    return JSON.stringify({ steps: [first, independent, testing] });
  });
  expect(() => q.enqueue(f.host, planned)).toThrow(/worker/);
  let release!: () => void, started!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.host.parallel = async (batch) => {
    await batch.guard();
    expect(batch.steps.map((s) => s.agent)).toEqual(["trace", "writer"]);
    for (const s of batch.steps) s.meter.beforeModelCall!();
    started();
    await wait;
    for (const step of [...batch.steps].reverse()) {
      step.meter.onUsage!(50);
      step.meter.onPrice!(step.id === "docs" ? 0.04 : 0.03, "primary");
    }
    f.edit();
    return "manual";
  };
  expect(() => new TaskQueue().enqueue(f.host, planned)).toThrow(/worker/);
  const t = q.enqueue(f.host, planned);
  await q.settle();
  expect(t.plan?.batches).toEqual([2, 1]);
  q.control(t.id, "approve-plan", "", t.plan!.ticket);
  await ready;
  const second = q.enqueue(other.host, {
    ...spec,
    planning: undefined,
    branch: "trace/other",
    session: "second",
    workspace: "/other",
  });
  await new Promise((r) => setImmediate(r));
  expect(q.list()[0].slots).toBe(2);
  expect(second.stage).toBe("queued");
  expect(other.prompt).not.toHaveBeenCalled();
  release();
  await q.settle();
  expect(t.stage).toBe("ready");
  expect(second.stage).toBe("ready");
  expect(t.tokens).toBe(250);
  expect(t.charges).toMatchObject({ primary: { usd: 0.03 }, docs: { usd: 0.04 }, tests: { usd: 0.02 } });
  expect(f.prompt).toHaveBeenCalledTimes(1);
  expect(f.prompt.mock.calls[0][1].taskAgent).toBe("test-agent");
  expect(f.verify).toHaveBeenCalledTimes(1);
});
test("waits before preparation, runs ordered specialist turns then verifies the final checkout", async () => {
  const q = new TaskQueue(),
    f = fixture();
  const t = q.enqueue(f.host, spec);
  await q.settle();
  expect(t.stage).toBe("paused");
  expect(t.plan?.awaiting).toBe(true);
  expect(f.prompt).not.toHaveBeenCalled();
  expect(f.host.prepare).not.toHaveBeenCalled();
  expect(() => q.control(t.id, "resume")).toThrow(/Review/);
  expect(() => q.control(t.id, "approve-plan", "", "old")).toThrow(/changed/);
  q.control(t.id, "approve-plan", "", t.plan!.ticket);
  await q.settle();
  expect(t.stage).toBe("ready");
  expect(f.host.prepare).toHaveBeenCalledOnce();
  expect(f.planTask).toHaveBeenCalledOnce();
  expect(f.prompt.mock.calls.map(([, o]) => o.taskAgent)).toEqual(["trace", "test-agent", "writer"]);
  expect(f.prompt.mock.calls[2][0]).toContain("Previous steps");
  expect(f.session.hub.selected).toBe("trace");
  expect(t.plan?.completed).toBe(3);
  expect(t.tokens).toBe(210);
  expect(t.cost).toBeCloseTo(0.07);
  expect(t.charges).toMatchObject({
    planner: { calls: 1 },
    tests: { calls: 1 },
    docs: { calls: 1 },
    primary: { calls: 1 },
  });
  expect(f.verify).toHaveBeenCalledExactlyOnceWith("startxxx", expect.any(AbortSignal));
  expect(q.history.list().reports[0].charges).toEqual(t.charges);
  expect(q.history.list().reports[0].team).toEqual(["trace", "test-agent", "writer"]);
  expect(JSON.stringify(q.history.list())).not.toContain("Implement parser");
});
test.each(["files", "transcript", "agent", "branch"])("an approval cannot span changed %s", async (kind) => {
  const q = new TaskQueue(),
    f = fixture();
  const t = q.enqueue(f.host, spec);
  await q.settle();
  if (kind === "branch")
    f.host.checkBranch = async () => {
      throw Error("Task branch changed");
    };
  if (kind === "files") f.edit();
  if (kind === "transcript") f.talk();
  if (kind === "agent") f.engines[2].label = "other";
  q.control(t.id, "approve-plan", "", t.plan!.ticket);
  await q.settle();
  expect(t.stage).toBe("blocked");
  expect(f.host.prepare).not.toHaveBeenCalled();
  expect(f.prompt).not.toHaveBeenCalled();
});
test("a branch swap at the same commit stops a handoff before a specialist can run", async () => {
  const q = new TaskQueue(),
    f = fixture();
  f.host.checkBranch = async () => {
    if (f.prompt.mock.calls.length) throw Error("Task branch changed");
  };
  const t = q.enqueue(f.host, spec);
  await q.settle();
  q.control(t.id, "approve-plan", "", t.plan!.ticket);
  await q.settle();
  expect(t.stage).toBe("blocked");
  expect(f.prompt).toHaveBeenCalledOnce();
  expect(t.plan?.completed).toBe(0);
  expect(f.verify).not.toHaveBeenCalled();
});
test("regeneration invalidates prior approval and preserves budget use", async () => {
  const q = new TaskQueue(),
    f = fixture();
  const t = q.enqueue(f.host, spec);
  await q.settle();
  const ticket = t.plan!.ticket;
  q.control(t.id, "replan", "Refine the parser", ticket);
  await q.settle();
  expect(t.plan!.ticket).not.toBe(ticket);
  expect(t.goal).toBe("Refine the parser");
  expect(t.tokens).toBe(240);
  expect(() => q.control(t.id, "approve-plan", "", ticket)).toThrow();
  expect(f.prompt).not.toHaveBeenCalled();
});
test("checks and repairs the combined result through the primary agent", async () => {
  const q = new TaskQueue(),
    f = fixture();
  f.verify.mockImplementationOnce(async (revision) => ({
    revision,
    passed: false,
    stale: false,
    checks: [{ name: "test", duration: 2, passed: false, output: "bad" }],
  }));
  const t = q.enqueue(f.host, { ...spec, planning: { ...spec.planning, review: false } });
  await q.settle();
  expect(t).toMatchObject({ stage: "ready", retries: 1 });
  expect(f.prompt).toHaveBeenCalledTimes(4);
  expect(f.prompt.mock.calls[3][1].taskAgent).toBeUndefined();
  expect(f.prompt.mock.calls[3][0]).toContain("bad");
});
test("keeps the last diagnostic and first command within the repair budget",async()=>{
  const q=new TaskQueue(), f=fixture();
  f.verify.mockImplementationOnce(async revision=>({
    revision,passed:false,stale:false,checks:[
      {name:"test",duration:2,passed:false,output:"progress ".repeat(750)+"failed at parser.ts:51"}
    ]
  }));
  const t=q.enqueue(f.host,{...spec,planning:{...spec.planning,review:false}});
  await q.settle();
  expect(t).toMatchObject({stage:"ready",retries:1});
  const prompt=f.prompt.mock.calls[3][0];
  expect(prompt).toContain("test\nprogress");
  expect(prompt).toContain("[output omitted]");
  expect(prompt).toContain("failed at parser.ts:51");
});
test("rejects unknown specialists, reviewer conflicts, invalid settings and missing rates before planning", () => {
  const q = new TaskQueue(),
    f = fixture();
  for (const planning of [
    { review: true, tests: "unavailable" },
    { review: true, extra: 1 },
    { review: 0 },
    null,
  ])
    expect(() => q.enqueue(f.host, { ...spec, planning: planning as any })).toThrow();
  expect(() => q.enqueue(f.host, { ...spec, reviewer: "writer" })).toThrow();
  f.session.hub.priced.mockImplementation((id?: string) => id !== "test-agent");
  expect(() => q.enqueue(f.host, { ...spec, maxUSD: 1 })).toThrow(/rates/);
  expect(f.planTask).not.toHaveBeenCalled();
});
test("rejects malformed output without retaining raw responses or leaving an active worker", async () => {
  const q = new TaskQueue(),
    f = fixture();
  f.planTask.mockImplementationOnce(async (_text, _signal, meter) => {
    meter.record(45, false, 0.005);
    return "malformed private answer";
  });
  const t = q.enqueue(f.host, spec);
  await q.settle();
  expect(t).toMatchObject({ stage: "blocked", tokens: 45, cost: 0.005 });
  expect(JSON.stringify(q.list())).not.toContain("private answer");
  expect(q.executing).toBe(false);
  expect(f.host.prepare).not.toHaveBeenCalled();
});
test("planner cost counts even if a spend limit stops execution", async () => {
  const q = new TaskQueue(),
    f = fixture();
  const t = q.enqueue(f.host, { ...spec, maxUSD: 0.009 });
  await q.settle();
  expect(t).toMatchObject({ tokens: 120, stage: "blocked", cost: 0.01 });
  expect(f.prompt).not.toHaveBeenCalled();
});
test("cancelling a pending planner aborts its request before preparation", async () => {
  const q = new TaskQueue(),
    f = fixture();
  f.planTask.mockImplementationOnce(
    (_p, signal) =>
      new Promise<string>((resolve) => {
        signal.addEventListener("abort", () => resolve(raw), { once: true });
      }),
  );
  const t = q.enqueue(f.host, spec);
  await vi.waitFor(() => expect(f.planTask).toHaveBeenCalledOnce());
  q.control(t.id, "cancel");
  await q.settle();
  expect(t.stage).toBe("cancelled");
  expect(f.host.prepare).not.toHaveBeenCalled();
  expect(f.prompt).not.toHaveBeenCalled();
});
test("interrupted steps never silently replay completed work on restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trace-planning-"));
  try {
    const q = new TaskQueue(dir),
      f = fixture();
    const actual = f.prompt.getMockImplementation()!;
    f.prompt.mockImplementationOnce(actual).mockRejectedValueOnce(Error("offline"));
    const t = q.enqueue(f.host, { ...spec, planning: { ...spec.planning, review: false } });
    await q.settle();
    expect(t.stage).toBe("blocked");
    expect(t.plan?.completed).toBe(1);
    const again = new TaskQueue(dir);
    const saved = again.get(t.id)!;
    expect(saved.stage).toBe("paused");
    again.attach(saved, f.host);
    again.control(t.id, "resume");
    await again.settle();
    expect(saved.stage).toBe("ready");
    expect(f.prompt.mock.calls.map(([, o]) => o.taskAgent)).toEqual([
      "trace",
      "test-agent",
      "test-agent",
      "writer",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});
