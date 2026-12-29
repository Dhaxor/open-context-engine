// Offline process-level regression test. Run after npm run build.
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: wait } = require("node:timers/promises");

const exec = require("node:util").promisify(require("node:child_process").execFile);
async function check(routines, { phonePort, phoneOrigin, editAt, feed, pricing, arrange, checkArgs, modelReply } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "trace-restart-"));
  const cwd = path.join(home, "repo");
  fs.mkdirSync(cwd);
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    PATHEXT: process.env.PATHEXT,
    ComSpec: process.env.ComSpec,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "appdata"),
    LOCALAPPDATA: path.join(home, "local"),
    XDG_CONFIG_HOME: path.join(home, "xdg"),
    TMP: home,
    TEMP: home,
    TMPDIR: home,
    GIT_CONFIG_NOSYSTEM: "1",
    ...(feed?.mock?{OCE_LINEAR_ACCESS_TOKEN:"mock-linear-only",OCE_JIRA_ACCESS_TOKEN:"mock-jira-only"}:{}),
  };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  let calls = 0,
    child,
    url,
    hold = false;
  const model = http.createServer(async (req, res) => {
    let input = "";
    if (editAt) {
      req.setEncoding("utf8");
      for await (const chunk of req) input += chunk;
    } else req.resume();
    calls++;
    if (hold) return;
    const edit = editAt ? editAt(calls, JSON.parse(input)) : routines ? calls % 2 === 1 : calls === 1;
    const delta =
      Array.isArray(edit) ? {tool_calls:edit.map((name,index)=>({index,id:"call"+calls+"-"+index,type:"function",function:{name,arguments:"{}"}}))} :
      edit === "inspect"
        ? { tool_calls: [{ index: 0, id: "read", type: "function",
            function: { name: "read-file", arguments: JSON.stringify({ path: "index.js" }) } }] }
        : edit
        ? {
            tool_calls: [
              {
                index: 0,
                id: "edit",
                type: "function",
                function: {
                  name: "str-replace",
                  arguments: JSON.stringify({
                    path: "index.js",
                    old_str: "exports = 1;",
                    new_str: routines && calls===5?"exports = ;":"exports = 2;",
                  }),
                },
              },
            ],
          }
        : { content: "Ready for review." };
    const chunk = { usage:{prompt_tokens:20,completion_tokens:10}, choices: [{ index: 0, delta, finish_reason: edit ? "tool_calls" : "stop" }] };
    if (modelReply) return modelReply(calls, res, chunk);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  const clock = path.join(home, "fixture-clock.cjs");
  fs.writeFileSync(clock, "const now = Date.now; Date.now = () => now() + 7200000;");
  async function launch(overdue = false) {
    child = spawn(
      process.execPath,
      [
        ...(overdue ? ["--require", clock] : []),
        ...(feed?.mock ? ["--require",feed.mock]:[]),
        require.resolve("../dist/cli/index.js"),
        "trace",
        routines||process.env.STUDIO_SCREENSHOTS?"--no-open":"--headless",
        ...(pricing ? ["--tool-rates",pricing.rates]:["--no-mcp"]),
        ...(phonePort ? ["--phone-port", String(phonePort)] : ["--auto-edit"]),
        ...(phoneOrigin ? ["--phone-origin", phoneOrigin] : []),
        "--resume-scheduled",
        ...(feed?["--gitlab-issues",feed.id]:[]),
        ...(feed?.mock?["--issue-comments","--linear-issues",feed.team,"--jira-issues",feed.team+"/APP"]:[]),
        "--llm-model", "fixture:fast",
        "--rates", "trace=1=3,trace:ollama:fixture:fast=4=7,ollama=1=3",
        "--daily-usd", "2", "--reserve-usd", "0.25", "--reserve-models", "trace:ollama:fixture:fast=0.42,trace:ollama:fixture:deep=0.85",
        ...(checkArgs ?? ["--check", "node --check index.js"]),
        "-p",
        "ollama",
        "--embedding-provider",
        "none",
      ],
      { cwd, env },
    );
    child.stderr.on("data", (d) => process.stderr.write(d));
    url = await new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(Error("Trace startup timeout")), 90000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(Error("Trace stopped: " + code));
      });
      child.stdout.on("data", (d) => {
        out += d;
        const match = out.match(/http:\/\/\S+#token=\S+/);
        if (match) {
          clearTimeout(timer);
          resolve(new URL(match[0]));
        }
      });
    });
  }
  async function crash() {
    if (child && child.exitCode === null && !child.signalCode) {
      const stopped = once(child, "exit");
      child.kill("SIGKILL");
      await stopped;
    }
  }
  async function spend(){
    const response=await fetch(new URL("/api/workspace",url),{
      method:"POST", headers:{"Content-Type":"application/json",Authorization:"Bearer "+url.hash.slice(7)},
      body:JSON.stringify({action:"reports"})
    });
    assert(response.ok);
    return (await response.json()).spending;
  }
  async function sessions(data) {
    const response = await fetch(new URL("/api/sessions", url), {
      method: data ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + url.hash.slice(7) },
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(90000),
    });
    const body = await response.json();
    assert(response.ok, body.error || "Session request failed");
    return body;
  }
  async function schedule(title, delay, repeat) {
    const entry = await sessions({ action: "create", title });
    assert.equal(entry.status, "ready", entry.error);
    const result = await sessions({
      action: "task",
      control: "start",
      id: entry.id,
      goal: title,
      scheduledAt: Date.now() + delay,
      repeat,
      durable: true,
    });
    const task = result.tasks.find((t) => t.session === entry.id);
    assert.equal(task.stage, "queued");
    assert(task.durable);
    return task;
  }
  async function until(fn) {
    const end = Date.now() + 90000;
    while (Date.now() < end) {
      if (await fn()) return;
      await wait(300);
    }
    throw Error("Task timed out");
  }
  try {
    fs.writeFileSync(path.join(cwd, "index.js"), "module.exports = 1;\n");
    arrange?.({cwd,home,env});
    git("init", "-q");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "test@example.invalid");
    git("add", ".");
    git("commit", "-qm", "fixture");
    if(pricing){
      fs.mkdirSync(path.join(home,".open-context"),{recursive:true});
      fs.writeFileSync(path.join(home,".open-context","config.json"),JSON.stringify({
        mcpServers:{docs:{command:process.execPath,args:[pricing.script,"--fixture",path.join(home,"dispatches")]}}
      }));
    }
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    env.OLLAMA_BASE_URL = "http://127.0.0.1:" + model.address().port;
    await launch();
    if(routines)return await routines({address:()=>url,git,sessions,launch,crash,calls:()=>calls,cwd,
      stop:async()=>{const exit=once(child,"exit");child.kill("SIGTERM");return (await exit)[0];},
      home, env, schedule, until, spend, useAddress: address=>{ url=new URL(address); }});
    const scheduled = await schedule("Update the export", 10000, { hours: 1, remaining: 1 });
    await crash();
    assert.equal(calls, 0);
    await launch();
    await until(async () => {
      const task = (await sessions()).tasks.find((t) => t.id === scheduled.id);
      if (["blocked", "paused", "cancelled"].includes(task.stage)) throw Error(task.detail);
      return task.stage === "queued" && task.monitoring && task.durable;
    });
    await crash();
    await launch(true);
    await until(async () => {
      const task = (await sessions()).tasks.find(t => t.id === scheduled.id);
      if (["blocked", "paused", "cancelled"].includes(task.stage)) throw Error(task.detail);
      return task.stage === "ready" && task.attempts.length === 2;
    });
    assert.equal(calls, 2);
    const totals=await spend();
    assert.equal(totals.perCall,0.25);
    assert.equal(totals.spent, 2 * (20*4 + 10*7) / 1e6);
    assert.deepEqual(totals.overrides, [{key:"trace:ollama:fixture:fast",usd:0.42},{key:"trace:ollama:fixture:deep",usd:0.85}]);
    assert.equal(totals.held,0);
    assert.equal(totals.unknown,false);
    assert.equal(
      fs.readFileSync(path.join(scheduled.workspace, "index.js"), "utf8"),
      "module.exports = 2;\n",
    );
    assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 1;\n");
    console.log("Recovered one edit and its overdue follow-up check without repeating the model call.");
    await crash();
    await launch();
    hold = true;
    const started = await schedule("Investigate the export", 5000);
    await until(() => calls === 3);
    const interrupted=await spend();
    assert.equal(interrupted.held,0.42);
    assert.deepEqual(interrupted.reservations, [totals.overrides[0]]);
    if(process.env.STUDIO_SCREENSHOTS){
      const browser=await require("playwright").chromium.launch();
      try {
        const page=await browser.newPage({viewport:{width:1366,height:840}});
        await page.goto(url.href);
        await page.getByRole("button",{name:"Task reports",exact:true}).click();
        const panel=page.getByLabel("Project task spending");
        await panel.getByText(/0.4200 reserved/).waitFor();
        await panel.getByText(/0.25 per request by default/).waitFor();
        await panel.getByLabel("Outstanding reservations").getByText("trace:ollama:fixture:fast").waitFor();
        await panel.getByText(/Reservation overrides/).click();
        await panel.getByLabel("Reserved per request").getByText("$0.4200").waitFor();
        const report = page.locator(".run-report").first();
        await report.locator("summary").first().click();
        await report.getByLabel("Spend by model").getByText("$0.0003").waitFor();
        for(const width of [1366,375]){
          await page.setViewportSize({width,height:840});
          await panel.scrollIntoViewIfNeeded();
          await panel.getByLabel("Reserved per request").getByText("$0.8500").waitFor();
          assert(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth));
          await page.screenshot({path:path.join(process.env.STUDIO_SCREENSHOTS,width===375?"reserved-mobile.png":"reserved.png")});
          await report.getByLabel("Spend by model").scrollIntoViewIfNeeded();
          assert(await report.evaluate(el=>el.scrollWidth<=el.clientWidth));
          await page.screenshot({path:path.join(process.env.STUDIO_SCREENSHOTS,width===375?"charges-mobile.png":"charges.png")});
        }
      }finally{await browser.close();}
    }
    await crash();
    await launch();
    const remaining=await spend();
    assert.equal(remaining.held,remaining.day===interrupted.day?0.42:0);
    console.log("Reservation settled on response and survived interruption until UTC rollover.");
    const rows = (await sessions()).tasks;
    assert.equal(rows.find((t) => t.id === started.id).stage, "paused");
    assert(!rows.some((t) => t.durable));
    await wait(1000);
    assert.equal(calls, 3);
    console.log("The completed edit and interrupted model call were not replayed.");
    await crash();
    const cli = (...args) =>
      exec(process.execPath, [require.resolve("../dist/cli/index.js"), "trace", ...args], {
        cwd,
        env,
        timeout: 140000,
      }).then((result) => result.stdout.trim());
    const service = (action) => cli("--service", action);
    const background = () =>
      cli(
        "--background",
        "--headless",
        "--no-mcp",
        "--auto-edit",
        "--resume-scheduled",
        "--check",
        "node --check index.js",
        "-p",
        "ollama",
        "--embedding-provider",
        "none",
      );
    assert.match(await service("status"), /stopped/);
    try {
      const result = await background();
      assert(!result.includes("#token="));
      const pid = Number(result.match(/PID (\d+)/)?.[1]);
      assert(pid > 1);
      assert.match(await service("status"), new RegExp("PID " + pid + ", restarts 0"));
      await assert.rejects(background(), /already owns/);
      const studio = path.join(home, ".open-context", "studio");
      const record = path.join(studio, fs.readdirSync(studio)[0], "service", "instance");
      const id = fs.readFileSync(record,"utf8").split(" ")[0];
      const address = process.platform === "win32" ? "\\\\.\\pipe\\trace-"+id : "/tmp/trace-"+id+"/control";
      const socket = require("node:net").createConnection(address);
      await once(socket,"connect");
      let received = 0;
      socket.on("data", data => {received+=data.length;});
      socket.on("error", () => {});
      const closed = new Promise(resolve => socket.once("close",resolve));
      socket.setTimeout(5000,()=>socket.destroy());
      socket.write("url\n");
      await closed;
      assert.equal(received,0,"Control requests require the private instance record");
      url = new URL(await service("url"));
      assert((await sessions()).resumeScheduled);
      const prior = url.href;
      const t = await schedule("Resume under supervisor", 300000);
      process.kill(pid, "SIGKILL");
      await until(async () => /restarts 1/.test(await service("status")));
      url = new URL(await service("url"));
      assert(url.href !== prior);
      const recovered = (await sessions()).tasks.find((row) => row.id === t.id);
      assert(recovered.attached && recovered.durable && recovered.stage === "queued");
      await sessions({ action: "task", control: "cancel", id: t.id });
      assert.equal(calls, 3);
    } finally {
      assert.match(await service("stop"), /stopped/);
    }
    assert.match(await service("status"), /stopped/);
    await assert.rejects(fetch(new URL("/health", url)));
    console.log("Supervisor enforced exclusive ownership, recovered a waiting task and stopped cleanly.");
  } finally {
    await crash();
    model.closeAllConnections();
    model.close();
    fs.rmSync(home, { force: true, recursive: true, maxRetries: 3 });
  }
}
module.exports=check;
if(require.main===module)check().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
