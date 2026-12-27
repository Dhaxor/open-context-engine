// Use the restart suite's real CLI, disposable repository, clock and model server.
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { chromium } = require("playwright");

async function routines({ address, git, sessions, crash, launch, calls, cwd }) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 880 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    const button = (name) => page.getByRole("button", { name, exact: typeof name === "string" });
    const modal = page.getByRole("dialog");
    const shot = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      const overflow = await modal.evaluate((el) =>
        [el, ...el.querySelectorAll(".routine-body, .routine-row, form, .routine-timing")]
          .filter((n) => n.scrollWidth > n.clientWidth + 1)
          .map((n) => n.className),
      );
      assert.deepEqual(overflow, []);
      if (process.env.STUDIO_SCREENSHOTS)
        await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
    };
    const visit = async () => {
      await page.goto(address().href);
      await button(/^Task queue/).click();
      await button("Routines").click();
    };
    const action = async (name) => {
      await modal.getByRole("button", { name, exact: true }).click();
      await modal.locator("footer").getByRole("button", { name, exact: true }).click();
    };
    const issued = async (n, expected, base) => {
      await modal
        .locator("article")
        .getByText(n + " of 4 issued")
        .waitFor();
      await modal
        .locator("article")
        .getByText(expected === "ready" ? "waiting" : "paused", { exact: true })
        .waitFor({ timeout: 60000 })
        .catch(async (err) => {
          console.error(
            await modal.innerText(),
            calls(),
            (await sessions()).tasks.map((t) => [t.stage, t.detail]),
          );
          throw err;
        });
      const tasks = (await sessions()).tasks.filter((t) => t.routine);
      assert.equal(tasks.length, n);
      assert.equal(new Set(tasks.map((t) => t.workspace)).size, n);
      assert.equal(new Set(tasks.map((t) => t.branch)).size, n);
      assert.equal(new Set(tasks.map((t) => t.session)).size, n);
      assert.equal(new Set(tasks.map((t) => t.routine.id)).size, 1);
      const current = tasks.find((t) => t.routine.number === n);
      assert.equal(current.stage, expected);
      assert.equal(current.routine.base, base);
      assert.equal(calls(), n * 2);
      if (expected === "ready")
        assert.match(fs.readFileSync(path.join(current.workspace, "index.js"), "utf8"), /exports = 2;/);
      assert.match(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), /exports = 1;/);
      return tasks;
    };
    const head = () => git("rev-parse", "HEAD").trim();
    const first = head();
    await visit();
    await modal.getByLabel("Name", { exact: true }).fill("Export compatibility");
    await modal
      .getByLabel("Instructions")
      .fill(
        "Update the public export to version 2. Keep the CommonJS entry point compatible and check its syntax.",
      );
    await modal.getByLabel("Wait after success").selectOption("1");
    await modal.getByLabel("Total runs").fill("4");
    await modal.getByLabel("Repair attempts").fill("0");
    await modal.getByLabel("USD per run").fill("0.75");
    await modal.getByLabel(/Resume waiting/).check();
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("routine-form");
    await page.setViewportSize({ width: 1366, height: 880 });
    await button("Review schedule").click();
    await modal.getByText("node --check index.js").waitFor();
    assert(await button("Schedule routine").isDisabled());
    assert.equal(calls(), 0);
    await shot("routine-review");
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("routine-mobile");
    await modal.getByRole("checkbox").check();
    await button("Schedule routine").click();
    await issued(1, "ready", first);
    await action("Pause");
    await action("Resume");
    await modal.getByText("waiting", { exact: true }).waitFor();
    await crash();
    fs.writeFileSync(path.join(cwd, "note.md"), "Updated project notes.\n");
    git("add", "note.md");
    git("commit", "-qm", "new base");
    assert.notEqual(first, head());
    await launch(true);
    await page.setViewportSize({ width: 1366, height: 880 });
    await visit();
    await issued(2, "ready", head());
    await modal.locator("summary").click();
    await modal.getByText(/Reattach in queue/).waitFor();
    await modal.getByRole("button", { name: /Run 2/ }).waitFor();
    await shot("routine-runs");
    await action("Run next now");
    const tasks = await issued(3, "blocked", head());
    await action("Cancel future runs");
    await action("Remove routine");
    await modal.getByText(/No routines yet/).waitFor();
    assert(tasks.every((t) => fs.existsSync(t.workspace)));
    assert.equal(calls(), 6);
    assert.deepEqual(errors, []);
    console.log(
      "Routines passed approval, fresh branches, restart, missed intervals, failed checks, cancellation and preservation of prior tasks.",
    );
  } finally {
    await browser.close();
  }
}
require("./check-autopilot.cjs")(routines).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
