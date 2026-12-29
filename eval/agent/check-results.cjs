#!/usr/bin/env node
// Recompute the numbers in a saved results directory. Read metrics only, never run a submitted grader.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { readBenchmark, compareBenchmarks } = require("../../dist/trace/benchmark");
const { readPermissionCheck } = require("../../dist/trace/permission-check");

const traceOnly = process.argv[2] === "--trace-only";
const standalone = traceOnly || process.argv[2] === "--pair";
if (standalone && !process.argv[3]) throw Error("Supply the directory written by compare-local.cjs.");
const folder = (standalone ? process.argv[3] : process.argv[2]) || path.join(__dirname, "results/trace6");
const text = (name) => fs.readFileSync(path.join(folder, name), "utf8");
const names = fs
  .readdirSync(folder)
  .filter((name) => name.endsWith(".json"))
  .sort();
const { parseAgentTasks, suiteDigest } = require("../../dist/eval/agent-runner");
const suite = parseAgentTasks(require("./tasks.json"));
const files = ["trace.json", "opencode.json", "summary.json"];

function checkRun(directory, solo) {
  const read = (name) => fs.readFileSync(path.join(directory, name), "utf8");
  const trial = JSON.parse(read(solo ? "trial.json" : "summary.json"));
  const runs = files.slice(0, solo ? 1 : 2).map((name) => readBenchmark(read(name)));
  assert.equal(runs[0].harness, "Trace");
  const paired = solo ? null : compareBenchmarks(...runs);
  if (paired) assert.deepEqual(JSON.parse(JSON.stringify(paired)), trial.summary);
  else {
    assert.equal(trial.summary, undefined);
    assert.equal(trial.order, undefined);
    for (const name of files.slice(1))
      assert(!fs.existsSync(path.join(directory, name)), "Mixed trial formats");
  }
  assert.match(trial.digest, /^[a-f0-9]{64}$/);
  for (const run of runs) assert.equal(trial.digest, run.modelDigest);
  assert.deepEqual(trial.settings, { temperature: 0, max_tokens: 512, reasoning_effort: "none" });
  assert.ok(Number.isInteger(trial.timeoutMs) && trial.timeoutMs >= 1000 && trial.timeoutMs <= 600000);
  assert.ok(Number.isInteger(trial.repairs) && trial.repairs >= 0 && trial.repairs <= 3);
  const ids = runs[0].results.map((task) => task.id);
  const tasks = suite
    .filter((task) => ids.includes(task.id))
    .map((task) => ({
      ...task,
      timeoutMs: trial.timeoutMs,
    }));
  assert.deepEqual(
    tasks.map((t) => t.id),
    ids,
    "Tasks differ from the checked-in suite",
  );
  assert.equal(runs[0].suite, suiteDigest(tasks, trial.repairs));
  assert.equal(trial.runs.length, runs.length * ids.length);
  const first = solo ? 0 : runs.findIndex((r) => trial.order === "Alternating, " + r.harness + " first");
  assert.ok(first >= 0, "Unknown run order");
  const firstInputs = [];
  for (const [i, record] of trial.runs.entries()) {
    const task = Math.floor(i / runs.length);
    const side = (first + task + i) % runs.length;
    const result = paired ? paired.tasks[task].results[side] : runs[0].results[task];
    assert.equal(record.task, result.id);
    assert.equal(record.harness, runs[side].harness);
    assert.ok(result.repairs <= trial.repairs);
    assert.ok(Array.isArray(record.requests));
    const count = (value) => Number.isSafeInteger(value) && value > 0;
    // Timed-out turns can have a metered first request. Never count a
    // missing prompt as zero or present partial usage as a session total.
    const head = record.requests[0];
    if (side === 0 && head && !head.failed && head.input !== undefined) {
      assert.ok(count(head.input));
      firstInputs.push(head.input);
    }
    const complete =
      record.requests.length > 0 &&
      record.requests.every((r) => !r.failed && count(r.input) && count(r.output));
    const measured = complete ? record.requests.reduce((a, x) => a + x.input + x.output, 0) : null;
    assert.equal(measured, record.measured);
    assert.equal(record.consistent, measured !== null && measured === result.reportedTokens);
    if (!record.consistent) {
      assert.equal(result.reportedTokens, undefined);
      assert.equal(result.modelUSD, undefined);
    }
  }
  console.log(path.basename(directory), runs[0].model, tasks.length, "tasks");
  console.log(
    "Trace first requests",
    firstInputs.reduce((a, b) => a + b, 0),
    "input tokens across",
    firstInputs.length,
    "tasks",
  );
  if (paired) {
    console.log(paired.shared, "shared passes");
    console.table(paired.runs);
  } else {
    console.log("Trace-only passes", runs[0].results.filter((r) => r.ok).length);
  }
}
checkRun(folder, traceOnly);
if (standalone) return;
for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
  const dir = path.join(folder, entry.name);
  if (!entry.isDirectory()) continue;
  const solo = fs.existsSync(path.join(dir, "trial.json"));
  if (solo || files.some((f) => fs.existsSync(path.join(dir, f)))) checkRun(dir, solo);
}
console.table(readPermissionCheck(text("tool-check.json")).rows);

