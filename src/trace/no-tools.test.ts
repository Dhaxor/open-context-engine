import { describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TaskQueue, type TaskHost } from "./tasks";
import type { TraceSession } from "./session";
import type { Verification } from "./verification";
import { verifiedRepairEdits } from "./rollback";

// The real tree/disk proof is exercised by scripts/check-no-tools.cjs.
vi.mock("./rollback", async (original) => ({
  ...(await original<typeof import("./rollback")>()),
  verifiedRepairEdits: vi.fn(async () => new Map()),
}));

const spec = {
  title: "Parser",
  session: "t",
  branch: "trace/parser",
  workspace: "/task",
  goal: "Private goal",
  budget: 3000,
  limit: 2,
};
const empty = { revision: "start", files: [] as string[] };
const patch = { revision: "edited", files: ["parser.ts"] };
function fixture(dir?: string) {
  const queue = new TaskQueue(dir);
  const turns: string[] = [];
  const writes = new Map<number, typeof patch>();
  const state = {
    current: empty,
    editable: true,
    inspections: [] as boolean[],
    tokens: 200,
    calls: [0, 1] as (number | undefined)[],
    transcript: "same",
  };
  const prompt = vi.fn(async (text: string, opt: NonNullable<Parameters<TraceSession["prompt"]>[1]>) => {
    const n = turns.push(text);
    opt.beforeModelCall?.();
    opt.onUsage?.(state.tokens);
    opt.onPrice?.(0.01);
    const calls = state.calls[n - 1];
    if (calls !== undefined) opt.onTaskTools?.(calls, state.editable, state.inspections[n - 1]);
    state.current = writes.get(n) ?? state.current;
  });
  const verify = vi.fn(
    async (revision: string): Promise<Verification> => ({ revision, stale: false, passed: true, checks: [] }),
  );
  const review = vi.fn(async () => state.current);
  const host: TaskHost = {
    session: {
      prompt,
      isRunning: () => false,
      interrupt: vi.fn(),
      turnCount: () => turns.length,
      exportTrace: () => ({ checkpoints: [{ turn: turns.length, edits: [{ path: "parser.ts" }] }] }),
    } as unknown as TraceSession,
    verify,
    review,
    recoveryContext: () => ({ mode: "auto-edit", transcript: state.transcript, settings: "local" }),
  };
  return { queue, turns, writes, state, prompt, verify, host, review };
}

