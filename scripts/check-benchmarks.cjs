const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");
const fixture = (harness, rows) => ({
  name: harness + ".json",
  mimeType: "application/json",
  buffer: Buffer.from(
    JSON.stringify({
      harness,
      suite: "a".repeat(64),
      model: "Local fixture",
      results: rows.map(([id, ok, durationMs, reportedTokens, failure, toolCalls]) => ({
        id,
        ok,
        durationMs,
        reportedTokens,
        failure,
        toolCalls,
        repairs: 0,
        error: "DO_NOT_RENDER_PRIVATE",
        verifyOutput: "DO_NOT_RENDER_PRIVATE",
      })),
    }),
  ),
});
async function run({ address }) {
  const b = await chromium.launch();
  try {
    const p = await b.newPage({ viewport: { width: 1366, height: 840 } });
    p.setDefaultTimeout(20000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.name));
    p.on("request", (r) => {
      if (r.postData()?.includes("DO_NOT_RENDER_PRIVATE")) errors.push("uploaded");
    });
    await p.goto(address().href);
    await p.getByRole("button", { name: "Task reports", exact: true }).click();
    const view = p.locator(".benchmark");
    await view.getByText("Compare benchmarks",{exact:true}).click();
    await view.getByLabel("Run A").setInputFiles(
      fixture("Example 1", [
        ["parser", true, 30000, 3900, undefined, 3],
        ["webhook", true, 18000, 4300, undefined, 6],
        ["routing", false, 90000, undefined, "timeout"],
        ["cache", true, 29000, 2400, undefined, 2],
        ["events", false, 29000, 3050, "agent", 1],
      ]),
    );
    await view.getByLabel("Run B").setInputFiles(
      fixture("Example 2", [
        ["webhook", true, 24000, 5700, undefined, 7],
        ["routing", true, 35000, 4200, undefined, 6],
        ["parser", true, 16000, 4300, undefined, 5],
        ["events", false, 27000, 5700, "verification", 7],
        ["cache", false, 17000, 1900, "verification", 4],
      ]),
    );
    const pairs = view.locator(".bench-pairs");
    await pairs.getByText("20% more", { exact: true }).waitFor();
    await pairs.getByText("18% less", { exact: true }).waitFor();
    await pairs.getByText("Timed out").waitFor();
    assert.equal(await pairs.locator("tbody tr").count(), 5);
    const choose = pairs.getByRole("combobox", { name: "Show", exact: true });
    await choose.selectOption("diff");
    assert.equal(await pairs.locator("tbody tr").count(), 2);
    await choose.selectOption("passed");
    assert.equal(await pairs.locator("tbody tr").count(), 2);
    await choose.selectOption("failed");
    await pairs.getByText("Agent error").waitFor();
    assert.equal(await pairs.locator("tbody tr").count(), 1);
    await choose.selectOption("all");
    await pairs.getByRole("combobox").last().selectOption("time");
    assert.equal(await pairs.locator("tbody tr th").first().textContent(), "routing");
    assert(!(await p.locator("body").innerText()).includes("DO_NOT_RENDER_PRIVATE"));
    for (const width of [1366, 375]) {
      await p.setViewportSize({ width, height: 840 });
      await pairs.evaluate((el) => el.scrollIntoView({ block: "start" }));
      assert(await view.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      if (process.env.STUDIO_SCREENSHOTS)
        await p.screenshot({
          path: path.join(process.env.STUDIO_SCREENSHOTS, width === 375 ? "match-mobile.png" : "match.png"),
        });
    }
    const sample = process.env.TRACE_TOOL_CHECK;
    const named = (mode, edit, shell, web, offered = ["bash", "webfetch", "edit", "read"]) => ({
      mode,
      read: "ran",
      edit,
      shell,
      web,
      offered,
    });
    const permissions = sample
      ? JSON.parse(require("node:fs").readFileSync(sample, "utf8"))
      : {
          format: "trace-tool-check-v1",
          opencode: "1.19.6",
          t3: "0.1.18",
          results: [
            named("trace", "ran", "not-offered", "not-offered", ["str-replace", "read-file"]),
            named("opencode", "ran", "not-offered", "not-offered", ["edit", "read"]),
            named("t3-default", "ran", "ran", "ran"),
            named("t3-edit-shell", "ran", "waiting", "not-tested"),
            named("t3-edit-web", "ran", "not-tested", "waiting"),
            named("t3-ask-edit", "waiting", "not-tested", "not-tested"),
          ],
        };
    const panel = view.locator(".bench-policy");
    await panel.locator("summary").press("Enter");
    const access = panel.getByLabel("Tool access report");
    await access.setInputFiles({
      name: "access.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ ...permissions, private: "DO_NOT_RENDER_PRIVATE" })),
    });
    await panel.getByText("5 configurations").waitFor();
    const rows = panel.locator("tbody tr");
    assert.equal(await rows.count(), 5);
    assert.deepEqual(await rows.nth(2).locator("td").allTextContents(), ["Ran", "Ran", "Ran"]);
    assert.deepEqual(await rows.nth(3).locator("td").allTextContents(), ["Ran", "Waiting", "Waiting"]);
    assert.deepEqual(await rows.nth(4).locator("td").allTextContents(), ["Waiting", "Untested", "Untested"]);
    assert.equal(await panel.locator("[data-outcome=not-offered]").count(), 4);
    assert(!(await p.locator("body").innerText()).includes("DO_NOT_RENDER_PRIVATE"));
    await p.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
    for (const width of [1366, 375]) {
      await p.setViewportSize({ width, height: 840 });
      await panel.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const check = await panel.evaluate(async (el) => {
        await document.fonts.ready;
        const issues = await window.axe.run(el, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
        });
        return {
          violations: issues.violations.map((v) => v.id),
          overflow: el.scrollWidth > el.clientWidth + 1,
        };
      });
      assert.deepEqual(check, { violations: [], overflow: false });
      if (process.env.STUDIO_SCREENSHOTS)
        await p.screenshot({
          path: path.join(
            process.env.STUDIO_SCREENSHOTS,
            width === 375 ? "tool-check-mobile.png" : "tool-check.png",
          ),
        });
    }
    await access.setInputFiles(fixture("Invalid access report", []));
    await panel.getByRole("alert").waitFor();
    assert.equal(await panel.locator("table").count(), 0);
    await access.setInputFiles([]);
    await panel.getByRole("alert").waitFor({ state: "hidden" });
    await panel.locator("summary").click();
    const folder = process.env.TRACE_PAIRED_REPORTS;
    if (folder) {
      const summary = JSON.parse(require("node:fs").readFileSync(path.join(folder, "summary.json"), "utf8"));
      await p.setViewportSize({ width: 1366, height: 840 });
      await view.getByLabel("Run A").setInputFiles(path.join(folder, "trace.json"));
      await view.getByLabel("Run B").setInputFiles(path.join(folder, "opencode.json"));
      await view
        .locator("caption")
        .filter({ hasText: summary.digest.slice(0, 12) })
        .waitFor();
      await pairs
        .getByText(summary.summary.shared + " of " + summary.summary.tasks.length, { exact: true })
        .waitFor();
      assert.equal(await pairs.locator("tbody tr").count(), summary.summary.tasks.length);
      for (const [index, run] of summary.summary.runs.entries()) {
        const col = view.locator("table").first().locator("tbody tr").first().locator("td").nth(index);
        assert((await col.innerText()).startsWith(run.passed + "/" + summary.summary.tasks.length + " "));
      }
      await view.locator("caption").evaluate((el) => el.scrollIntoView({ block: "start" }));
      if (process.env.STUDIO_SCREENSHOTS)
        await p.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, "paired-cpu.png") });
    }
    assert.deepEqual(errors, []);
    console.log(
      "Benchmark UI passed permission evidence, pairing by task, shared passes, failure categories, filters, sorting, local privacy and mobile layout.",
    );
  } finally {
    await b.close();
  }
}
require("./check-autopilot.cjs")(run).catch((e) => {
  console.error(e.message.slice(-650));
  process.exitCode = 1;
});
