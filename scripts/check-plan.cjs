// Exercise the actual CLI, planner, ACP subprocess, isolated checkout and checks.
// POSIX only: the ACP fixture is an executable Node script.
const { chromium } = require("playwright");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { once } = require("node:events");

async function checkPlan() {
  if (process.platform === "win32") throw Error("Run the ACP fixture in a POSIX environment.");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-plan-"));
  const cwd = path.join(root, "parser");
  const acp = path.join(root, "tester");
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, GIT_CONFIG_NOSYSTEM: "1" };
  if (process.env.NODE_PATH) env.NODE_PATH = process.env.NODE_PATH;
  env.PLAYWRIGHT_BROWSERS_PATH = require("./browser-cache.cjs")(chromium.executablePath());
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  const parallel = process.env.TRACE_TEST_PARALLEL === "1";
  const conflict = parallel && process.env.TRACE_TEST_CONFLICT === "1";
  const profiles = process.env.TRACE_TEST_PROFILES === "1";
  const plugins = process.env.TRACE_TEST_PLUGINS === "1";
  const catalog = path.join(root, "checks.json");
  const withSkills=plugins&&profiles;
  const publish = version => fs.writeFileSync(catalog, JSON.stringify({format:"trace.market/1",
    skills:[{id:"ledger-tests",version,description:"Exercise the public ledger from a separate client.",skill:{
      name:"Ledger tests",stages:["tests"],text:"Load from the external consumer.",
      references:[{name:"case.md",text:"Fixture C requires two independent imports."}]
    }}],plugins:[{
    id:"release-review",title:"Release review",description:"Keep the patch small and check for unfinished work.",version,
    rules:[{type:"limit",metric:"files",max:6},...(version===2?[{type:"avoid",literals:["FIXME","TODO"]}]:[])]
  }]}));
  if(plugins)publish(1);
  const requests = [];
  const steps = [
    {
      id: "tests",
      title: "Cover the new export",
      role: "tests",
      instruction: "Assert that index.js now returns 2.",
      needs: ["code"],
    },
    {
      id: "code",
      title: "Update the module export",
      role: "implementation",
      instruction: "Change the exported constant in index.js from 1 to 2.",
      needs: [],
    },
  ];
  if (parallel)
    steps.push({
      id: "docs",
      title: "Document the export",
      role: "docs",
      instruction: "Update the example in guide.md to use the new value.",
      needs: ["code"],
    });
  let overlap = false;
  const model = require("node:http").createServer(async (req, res) => {
    let content = "";
    for await (const part of req) content += part;
    const body = JSON.parse(content);
    requests.push(body);
    const planning = body.messages[0].content.includes("Decompose the user goal");
    const edit = !planning && !body.messages.some((m) => m.role === "tool");
    const docs = parallel && !planning && JSON.stringify(body.messages).includes("Current docs step");
    // Each worker waits for the other's first call. A serial implementation
    // cannot produce either edit. Check both private trees before releasing.
    if (docs && edit) {
      fs.writeFileSync(path.join(root, "docs.started"), "");
      for (let i = 0; i < 200 && !fs.existsSync(path.join(root, "tests.started")); i++)
        await new Promise((resolve) => setTimeout(resolve, 100));
      const paths = git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree "))
        .map((l) => l.slice(9));
      overlap =
        fs.existsSync(path.join(root, "tests.started")) &&
        paths.length === 4 &&
        paths
          .slice(1)
          .every((dir) => fs.readFileSync(path.join(dir, "index.js"), "utf8").includes("exports = 2"));
    }
    const delta = planning
      ? { content: JSON.stringify({ steps }) }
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
                    path: docs ? "guide.md" : "index.js",
                    old_str: docs ? "Value 1" : "exports = 1;",
                    new_str: docs ? "Value 2" : "exports = 2;",
                  }),
                },
              },
            ],
          }
        : { content: "Implementation finished. Test the exported value." };
    // The documentation and test workers both change index.test.js, with
    // unrelated hunks. Only the reconstructed combined file should land.
    if (docs && edit) delta.tool_calls.push({
      index: 1, id: "comment", type: "function",
      function: { name: "str-replace", arguments: JSON.stringify({
        path: "index.test.js", old_str: "// Example: 1", new_str: "// Example: 2",
      })},
    });
    if (conflict && docs && edit) delta.tool_calls.push({
      index: 2, id: "overlap", type: "function",
      function: { name: "str-replace", arguments: JSON.stringify({
        path: "index.test.js", old_str: "expected = 1;", new_str: "expected = 3;",
      })},
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: edit ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  let server, browser, page;
  try {
    fs.writeFileSync(
      acp,
      `#!/usr/bin/env node
const send=m=>console.log(JSON.stringify({jsonrpc:"2.0",...m}));
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {method,id,params}=JSON.parse(line);
  if(method==="initialize")send({id,result:{protocolVersion:1,agentCapabilities:{}}});
  if(method==="session/new")send({id,result:{sessionId:"test"}});
  if(method==="session/prompt"){
    const q=params.prompt[0].text;
    const messages=JSON.parse(q.split("\\n").at(-1));
    if(!q.includes("Current tests step"))process.exit(2);
    if(${profiles}&&!q.includes("Check the exported value twice."))process.exit(4);
    if(${profiles}&&/Preserve public exports|exact output example/.test(q))process.exit(5);
    if(${withSkills}&&(!q.includes("Load from the external consumer.")||!q.includes("Fixture C requires two independent imports.")))process.exit(6);
    if(${parallel}){
      const fs=require("node:fs"),dir=require("node:path").dirname(process.argv[1]);
      fs.writeFileSync(dir+"/tests.started","");
      for(let i=0;i<200&&!fs.existsSync(dir+"/docs.started");i++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
      if(!fs.existsSync(dir+"/docs.started"))process.exit(3);
    }else if(!q.includes("Implementation finished."))process.exit(2);
    const text=messages.at(-1).role==="tool" ? "Tests updated." : JSON.stringify({traceTool:"str-replace",arguments:{
      path:"index.test.js",old_str:"expected = 1;",new_str:"expected = 2;"
    }});
    send({method:"session/update",params:{sessionId:"test",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
    send({id,result:{stopReason:"end_turn"}});
  }
});`,
      { mode: 0o700 },
    );
    fs.writeFileSync(path.join(cwd, "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(
      path.join(cwd, "index.test.js"),
      "const expected = 1;\nrequire('node:assert').equal(require('./index'),expected);\n" +
        (parallel ? "// Example: 1\n" : ""),
    );
    fs.writeFileSync(
      path.join(cwd, "preview.html"),
      `<!doctype html>
<meta charset="utf-8"><style>
body{margin:0;background:#faf8f4;color:#202124;padding:6vw;font:20px sans-serif}
button{font:inherit;padding:12px 24px;border-radius:6px;background:#202124;color:white;border:0}
h1{font-size:52px;letter-spacing:-2px;margin:28px 0}
#scale{display:grid;grid-template-columns:1fr 1fr;gap:12px}
#scale div{padding:32px;background:#e9e5df;display:flex;align-items:center;justify-content:space-between}
#scale b{font:56px monospace}
#scale div.active{background:#174a3b;color:white}
#scale div.active:after{content:'Selected'}
</style>
<script>const module={};</script><script src="index.js"></script>
<button onclick="document.querySelector('h1').textContent='Value '+module.exports;document.querySelector('#scale').children[module.exports-1].className='active'">Read value</button>
<h1>Ready</h1><section id="scale"><div><b>01</b></div><div><b>02</b></div></section>`,
    );
    if (parallel) fs.writeFileSync(path.join(cwd, "guide.md"), "Value 1\n");
    git("init", "-q");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    git("config", "user.name", "Test");
    git("config", "user.email", "fixture@example.invalid");
    git("add", ".");
    git("commit", "-qm", "seed");
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    env.OLLAMA_BASE_URL = "http://127.0.0.1:" + model.address().port;
    const launch = async () => {
      server = spawn(
        process.execPath,
        [
          require.resolve("../dist/cli/index.js"),
          "trace",
          "--no-open",
          "--auto-edit",
          ...(parallel ? ["--workers", "2"] : []),
          "--inspect-static",
          "preview.html",
          "--no-mcp",
          "--acp",
          acp,
          ...(plugins?["--plugin-catalog",catalog]:[]),
          "--check",
          "node index.test.js",
          "-p",
          "ollama",
          "--embedding-provider",
          "none",
        ],
        { cwd, env },
      );
      return new Promise((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(() => reject(Error("Startup timeout")), 90000);
        server.once("exit", (code) => {
          clearTimeout(timer);
          reject(Error("Exited " + code));
        });
        server.stdout.on("data", (chunk) => {
          buffer += chunk;
          const found = buffer.match(/http:\/\/\S+#token=\S+/);
          if (found) {
            clearTimeout(timer);
            resolve(found[0]);
          }
        });
      });
    };
    const url = await launch();
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 1366, height: 840 } });
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    const button = (name) => page.getByRole("button", { name, exact: true });
    const shot = async (name) => {
      assert(await page.locator("dialog[open]").last().evaluate((el) => el.scrollWidth <= el.clientWidth));
      if (process.env.STUDIO_SCREENSHOTS)
        await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
    };
    if(profiles)await page.addInitScript({path:require.resolve("axe-core/axe.min.js")});
    const auditProfile=async()=> {
      const violations=await page.evaluate(async()=>{
        const root=document.querySelector(".profile-library")?.closest("dialog")??document.querySelector(".profile-in-use");
        const result=await window.axe.run(root,{runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa"]}});
        return result.violations.map(v=>[v.id,v.nodes.slice(0,3).map(n=>[n.target,n.failureSummary])]);
      });
      assert.deepEqual(violations,[]);
    };
    await page.goto(url);
    if(plugins){
      await button("Plugins").click();
      const market=page.getByRole("dialog",{name:"Plugin marketplace"});
      const install=button("Install and enable");
      await market.getByRole("button",{name:/Source syntax/}).click();
      assert(await install.isDisabled());
      await market.getByLabel(/Changed source paths/).check();
      assert(await install.isEnabled());
      await shot("source-syntax");
      await page.setViewportSize({width:375,height:812});
      await shot("source-syntax-mobile");
      await install.click();
      await market.getByText(/Installed · Run/).waitFor();
      await page.setViewportSize({width:1366,height:840});
      await button("Remove plugin").click();
      await button("Confirm removal").click();
      await market.getByText("0 enabled · 0 installed").waitFor();
      await market.getByRole("button",{name:/Release review/}).click();
      assert(await install.isDisabled());
      await market.getByLabel("File and line counts").check();
      publish(2);
      await install.click();
      await market.getByText(/package changed/).waitFor();
      await button("Refresh catalog").click();
      await market.getByText(/release-review · v2/).waitFor();
      assert.equal(await market.getByLabel("File and line counts").isChecked(),false);
      publish(1);
      await button("Refresh catalog").click();
      await market.getByText(/release-review · v1/).waitFor();
      await market.getByLabel("File and line counts").check();
      await install.click();
      await market.getByText(/Installed · Run/).waitFor();
      publish(2);
      await button("Refresh catalog").click();
      await market.getByText(/v1 → v2/).waitFor();
      await market.getByText(/Installed rules/).click();
      await market.getByLabel("File and line counts").check();
      assert(await button("Update").isDisabled());
      await shot("plugin-update");
      await market.getByLabel(/Added text lines/).check();
      await button("Update").click();
      await market.getByText(/Updated · Run/).waitFor();
      await button("Disable").click();
      await market.getByText(/Disabled · Run/).waitFor();
      await market.getByLabel("File and line counts").check();
      await market.getByLabel(/Added text lines/).check();
      await button("Enable").click();
      await market.getByText(/Enabled · Run/).waitFor();
      await market.getByRole("button",{name:/Test companion/}).click();
      await shot("plugins");
      await page.setViewportSize({width:375,height:812});
      await shot("plugins-mobile");
      await market.getByLabel("Choose plugin").selectOption("change-size");
      await market.getByLabel("File and line counts").check();
      await install.click();
      await market.getByText(/Installed · Run/).waitFor();
      await page.setViewportSize({width:1366,height:840});
      if(withSkills){
        await button("Agent skills").click();
        await market.getByRole("button",{name:/Ledger tests/}).click();
        assert(await button("Install skill").isDisabled());
        await market.getByText("Fixture C requires two independent imports.").waitFor();
        const reviewed=market.getByLabel(/reviewed the complete/);
        const inspect=async label=>{
          await shot(label);
          const issues=await market.evaluate(async el=>{
            const a=await window.axe.run(el,{runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa"]}});
            const overflow=[el,...el.querySelectorAll(".market,section,nav,footer")].filter(node=>node.scrollWidth>node.clientWidth+1);
            return [...a.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]),...overflow.map(n=>n.className)];
          });
          assert.deepEqual(issues,[]);
        };
        await inspect("market-skills");
        await page.setViewportSize({width:320,height:680});
        await market.getByLabel("Choose skill").selectOption("ledger-tests");
        await inspect("market-skills-mobile");
        await reviewed.check();
        await button("Install skill").click();
        await button("Disable skill").click();
        await button("Enable skill").waitFor();
        assert(await button("Enable skill").isDisabled());
        await reviewed.check();
        await button("Enable skill").click();
        await button("Disable skill").waitFor();
        await page.setViewportSize({width:1366,height:840});
      }
      await market.getByRole("button",{name:"Close",exact:true}).click();
      fs.unlinkSync(catalog);
    }
    await button("Run task").click();
    if(plugins) {
      await page.getByText("Project plugins",{exact:true}).waitFor();
      await page.locator("dialog code").filter({hasText:"plugin.release-review.v2"}).waitFor();
    }
    const baseline = git("status", "--porcelain");
    const head = git("rev-parse", "HEAD");
    await page.getByLabel("Goal and plan").fill("Update the module to export two and cover it in tests");
    await page.locator("select[name=planning]").selectOption("plan");
    assert(await page.getByLabel("Review plan before edits").isChecked());
    await page.locator("select[name=tests]").selectOption("acp");
    if (parallel) await page.locator("select[name=width]").selectOption("2");
    await shot("planning");
    if(profiles){
      const load=async (item)=>page.getByLabel("Profile file",{exact:true}).setInputFiles({
        name:"team.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(item))});
      await button("Profiles and skills").click();
      const example=JSON.parse(fs.readFileSync(path.join(__dirname,"../examples/trace-profile.json"),"utf8"));
      await page.getByText("Reuse a task setup",{exact:true}).waitFor();
      await load(example);
      await page.getByText("Lock in the behavior",{exact:true}).waitFor();
      await page.getByText(/Cover the triggering input/).waitFor();
      await auditProfile();
      await button("Install profile").click();
      await button("Use profile").click();
      const delivery=page.getByRole("region",{name:"Skill delivery"});
      await delivery.getByText("regression-cases.md").waitFor();
      assert.equal(await delivery.locator(".skill-scope").count(),5);
      await shot("sample-profile");
      await button("Clear profile").click();
      await button("Profiles and skills").click();
      await button("Remove").click();
      await button("Confirm removal").click();
      await page.getByText("Reuse a task setup",{exact:true}).waitFor();
      assert.equal(requests.length,0);
      console.log("Sample profile installed, applied and removed before dispatch.");
      await button("New profile").click();
      await page.getByLabel("Profile name").fill("Release engineering");
      await page.getByLabel("Markdown file",{exact:true}).setInputFiles({name:"SKILL.md",mimeType:"text/markdown",
        buffer:Buffer.from("---\nname: Contract checks\n---\nCheck the exported value twice.")});
      await page.getByLabel("Instructions 1").waitFor();
      await button("Save profile").click();
      await button("Edit profile").click();
      await button("Add skill").click();
      await page.getByLabel("Skill 2",{exact:true}).fill("Documentation");
      await page.getByLabel("Instructions 2").fill("Keep examples and assertions in sync. Preserve public exports.");
      const scope=page.getByRole("group",{name:"Stages for skill 2"});
      const docsStage=scope.getByRole("button",{name:"Docs",exact:true});
      await docsStage.focus();
      await page.keyboard.press("Space");
      assert(await docsStage.evaluate(el=>el===document.activeElement));
      assert.equal(await docsStage.getAttribute("aria-pressed"),"true");
      assert(await scope.getByRole("button",{name:"Docs",exact:true}).isDisabled());
      await scope.getByRole("button",{name:"Repair",exact:true}).click();
      await scope.getByRole("button",{name:"Repair",exact:true}).click();
      const attach=async (name,text)=>page.getByLabel("Reference for skill 2",{exact:true}).setInputFiles({
        name,mimeType:"text/plain",buffer:Buffer.from(text)});
      await attach("sample.json","invalid json");
      await page.getByRole("alert").filter({hasText:"valid JSON"}).waitFor();
      await attach("example.txt","Example");
      await button("Remove example.txt").click();
      await attach("example.md","Show the exact output example.");
      const reference=page.locator(".skill-reference summary");
      await reference.click();
      await page.getByText("Show the exact output example.",{exact:true}).waitFor();
      const editor=page.getByRole("region",{name:"Edit skill 2"});
      await editor.evaluate(el=>el.scrollIntoView({block:"center"}));
      await auditProfile();
      await shot("skill-stages");
      await page.setViewportSize({width:375,height:812});
      await editor.evaluate(el=>el.scrollIntoView({block:"center"}));
      assert(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth));
      await auditProfile();
      assert(await button("Save changes").evaluate(el=>el.getBoundingClientRect().top===el.closest("footer").querySelector("button").getBoundingClientRect().top));
      await shot("skill-stages-mobile");
      await page.setViewportSize({width:1366,height:840});
      await button("Save changes").click();
      const [download]=await Promise.all([page.waitForEvent("download"),button("Export JSON").click()]);
      const exported=JSON.parse(fs.readFileSync(await download.path(),"utf8"));
      assert.equal(exported.planning.tests,"acp");
      assert.equal(exported.skills.length,2);
      assert.deepEqual(exported.skills[1].stages,["docs"]);
      assert.deepEqual(exported.skills[1].references,[{name:"example.md",text:"Show the exact output example."}]);
      for(const field of ["id","bindings","goal","scheduledAt","token","version","permissions"])assert(!(field in exported));
      await load({...exported,commands:["unexpected"]});
      await page.getByRole("alert").filter({hasText:"Unexpected fields"}).waitFor();
      await load({...exported,name:"Documentation pass",skills:exported.skills.slice(1)});
      await page.getByText("Show the exact output example.",{exact:true}).waitFor();
      await button("Install profile").click();
      await button("Use profile").waitFor();
      await button("Remove").click();
      await button("Confirm removal").click();
      await page.getByText("Release engineering",{exact:true}).waitFor();
      await button("New profile").click();
      await page.getByLabel("Profile name").fill("Contract tests");
      await page.getByLabel("Copy an installed skill").selectOption("0/0");
      await button("Save profile").click();
      await page.locator(".profile-library nav button").filter({hasText:"Release engineering"}).click();
      await page.getByText("Documentation",{exact:true}).waitFor();
      await shot("profiles");
      await page.setViewportSize({width:375,height:812});
      const picker=page.getByLabel("Project profile",{exact:true});
      assert(await picker.evaluate(el=>el.clientWidth>=280));
      await picker.selectOption({label:"Contract tests · 1 skill"});
      assert.equal(await page.locator(".skill-read").count(),1);
      await picker.selectOption({label:"Release engineering · 2 skills"});
      assert.equal(await page.locator(".skill-read").count(),2);
      await shot("profiles-mobile");
      await button("Use profile").click();
      await button("Clear profile").click();
      assert.equal(await page.locator("select[name=tests]").inputValue(),"acp");
      await button("Profiles and skills").click();
      await picker.selectOption({label:"Release engineering · 2 skills"});
      if(withSkills){
        await button("Edit profile").click();
        await page.getByLabel("Add marketplace skill").selectOption("ledger-tests");
        assert.equal(await page.getByLabel("Instructions 3").inputValue(),"Load from the external consumer.");
        await button("Save changes").click();
        await picker.selectOption({label:"Release engineering · 3 skills"});
      }
      await button("Use profile").click();
      await page.setViewportSize({width:1366,height:840});
      await page.getByRole("region",{name:"Skill delivery"}).getByText("example.md").waitFor();
      await auditProfile();
      await shot("profile-active");
      assert.equal(requests.length,0);
    }
    const share=page.getByRole("checkbox",{name:"Approve sharing for this task"});
    if(await share.isVisible()){
      assert(await button("Create plan").isDisabled());
      await share.check();
    }
    await button("Create plan").click();
    await button("Review plan").waitFor();
    await page.getByRole("button", { name: /^Inbox/ }).click();
    await page.getByText("Review proposed task plan").first().click();
    await button("Review plan").click();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].tools, undefined);
    if(profiles) {
      assert.match(JSON.stringify(requests[0]), /Check the exported value twice/);
      const workspace = change => fetch(new URL("/api/workspace",url),{
        method:"POST", headers:{"Content-Type":"application/json",Authorization:"Bearer "+new URL(url).hash.slice(7)},
        body: JSON.stringify({action:"profiles",change})
      });
      const catalog=await (await workspace()).json();
      const {id,version}=catalog.find(x=>x.body.name==="Release engineering");
      const stopped=await workspace({op:"remove",ref:{id,version}});
      assert.equal(stopped.ok,false);
      assert.match((await stopped.json()).error,/Finish or cancel/);
    }
    const worktree = git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree "))[1]
      .slice(9);
    const read = (file) => fs.readFileSync(path.join(worktree, file), "utf8");
    assert.equal(read("index.js"), "module.exports = 1;\n");
    const list = page.locator(".plan-steps li");
    assert.equal(await list.count(), steps.length);
    if (parallel) assert.match(await page.locator(".batch-title").innerText(), /Parallel · 2 workers/);
    assert.match(await list.first().innerText(), /Update the module/);
    assert.match(await list.nth(1).innerText(), /tests · acp · after 1/);
    await shot("plan");
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("plan-mobile");
    await page.getByText("Revise goal or regenerate plan").click();
    await page
      .getByLabel("Revised goal")
      .fill("Update the module to export two and cover it with a regression test.");
    assert(await button("Approve and run").isDisabled());
    await button("Generate new plan").click();
    await page
      .locator(".wb-task")
      .getByText(/regression test/)
      .waitFor({ state: "attached" });
    await button("Review plan").click();
    assert.equal(requests.length, 2);
    assert.equal(read("index.js"), "module.exports = 1;\n");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1366, height: 840 });
    const captureValue = async (value) => {
      await button("Local preview").click();
      await page.getByLabel("Click before capture").fill("Read value");
      await button("Inspect desktop").click();
      const target = button("Annotate h1 Value " + value);
      await target.or(page.locator("dialog [role=alert]")).first().waitFor({ timeout: 45000 });
      if (!(await target.isVisible())) throw Error(await page.locator("dialog [role=alert]").innerText());
      return await page.locator(".desk-capture [role=status]").innerText();
    };
    const firstTree = await captureValue(1);
    assert.match(firstTree, /Tree [0-9a-f]{8}/);
    assert(firstTree.includes(git("rev-parse", "HEAD^{tree}").slice(0, 8)));
    await button("Set baseline").click();
    await page.keyboard.press("Escape");
    await button("Review plan").click();
    await button("Approve and run").click();
    await page.setViewportSize({ width: 1366, height: 840 });
    if (conflict) {
      await button("Resolve edits").waitFor({timeout: 90000});
      await page.getByRole("button", {name:/^Task queue/}).click();
      await button("Resolve edits").click();
      await page.locator(".merge-original").waitFor();
      await page.keyboard.press("Escape");
      await button("Close task queue").click();
      await page.getByRole("button", {name:/^Inbox/}).click();
      await page.locator(".inbox-row").filter({hasText:"Review worker conflict"}).click();
      const pick = page.waitForRequest(r => r.url().includes("/api/workspace") &&
        r.method()==="POST" && r.postDataJSON().action==="worker-conflict");
      await button("Resolve edits").click();
      const {id,conflictTicket}=(await pick).postDataJSON();
      const replay = async choices => {
        const response = await fetch(new URL("/api/sessions",url),{
          method:"POST", headers:{"Content-Type":"application/json",Authorization:"Bearer "+new URL(url).hash.slice(7)},
          body: JSON.stringify({action:"task",control:"resolve-conflict",id,conflictTicket,choices})
        });
        assert.equal(response.status,409);
      };
      await replay(["arbitrary text"]);
      assert(await button("Review result").isDisabled());
      const right=page.locator(".merge-choices button").filter({hasText:"expected = 2;"});
      await right.click();
      await shot("conflict");
      await page.setViewportSize({ width:375, height:812 });
      await shot("conflict-mobile");
      await button("Review result").click();
      const combined=await page.locator(".merge-body pre").innerText();
      assert.match(combined,/expected = 2/);
      assert.match(combined,/Example: 2/);
      assert.doesNotMatch(combined,/expected = 3/);
      await button("Back to edits").click();
      assert.equal(await right.getAttribute("aria-pressed"),"true");
      await page.setViewportSize({width:1366,height:840});
      await button("Review result").click();
      await shot("conflict-result");
      assert.match(read("index.test.js"),/expected = 1/);
      assert.match(read("guide.md"),/Value 1/);
      await button("Use resolution").click();
      await page.locator(".merge-body").waitFor({state:"detached"});
      await replay(["base"]);
    }
    await page
      .locator(".wb-task > div > details > summary")
      .filter({ hasText: /Checks passed|blocked/ })
      .waitFor({ timeout: 90000 });
    assert.match(await page.locator(".wb-task > div > details > summary").innerText(), /Checks passed/);
    if(plugins){
      await button(/^Review( · [0-9]+)?$/).click();
      await page.locator(".review").getByText("Checks passed").waitFor();
      await page.locator(".review summary").filter({hasText:"plugin.release-review.v2"}).waitFor();
      await page.locator(".review summary").filter({hasText:"plugin.change-size.v1"}).waitFor();
      await page.locator(".review").getByRole("button",{name:"Close",exact:true}).first().click();
    }
    assert.equal(requests.length, parallel ? 6 : 4);
    assert.match(read("index.js"), /exports = 2/);
    assert.match(read("index.test.js"), /expected = 2/);
    if (parallel) {
      assert(overlap, "Workers did not overlap on isolated trees");
      assert.match(read("guide.md"), /Value 2/);
      assert.match(read("index.test.js"), /Example: 2/);
      assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 2);
    }
    assert.equal(git("status", "--porcelain"), baseline);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 1;\n");
    assert.match(fs.readFileSync(path.join(cwd, "index.test.js"), "utf8"), /expected = 1/);
    const secondTree = await captureValue(2);
    assert.notEqual(firstTree, secondTree);
    await button("Compare captures").click();
    const comparison = page.getByRole("slider", { name: "Compare before and after" });
    await comparison.press("ArrowRight");
    assert.equal(await comparison.inputValue(), "51");
    assert.notEqual(
      await page.getByAltText("Before changes").getAttribute("src"),
      await page.getByAltText("App snapshot").getAttribute("src"),
    );
    await shot("tree-compare");
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("tree-compare-mobile");
    await page.setViewportSize({ width: 1366, height: 840 });
    await button("Finish comparison").click();
    page.once("dialog", (d) => d.accept("Check the displayed value"));
    await button("Annotate h1 Value 2").click();
    const draft = await page.getByRole("textbox", { name: "Message", exact: true }).inputValue();
    assert.match(draft, /preview.html · tree [0-9a-f]{40,64} · after clicking Read value/);
    assert.match(draft, /Check the displayed value/);
    await button("Plan · " + steps.length + "/" + steps.length).click();
    assert(secondTree.includes((await page.locator(".plan-branch").innerText()).split("tree ")[1]));
    await shot("plan-done");
    await button("Done").click();
    await button("Review rollback").click();
    assert.equal(await page.locator(".rollback-files li").count(), steps.length);
    await shot("rollback");
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("rollback-mobile");
    await button("Keep changes").click();
    assert.match(read("index.js"), /exports = 2/);
    if (!process.env.TRACE_TEST_LIVE_ROLLBACK) {
      await page.setViewportSize({ width: 1366, height: 840 });
      const restart = async () => {
        await page.goto("about:blank");
        const exit = once(server, "exit");
        server.kill("SIGKILL");
        await exit;
        await page.goto(await launch());
        await page.getByText("Reattach worktree", { exact: true }).click();
        await page.locator(".wb-task > div > details > summary").filter({ hasText: "paused" }).waitFor();
      };
      const prior = read("index.js");
      fs.writeFileSync(path.join(worktree, "index.js"), "// someone else's edit\n");
      await restart();
      assert.equal(await button("Review rollback").count(), 0);
      assert.match(read("index.js"), /someone else's edit/);
      fs.writeFileSync(path.join(worktree, "index.js"), prior);
      await restart();
      if(plugins){
        await button("Plugins").click();
        const market=page.getByRole("dialog",{name:"Plugin marketplace"});
        await market.getByText("2 enabled · 2 installed").waitFor();
        await market.getByText(/Local catalog unavailable/).waitFor();
        await market.getByRole("button",{name:/Release review/}).click();
        await market.getByText(/release-review · v2/).waitFor();
        await button("Remove plugin").click();
        await button("Confirm removal").click();
        await market.getByText("1 enabled · 1 installed").waitFor();
        await market.getByRole("button",{name:"Close",exact:true}).click();
      }
      await button("Review rollback").click();
      await page.getByText(/Recovered after restart/).waitFor();
      assert.equal(await page.locator(".rollback-files li").count(), steps.length);
      assert(
        (await page.locator("dialog").innerText()).includes(git("rev-parse", "HEAD^{tree}").slice(0, 8)),
      );
      await shot("rollback-recovered");
      await page.setViewportSize({ width: 375, height: 812 });
      await shot("rollback-recovered-mobile");
      await button("Keep changes").click();
      assert.match(read("index.js"), /exports = 2/);
      assert.equal(requests.length, parallel ? 6 : 4);
    }
    await button("Review rollback").click();
    const saved = read("index.js");
    fs.writeFileSync(path.join(worktree, "index.js"), "// manual change\n");
    await button("Roll back task").click();
    await page
      .locator("dialog [role=alert]")
      .filter({ hasText: /changed since verification/ })
      .waitFor();
    assert.match(read("index.js"), /manual change/);
    assert.match(read("index.test.js"), /expected = 2/);
    fs.writeFileSync(path.join(worktree, "index.js"), saved);
    await button("Roll back task").click();
    await page
      .locator(".wb-task > div > details > summary")
      .filter({ hasText: /original Git tree verified/ })
      .waitFor();
    assert.equal(read("index.js"), "module.exports = 1;\n");
    if (parallel) {
      assert.match(read("guide.md"), /Value 1/);
      assert.match(read("index.test.js"), /Example: 1/);
    }
    assert.match(read("index.test.js"), /expected = 1/);
    assert.equal(git("status", "--porcelain"), baseline);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(requests.length, parallel ? 6 : 4);
    await page.setViewportSize({ width: 1366, height: 840 });
    await page
      .locator(".notice")
      .filter({ hasText: /Original Git tree verified/ })
      .getByRole("button", { name: "Dismiss" })
      .click();
    assert.equal(
      await page
        .locator(".notice")
        .filter({ hasText: /changed since verification/ })
        .count(),
      0,
    );
    if(profiles)assert.match(await page.locator(".wb-task").textContent(),/Profile · Release engineering/);
    const reportResponse=profiles&&page.waitForResponse(r=>r.url().includes("/api/workspace")&&
      r.request().method()==="POST" && r.request().postDataJSON().action==="reports");
    await button("Task reports").click();
    if(reportResponse){
      const result=await (await reportResponse).json();
      assert.equal(result.reports[0]?.profile?.name,"Release engineering");
      assert.doesNotMatch(JSON.stringify(result),/Check the exported value twice/);
    }
    if(profiles){
      const picker=page.getByLabel("Profile version",{exact:true});
      await picker.selectOption({index:1});
      assert.match(await page.locator(".report-profile").innerText(),/1 task · 1 rolled back/);
      await page.getByText("Skills · Contract checks · Documentation"+(withSkills?" · Ledger tests":""),{exact:true}).waitFor();
    }
    const group = page.locator(".agent-stats button").filter({ hasText: "Plan · trace + acp" });
    await group.click();
    await page.locator(".run-report summary").filter({ hasText: "Plan · trace + acp" }).click();
    await page.locator(".run-report").getByText("Rolled back", { exact: true }).waitFor();
    await page
      .locator(".run-report")
      .getByText(/planner · 2 calls/)
      .waitFor();
    await page
      .locator(".run-report")
      .getByText(/tests · 2 calls/)
      .waitFor();
    if (process.env.STUDIO_SCREENSHOTS)
      await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, "plan-report.png") });
    if(profiles) {
      await page.locator(".run-report p").filter({hasText:"Profile · Release engineering"}).waitFor();
      let docsDelivered=0;
      for(const req of requests){
        const messages=JSON.stringify(req.messages);
        assert.match(messages,/Check the exported value twice/);
        assert.doesNotMatch(messages,/external consumer|two independent imports/);
        if(messages.includes("Current docs step")){
          assert.match(messages,/Preserve public exports/);
          assert.match(messages,/exact output example/);
          docsDelivered++;
        } else assert.doesNotMatch(messages,/Preserve public exports|exact output example/);
      }
      if(parallel)assert(docsDelivered>0);
      console.log("Role-specific skill and reference delivery passed.");
      console.log("Profile export, import, update, removal, copy, planning and specialist delivery passed.");
    }
    assert.deepEqual(errors, []);
    console.log(
      conflict
        ? "Resolved overlapping worker edits, preserved independent edits, verified the result and rolled back."
        : parallel
        ? "Parallel ACP and native model steps overlapped on isolated Git trees, integrated four edits across three files including a shared file, passed verification and rolled back."
        : "Reviewed, revised and ran a plan with a real ACP handoff, two isolated edits, a passing check, revision-bound visual comparison and verified rollback.",
    );
  } catch (error) {
    if (page) console.error((await page.locator(".wb-task,.report-profile,dialog[open] [role=alert]").allInnerTexts()).join("\n").slice(-520));
    throw error;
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
checkPlan().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