describe("no tool calls during a direct implementation", () => {
  it("charges a single correction to the existing budget and verifies only the edited tree", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-no-tools-"));
    try {
      const { queue, turns, writes, verify, host } = fixture(dir);
      writes.set(2, patch);
      const task = queue.enqueue(host, spec);
      await queue.settle();
      expect(turns).toHaveLength(2);
      expect(turns[1]).toContain("previous response called no tools");
      expect(turns[1]).toContain(spec.goal);
      expect(verify.mock.calls).toEqual([["edited", expect.any(AbortSignal)]]);
      expect(task).toMatchObject({
        stage: "ready",
        retries: 1,
        tokens: 400,
        cost: 0.02,
        textOnly: "changed",
      });
      const reports = new TaskQueue(dir).history.list().reports;
      expect(reports[0]).toMatchObject({
        repairs: 1,
        textOnly: "changed",
        attempts: [{ revision: "edited", passed: true }],
      });
      expect(JSON.stringify(reports)).not.toContain(spec.goal);
    } finally {
      fs.rmSync(dir, { force: true, recursive: true });
    }
  });
  it.each([
    "changed",
    "no edit",
    "foreign edit",
    "already dirty",
    "no repairs",
    "no permission",
    "settings changed",
    "mixed",
  ])("inspects before yielding · %s", async (scenario) => {
    const { queue, host, turns, state, writes, verify } = fixture();
    state.calls = [2, 1];
    state.inspections = [scenario !== "mixed", scenario === "no edit"];
    if (scenario === "changed") writes.set(2, patch);
    if (scenario === "foreign edit") writes.set(1, patch);
    if (scenario === "already dirty") state.current = patch;
    if (scenario === "no permission") state.editable = false;
    if (scenario === "settings changed")
      host.checkBranch = async () => {
        state.transcript = "changed";
      };
    const task = queue.enqueue(host, { ...spec, limit: scenario === "no repairs" ? 0 : 2 });
    await queue.settle();
    const retried = scenario === "changed" || scenario === "no edit";
    expect(task.retries).toBe(retried ? 1 : 0);
    expect(turns).toHaveLength(retried ? 2 : 1);
    if (retried) {
      expect(turns[1]).toContain("only inspected files");
      expect(task.inspectionOnly).toBe(true);
      expect(task.textOnly).toBe(scenario === "changed" ? "changed" : "unchanged");
      expect(task.tokens).toBe(400);
    }
    expect(task.stage).toBe(scenario === "changed" ? "ready" : "blocked");
    expect(verify.mock.calls).toEqual(scenario === "changed" ? [["edited",expect.any(AbortSignal)]] : []);
  });
  it.each(["same", "new goal", "new tree", "checks now fail"])(
    "requires fresh verification of a resumed patch · %s",
    async (scenario) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-recheck-"));
      try {
        const first = fixture(dir);
        first.writes.set(2, patch);
        const task = first.queue.enqueue(first.host, { ...spec, limit: 1 });
        await first.queue.settle();
        expect(task.stage).toBe("ready");
        const next = fixture(dir);
        const restored = next.queue.get(task.id)!;
        next.state.current = scenario === "new tree" ? { ...patch, revision: "unrelated" } : patch;
        if (scenario === "checks now fail")
          next.verify.mockResolvedValueOnce({ revision: "edited", stale: false, passed: false, checks: [] });
        next.queue.attach(restored, next.host);
        next.queue.control(task.id, "resume", scenario === "new goal" ? "Another task" : "");
        await next.queue.settle();
        expect(next.turns).toHaveLength(1);
        expect(next.verify).toHaveBeenCalledTimes(
          scenario === "same" || scenario === "checks now fail" ? 1 : 0,
        );
        expect(restored.stage).toBe(scenario === "same" ? "ready" : "blocked");
      } finally {
        fs.rmSync(dir, { force: true, recursive: true });
      }
    },
  );
  it("blocks unrecorded changes before running checks on the retry", async () => {
    const { queue, host, writes, verify } = fixture();
    writes.set(2, patch);
    vi.mocked(verifiedRepairEdits).mockRejectedValueOnce(Error("unexpected file"));
    const task = queue.enqueue(host, spec);
    await queue.settle();
    expect(task).toMatchObject({ stage: "blocked", textOnly: "unchanged" });
    expect(task.detail).toContain("complete Git diff");
    expect(verify).not.toHaveBeenCalled();
  });
  it.each([0, 1])("stops after a second unchanged turn even with %i tool calls", async (calls) => {
    const { queue, turns, state, host, verify } = fixture();
    state.calls[1] = calls;
    const task = queue.enqueue(host, { ...spec, limit: 5 });
    await queue.settle();
    expect(task).toMatchObject({ stage: "blocked", textOnly: "unchanged", retries: 1 });
    expect(turns).toHaveLength(2);
    expect(verify).not.toHaveBeenCalled();
    state.calls.push(0);
    queue.control(task.id, "resume");
    await queue.settle();
    expect(turns).toHaveLength(3);
    expect(task.retries).toBe(1);
  });
  it.each([
    "no repairs",
    "disabled",
    "denied",
    "no stats",
    "over budget",
    "pre-existing",
    "foreign edit",
    "movement on retry",
    "changed settings",
    "cancelled",
  ])("does not retry or verify when %s", async (reason) => {
    const { queue, state, host, turns, writes, verify, review } = fixture();
    if (reason === "disabled") state.editable = false;
    if (reason === "denied") state.calls = [1];
    if (reason === "no stats") state.calls = [undefined];
    if (reason === "over budget") state.tokens = spec.budget;
    if (reason === "pre-existing") state.current = patch;
    if (reason === "foreign edit") writes.set(1, patch);
    if (reason === "movement on retry")
      review.mockResolvedValueOnce(empty).mockResolvedValueOnce(empty).mockResolvedValueOnce(patch);
    if (reason === "changed settings")
      host.checkBranch = async () => {
        state.transcript = "changed";
      };
    if (reason === "cancelled")
      host.checkBranch = async () => {
        queue.control(task.id, "cancel");
      };
    const task = queue.enqueue(host, { ...spec, limit: reason === "no repairs" ? 0 : 2 });
    await queue.settle();
    expect(turns).toHaveLength(1);
    expect(task.stage).toBe(reason === "cancelled" ? "cancelled" : "blocked");
    expect(task.retries).toBe(0);
    expect(verify).not.toHaveBeenCalled();
  });
  it.each([1, 2])("shares %i repair slots with real check failures", async (limit) => {
    const { queue, state, host, turns, writes, verify } = fixture();
    state.calls = [0, 1, 1];
    writes.set(2, patch);
    writes.set(3, { ...patch, revision: "fixed" });
    verify.mockResolvedValueOnce({
      revision: "edited",
      stale: false,
      passed: false,
      checks: [{ name: "node", passed: false, duration: 3, output: "bad expression" }],
    });
    const task = queue.enqueue(host, { ...spec, limit });
    await queue.settle();
    expect(task.retries).toBe(limit);
    expect(turns).toHaveLength(1 + limit);
    expect(task.stage).toBe(limit === 2 ? "ready" : "blocked");
    if (limit === 2) {
      expect(turns[2]).toContain("bad expression");
      expect(turns[2]).not.toContain("previous response called no tools");
    }
  });
  it("never treats an unchanged verification retry as a fix", async () => {
    const { queue, state, host, writes, verify } = fixture();
    state.calls = [1, 0];
    writes.set(1, patch);
    verify.mockResolvedValueOnce({ revision: "edited", stale: false, passed: false, checks: [] });
    const task = queue.enqueue(host, spec);
    await queue.settle();
    expect(task.stage).toBe("blocked");
    expect(verify).toHaveBeenCalledTimes(1);
    expect(task.retries).toBe(1);
  });
});
