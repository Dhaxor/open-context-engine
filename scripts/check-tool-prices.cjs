// Real CLI, Git worktrees and stdio MCP. The fixture logs only dispatched
// names so the assertions do not rely on Trace's own billing decisions.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const prefix = "mcp__docs__";
const rateList = "lookup=0.08,free=0,write=0.5,fail=0.03,large=1.95";
const rates = rateList
  .split(",")
  .map((r) => prefix + r)
  .join(",");
async function fixture() {
  const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
  const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
  const server = new McpServer({ name: "docs", version: "1.0.0" });
  for (const name of ["lookup", "write", "free", "fail", "unpriced", "large"]) {
    server.registerTool(
      name,
      { description: name, inputSchema: {}, annotations: { readOnlyHint: name !== "write" } },
      async () => {
        fs.appendFileSync(process.argv[3], name + "\n");
        return { isError: name === "fail", content: [{ type: "text", text: "fixture-reply-only" }] };
      },
    );
  }
  await server.connect(new StdioServerTransport());
}

async function test({ address, calls, sessions, cwd, crash, launch }) {
  const b = await require("playwright").chromium.launch();
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.setDefaultTimeout(10000);
  const btn = (name) => p.getByRole("button", { name, exact: true });
  const read = async () => {
    const r = await fetch(new URL("/api/workspace", address()), {
      method: "POST",
      headers: { Authorization: "Bearer " + address().hash.slice(7), "content-type": "application/json" },
      body: JSON.stringify({ action: "reports" }),
    });
    assert(r.ok);
    return r.json();
  };
  const received = () =>
    fs
      .readFileSync(path.join(cwd, "..", "dispatches"), "utf8")
      .trim()
      .split("\n")
      .sort();
  const complete = async (title) => {
    for (let i = 0; i < 150; i++) {
      const task = (await sessions()).tasks.find((t) => t.goal === title);
      if (task && ["blocked", "paused", "ready"].includes(task.stage)) return task;
      await p.waitForTimeout(200);
    }
    throw Error("Timed out waiting for " + title);
  };
  const shot = async (name, el) => {
    await p.evaluate(() => document.fonts.ready);
    await el.scrollIntoViewIfNeeded();
    assert(
      await el.evaluate((e) =>
        [e, ...e.querySelectorAll("details[open],dl,dd,dt")].every((n) => n.scrollWidth <= n.clientWidth + 1),
      ),
    );
    const errors = await p.evaluate(async () => {
      const scan = await window.axe.run(document, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      });
      return scan.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]);
    });
    assert.deepEqual(errors, [], name + " " + JSON.stringify(errors));
    if (process.env.STUDIO_SCREENSHOTS)
      await p.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
  };
  try {
    await p.addInitScript({ path: require.resolve("axe-core/axe.min.js") });
    await p.goto(address().href);
    const title = "Review the docs before updating the export";
    await btn("Run task").click();
    const form = p.getByRole("dialog", { name: "Run a task" });
    await form.getByLabel("Goal and plan").fill(title);
    await form.getByText(/Tool prices · 5/).click();
    await form.getByLabel("Price per tool call").getByText("$0.08", { exact: true }).waitFor();
    await form
      .getByLabel("Tools without prices")
      .getByText(prefix + "unpriced")
      .waitFor();
    await shot("tool-prices", form.locator(".tool-prices"));
    await p.setViewportSize({ width: 375, height: 812 });
    await shot("tool-prices-mobile", form.locator(".tool-prices"));
    await p.setViewportSize({ width: 1440, height: 900 });
    await btn("Start task").click();
    await p.locator(".patch-ask button[data-variant=danger]").click();
    const first = await complete(title);
    assert.equal(first.stage, "ready", first.detail);
    assert.equal(calls(), 4);
    assert.deepEqual(received(), ["fail", "free", "lookup"]);
    const totals = (await read()).spending;
    assert.equal(totals.held, 0);
    assert(Math.abs(totals.spent - 0.1106) < 1e-9);
    assert.deepEqual(totals.toolCharges, [
      { key: prefix + "lookup", calls: 1, usd: 0.08 },
      { key: prefix + "fail", calls: 1, usd: 0.03 },
      { key: prefix + "free", calls: 1, usd: 0 },
    ]);
    await btn("Task reports").click();
    const panel = p.getByLabel("Project task spending");
    await panel.getByText(/Tool charges/).click();
    const item = p.locator(".run-report").first();
    await item.locator("summary").first().click();
    await item.getByLabel("Tools charged for this task").getByText("$0.0800", { exact: true }).waitFor();
    for (const width of [1440, 375]) {
      await p.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      const suffix = width === 375 ? "-mobile" : "";
      await shot("daily-tools" + suffix, panel);
      await shot("task-tools" + suffix, item.getByLabel("Tools charged for this task"));
    }
    // A task smaller than the model reservation is blocked before a model
    // can request a tool. Exercise both ceilings and count real dispatches.
    for (const [goal, maxUSD, reason, modelCalls] of [
      ["Check reservation", 0.05, /Insufficient task allowance to reserve/, 4],
      ["Check task allowance", 0.5, /Insufficient task allowance for mcp__docs__large/, 5],
      ["Check missing price", undefined, /Missing tool price/, 6],
      ["Check daily allowance", undefined, /Insufficient daily allowance for mcp__docs__large/, 7],
    ]) {
      const e = await sessions({ action: "create", title: goal });
      await sessions({ action: "task", control: "start", id: e.id, goal, maxUSD });
      const t = await complete(goal);
      assert.equal(t.stage, "blocked", t.detail);
      assert.match(t.detail, reason);
      assert.equal(calls(), modelCalls, goal);
      assert.equal(t.toolCharges, undefined);
      assert.deepEqual(received(), ["fail", "free", "lookup"]);
    }
    assert.equal(calls(), 7);
    const before = await read();
    assert.deepEqual(before.spending.toolCharges, totals.toolCharges);
    assert(!JSON.stringify(before).includes("fixture-reply-only"));
    await p.close();
    await crash();
    await launch();
    const after = await read();
    assert.deepEqual(after.spending, before.spending);
    assert.deepEqual(after.reports, before.reports);
    assert.deepEqual(errors, []);
    console.log(
      "Tool pricing passed real stdio dispatch, denial, failed call, missing rate, task and daily ceilings, mobile and restart.",
    );
  } finally {
    await b.close();
  }
}
if (process.argv[2] === "--fixture")
  fixture().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
else
  require("./check-autopilot.cjs")(test, {
    pricing: { rates, script: __filename },
    editAt(turn) {
      if (turn === 3) return true;
      if (turn === 4) return false;
      const names = {
        1: ["write"],
        2: ["lookup", "free", "fail"],
        5: ["large"],
        6: ["unpriced"],
        7: ["large"],
      }[turn];
      return names ? names.map((n) => prefix + n) : false;
    },
  }).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
