// Offline integration test with disposable repositories and the built CLI.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const check = require("./check-autopilot.cjs");

async function review(url, job, restore) {
  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 800 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript({ path: require.resolve("axe-core/axe.min.js") });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.copied = text;
          },
        },
      });
    });
    await page.goto(url.href);
    const entry = page.getByRole("button", { name: /Add invoice totals.*Review worktree/ });
    await entry.click();
    const dialog = page.getByRole("dialog", { name: "Worktree recovery" });
    const button = (name) => dialog.getByRole("button", { name, exact: true });
    await dialog.getByText(job.branch, { exact: true }).waitFor();
    await dialog.getByText(job.workspace, { exact: true }).waitFor();
    await dialog.getByText(/Restart recovery off/).waitFor();
    const capture = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
      const errors = await dialog.evaluate(async (el) =>
        (
          await window.axe.run(el, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
          })
        ).violations.map((v) => v.id),
      );
      assert.deepEqual(errors, []);
      if (process.env.STUDIO_SCREENSHOTS)
        await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
    };
    await capture("recovery");
    await button("Copy path").click();
    await button("Path copied").waitFor();
    assert.equal(await page.evaluate(() => window.copied), job.workspace);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(await entry.evaluate((el) => document.activeElement === el));
    await entry.press("Enter");
    await page.setViewportSize({ width: 375, height: 812 });
    await button("Reattach").click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await page.locator(".notice").filter({hasText:/original Git registration/}).count(), 0);
    await capture("recovery-phone");
    restore();
    await button("Reattach").click();
    await dialog.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Resume task" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

check(async ({ schedule, sessions, launch, crash, home, cwd, git, address, calls, spend, until }) => {
  const later = 30 * 60 * 1000;
  const clone = await schedule("Add invoice totals", later);
  const missing = await schedule("Rebuild a report", later);
  const moved = await schedule("Update the parser", later);
  const switched = await schedule("Check the importer", later);
  const control = await schedule("Update the export", later);
  await crash();
  assert.equal(calls(), 0);
  for (const job of [clone, missing, moved, switched, control]) {
    // Git reports long Windows paths even when TEMP uses an 8.3 alias.
    const relative = path.relative(fs.realpathSync.native(home), fs.realpathSync.native(job.workspace));
    assert(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  }
  const original = path.join(home, "original");
  const absent = path.join(home, "unmounted");
  const relocated = path.join(home, "moved");
  fs.renameSync(clone.workspace, original);
  fs.renameSync(missing.workspace, absent);
  git("worktree", "move", moved.workspace, relocated);
  git("-C", switched.workspace, "checkout", "-qb", "trace/other");
  git("clone", "-q", "--no-local", "--branch", clone.branch, cwd, clone.workspace);
  assert.equal(git("-C", clone.workspace, "rev-parse", "HEAD"), git("rev-parse", "HEAD"));
  await launch();
  const row = async (task) => (await sessions()).tasks.find((r) => r.id === task.id);
  const recover = (task) => sessions({ action: "task", control: "recover", id: task.id });
  const checkDetached = async (task, reason) => {
    const saved = await row(task);
    assert.equal(saved.stage, "paused", saved.detail);
    assert.equal(saved.attached, false);
    assert.equal(saved.durable, false);
    assert.equal(saved.recoveryIssue, reason, saved.detail);
  };
  const cases = [
    [clone, "registration"],
    [missing, "missing"],
    [moved, "moved"],
    [switched, "branch"],
  ];
  for (const [task, reason] of cases) {
    await checkDetached(task, reason);
    await assert.rejects(recover(task), /registration|worktree|branch/i);
  }
  assert.equal(fs.existsSync(path.join(clone.workspace, ".open-context")), false);
  assert.equal(fs.existsSync(missing.workspace), false);
  assert.equal(calls(), 0);
  assert.equal((await spend()).held, 0);
  assert((await row(control)).durable);
  await crash();
  await launch(true);
  await until(async () => (await row(control)).stage === "ready");
  for (const [task, reason] of cases) await checkDetached(task, reason);
  assert.equal(calls(), 2);
  assert.equal(
    fs.readFileSync(path.join(control.workspace, "index.js"), "utf8").trim(),
    "module.exports = 2;",
  );
  const replacement = path.join(home, "unrelated");
  const restore = () => {
    fs.renameSync(clone.workspace, replacement);
    fs.renameSync(original, clone.workspace);
  };
  if (process.argv.includes("--browser")) await review(address(), clone, restore);
  else {
    restore();
    await recover(clone);
  }
  for (const file of [replacement, clone.workspace, cwd])
    assert.equal(fs.readFileSync(path.join(file, "index.js"), "utf8").trim(), "module.exports = 1;");
  const reopened = await row(clone);
  assert.equal(reopened.attached, true);
  assert.equal(reopened.stage, "paused");
  assert.equal(reopened.durable, false);
  assert.equal(reopened.recoveryIssue, undefined);
  await crash();
  await launch(true);
  assert.equal((await row(clone)).attached, false);
  assert.equal((await row(clone)).stage, "paused");
  assert.equal(calls(), 2);
  console.log(
    "Four unavailable checkouts stayed detached across two starts. Only the intact sibling ran. Explicit reattachment stayed paused after restart.",
  );
}).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
