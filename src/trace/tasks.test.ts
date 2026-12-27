import { describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { TaskQueue, type TaskHost } from "./tasks";
import { impactOf, WorkspaceTools } from "./intelligence";

const spec = { title: "Example", session: "t1", branch: "trace/fix", workspace: "/tmp/work", goal: "Fix parser", budget: 3000, limit: 2 };
function fixture() {
  const prompt = vi.fn(async (_q: string, options: any) => { options.onUsage(200); });
  const session = { prompt, files: () => [], isRunning: () => false, interrupt: vi.fn() };
  const verify = vi.fn(async () => ({ revision: "rev", stale: false, passed: false, checks: [
    { passed: false, name: "test", output: "bad export", duration: 1 },
  ] }));
  const host: TaskHost = { session: session as any, verify, review: async () => ({ revision: "rev", files: ["parser.ts"] }) };
  return { host, verify, prompt, session };
}
describe("scheduled work", () => {
  it("uses no worker until due, then verifies exactly once even after a long delay", async () => {
    vi.useFakeTimers();
    try {
      const q = new TaskQueue();
      const {host, prompt, verify} = fixture();
      verify.mockResolvedValue({revision:"rev",passed:true,stale:false,checks:[]});
      const delay=31*86400_000;
      const t=q.enqueue(host,{...spec,scheduledAt:Date.now()+delay,scheduledRevision:"rev"});
      await q.settle();
      expect(q.executing).toBe(false);
      expect(q.list()[0].waiting).toMatch(/Scheduled/);
      vi.setSystemTime(Date.now()+delay-60000);
      await vi.advanceTimersByTimeAsync(59999);
      expect(prompt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await q.settle();
      expect(t.stage).toBe("ready");
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {vi.useRealTimers();}
  });
  it("does not run preparation or model calls on a changed revision",async()=>{
    vi.useFakeTimers();
    try {
      const q = new TaskQueue();
      const {host, prompt}=fixture();
      host.prepare=vi.fn(async()=>{});
      const t=q.enqueue(host,{...spec,scheduledAt:Date.now()+5000,scheduledRevision:"old"});
      await vi.advanceTimersByTimeAsync(5000);
      expect(t.stage).toBe("blocked");
      expect(t.detail).toMatch(/changed since scheduling/);
      expect(host.prepare).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
    } finally {vi.useRealTimers();}
  });
  it("retains a future start when paused and disarms on cancellation or shutdown",async()=>{
    vi.useFakeTimers();
    try {
      const q = new TaskQueue();
      const {host,prompt}=fixture();
      const t=q.enqueue(host,{...spec,scheduledAt:Date.now()+5000,scheduledRevision:"rev"});
      q.control(t.id,"pause");
      await q.settle();
      expect(vi.getTimerCount()).toBe(0);
      q.control(t.id,"resume");
      expect(vi.getTimerCount()).toBe(1);
      q.control(t.id,"cancel");
      expect(vi.getTimerCount()).toBe(0);
      await q.shutdown();
      await vi.advanceTimersByTimeAsync(10000);
      expect(prompt).not.toHaveBeenCalled();
    } finally {vi.useRealTimers();}
  });
  it("rejects invalid times and missing checkout identities",()=>{
    const q=new TaskQueue();
    for (const scheduledAt of [Date.now()-1, Infinity, NaN, 9e15])
      expect(()=>q.enqueue(fixture().host,{...spec,scheduledAt,scheduledRevision:"rev"})).toThrow(/future/);
    expect(()=>q.enqueue(fixture().host,{...spec,scheduledAt:Date.now()+10000})).toThrow(/future/);
  });
});

describe("task worker", () => {
  it("feeds failure evidence back once, then stops for human review", async () => {
    const { host, verify, prompt } = fixture();
    verify.mockResolvedValueOnce(await verify()).mockResolvedValue({ revision: "rev", stale: false, passed: true, checks: [] });
    const queue = new TaskQueue();
    const task = queue.enqueue(host, spec);
    expect(queue.busy(spec.session)).toBe(true);
    expect(() => queue.enqueue(host, spec)).toThrow();
    await queue.settle();
    expect(prompt.mock.calls[1][0]).toContain("bad export");
    expect(task).toMatchObject({ stage: "ready", retries: 1, tokens: 400 });
    expect(queue.busy(spec.session)).toBe(false);
  });
  it("stops repeated failures and enforces limits", async () => {
    for (const limit of [0, 5]) {
      const queue = new TaskQueue();
      const { host, prompt } = fixture();
      const row = queue.enqueue(host, { ...spec, limit });
      await queue.settle();
      expect(row.stage).toBe("blocked");
      expect(prompt).toHaveBeenCalledTimes(limit ? 2 : 1);
    }
  });
  it("does not retry a stale result or a token overrun", async () => {
    const { host, verify, session, prompt } = fixture();
    verify.mockResolvedValue({ revision: "rev", stale: true, passed: false, checks: [] });
    const queue = new TaskQueue();
    const stale = queue.enqueue(host, spec);
    await queue.settle();
    expect(stale.stage).toBe("blocked");
    prompt.mockImplementationOnce(async (_, opts) => opts.onUsage(4000));
    const over = queue.enqueue(host, { ...spec, session: "t2" });
    await queue.settle();
    expect(session.interrupt).toHaveBeenCalled();
    expect(verify).toHaveBeenCalledTimes(1);
    expect(() => queue.control(over.id, "resume")).toThrow(/limit/);
  });
  it("holds dependents, supports redirection and cancellation, and never restarts work on load", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-jobs-"));
    try {
      const q = new TaskQueue(dir);
      const { host, prompt, verify } = fixture();
      verify.mockResolvedValue({ revision: "rev", stale: false, passed: true, checks: [] });
      const a = q.enqueue(host, spec);
      q.control(a.id, "pause");
      const b = q.enqueue(host, { ...spec, session: "b", after: a.id });
      await q.settle();
      expect(prompt).not.toHaveBeenCalled();
      const restart = new TaskQueue(dir);
      expect(restart.list().every(t => !t.attached && t.stage === "paused")).toBe(true);
      q.control(a.id, "resume", "New goal");
      await q.settle();
      expect(prompt.mock.calls[0][0]).toContain("New goal");
      expect(b.stage).toBe("ready");
      const c = q.enqueue(host, { ...spec, session: "c" });
      q.control(c.id, "cancel");
      await q.settle();
      expect(c.stage).toBe("cancelled");
      expect(prompt).toHaveBeenCalledTimes(2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it("interrupts a running turn without running verification", async () => {
    const q = new TaskQueue();
    const { host, prompt, verify } = fixture();
    const a = q.enqueue(host, spec);
    prompt.mockImplementationOnce(async () => { q.control(a.id, "pause"); });
    await q.settle();
    expect(a.stage).toBe("paused");
    expect(verify).not.toHaveBeenCalled();
  });
});

it("separates file dependencies, users, linked tests and naming heuristics", () => {
  const edge = { sourcePath: "use.ts", targetPath: "a.ts", confidence: 1, kind: "imports" as const };
  const map = impactOf("a.ts", ["a.ts", "b.ts", "use.ts", "a.spec.ts", "tests/foo.ts"],
    [edge, edge, { ...edge, sourcePath: "tests/foo.ts" }, { ...edge, sourcePath: "missing.ts" }],
    [{ ...edge, sourcePath: "a.ts", targetPath: "b.ts" }]);
  expect(map.incoming.map(e => e.path)).toEqual(["use.ts"]);
  expect(map.tests.map(e => e.via)).toEqual(["imports", "name match"]);
  expect(map.outgoing[0].path).toBe("b.ts");
});
it("rejects unindexed, secret, binary, stale and policy-blocked saves and invalidates stale notes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-work-"));
  const file = path.join(root, "a.ts");
  const ctx = { getWorkspaceRoot: () => root, getPolicy: vi.fn(), getIndexedPaths: () => ["a.ts", ".env", "binary"],
    addFiles: vi.fn(), getStore: () => ({ resolveGraphTargets() {}, getGraphEdgesTo: () => [], getGraphEdgesFrom: () => [], getChunksByPath: () => [] }) };
  try {
    const tools = new WorkspaceTools(ctx as any, {} as any, root);
    fs.writeFileSync(file, "before");
    fs.writeFileSync(path.join(root, "binary"), Buffer.from([0,0]));
    for (const name of ["../a.ts", ".env", "unindexed", "binary"]) expect(() => tools.document(name)).toThrow();
    const { revision } = tools.document("a.ts");
    tools.changeNote("a.ts", "verified design");
    expect(tools.brief(["a.ts"])).toContain("verified design");
    const initial = tools.decisions("a.ts");
    const id = initial.notes[0].id;
    tools.changeNote("a.ts","revised design",undefined,id,initial.version);
    expect(tools.notes()).toHaveLength(1);
    expect(tools.notes()[0].id).toBe(id);
    expect(tools.brief(["a.ts"])).toContain("revised design");
    expect(()=>tools.changeNote("a.ts",undefined,id,undefined,initial.version)).toThrow(/changed/);
    expect(()=>tools.changeNote("a.ts","overwrite",undefined,id)).toThrow(/Refresh/);
    const fresh = tools.decisions("a.ts");
    await tools.save("a.ts", revision, "after");
    expect(ctx.addFiles).toHaveBeenCalled();
    expect(tools.brief(["a.ts"])).not.toContain("revised design");
    expect(()=>tools.changeNote("a.ts","overwrite",undefined,id,fresh.version)).toThrow(/changed/);
    const changed = tools.decisions("a.ts");
    tools.changeNote("a.ts","reconfirmed",undefined,id,changed.version);
    expect(tools.brief(["a.ts"])).toContain("reconfirmed");
    tools.changeNote("a.ts",undefined,id,undefined,tools.decisions("a.ts").version);
    expect(tools.notes()).toEqual([]);
    await expect(tools.save("a.ts", revision, "bad")).rejects.toThrow(/changed/);
    ctx.getPolicy.mockReturnValue({ agent: { edits: { enabled: false } } });
    await expect(tools.save("a.ts", tools.document("a.ts").revision, "bad")).rejects.toThrow(/disabled/);
    expect(fs.readFileSync(file,"utf8")).toBe("after");
  } finally { fs.rmSync(root, { force: true, recursive: true }); }
});

it("blocks dependents instead of orphaning them when a prerequisite disappears", async () => {
  for (const action of ["dismiss", "cancel"]) {
    const { host, prompt } = fixture();
    const queue = new TaskQueue();
    const a = queue.enqueue(host, spec);
    queue.control(a.id, "pause");
    const b = queue.enqueue(host, { ...spec, after: a.id, session: "next" });
    queue.control(a.id, action);
    await queue.settle();
    expect(b.stage).toBe("blocked");
    expect(b.after).toBeUndefined();
    expect(prompt).not.toHaveBeenCalled();
  }
});

it("checks budgets and goals before starting any work", () => {
  const queue = new TaskQueue();
  const { host } = fixture();
  for (const bad of [{ goal: " " }, { limit: 6 }, { limit: -1 }, { budget: NaN }, { budget: 999 }, { after: "missing" }]) {
    expect(() => queue.enqueue(host, { ...spec, ...bad })).toThrow();
  }
  expect(queue.list()).toEqual([]);
});

it("prioritizes explicit files over keyword matches, limits impact to indexed paths and ranks real test links", () => {
  const db = {
    bm25Search: () => ["b.ts",".env","b.ts","a.ts"].map(path => ({ chunk: { path } })),
    getGraphEdgesTo: () => ["a.test.ts", "caller.ts"].map(sourcePath => ({ sourcePath, kind: "imports" })),
    getGraphEdgesFrom: () => [{ targetPath: "b.ts", kind: "imports" }],
    getChunksByPath: () => [],
  };
  const tools = new WorkspaceTools({ getStore: () => db,
    getIndexedPaths: () => ["a.ts", "b.ts", ".env", "a.test.ts", "caller.ts"] } as any, {} as any, "");
  expect(tools.related("Fix @a.ts")).toEqual(["a.ts", "b.ts"]);
  expect(tools.changes(["a.ts","b.ts","unknown.ts"])).toMatchObject({
    analyzed: 2, callers: ["caller.ts"], dependencies: [], tests: [{ path: "a.test.ts", via: "imports" }],
  });
});
