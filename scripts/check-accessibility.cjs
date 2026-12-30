// Run with the built CLI, local Playwright/Chromium and axe-core.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
async function accessibility({ address, calls }) {
  const browser = await chromium.launch();
  const failures = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.addInitScript({ path: require.resolve("axe-core/axe.min.js") });
    page.setDefaultTimeout(10000);
    await page.goto(address().href);
    await button("Workspace layout").waitFor();
    async function check(label) {
      await page.evaluate(() => document.fonts.ready);
      const rows = await page.evaluate(async () => {
        const result = await window.axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
        });
        return result.violations.map((v) => [
          v.id,
          v.nodes.length,
          v.nodes.slice(0, 4).map((n) => [n.target.join(" "), n.failureSummary]),
        ]);
      });
      if (rows.length) failures.push([label, rows]);
    }
    // A completion and a focus change can land in one frame. A delayed
    // refocus would steal the Enter intended for Run task below.
    const message = page.getByRole("textbox", { name: "Message", exact: true });
    await message.fill("@index");
    await page.getByRole("listbox", { name: "Files" }).waitFor();
    const keptFocus = await button("Run task").evaluate((button) =>
      new Promise((resolve) => requestAnimationFrame(() => {
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Tab", code: "Tab", bubbles: true, cancelable: true,
        }));
        queueMicrotask(() => {
          button.focus();
          requestAnimationFrame(() => resolve(document.activeElement === button));
        });
      })),
    );
    assert((await message.inputValue()).startsWith("@index.js"));
    assert(keptFocus, "A completed mention must not reclaim focus from Run task");
    await message.fill("");

    for (const mode of ["dark", "light"]) {
      await button("Workspace layout").click();
      await page.getByRole("button", { name: new RegExp("^" + mode + "$", "i") }).click();
      await page.waitForFunction((v) => document.documentElement.dataset.scheme === v, mode);
      await check(mode + " layout");
      await page.keyboard.press("Escape");
      await check(mode + " session");
      const composer = page.getByRole("textbox", { name: "Message", exact: true });
      await composer.fill("/");
      const options = page.getByRole("listbox", { name: "Commands" });
      await options.waitFor();
      await composer.press("ArrowUp");
      const last = options.getByRole("option").last();
      assert((await last.innerText()).includes("/exit"));
      assert.equal(await last.getAttribute("aria-selected"), "true");
      assert.equal(await composer.getAttribute("aria-activedescendant"), await last.getAttribute("id"));
      assert.equal(await composer.getAttribute("aria-controls"), await options.getAttribute("id"));
      assert(
        await last.evaluate(
          (n) => n.getBoundingClientRect().bottom <= n.parentElement.getBoundingClientRect().bottom + 1,
        ),
      );
      await check(mode + " commands");
      if (process.env.STUDIO_SCREENSHOTS) {
        await page.screenshot({
          path: require("node:path").join(process.env.STUDIO_SCREENSHOTS, "composer-" + mode + ".png"),
        });
      }
      await composer.press("Shift+Tab");
      assert(await options.evaluate((n) => document.activeElement === n));
      await page.keyboard.press("ArrowDown");
      assert.equal(await options.getByRole("option").first().getAttribute("aria-selected"), "true");
      await page.keyboard.press("Escape");
      assert(await composer.evaluate((n) => document.activeElement === n));
      await options.waitFor({ state: "hidden" });
      assert.equal(await composer.getAttribute("aria-activedescendant"), null);
      assert.equal(await composer.inputValue(), "/");
      await composer.fill("@index");
      const files = page.getByRole("listbox", { name: "Files" });
      await files.waitFor();
      await check(mode + " file suggestions");
      await composer.press("Tab");
      assert((await composer.inputValue()).startsWith("@index.js"));
      await composer.fill("");
      await button("Run task").focus();
      await page.keyboard.press("Enter");
      await page.getByLabel("Goal and plan").waitFor();
      await check(mode + " task");
      await button("Import issue").focus();
      await page.keyboard.press("Enter");
      const modal = page.getByRole("dialog", { name: "Import issue" });
      await modal.waitFor();
      await check(mode + " input");
      await modal.locator('input[type="file"]').setInputFiles({
        name: "tickets.json",
        mimeType: "application/json",
        buffer: Buffer.from(
          JSON.stringify([
            { project_id: 7, iid: 9, title: "Extend coverage", description: "Check two exports" },
            { project_id: 7, iid: 10, title: "Handle empty workspace" },
          ]),
        ),
      });
      await modal.locator("pre").waitFor();
      await check(mode + " issues");
      await page.setViewportSize({ width: 375, height: 812 });
      await check(mode + " phone issues");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.keyboard.press("Escape");
      await button("Import issue").waitFor();
      await page.keyboard.press("Escape");
      await button("Run task").waitFor();
    }
    assert.equal(calls(), 0);
    if (failures.length) throw Error(JSON.stringify(failures, null, 2));
    console.log("Studio keyboard path and 16 automated accessibility scans passed in dark and light modes.");
  } finally {
    await browser.close();
  }
}
require("./check-autopilot.cjs")(accessibility).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
