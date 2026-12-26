// Run after npm run build with Playwright and Chromium installed.
const { chromium } = require("playwright");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { once } = require("node:events");

async function checkStudio() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-check-"));
  const cwd = path.join(root, "sample-project");
  fs.mkdirSync(cwd);
  const env = { ...process.env, TMPDIR: root, TEMP: root, TMP: root, HOME: root, USERPROFILE: root };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  // Exercise the real agent loop with deterministic local streaming responses.
  const replies = [
    ["update-plan", { steps: [{ step: "Check parser exports", status: "in_progress" }] }],
    ["str-replace", { path: "index.js", old_str: "exports = 1;", new_str: "exports = ;" }],
  ];
  let count = 0;
  const model = require("node:http").createServer((req, res) => {
    req.resume();
    const call = replies[count++];
    const delta = call ? { tool_calls: [{ id: "call-" + count, index: 0, type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: "Ready for review." };
    const chunk = { choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  let browser, server;
  try {
    git("init", "-q");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    fs.writeFileSync(path.join(cwd, "index.js"), "module.exports = 1;\n");
    git("add", ".");
    git("commit", "-qm", "init");
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    env.OLLAMA_BASE_URL = "http://127.0.0.1:" + model.address().port;
    server = spawn(process.execPath, [require.resolve("../dist/cli/index.js"), "trace", "--no-open", "--no-mcp", "--auto-edit",
      "-p", "ollama", "--embedding-provider", "none", "--check", "node --check index.js"], { cwd, env });
    const url = await new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(Error("Studio startup timeout")), 30000);
      server.on("exit", () => { clearTimeout(timer); reject(Error("Studio stopped")); });
      server.stderr.on("data", data => process.stderr.write(data));
      server.stdout.on("data", data => {
        out += data;
        const match = out.match(/http:\/\/\S+#token=\S+/);
        if (match) { clearTimeout(timer); resolve(match[0]); }
      });
    });
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1366, height: 800 } });
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    const button = name => page.getByRole("button", { name });
    const shot = async name => {
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      if (process.env.STUDIO_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
    };
    await page.goto(url);
    await page.getByText("Work in sample-project").waitFor();
    await shot("desktop");
    await button(/Map the architecture/).click();
    assert.match(await page.getByLabel("Message").inputValue(), /entry points/);
    page.once("dialog", d => d.accept("Fix parser"));
    await button("New parallel session").click();
    await page.locator(".taskname").getByText("Fix parser").waitFor();
    const branch = git("worktree", "list", "--porcelain").split("\n").filter(l => l.startsWith("worktree "))[1].slice(9);
    assert.equal(await page.getByLabel("Message").inputValue(), "");
    const file = path.join(branch, "index.js");
    await page.getByLabel("Message").fill("Update the parser export");
    await button("Send").click();
    await page.getByText("Ready for review.").first().waitFor();
    assert.match(fs.readFileSync(file, "utf8"), /exports = ;/);
    await button("Revise in composer").click();
    assert.match(await page.getByLabel("Message").inputValue(), /Check parser exports/);
    await shot("agent");
    await button(/^Review/).click();
    await button("Run checks").click();
    await page.getByText("Checks failed").waitFor();
    assert(await button("Land changes").isDisabled());
    fs.writeFileSync(file, "module.exports = 2;\n");
    await button("Refresh").click();
    await button("Run checks").click();
    await page.getByText("Checks passed").waitFor();
    await shot("review");
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("mobile-review");
    await button("Land changes").click();
    await page.locator(".review").waitFor({ state: "hidden" }).catch(async e => { throw Error(await page.locator(".review").innerText(), { cause: e }); });
    assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 2;\n");
    await page.locator(".taskname").getByText("main").waitFor();
    assert.match(await page.getByLabel("Message").inputValue(), /entry points/);
    await shot("mobile");
    assert.deepEqual(errors, []);
    console.log("Studio review, failure, repair, verification, landing and session drafts passed");
  } finally {
    model.close();
    await browser?.close();
    if (server && server.exitCode === null) {
      const done = once(server, "exit");
      server.kill("SIGINT");
      await done;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
checkStudio().catch(err => { console.error(err); process.exitCode = 1; });