function total(rows, key) {
  const count = (field) => rows.filter((r) => r[key][field] === true).length;
  return {
    estimatedTokens: rows.reduce((n, r) => n + r[key].estimatedTokens, 0),
    implementation: count("implementation"),
    symbol: count("symbol"),
    test: count("test"),
    missed: rows.filter((r) => !r[key].implementation).map((r) => r.id),
  };
}
const contexts = names.filter((n) => n.startsWith("context-"));
assert.ok(contexts.length);
const studies = new Map();
const reports = contexts.map((name) => {
  const report = JSON.parse(text(name));
  assert.equal(report.format, "trace.context-study/1");
  assert.match(report.corpus.sha256, /^[0-9a-f]{64}$/);
  studies.set(name, report);
  assert.equal(report.rows.length, report.cases);
  assert.equal(new Set(report.rows.map((r) => r.id)).size, report.cases);
  const groups = Object.entries(report.groups);
  assert.equal(
    groups.reduce((n, [, g]) => n + g.count, 0),
    report.cases,
  );
  for (const key of ["search", "searchAtBudget", "compiled"]) {
    assert.deepEqual(total(report.rows, key), report[key]);
    for (const [group, summary] of groups) {
      const rows = report.rows.filter((r) => r.group === group);
      assert.equal(rows.length, summary.count);
      assert.deepEqual(total(rows, key), summary[key]);
    }
    if (key !== "compiled") {
      const reduction =
        Math.round(1000 * (1 - report.compiled.estimatedTokens / report[key].estimatedTokens)) / 10;
      assert.equal(reduction, report.reductionPct[key]);
    }
  }
  const { missed, ...compiled } = report.compiled;
  return {
    name,
    corpus: report.corpus.sha256.slice(0, 10),
    ...compiled,
    savedVsBudgetPct: report.reductionPct.searchAtBudget,
  };
});
// A change in the corpus or search baseline could masquerade as a compiler gain.
// The compiler itself may change the ranking, token count or matched references.
for (const [before, after] of [
  ["context-before.json", "context-deduped.json"],
  ["context-regression.json", "context-recovered.json"],
  ["context-prior.json", "context-current.json"],
  ["context-prior-validation.json", "context-validation.json"],
]) {
  const a = studies.get(before);
  const b = studies.get(after);
  if (!a || !b) continue;
  const inputs = (data) => ({
    corpus: data.corpus,
    estimator: data.estimator,
    rows: data.rows.map(({ id, group, search, searchAtBudget }) => ({ id, group, search, searchAtBudget })),
  });
  assert.deepEqual(inputs(a), inputs(b), "Mismatched context comparison: " + before + " and " + after);
}
console.table(reports);

const browsers = names.filter((n) => n.startsWith("studio-"));
assert.ok(browsers.length);
console.table(
  browsers.map((name) => {
    const data = JSON.parse(text(name));
    assert.equal(data.format, "trace.experience/1");
    assert.equal(data.scripted, true);
    if (data.source) {
      assert.ok(data.source.coldMs <= data.editor.coldMs);
      assert.equal(data.source.warmMs.count, data.editor.warmMs.count);
    }
    const { modes, frames, recovery, firstEdit } = data;
    assert.equal(recovery.attempts, recovery.passed + recovery.failures.length);
    assert.equal(
      modes.warmMs.count,
      Object.values(modes.each).reduce((n, r) => n + r.count, 0),
    );
    assert.ok(modes.warmMs.p95 <= modes.warmMs.max && firstEdit.verifiedMs >= firstEdit.readyMs);
    return {
      name,
      verifiedMs: firstEdit.verifiedMs,
      warmP95ms: modes.warmMs.p95,
      sourceColdMs: data.source?.coldMs,
      editorColdMs: data.editor?.coldMs,
      meanHz: frames.meanHz,
      replay: recovery.passed + "/" + recovery.attempts,
      offline: recovery.liveBrowserDisconnects,
    };
  }),
);

// Recompute timing percentiles from the recorded socket cuts. An interrupted
// run preserves its attempted prefix, never credit an unattempted cut.
const reconnect = JSON.parse(text("reconnect.json"));
assert.equal(reconnect.format, "trace.reconnect/1");
assert.equal(reconnect.scripted, true);
const { sessions, turns, planned, rows } = reconnect;
for (const n of [sessions, turns]) assert.ok(Number.isInteger(n) && n > 0 && n <= 20);
assert.equal(planned, sessions * turns);
assert.ok(Array.isArray(rows) && rows.length > 0 && rows.length <= planned);
const times = [];
let overRing = 0;
for (const [i, row] of rows.entries()) {
  const session = Math.floor(i / turns) + 1;
  const turn = (i % turns) + 1;
  assert.equal(row.session, session);
  assert.equal(row.turn, turn);
  assert.equal(row.phase, (session + turn) % 2 ? "after edit" : "before edit");
  assert.equal(typeof row.passed, "boolean");
  if (!row.passed) {
    assert.equal(i, rows.length - 1, "The benchmark stops on its first failure");
    continue;
  }
  assert.ok(Number.isSafeInteger(row.recoveredMs) && row.recoveredMs >= 0);
  assert.ok(Number.isSafeInteger(row.missedEvents) && row.missedEvents > 0);
  assert.equal(row.missedEvents > 2000, turn % 4 === 0);
  if (row.missedEvents > 2000) overRing++;
  times.push(row.recoveredMs);
}
assert.equal(reconnect.passed, times.length);
assert.equal(reconnect.overRing, overRing);
times.sort((a, b) => a - b);
const percentile = (p) => times[Math.ceil((times.length * p) / 100) - 1];
assert.deepEqual(
  reconnect.recoveryMs,
  times.length
    ? {
        count: times.length,
        p50: percentile(50),
        p95: percentile(95),
        p99: percentile(99),
        max: times.at(-1),
      }
    : undefined,
);
console.table([
  {
    planned,
    attempted: rows.length,
    passed: times.length,
    overRing,
    ...reconnect.recoveryMs,
  },
]);
