// POSIX fixture. Local Git, a fake gh on PATH and a loopback model.
// No Git remote or external account is used.
const { chromium } = require("playwright");
const { spawn, execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { once } = require("node:events");
async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-ci-"));
  const cwd = path.join(root, "sample");
  const state = path.join(root, "ci.json");
  const env = {
    HOME: root,
    TMPDIR: root,
    USERPROFILE: root,
    TMP: root,
    TEMP: root,
    PATH: root + path.delimiter + process.env.PATH,
    GH_STATE: state,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
  const prompts = [];
  const model = require("node:http").createServer((req, res) => {
    let raw = "";
    req.on("data", (s) => (raw += s));
    req.on("end", () => {
      prompts.push(raw);
      const call = prompts.length === 1;
      const delta = call
        ? {
            tool_calls: [
              {
                id: "fix",
                index: 0,
                type: "function",
                function: {
                  name: "str-replace",
                  arguments: JSON.stringify({
                    path: "index.js",
                    old_str: "exports = ;",
                    new_str: "exports = 4;",
                  }),
                },
              },
            ],
          }
        : { content: "Fixed the missing expression." };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        "data: " +
          JSON.stringify({ choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] }) +
          "\n\ndata: [DONE]\n\n",
      );
    });
  });
  let browser, page, server;
  try {
    git("init", "-q");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    const file = path.join(cwd, "index.js");
    fs.writeFileSync(file, "module.exports = 1;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-qb", "feature");
    fs.writeFileSync(file, "module.exports = ;\n");
    git("commit", "-qam", "feature");
    const head = git("rev-parse", "HEAD");
    git("checkout", "main");
    const report = (status = "IN_PROGRESS", sha = head) =>
      fs.writeFileSync(
        state,
        JSON.stringify({
          number: 31,
          title: "Change the parser",
          headRefName: "feature",
          headRefOid: sha,
          baseRefName: "main",
          baseRefOid: base,
          isCrossRepository: false,
          state: "OPEN",
          statusCheckRollup: [
            {
              name: "Syntax · untrustedRemoteLabel",
              status: status === "IN_PROGRESS" ? status : "COMPLETED",
              conclusion: status === "IN_PROGRESS" ? "" : status,
            },
          ],
        }),
      );
    report();
    fs.writeFileSync(
      path.join(root, "gh"),
      `#!/usr/bin/env node
const args=process.argv.slice(2);
const pr=JSON.parse(require("node:fs").readFileSync(process.env.GH_STATE,"utf8"));
if(!args.includes("fixture/sample"))process.exit(1);
if(args[0]==="issue")console.log("[]");
else if(args[1]==="list")console.log(JSON.stringify([pr]));
else if(args[1]==="view"&&args[2]==="31") {
  const fs = require("node:fs"), hold = process.env.GH_STATE+".hold";
  const deadline = Date.now()+20000;
  function respond(){
    if(!fs.existsSync(hold)) return console.log(JSON.stringify(pr));
    if(Date.now()>=deadline) process.exit(1);
    fs.writeFileSync(hold+".started","waiting");
    setTimeout(respond,100);
  }
  respond();
}
else process.exit(1);`,
      { mode: 0o700 },
    );
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    env.OLLAMA_BASE_URL = "http://127.0.0.1:" + model.address().port;
    server = spawn(
      process.execPath,
      [
        require.resolve("../dist/cli/index.js"),
        "trace",
        "--git",
        "--github",
        "fixture/sample",
        "--no-open",
        "--no-mcp",
        "--auto-edit",
        "-p",
        "ollama",
        "--embedding-provider",
        "none",
        "--check",
        "node --check index.js",
      ],
      { cwd, env },
    );
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Startup timeout")), 60000);
      let buf = "";
      server.once("exit", () => {
        clearTimeout(timer);
        reject(Error("Studio process ended"));
      });
      server.stdout.on("data", (s) => {
        buf += s;
        const found = buf.match(/http:\/\/\S+#token=\S+/);
        if (found) {
          clearTimeout(timer);
          resolve(found[0]);
        }
      });
      server.stderr.on("data", (s) => process.stderr.write(s));
    });
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 1366, height: 840 } });
    page.setDefaultTimeout(35000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const button = (name) => page.getByRole("button", { name, exact: true });
    const click = (name) => button(name).click();
    const shot = async (name) => {
      assert(await page.locator("dialog[open]").evaluate((e) => e.scrollWidth <= e.clientWidth));
      if (process.env.STUDIO_SCREENSHOTS)
        await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
    };
    await page.goto(url);
    await click("GitHub");
    const inspect = async () => {
      const row = page.locator(".desk details").filter({ hasText: "Change the parser" });
      await row.waitFor();
      if (!(await row.evaluate((e) => e.open))) await row.locator("summary").click();
      await click("Watch CI");
      await button("Start watch").waitFor();
    };
    await inspect();
    await click("Start watch");
    await page.getByText("Waiting for checks to finish", { exact: true }).waitFor();
    // Hold gh in the middle of a manual poll. Stopping must work before
    // the response returns, and the late result cannot revive the watch.
    const hold = state + ".hold";
    fs.writeFileSync(hold, "");
    try {
      await click("Check now");
      for (let i = 0; i < 100 && !fs.existsSync(hold + ".started"); i++)
        await new Promise((resolve) => setTimeout(resolve, 100));
      assert(fs.existsSync(hold + ".started"));
      assert(await button("Stop watch").isEnabled());
      await click("Stop watch");
      await page.getByText("Stopped by user", { exact: true }).waitFor({ timeout: 8000 });
    } finally {
      fs.rmSync(hold, { force: true });
    }
    const authorize = async () => {
      const checkbox = page.getByLabel("Repair a failure locally");
      assert.equal(await checkbox.isChecked(), false);
      await checkbox.check();
      assert(await button("Watch and repair").isDisabled());
      await page.getByLabel("Confirm head commit").fill(head.slice(0, 8));
    };
    await inspect();
    await authorize();
    await shot("ci-repair");
    await page.setViewportSize({ width: 375, height: 812 });
    assert(await button("Watch and repair").evaluate((e) => e.getBoundingClientRect().bottom <= innerHeight));
    await shot("ci-repair-mobile");
    await page.setViewportSize({ width: 1366, height: 840 });
    report("FAILURE", "b".repeat(40));
    await click("Watch and repair");
    await page.getByText("Pull request changed. Review the new head and base.", { exact: true }).waitFor();
    assert.equal(prompts.length, 0);
    assert.equal(git("worktree", "list", "--porcelain").split("worktree ").length, 2);
    report();
    await click("Refresh checks");
    await page
      .locator(".desk details")
      .filter({ hasText: "Change the parser" })
      .getByText(/IN_PROGRESS/)
      .waitFor({ state: "attached" });
    await inspect();
    await authorize();
    await click("Watch and repair");
    await page.getByText("Waiting for checks to finish", { exact: true }).waitFor();
    await shot("ci-watching");
    report("FAILURE");
    await click("Check now");
    await click("Open repair task");
    await page
      .locator(".wb-task > div > details > summary")
      .filter({ hasText: /Checks passed/ })
      .waitFor();
    assert.equal(prompts.length, 2);
    assert(prompts[0].includes("SyntaxError"));
    assert(!prompts.join("").includes("untrustedRemoteLabel"));
    assert.equal(git("rev-parse", "HEAD"), base);
    assert.equal(git("rev-parse", "feature"), head);
    assert.equal(fs.readFileSync(file, "utf8"), "module.exports = 1;\n");
    const checkout = git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((r) => r.startsWith("worktree "))[1]
      .slice(9);
    assert.equal(git("-C", checkout, "rev-parse", "HEAD"), head);
    assert.equal(fs.readFileSync(path.join(checkout, "index.js"), "utf8"), "module.exports = 4;\n");
    await page.getByRole("button", { name: /^Review( · [0-9]+)?$/ }).click();
    await page.locator(".review").getByText("Checks passed").waitFor();
    assert.equal(await button("Land changes").count(), 0);
    assert.equal(await button("Open draft PR").count(), 0);
    await page.keyboard.press("Escape");
    await click("Review rollback");
    await click("Roll back task");
    await page.locator(".wb-task > div > details > summary").filter({ hasText: "original Git tree verified" }).waitFor();
    assert.equal(fs.readFileSync(path.join(checkout, "index.js"), "utf8"), "module.exports = ;\n");
    assert.deepEqual(errors, []);
    console.log(
      "CI watch, cancellation, moved PR rejection, isolated local reproduction, bounded repair, review and rollback passed.",
    );
  } catch (e) {
    if (page)
      console.error((await page.locator("dialog[open],.wb-task").allInnerTexts()).join("\n").slice(-1100));
    throw e;
  } finally {
    await browser?.close();
    if (server && server.exitCode === null && server.signalCode === null) {
      const done = once(server, "exit");
      server.kill("SIGTERM");
      await done;
    }
    model.closeAllConnections();
    model.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
