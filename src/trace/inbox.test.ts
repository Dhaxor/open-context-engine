import { expect, describe, it } from "vitest";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";
import type { SessionSummary } from "./registry";
import { TaskQueue, type Task, type TaskHost } from "./tasks";
import { agentStats, inboxItems, orderInbox } from "./inbox";
import { ReportStore } from "./reports";
const session: SessionSummary = {
  id: "main",
  title: "Project",
  workspace: "/tmp/a",
  createdAt: "2026-08-01T12:00:00Z",
  changedFiles: 0,
  active: true,
  turn: 0,
  running: false,
  status: "ready",
};
const spec = {
  title: "Fix",
  workspace: "/tmp/a",
  branch: "trace/a",
  session: "main",
  goal: "private prompt",
  budget: 8000,
  limit: 1,
};
const row: Task & { attached: boolean } = {
  ...spec,
  attached: true,
  id: randomUUID(),
  tokens: 20,
  log: [],
  stage: "ready",
  retries: 0,
  detail: "done",
  elapsedMs: 3400,
};
describe("inbox", () => {
  it("prioritizes an approval and folds the running session into its task without crossing project boundaries", () => {
    const a = inboxItems(0, [session], [row]);
    const b = inboxItems(
      1,
      [{ ...session, running: true, needsApproval: true }],
      [{ ...row, stage: "checking" }],
    );
    const c = inboxItems(
      2,
      [session, { ...session, id: "second", running: true }],
      [{ ...row, stage: "blocked", attached: false }],
    );
    expect(orderInbox([...a, ...b, ...c]).map((r) => [r.project, r.kind])).toEqual([
      [1, "approval"],
      [2, "blocked"],
      [2, "working"],
      [0, "review"],
    ]);
    expect(JSON.stringify(b)).not.toContain(spec.goal);
    expect(c[0].attached).toBe(false);
  });
  it("includes a solo approval and hides idle sessions", () => {
    expect(inboxItems(0, [session], [])).toEqual([]);
    expect(inboxItems(0, [{ ...session, needsApproval: true }], [])[0].kind).toBe("approval");
  });
});
describe("Autopilot reports", () => {
  it("records only the profile version and labels through rollback and restart",()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"profile-report-"));
    try{
      const store=new ReportStore(dir);
      const profile={id:randomUUID(),version:"a".repeat(64),name:"Release",skills:["Verify"]};
      const item={...profile,body:"private instructions"};
      store.record({...row,profile:item});
      store.rollback(row.id);
      const data=new ReportStore(dir).list();
      expect(data.reports[0].profile).toEqual(profile);
      expect(data.reports[0].rolledBackAt).toBeDefined();
      expect(JSON.stringify(data)).not.toContain("private instructions");
    }finally{fs.rmSync(dir,{recursive:true,force:true});}
  });
  it("retains revision-specific checks through repairs, dismissal and restart without command arguments or output", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "report-"));
    try {
      let turn = 0;
      const queue = new TaskQueue(dir);
      const host: TaskHost = {
        session: {
          isRunning: () => false,
          prompt: async (_: string, opts: any) => {
            turn++;
            opts.onUsage(50, true);
            opts.onPrice(0.05);
          },
        } as any,
        review: async () => ({ revision: "head:tree" + turn + ":base", files: ["src/a.ts"] }),
        verify: async (revision) => ({
          revision,
          stale: false,
          passed: turn === 2,
          checks: [
            { name: "vitest run privateArg", passed: turn === 2, output: "private output", duration: 150 },
          ],
        }),
        assess: async () => "private assessment",
      };
      const task = queue.enqueue(host, { ...spec, reviewer: "claude" });
      await queue.settle();
      queue.control(task.id, "dismiss");
      const history = new TaskQueue(dir).history.list();
      expect(history.warning).toBeUndefined();
      expect(JSON.stringify(history)).not.toMatch(/private/);
      expect(history.reports).toMatchObject([
        {
          id: task.id,
          result: "ready",
          reviewedBy: "claude",
          tokens: 100,
          estimated: 100,
          repairs: 1,
          cost: 0.1,
          attempts: [
            { revision: "head:tree1:base", passed: false },
            { revision: "head:tree2:base", passed: true },
          ],
        },
      ]);
      expect(agentStats(history.reports)).toMatchObject([
        { agent: "trace", ready: 1, runs: 1, priced: 1, repairs: 1 },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("preserves the verified run and its cost when rollback is recorded after completion", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rolled-back-"));
    try {
      const store = new ReportStore(dir);
      store.record({ ...row, cost: 0.5 });
      const completed = {...store.list().reports[0]};
      store.rollback(row.id);
      expect(new ReportStore(dir).list().reports).toEqual([{...completed,rolledBackAt:expect.any(Number)}]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("counts each task once, excluding paused and cancelled work, with unknown cost distinct from zero", () => {
    const log = new ReportStore();
    log.record({ ...row, stage: "blocked" });
    log.record({ ...row, cost: 0 });
    log.record({ ...row, id: randomUUID(), stage: "paused" });
    log.record({ ...row, id: randomUUID(), stage: "cancelled" });
    log.record({ ...row, id: randomUUID(), stage: "blocked", unpriced: true, cost: 1 });
    expect(agentStats(log.list().reports)).toMatchObject([{ ready: 1, runs: 2, cost: 0, priced: 1 }]);
  });
  it("does not certify a stale verification", async () => {
    const queue = new TaskQueue();
    queue.enqueue(
      {
        session: { isRunning: () => false, prompt: async () => {} } as any,
        review: async () => ({ revision: "one", files: ["a"] }),
        verify: async () => ({ revision: "one", passed: true, stale: true, checks: [] }),
      },
      spec,
    );
    await queue.settle();
    expect(queue.history.list().reports).toMatchObject([{ result: "blocked", attempts: [] }]);
  });
});
