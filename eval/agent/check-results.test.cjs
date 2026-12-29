// Negative cases for the published measurements use copies only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const child = require("node:child_process");
const test = require("node:test");
const base = path.join(__dirname, "results/trace6");
const pairFiles = ["trace.json", "opencode.json", "summary.json"];

function invoke(...args) {
  const result = child.spawnSync(process.execPath, [path.join(__dirname, "check-results.cjs"), ...args], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.ifError(result.error);
  return result;
}
function mutate(t, subdir, name, change) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "trace-metrics-"));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(base, copy, { recursive: true });
  const location = path.join(copy, subdir);
  if (subdir && !fs.existsSync(location)) {
    fs.mkdirSync(location);
    for (const file of pairFiles) fs.copyFileSync(path.join(base, file), path.join(location, file));
  }
  const target = path.join(location, name);
  const body = JSON.parse(fs.readFileSync(target, "utf8"));
  change(body);
  fs.writeFileSync(target, JSON.stringify(body));
  const result = invoke(copy);
  assert.equal(result.status, 1, "An inconsistent report passed: " + name);
  assert.match(result.stderr, /AssertionError/);
}
test("check a two-harness directory independently of browser and context reports", (t) => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "trace-pair-check-"));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  for (const file of pairFiles) fs.copyFileSync(path.join(base, file), path.join(copy, file));
  const result = invoke("--pair", copy);
  assert.equal(result.status, 0, result.stderr);
});
test("recompute a Trace-only trial and count metered first requests separately", () => {
  const dir = path.join(base, "qwen17-probe");
  const result = invoke("--trace-only", dir);
  assert.equal(result.status, 0, result.stderr);
  const trial = JSON.parse(fs.readFileSync(path.join(dir, "trial.json"), "utf8"));
  const trace = JSON.parse(fs.readFileSync(path.join(dir, "trace.json"), "utf8"));
  const initial = trial.runs.map((r) => r.requests[0]?.input).filter(Boolean);
  const sum = initial.reduce((a, b) => a + b, 0);
  assert.ok(
    result.stdout.includes(
      "Trace first requests " + sum + " input tokens across " + initial.length + " tasks",
    ),
  );
  assert.ok(result.stdout.includes("Trace-only passes " + trace.results.filter((r) => r.ok).length));
});
test("reject a changed meter in a solo trial", (t) =>
  mutate(t, "qwen17-probe", "trial.json", (d) => {
    d.runs[0].requests[0].input++;
  }));
test("reject a wrong task label in a solo trial", (t) =>
  mutate(t, "qwen17-probe", "trial.json", (d) => {
    d.runs[0].task = "unknown-task";
  }));
test("reject a changed grade", (t) =>
  mutate(t, "", "summary.json", (d) => {
    d.summary.runs[0].passed += 1;
  }));
test("reject a substituted suite even if both reports agree", (t) =>
  mutate(t, "", "summary.json", (d) => {
    d.timeoutMs += 1000;
  }));
test("validate timing and task order in a second pair of reports", (t) =>
  mutate(t, "duplicate", "summary.json", (d) => {
    d.runs.reverse();
  }));
test("reject invented usage in a partial run", (t) =>
  mutate(t, "other", "summary.json", (d) => {
    d.runs.find((r) => !r.consistent).measured = 1;
  }));
test("reject missing usage in a complete run", (t) =>
  mutate(t, "", "summary.json", (d) => {
    d.runs.find((r) => r.consistent).requests[0].failed = true;
  }));
test("reject an inconsistent context total", (t) =>
  mutate(
    t,
    "",
    fs.readdirSync(base).find((s) => s.startsWith("context-")),
    (d) => {
      d.compiled.estimatedTokens = 1;
    },
  ));
test("reject a compiler comparison across different source snapshots", (t) =>
  mutate(t, "", "context-prior.json", (d) => {
    d.corpus.sha256 = "a".repeat(64);
  }));
test("reject a compiler comparison with a different query set but unchanged totals", (t) =>
  mutate(t, "", "context-prior-validation.json", (d) => {
    d.rows.find(
      (r) => r.search.implementation && r.searchAtBudget.implementation && r.compiled.implementation,
    ).id = "unrelated";
  }));
test("reject an inconsistent count of replayed events", (t) =>
  mutate(t, "", "studio-early-edit.json", (d) => {
    d.recovery.passed += 1;
  }));

test("reject a duplicate disconnect counted twice", (t) =>
  mutate(t, "", "reconnect.json", (d) => {
    d.rows[1] = d.rows[0];
  }));
test("reject a reported recovery time that differs from the samples", (t) =>
  mutate(t, "", "reconnect.json", (d) => {
    d.recoveryMs.p95--;
  }));
test("reject failing to exercise a scheduled gap beyond the event ring", (t) =>
  mutate(t, "", "reconnect.json", (d) => {
    d.rows[3].missedEvents = 1;
    d.overRing--;
  }));
test("reject missing disconnect attempts counted as passed", (t) =>
  mutate(t, "", "reconnect.json", (d) => {
    d.rows.pop();
  }));
