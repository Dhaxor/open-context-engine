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
  // Same basename and same session label must still yield independent checkouts.
  const second = path.join(root, "other", "sample-project");
  fs.mkdirSync(second, { recursive: true });
  fs.writeFileSync(path.join(second,"second.js"),"module.exports = 0;\n");
  const env = { ...process.env, TMPDIR: root, TEMP: root, TMP: root, HOME: root, USERPROFILE: root };
  // Keep Chromium visible to the CLI despite using an isolated test HOME.
  env.PLAYWRIGHT_BROWSERS_PATH ??= path.dirname(path.dirname(path.dirname(chromium.executablePath())));
  const extras = [];
  const acp = path.join(root,"advisor");
  if (process.platform !== "win32") {
    fs.writeFileSync(acp,`#!/usr/bin/env node
const send=message=>console.log(JSON.stringify({jsonrpc:"2.0",...message}));
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {method,id,params}=JSON.parse(line);
  if(method==="initialize")send({id,result:{protocolVersion:1,agentCapabilities:{}}});
  if(method==="session/new")send({id,result:{sessionId:"sample"}});
  if(method==="session/prompt"){
    const q=params.prompt[0].text;
    const text=q.includes("Connection test")?"OK":q.includes("concrete regressions")?"Independent review complete":
      q.includes("Ready for review.")?"History received":"Fresh ACP response";
    send({method:"session/update",params:{sessionId:"sample",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
    send({id,result:{stopReason:"end_turn"}});
  }
});`,{mode:0o700});
    extras.push("--terminal","--acp",acp);
  }
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  // Exercise the real agent loop with deterministic local streaming responses.
  const replies = [
    ["update-plan", { steps: [{ step: "Check parser exports", status: "in_progress" }] }],
    ["str-replace", { path: "index.js", old_str: "exports = 1;", new_str: "exports = ;" }],
  ];
  let count = 0;
  const prompts = [];
  const model = require("node:http").createServer((req, res) => {
    if (req.url === "/preview") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<meta name="viewport" content="width=device-width"><h1>Local fixture</h1><button onclick="this.textContent=\'Complete\'">Start</button>');
      return;
    }
    let body = "";
    req.on("data", data => { body += data; });
    req.on("end", () => prompts.push(body));
    const call = replies[count++];
    const delta = call ? { tool_calls: [{ id: "call-" + count, index: 0, type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: "Ready for review." };
    const chunk = { choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  let browser, server;
  try {
    fs.writeFileSync(path.join(cwd, "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(cwd,"index.test.js"),"const value = require('./index.js');\n");
    for (const repo of [cwd, second]) {
      git("-C", repo, "init", "-q");
      git("-C", repo, "symbolic-ref", "HEAD", "refs/heads/main");
      git("-C", repo, "config", "user.name", "Test");
      git("-C", repo, "config", "user.email", "test@example.invalid");
      git("-C", repo, "add", ".");
      git("-C", repo, "commit", "-qm", "init");
    }
    const checkout = repo => {
      const entries = git("-C", repo, "worktree", "list", "--porcelain").split("\n")
        .filter(l => l.startsWith("worktree "));
      assert.equal(entries.length, 2, "Expected an isolated checkout for " + repo);
      return entries[1].slice(9);
    };
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    env.OLLAMA_BASE_URL = "http://127.0.0.1:" + model.address().port;
    const launch = async () => {
      server = spawn(process.execPath, [require.resolve("../dist/cli/index.js"), "trace", "--inspect-app", env.OLLAMA_BASE_URL+"/preview", "--no-open", "--no-mcp", "--auto-edit", "--workers","2","--prepare","node --version",...extras,
        "-p", "ollama", "--embedding-provider", "none", "--project", second, "--check", "node --check index.js"], { cwd, env });
      return new Promise((resolve, reject) => {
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
    };
    const runCli = require("node:util").promisify(require("node:child_process").execFile);
    await runCli(process.execPath,[require.resolve("../dist/cli/index.js"), "browser-test",env.OLLAMA_BASE_URL+"/preview","--mobile","--click","Start","--expect","Complete"],{cwd,env});
    const url = await launch();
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
    await page.getByLabel("Project", { exact: true }).waitFor();
    await shot("desktop");
    await button(/^Intelligence$/).click();
    await page.getByLabel("Search projects").fill("second");
    await page.locator(".desk").getByText(/second\.js/).first().waitFor();
    await shot("finder");
    await page.keyboard.press("Escape");
    await button(/^Task queue/).click();
    await page.getByText("0 / 2 workers",{exact:false}).waitFor();
    await button("Close task queue").click();
    await button("Agent hub").click();
    if(extras.length) {
      const row=page.locator(".desk-engine").filter({hasText:"Custom agent"});
      await row.getByRole("button",{name:"Test"}).click();
      await row.getByText(/Connected/).waitFor();
    }
    await shot("agents");
    await page.keyboard.press("Escape");
    if(extras.length) {
      await button("Interactive terminal").click();
      await page.waitForFunction(()=>!document.querySelector(".wb-modal footer button").disabled);
      await page.locator(".xterm-helper-textarea").focus();
      await page.keyboard.type("export TRACE_DESK=retained");
      await page.keyboard.press("Enter");
      await page.waitForFunction(()=>document.querySelector(".xterm-rows").textContent.includes("TRACE_DESK"));
      await shot("terminal");
      await button("Close").first().click();
      await button("Interactive terminal").click();
      await page.waitForFunction(()=>!document.querySelector(".wb-modal footer button").disabled);
      await page.locator(".xterm-helper-textarea").focus();
      await page.keyboard.type('echo test-$TRACE_DESK');
      await page.keyboard.press("Enter");
      await page.waitForFunction(()=>document.querySelector(".xterm-rows").textContent.includes("test-retained"));
      await button("End shell").click();
      await page.locator(".wb-modal").waitFor({state:"hidden"});
      assert.equal(await page.locator(".wb-inspector").count(),1);
    }
    await page.getByLabel("Project", { exact: true }).selectOption("1");
    await page.locator(".taskname").getByText("main").waitFor();
    assert.equal(await page.locator(".wb-inspector").count(),1);
    await page.locator(".wb-inspector > header").getByRole("button",{name:"Files"}).click();
    await button(/second.js/).first().waitFor();
    assert.equal(await page.locator(".wb-file").count(),1);
    page.once("dialog", d => d.accept("Fix parser"));
    await button("New parallel session").click();
    await page.locator(".taskname").getByText("Fix parser").waitFor();
    const secondBranch = checkout(second);
    await page.getByLabel("Project", { exact: true }).selectOption("0");
    await page.getByText("Work in sample-project").waitFor();
    await page.locator(".wb-inspector > header").getByRole("button",{name:"Files"}).click();
    await button("Trace impact of index.js").click();
    await page.getByText("Candidate tests", {exact:false}).waitFor();
    await page.getByLabel("Project note").fill("Keep module exports numeric.");
    await button("Save note").click();
    await page.getByText("Keep module exports numeric.").first().waitFor();
    await shot("impact");
    await page.locator(".wb-root").click();
    await page.locator(".monaco-editor").first().waitFor();
    await shot("editor");
    await page.keyboard.press("Control+End");
    await page.keyboard.type("// local edit");
    await button("Save file").click();
    await page.waitForFunction(() => !document.querySelector(".wb-modal footer button").disabled);
    assert.match(fs.readFileSync(path.join(cwd,"index.js"),"utf8"), /local edit/);
    fs.writeFileSync(path.join(cwd,"index.js"), "module.exports = 1;\n");
    await button("Save file").click();
    await page.locator(".wb-modal").getByText(/changed on disk/).waitFor();
    await page.locator(".wb-modal").getByRole("button",{name:"Close",exact:true}).click();
    await button("Evidence").click();
    await button(/Map the architecture/).click();
    assert.match(await page.getByLabel("Message").inputValue(), /entry points/);
    await button("Toggle command console").click();
    await page.getByLabel("Shell command").fill("node -v");
    await page.locator(".wb-console form button").click();
    await button(/^Yes/).click();
    await page.locator(".wb-console pre").getByText(/v\d+\.\d+/).waitFor();
    await button("Add command tab").click();
    await page.locator(".wb-console pre").getByText(/fresh shell/).waitFor();
    await button("Hide console").click();
    page.once("dialog", d => d.accept("Fix parser"));
    await button("New parallel session").click();
    await page.locator(".taskname").getByText("Fix parser").waitFor();
    const branch = checkout(cwd);
    assert.notEqual(branch, secondBranch);
    assert.equal(fs.readFileSync(path.join(secondBranch, "second.js"), "utf8"), "module.exports = 0;\n");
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
    await page.locator(".review").getByText("Checks passed").waitFor();
    await button("Split").click();
    await page.locator(".wb-split").first().waitFor();
    await shot("review");
    await button("Inline").click();
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("mobile-review");
    await button("Land changes").click();
    await page.locator(".review").waitFor({ state: "hidden" }).catch(async e => { throw Error(await page.locator(".review").innerText(), { cause: e }); });
    assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 2;\n");
    await page.locator(".taskname").getByText("main").waitFor();
    assert.match(await page.getByLabel("Message").inputValue(), /entry points/);
    await shot("mobile");
    await button("Open inspector").click();
    await page.locator(".wb-inspector > header").getByRole("button",{name:"Files"}).click();
    await shot("mobile-files");
    await button("Close inspector").click();
    await page.setViewportSize({ width: 1366, height: 800 });
    replies[count] = ["str-replace", { path: "index.js", old_str: "exports = 2;", new_str: "exports = ;" }];
    replies[count+2] = ["str-replace", { path: "index.js", old_str: "exports = ;", new_str: "exports = 3;" }];
    await button(/^Run task$/).click();
    await page.getByLabel("Goal and plan").fill("Update @index.js to export three");
    await page.locator(".wb-scope summary").click();
    await page.locator(".wb-scope").getByText(/index.js/).first().waitFor();
    if (extras.length) await page.locator('select[name="reviewer"]').selectOption("acp");
    await shot("task-dialog");
    await button("Start task").click();
    await page.locator(".wb-task").getByText(/Checks passed/).first().waitFor({timeout:30000});
    await page.getByText(/Repairs 1\/2/).waitFor();
    assert(prompts.some(p => p.includes("Indexed evidence") && p.includes("index.js")));
    assert(prompts.some(p => p.includes("SyntaxError")));
    await shot("task-complete");
    await button("View task queue").click();
    await page.locator(".board summary").first().click();
    if(extras.length) await page.getByText("Independent review complete").waitFor();
    await page.locator(".board").getByText(/Preparing isolated worktree/).waitFor();
    await page.locator(".board").getByText("Changed files",{exact:true}).waitFor();
    await page.locator(".board").getByText(/~[1-9].* tokens/).waitFor();
    await shot("queue");
    await page.setViewportSize({width:375,height:812});
    await shot("queue-mobile");
    await page.setViewportSize({width:1366,height:800});
    await button("Close task queue").click();
    assert.equal(fs.readFileSync(path.join(cwd,"index.js"),"utf8"),"module.exports = 2;\n");
    await button(/^Review/).click();
    await page.locator(".review").getByText("Checks passed").waitFor();
    assert(await button("Land changes").isEnabled());
    await page.locator(".review").getByRole("button",{name:"Close",exact:true}).first().click();
    await button(/^History$/).click();
    await page.locator(".wb-modal .wb-path").first().click();
    await page.getByText("Ready for review.").first().waitFor();
    if(extras.length){
      await button("Select agent").click();
      await page.locator(".desk-engine").filter({hasText:"Custom agent"}).getByRole("button",{name:"Use"}).click();
      await page.locator(".agent-button").filter({hasText:"Custom agent"}).waitFor();
      await page.getByLabel("Message").fill("Did you receive previous turns?");
      await button("Send").click();
      await page.getByText("History received").waitFor();
      await button("Select agent").click();
      await page.locator(".desk-engine").first().getByRole("button",{name:"Use"}).click();
    }
    await button("Local preview").click();
    await page.getByLabel("Local URL").fill("https://example.org/");
    await page.locator(".wb-preview button").click();
    await page.getByText("Use a local development server on a different port.").waitFor();
    await page.getByLabel("Local URL").fill(new URL(page.url()).origin);
    await page.locator(".wb-preview button").click();
    assert.equal(await page.locator(".wb-modal iframe").count(), 0);
    await page.getByLabel("Local URL").fill(env.OLLAMA_BASE_URL + "/preview");
    await page.locator(".wb-preview button").click();
    await page.frameLocator("iframe").getByText("Local fixture").waitFor();
    await button("Inspect mobile").click();
    await button("Annotate h1 Local fixture").waitFor({timeout:30000}).catch(async err=>{
      console.error(await page.locator(".wb-modal").innerText(),errors);
      await shot("inspect-error");
      throw err;
    });
    await shot("mobile-inspect");
    page.once("dialog",d=>d.accept("Improve heading"));
    await button("Annotate h1 Local fixture").click();
    assert.match(await page.getByLabel("Message").inputValue(),/Improve heading/);
    // The journal can reattach, but must never execute on restart.
    const beforeRestart = count;
    await page.goto("about:blank");
    const done = once(server, "exit");
    server.kill("SIGINT");
    await done;
    await page.goto(await launch());
    await button(/Reattach worktree/).click();
    await button("Resume task").waitFor();
    assert.equal(count, beforeRestart);
    await button(/^Review/).click();
    assert(await button("Land changes").isDisabled());
    await page.keyboard.press("Escape");
    await button("Resume task").click();
    await page.locator(".wb-task summary").filter({hasText:/Checks passed/}).waitFor();
    assert.equal(count, beforeRestart + 1);
    await button(/^Review/).click();
    page.once("dialog",d=>d.accept("Keep the public API stable"));
    await button(/Comment on diff line/).last().click();
    await page.locator(".review").waitFor({state:"hidden"});
    assert.match(await page.getByLabel("Message").inputValue(),/index.js[\s\S]*Keep the public API stable/);
    assert.equal(count,beforeRestart+1);
    await button(/^Review/).click();
    page.once("dialog",d=>d.accept());
    await button("Revert hunk").first().click();
    await page.locator(".review").getByText(/has not changed anything/).waitFor();
    assert(await button("Land changes").isDisabled());
    assert.equal(fs.readFileSync(path.join(checkout(cwd),"index.js"),"utf8"), "module.exports = 2;\n");
    assert.deepEqual(errors, []);
    console.log("Studio projects, editor conflicts, impact, tasks, history, review, failure, repair, verification, landing and session drafts passed");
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
