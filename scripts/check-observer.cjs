// Run the built CLI on loopback with a temporary project and scripted model.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { observeTrace } = require("../dist/index.js");
const cli = require.resolve("../dist/cli/index.js");

async function check() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-observe-"));
  const cwd = path.join(root, "checkout");
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, "private.ts"), "const privateFile = true;\n");
  const model = http.createServer((req, res) => {
    req.resume();
    const data = {
      choices: [{ index: 0, delta: { content: "Private agent answer." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 83, completion_tokens: 4, total_tokens: 87 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n");
  });
  let browser, server, observer, page;
  const shots = process.env.STUDIO_SCREENSHOTS;
  const desktop = { width: 1366, height: 840 },
    phone = { width: 375, height: 812 };
  const shot = async (name) => {
    const dialog = page.locator("dialog[open]").last();
    assert(
      await dialog.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.querySelector(".observer-panel").scrollWidth <= el.querySelector(".observer-panel").clientWidth,
      ),
    );
    if (shots) await page.screenshot({ path: path.join(shots, name + ".png") });
  };
  try {
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      USERPROFILE: root,
      TMPDIR: root,
      OLLAMA_BASE_URL: "http://127.0.0.1:" + model.address().port,
    };
    server = spawn(
      process.execPath,
      [cli, "trace", "--no-open", "--no-index", "--no-mcp", "-p", "ollama", "--embedding-provider", "none"],
      { cwd, env },
    );
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Studio startup timed out")), 30000);
      let buffered = "";
      const read = (chunk) => {
        buffered += chunk;
        const found = buffered.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+/);
        if (found) {
          clearTimeout(timer);
          resolve(found[0]);
        }
      };
      server.stdout.on("data", read);
      server.stderr.on("data", read);
      server.once("exit", (code) => {
        clearTimeout(timer);
        reject(Error("Studio exited " + code));
      });
    });
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: desktop });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.goto(url);
    await button("SDK access").click();
    const dialog = page.getByRole("dialog", { name: "SDK access" });
    const close = () => dialog.getByRole("button", { name: "Close", exact: true }).click();
    const start = async () => {
      await button("Start pairing").click();
      const cmd = await page.locator(".observer-command code").textContent();
      assert.match(cmd, /^oce observe \d+ --usage --tools --retrieval --checkpoints$/);
      return cmd.split(" ").slice(1);
    };
    await button("Start pairing").waitFor();
    await shot("observer-start");
    const args = await start();
    await shot("observer-listen");
    observer = spawn(process.execPath, [cli, ...args], { cwd, env });
    let output = "";
    observer.stdout.on("data", (chunk) => {
      output += chunk;
    });
    observer.stderr.resume();
    const finished = once(observer, "exit");
    const comparison = page.getByLabel("Comparison code");
    const code = (await comparison.innerText()).replace(/\s/g, "");
    const pending = JSON.parse(output.trim());
    assert.deepEqual(pending, { type: "pending", code });
    assert(await button("Share selected").isDisabled());
    assert.equal(await dialog.locator("input:checked").count(), 0);
    await page.getByLabel("Input and output token counts").check();
    await page.getByLabel(/Checkpoint file counts/).check();
    await page.getByLabel("Share for").selectOption("5");
    await shot("observer-approval");
    await page.setViewportSize(phone);
    await shot("observer-mobile");
    await page.getByLabel("The codes match").check();
    await button("Share selected").click();
    await button("Revoke access").waitFor();
    await shot("observer-active-mobile");
    await page.setViewportSize(desktop);
    await shot("observer-active");
    await close();
    await page
      .locator(".observer-indicator")
      .filter({ hasText: /Sharing/ })
      .waitFor();
    await page
      .getByRole("textbox", { name: "Message", exact: true })
      .fill("Private question about private.ts");
    await button("Send").click();
    await page.getByText("Private agent answer.", { exact: true }).first().waitFor();
    await page.locator(".observer-indicator").click();
    await button("Revoke access").click();
    await page.getByText("Access revoked.", { exact: true }).waitFor();
    assert.equal((await finished)[0], 0);
    const rows = output
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.deepEqual(rows[1].scopes, ["usage", "checkpoints"]);
    assert(rows.some((r) => r.type === "status" && r.turn === 1));
    assert(rows.some((r) => r.type === "checkpoints" && r.turn === 1));
    assert(
      rows.every((r) =>
        ["pending", "status", "usage", "checkpoints", "connected", "closed"].includes(r.type),
      ),
    );
    assert.deepEqual(rows.at(-1), { type: "closed", reason: "revoked" });
    assert.doesNotMatch(output, /private|checkout|token=|\.ts/i);
    const [, port] = await start();
    const feed = observeTrace({
      port: Number(port),
      name: "Build dashboard",
      signal: AbortSignal.timeout(10000),
    });
    assert.equal((await feed.next()).value.type, "pending");
    await button("Decline").click();
    assert.deepEqual((await feed.next()).value, { type: "closed", reason: "declined" });
    await feed.return();
    await button("Start pairing").click();
    await button("Cancel pairing").click();
    await page.getByText("Invitation cancelled.").waitFor();
    await close();
    await page.locator(".observer-indicator").waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
    console.log(
      "Observer pairing, explicit scopes, live metrics, revocation, SDK decline and cancellation passed.",
    );
  } catch (error) {
    if (shots && page) await page.screenshot({ path: path.join(shots, "error.png") }).catch(() => {});
    throw error;
  } finally {
    await browser?.close();
    for (const child of [observer, server])
      if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill("SIGTERM");
        await stopped;
      }
    model.closeAllConnections();
    model.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
check().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
