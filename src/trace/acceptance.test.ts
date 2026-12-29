import { describe, expect, it, vi } from "vitest";
import {
  approveCriteria,
  recordBaseline,
  resolved,
  scoreCriteria,
  signOff,
  type Criterion,
} from "./acceptance";
import { TaskQueue, type TaskHost } from "./tasks";

const commands = ["npm test", "npm run lint"];
const fix: Criterion = {
  kind: "fix",
  check: 0,
  label: "Preserve line breaks",
  symptom: "expected two lines",
};
const input = {
  criteria: [fix, { kind: "check", check: 1, label: "Pass lint" }],
  commands,
  baseline: false,
  approved: true,
};
const baseline = "base:before:main",
  revision = "base:after:main";
function check(rev = revision, status = [true, true], text = "expected two lines") {
  return {
    stale: false,
    passed: status.every(Boolean),
    revision: rev,
    checks: ["Git diff --check", ...commands].map((name, i) => ({
      name,
      output: i === 1 ? text : "",
      duration: 3,
      passed: !i || status[i - 1],
      exitCode: (!i || status[i - 1] ? 0 : 1) as number | null | undefined,
    })),
  };
}
const setup = (criteria: Criterion[] = [fix]) => {
  const q = new TaskQueue();
  const acceptance = approveCriteria({ ...input, criteria }, commands);
  const log: string[] = [];
  let current = { revision: baseline, files: [] as string[] };
  const review = vi.fn(async () => current);
  const verify = vi.fn(async (rev: string) => {
    log.push(rev);
    return rev === baseline ? check(baseline, [false, true]) : check();
  });
  const prompt = vi.fn(async (_prompt: string) => {
    log.push("edit");
    current = { revision, files: ["editor.ts"] };
  });
  const host: TaskHost = { commands, verify, review, session: { isRunning: () => false, prompt } as any };
  const spec = {
    session: "id1",
    title: "Task",
    branch: "trace/a",
    goal: "Retain line breaks",
    workspace: "/tmp/trace-test",
    budget: 10000,
    limit: 0,
    acceptance,
  };
  return { q, verify, prompt, log, host, spec, review };
};
describe("Acceptance criteria", () => {
  it("binds consent to every command and rejects forged, missing and conflicting criteria", () => {
    for (const p of [
      { approved: false },
      { commands: ["node remote"] },
      { commands: [...commands].reverse() },
      { criteria: [fix, fix] },
      { criteria: [{ ...fix, check: 2 }] },
      { criteria: [{ ...fix, symptom: "  " }] },
      ...["abcd", "abcd failed"].map((symptom) => ({
        criteria: [
          {
            ...fix,
            kind: "regression",
            path: "app.test.ts",
            symptom,
            witness: symptom === "abcd" ? "abcd passed" : "abcd",
          },
        ],
      })),
      { criteria: [{ kind: "changed", path: "../secret", label: "x" }] },
      { original: { passed: [false] } },
      { criteria: [] },
    ])
      expect(() => approveCriteria({ ...input, ...p }, commands)).toThrow();
  });
  it("identifies an existing failure, regression, and a fix without persisting output", () => {
    const state = approveCriteria(input, commands);
    recordBaseline(
      state,
      check(baseline, [false, true], "expected two lines. private diagnostic"),
      commands,
      baseline,
    );
    expect(JSON.stringify(state)).not.toContain("private");
    scoreCriteria(state, check(revision, [false, false]), commands, revision, []);
    expect(state.result?.changes).toEqual(["existing", "regression"]);
    scoreCriteria(state, check(), commands, revision, []);
    expect(state.result?.changes).toEqual(["fixed", "passing"]);
    expect(resolved(state, revision)).toBe(true);
    expect(resolved(state, "other")).toBe(false);
    expect(() => signOff(state, revision, [{ index: 0, decision: "confirmed", note: "ok" }])).toThrow();
  });

  it("does not certify a repair by changing an existing test", () => {
    const state = approveCriteria(input, commands);
    recordBaseline(state, check(baseline, [false, true]), commands, baseline);
    const edits = ["src/lines.ts", "spec/line endings.js"];
    scoreCriteria(state, check(), commands, revision, edits, undefined, edits);
    expect(state.result?.changes).toEqual(["review", "passing"]);
    expect(state.result?.proofs[0]).toMatchObject({ state: "review", changedCheck: "spec/line endings.js" });
    expect(resolved(state, revision)).toBe(false);
    const decision = [
      { index: 0, decision: "confirmed", note: "Reviewed the new coverage and old assertion." },
    ];
    expect(() => signOff(state, "stale", decision)).toThrow();
    const accepted = signOff(state, revision, decision);
    expect(accepted.result?.proofs[0]).toMatchObject({
      state: "confirmed",
      changedCheck: edits[1],
      detail: decision[0].note,
    });
    expect(resolved(accepted, revision)).toBe(true);
    // A newly added test doesn't weaken the old evidence.
    scoreCriteria(state, check(), commands, revision, edits, undefined, [edits[0]]);
    expect(resolved(state, revision)).toBe(true);
    scoreCriteria(state, check(revision, [false, true]), commands, revision, edits, undefined, edits);
    expect(state.result?.proofs[0].state).toBe("missing");
    expect(() => signOff(state, revision, decision)).toThrow();
  });

  it("flags a changed script for a replay, without treating the new test itself as a changed check", () => {
    const argv = ["node ./proof.js", commands[1]];
    const suite = (rev: string, message: string) => {
      const v = check(rev, [true, true], message);
      v.checks[1].name = argv[0];
      return v;
    };
    const rule: Criterion = {
      kind: "regression",
      check: 0,
      label: "Check line breaks",
      symptom: "wrong lines",
      witness: "two lines",
      path: "lines.test.js",
    };
    const state = approveCriteria({ ...input, commands: argv, criteria: [rule] }, argv);
    recordBaseline(state, suite(baseline, "all passed"), argv, baseline);
    const replay = { file: rule.path, blob: "a".repeat(40), exit: 1, duration: 12, matched: true };
    const v = suite(revision, "two lines");
    scoreCriteria(state, v, argv, revision, [rule.path], replay, []);
    expect(resolved(state, revision)).toBe(true);
    scoreCriteria(state, v, argv, revision, [rule.path, "proof.js"], replay, ["proof.js"]);
    expect(resolved(state, revision)).toBe(false);
    expect(state.result?.proofs[0]).toMatchObject({ state: "review", changedCheck: "proof.js" });
    expect(state.result?.replay).toEqual(replay);
    scoreCriteria(state, v, argv, revision, [rule.path, "proof.js"], { ...replay, matched: false }, [
      "proof.js",
    ]);
    expect(state.result?.proofs[0].state).toBe("missing");
  });
  it("fails closed on stale commands, stale evidence and new target branches", () => {
    const state = approveCriteria(input, commands);
    const result = check(baseline, [false, true]);
    expect(() => recordBaseline(state, { ...result, stale: true }, commands, baseline)).toThrow(/match/);
    expect(() => recordBaseline(state, result, ["npm test"], baseline)).toThrow(/changed/);
    expect(() => recordBaseline(state, result, commands, "other")).toThrow();
    recordBaseline(state, result, commands, baseline);
    const moved = "base:after:next";
    expect(() => scoreCriteria(state, check(moved), commands, moved, [])).toThrow(/starting commit/);
  });
  it("requires the specified symptom in the selected failing check before editing", async () => {
    for (const baselineRun of [
      check(baseline),
      check(baseline, [false, true], "permission denied"),
      check(baseline, [true, false]),
    ]) {
      const { q, host, spec, verify, prompt } = setup();
      verify.mockResolvedValueOnce(baselineRun);
      const t = q.enqueue(host, spec);
      await q.settle();
      expect(t.stage).toBe("blocked");
      expect(t.detail).toContain("reproduce");
      expect(prompt).not.toHaveBeenCalled();
    }
  });
  it.each([null, undefined, -1, 0])(
    "will not treat an unfinished or inconsistent check (%s) as reproduction",
    async (code) => {
      const { q, host, spec, verify, prompt } = setup();
      const outcome = check(baseline, [false, true]);
      outcome.checks[1].exitCode = code;
      verify.mockResolvedValueOnce(outcome);
      const task = q.enqueue(host, spec);
      await q.settle();
      expect(task.stage).toBe("blocked");
      expect(task.detail).toMatch(/incomplete/);
      expect(task.acceptance?.original).toBeUndefined();
      expect(prompt).not.toHaveBeenCalled();
    },
  );
  it("cannot score a timed out check as a regression or a repair", () => {
    const state = approveCriteria(input, commands);
    recordBaseline(state, check(baseline, [false, true]), commands, baseline);
    for (const passed of [false, true]) {
      const result = check(revision, [passed, passed]);
      result.checks[1].exitCode = null;
      expect(() => scoreCriteria(state, result, commands, revision, [])).toThrow(/incomplete/);
      expect(state.result).toBeUndefined();
    }
  });
  it("never treats a dirty or moved checkout as the starting point", async () => {
    for (const dirty of [true, false]) {
      const { q, host, spec, review, prompt } = setup();
      if (dirty) review.mockResolvedValueOnce({ revision: baseline, files: ["user.txt"] });
      else
        review
          .mockResolvedValueOnce({ revision: baseline, files: [] })
          .mockResolvedValue({ revision, files: [] });
      const t = q.enqueue(host, spec);
      await q.settle();
      expect(t.stage).toBe("blocked");
      expect(prompt).not.toHaveBeenCalled();
    }
  });
  it("runs the baseline first, passes criteria to the model and verifies the patch", async () => {
    const { q, host, spec, prompt, log } = setup([
      fix,
      { kind: "changed", path: "editor.ts", label: "Update editor" },
    ]);
    const t = q.enqueue(host, spec);
    await q.settle();
    expect(log).toEqual([baseline, "edit", revision]);
    expect(prompt.mock.calls[0][0]).toContain(fix.label);
    expect(t.stage).toBe("ready");
    expect(q.criteriaReady("id1", revision)).toBe(true);
    expect(q.criteriaReady("id1", "old")).toBe(false);
  });
  it("requires a full human decision on the current revision and explicitly labels exceptions", async () => {
    const { q, host, spec } = setup([
      fix,
      { kind: "review", label: "Keyboard works" },
      { kind: "changed", label: "Update docs", path: "guide.md" },
    ]);
    const t = q.enqueue(host, spec);
    await q.settle();
    expect(t.stage).toBe("paused");
    expect(q.list()[0].awaitingCriteria).toBe(true);
    expect(q.criteriaReady("id1", revision)).toBe(false);
    const decision = { index: 1, decision: "confirmed", note: "Tested on keyboard" };
    const decisions = [decision, { index: 2, decision: "exception", note: "No public change" }];
    for (const choices of [[decision], [decision, decision], [decision, { ...decision, index: 2 }], []])
      await expect(q.decide(t.id, revision, choices, () => true)).rejects.toThrow();
    await expect(q.decide(t.id, "other", decisions, () => true)).rejects.toThrow();
    await expect(q.decide(t.id, revision, decisions, () => false)).rejects.toThrow();
    await q.decide(t.id, revision, decisions, () => true);
    expect(t.stage).toBe("ready");
    expect(t.detail).toMatch(/exceptions/);
    expect(q.criteriaReady("id1", revision)).toBe(true);
    await expect(q.decide(t.id, revision, decisions, () => true)).rejects.toThrow();
    q.invalidate("id1");
    expect(q.criteriaReady("id1", revision)).toBe(false);
  });
  it("a human cannot override failed project checks", async () => {
    const { q, host, spec, verify } = setup([{ kind: "review", label: "Accept" }]);
    verify.mockResolvedValue(check(revision, [false, true]));
    const t = q.enqueue(host, spec);
    await q.settle();
    expect(t.stage).toBe("blocked");
    await expect(
      q.decide(t.id, revision, [{ index: 0, decision: "exception", note: "allow" }], () => true),
    ).rejects.toThrow();
  });
});
