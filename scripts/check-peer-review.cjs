// Separate browser contexts for the author and a network-disabled reviewer.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
async function checkPeer({ address, cwd, calls, launch, crash }) {
  const browser = await chromium.launch();
  const errors = [];
  const screen = async (page, name) => {
    await page.evaluate(() => document.fonts.ready);
    const overflow = await page.evaluate(() =>
      [
        document.body,
        ...document.querySelectorAll(".peer-reader,.peer-panel,.peer-files,.peer-quote,.peer-actions"),
      ]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className),
    );
    assert.deepEqual(overflow, []);
    if (process.env.STUDIO_SCREENSHOTS)
      await page.screenshot({
        fullPage: true,
        path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png"),
      });
  };
  try {
    const main = path.join(cwd, "index.js");
    fs.writeFileSync(
      main,
      [
        "function parsePort(value) {",
        "  const port = Number(value);",
        "  return Number.isFinite(port) ? port : 3000;",
        "}",
        "module.exports = { parsePort };",
        "const secret = 'HIDDEN_IN_SOURCE';",
        "const unrelated = 10;",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(cwd, ".env.local"), "HIDDEN_PATH\n");
    fs.writeFileSync(path.join(cwd, ".contextignore"), "internal.js\n");
    fs.writeFileSync(path.join(cwd, "internal.js"), "HIDDEN_BY_POLICY\n");
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    const reader = await browser.newPage({ viewport: { width: 1280, height: 820 }, offline: true });
    for (const p of [page, reader]) {
      p.on("pageerror", (err) => errors.push(err.message));
      p.setDefaultTimeout(15000);
    }
    const owner = page.locator("dialog:has(.peer-panel)");
    const button = (p, name) => p.getByRole("button", { name, exact: typeof name === "string" });
    const visit = async () => {
      await page.goto(address().href);
      await button(page, /^Review( · [0-9]+)?$/).click();
      await button(page, "Peer review").click();
      await owner.locator(".peer-panel").waitFor();
    };
    const download = async (p, link) => {
      const [file] = await Promise.all([p.waitForEvent("download"), link.click()]);
      const target = path.join(path.dirname(cwd), file.suggestedFilename());
      await file.saveAs(target);
      return target;
    };
    const feedback = async (f) => owner.locator("input[type=file]").setInputFiles(f);
    const blocked = await fetch(new URL("/api/workspace", address()), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "peer-review" }),
    });
    assert.equal(blocked.status, 401);
    await visit();
    await owner.getByText("Select lines", { exact: true }).waitFor();
    assert.equal(await owner.getByText(/HIDDEN/).count(), 0);
    const boxes = owner.getByRole("checkbox");
    assert.equal(await boxes.count(), 7);
    for (let i = 0; i < 6; i++)
      await owner
        .getByRole("checkbox", { name: /index\.js/ })
        .nth(i)
        .check();
    await screen(page, "peer-select");
    await button(owner, /Preview selection/).click();
    assert.equal(await owner.getByText(/unrelated/).count(), 0);
    const packet = await download(page, button(owner, "Save review"));
    const raw = fs.readFileSync(packet, "utf8");
    if (process.env.STUDIO_SCREENSHOTS)
      fs.copyFileSync(packet, path.join(process.env.STUDIO_SCREENSHOTS, "sample-review.json"));
    assert(
      !raw.includes("HIDDEN") && !raw.includes("unrelated") && !raw.includes("token") && !raw.includes(cwd),
    );
    const viewer = await download(page, owner.getByRole("link", { name: "Save offline viewer" }));
    const traffic = [];
    reader.on("request", (r) => {
      if (/^https?:/.test(r.url())) traffic.push(r.url());
    });
    await reader.goto(pathToFileURL(viewer).href);
    const choose = reader.locator("input[type=file]");
    await choose.setInputFiles({
      name: "bad.json",
      mimeType: "application/json",
      buffer: Buffer.from('{"format":"trace.review.v1","unrecognized":true}'),
    });
    await reader.getByRole("alert").waitFor();
    await choose.setInputFiles(packet);
    await button(reader, "Comment on index.js · after line 3").click();
    await reader
      .getByLabel("Comment", { exact: true })
      .fill("Should this reject negative numbers and ports above 65535?");
    await reader.getByLabel("Display name").fill("Rae");
    await screen(reader, "peer-reader");
    await reader.setViewportSize({ width: 375, height: 812 });
    await screen(reader, "peer-mobile");
    await button(reader, "Review feedback").click();
    const response = await download(reader, button(reader, "Save feedback"));
    assert(!fs.readFileSync(response, "utf8").includes("Number.isFinite"));
    assert.deepEqual(traffic, []);
    await button(owner, "View feedback").click();
    const payload = JSON.parse(fs.readFileSync(response, "utf8"));
    await feedback({
      name: "wrong.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ ...payload, digest: "1".repeat(64) })),
    });
    await owner.getByRole("alert").filter({ hasText: /match/ }).waitFor();
    await feedback(response);
    await button(owner, "Discard").click();
    await feedback(response);
    await button(owner, "Import comments").waitFor();
    await screen(page, "peer-import");
    await button(owner, "Import comments").click();
    await button(owner, "Resolve").click();
    await button(owner, "Reopen").waitFor();
    await feedback(response);
    await owner
      .getByRole("alert")
      .filter({ hasText: /Already/ })
      .waitFor();
    await crash();
    await launch();
    await visit();
    await button(owner, "Reopen").click();
    await button(owner, "Resolve").waitFor();
    await screen(page, "peer-discussion");
    fs.appendFileSync(main, "// changed after review\n");
    await button(owner, "Resolve").click();
    await owner
      .getByRole("alert")
      .filter({ hasText: /changed/ })
      .waitFor();
    await page.goto("about:blank");
    await visit();
    await button(owner, /Feedback ·/).click();
    await feedback(response);
    await owner.getByRole("alert").filter({ hasText: /match/ }).waitFor();
    await owner
      .locator("summary")
      .filter({ hasText: /Other revisions/ })
      .click();
    await owner.getByText(/Should this reject/).waitFor();
    await button(owner, "Forget").click();
    await button(owner, "Forget review").click();
    await owner.getByText(/No selections exported/).waitFor();
    assert.equal(calls(), 0);
    assert.deepEqual(errors, []);
    console.log(
      "Peer review passed selection, filtering, independent offline review, import, resolution, restart, stale replies and removal.",
    );
  } finally {
    await browser.close();
  }
}
require("./check-autopilot.cjs")(checkPeer).catch((e) => {
  console.error(e.message.replace(/#token=\S+/g, ""));
  process.exitCode = 1;
});
