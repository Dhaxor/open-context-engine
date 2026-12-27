// Real Git worktrees, Trace server and verifier. Only the model is simulated.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const requests = [];
let foreignFile;
const checkpoint = "previous response called no tools";

async function test({ address, sessions, crash, launch, calls, cwd }) {
  async function run(title, limit) {
    const s = await sessions({ action: "create", title });
    assert.equal(s.status, "ready", s.error);
    const response = await sessions({ action: "task", control: "start", id: s.id, goal: title, limit });
    if (title === "Check for unrelated edits") {
      const { workspace } = response.tasks.find((t) => t.session === s.id);
      assert.notEqual(workspace, cwd);
      foreignFile = path.join(workspace, "unrelated.js");
    }
    for (let n = 0; n < 160; n++) {
      const t = (await sessions()).tasks.find((t) => t.session === s.id);
      if (["ready", "blocked", "paused"].includes(t?.stage)) return t;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw Error("No completed task");
  }
  const edited = await run("Set the export to two", 2);
  assert.equal(edited.stage, "ready", edited.detail);
  assert.equal(edited.textOnly, "changed");
  assert.equal(edited.retries, 1);
  assert.equal(edited.tokens, 90);
  assert.equal(edited.attempts.length, 1);
  assert(edited.attempts[0].passed);
  assert.equal(calls(), 3);
  assert.equal(requests[1].messages.at(-1).role, "user");
  assert(requests[1].messages.at(-1).content.includes(checkpoint));
  assert(requests[1].messages.at(-1).content.includes(edited.goal));
  assert.deepEqual(requests[0].tools, requests[1].tools);
  assert.equal(fs.readFileSync(path.join(edited.workspace, "index.js"), "utf8"), "module.exports = 2;\n");
  assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 1;\n");
  const failed = await run("Update index.js", 5);
  assert.equal(failed.stage, "blocked");
  assert.equal(failed.retries, 1);
  assert.equal(failed.textOnly, "unchanged");
  assert.equal(failed.attempts, undefined);
  assert.equal(calls(), 5);
  const zero = await run("Leave the repair budget at zero", 0);
  assert.equal(zero.stage, "blocked");
  assert.equal(zero.textOnly, "stopped");
  assert.equal(zero.retries, 0);
  assert.equal(calls(), 6);
  const inspected = await run("Inspect index.js and change its export to two", 1);
  assert.equal(inspected.stage, "ready", inspected.detail);
  assert.equal(inspected.inspectionOnly, true);
  assert.equal(inspected.textOnly, "changed");
  assert.equal(inspected.retries, 1);
  assert.equal(inspected.tokens, 120);
  assert.equal(inspected.attempts.length, 1);
  assert.equal(calls(), 10);
  assert.equal(requests[7].messages.at(-1).role, "tool");
  assert.match(requests[8].messages.at(-1).content, /only inspected files/);
  assert.equal(fs.readFileSync(path.join(inspected.workspace, "index.js"), "utf8"), "module.exports = 2;\n");
  await crash();
  await launch();
  const b = await chromium.launch();
  try {
    const p = await b.newPage({ viewport: { width: 1366, height: 840 } });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.name));
    p.setDefaultTimeout(12000);
    await p.goto(address().href);
    await p.getByRole("button", { name: "Task reports", exact: true }).click();
    const rows = p.locator(".run-report");
    await rows.nth(3).waitFor();
    assert.equal(await rows.count(), 4);
    for (const i of [3, 2, 1, 0]) await rows.nth(i).locator("summary").first().click();
    const status = p.locator(".turn-recovery");
    assert.equal(await status.getByText("Retry produced changes", { exact: true }).count(), 2);
    await status.getByText("Only inspected files", { exact: true }).waitFor();
    await status.getByText("No edit confirmed after retry", { exact: true }).waitFor();
    await status.getByText("Stopped for review", { exact: true }).waitFor();
    const recovered = rows.filter({ hasText: "Only inspected files" });
    await recovered.getByText(/Checks passed/).waitFor();
    for (const row of [failed, zero, edited, inspected])
      assert(!(await p.locator(".focus-view").innerText()).includes(row.goal));
    for (const width of [1366, 375]) {
      await p.setViewportSize({ width, height: 840 });
      await recovered.evaluate((el) => el.scrollIntoView({ block: "center" }));
      assert(await p.locator(".focus-view").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      if (process.env.STUDIO_SCREENSHOTS)
        await p.screenshot({
          path: path.join(process.env.STUDIO_SCREENSHOTS, width === 375 ? "retry-mobile.png" : "retry.png"),
        });
    }
    assert.deepEqual(errors, []);
    assert.equal(calls(), 10);
  } finally {
    await b.close();
  }
  const foreign = await run("Check for unrelated edits", 1);
  assert.equal(foreign.stage, "blocked", foreign.detail);
  assert.match(foreign.detail, /complete Git diff/);
  assert.equal(foreign.attempts, undefined);
  assert.equal(foreign.textOnly, "unchanged");
  assert.equal(calls(), 13);
  assert.equal(fs.readFileSync(foreignFile, "utf8"), "// external edit");
  console.log(
    "No-tool and inspection recovery passed one retry, actual edits, shared limits, foreign changes, unchanged and zero-limit stops, restart and desktop/phone reports.",
  );
}
require("./check-autopilot.cjs")(test, {
  editAt(turn, request) {
    requests.push(request);
    if (turn === 7) return "inspect";
    if (turn === 9) return request.messages.at(-1).content.includes("only inspected files");
    if (turn === 13) fs.writeFileSync(foreignFile, "// external edit", { flag: "wx" });
    return (turn === 2 || turn === 12) && request.messages.at(-1).content.includes(checkpoint);
  },
}).catch((e) => {
  console.error(e.message.slice(-550));
  process.exitCode = 1;
});
