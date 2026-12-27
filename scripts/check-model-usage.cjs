// Exercise concurrent metering through the built CLI, real SDK stream,
// SQLite reservations, task workers and automatic edit approvals.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const check = require("./check-autopilot.cjs");

let release;
const waitForPartial = new Promise((resolve) => {
  release = resolve;
});
const closeTo = (actual, expected) => assert(Math.abs(actual - expected) < 1e-10, actual + " vs " + expected);

async function verify({ sessions, until, spend, calls, crash, launch }) {
  async function start(title) {
    const entry = await sessions({ action: "create", title });
    assert.equal(entry.status, "ready", entry.error);
    const result = await sessions({ action: "task", control: "start", id: entry.id, goal: title, limit: 0 });
    return result.tasks.find((t) => t.session === entry.id);
  }
  async function blocked(id) {
    let task;
    await until(async () => {
      task = (await sessions()).tasks.find((t) => t.id === id);
      if (!["blocked", "ready", "cancelled", "paused"].includes(task.stage)) return false;
      assert.equal(task.stage, "blocked", task.detail);
      return true;
    });
    assert.match(task.detail, /missing usage/i);
    assert.equal(fs.readFileSync(path.join(task.workspace, "index.js"), "utf8"), "module.exports = 1;\n");
    assert.equal(
      fs.readFileSync(path.join(task.workspace, "alternate.ts"), "utf8"),
      "const alternate = 1;\n",
    );
    assert.equal(task.revision, undefined);
    return task;
  }
  // One 503 and its retry must hold two reservations until the retry settles.
  const first = await start("Change the export in index.js");
  await until(() => calls() === 2);
  const pending = await spend();
  closeTo(pending.held, 0.84);
  const second = await start("Change alternate.ts");
  assert(!second.waiting?.includes("Shared scope"), "The fixture must use independent worktrees");
  const partial = await blocked(second.id);
  assert.equal(partial.charges.primary.unknown, 1);
  assert.equal(partial.unpriced, true);
  assert(partial.estimated >= 12345);
  const stopped = await spend();
  assert(stopped.unknown);
  closeTo(stopped.spent, 0);
  closeTo(stopped.held, 0.84);
  release();
  const late = await blocked(first.id);
  assert.equal(late.tokens, 30);
  closeTo(late.charges.primary.usd, 0.00015);
  const settled = await spend();
  assert(settled.unknown);
  closeTo(settled.held, 0.42);
  closeTo(settled.spent, 0.00015);
  await crash();
  await launch();
  const restored = await spend();
  if (restored.day === settled.day) {
    assert(restored.unknown);
    closeTo(restored.held, 0.42);
    closeTo(restored.spent, 0.00015);
    await assert.rejects(start("Try another edit"), /missing usage/i);
  }
  assert.equal(calls(), 3);
  console.log(
    "Autopilot reserved each HTTP attempt, stopped both edits, recorded late usage and restored the daily block.",
  );
}

check(verify, {
  checkArgs: ["--workers", "2", "--check", "node --check index.js"],
  arrange: ({ cwd }) => fs.writeFileSync(path.join(cwd, "alternate.ts"), "const alternate = 1;\n"),
  editAt: () => true,
  modelReply: async (attempt, res, chunk) => {
    if (attempt === 1) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "retry fixture" } }));
      return;
    }
    if (attempt === 2) await waitForPartial;
    if (attempt === 3) {
      chunk.usage = { prompt_tokens: 12345 };
      chunk.choices[0].delta.tool_calls[0].function.arguments = JSON.stringify({
        path: "alternate.ts",
        old_str: "alternate = 1;",
        new_str: "alternate = 2;",
      });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  },
})
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => release());
