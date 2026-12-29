// Run after npm run build with Playwright, Chromium and axe-core installed.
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
  env.PLAYWRIGHT_BROWSERS_PATH = require("./browser-cache.cjs")(chromium.executablePath());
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
  // Node terminates a Windows child immediately on kill("SIGINT"). Use the
  // production supervisor channel there so restart verifies a clean journal close.
  const supervised = process.platform === "win32";
  function requestStop() {
    if (supervised && server.connected) server.send("stop", () => {});
    else server.kill("SIGINT");
  }
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  // Exercise the real agent loop with deterministic local streaming responses.
  const replies = [
    ["update-plan", { steps: [{ step: "Check parser exports", status: "in_progress" }] }],
    ["str-replace", { path: "index.js", old_str: "exports = 1;", new_str: "exports = ;" }],
  ];
  let count = 0;
  const prompts = [];
  let previewStyle = '';
  const model = require("node:http").createServer((req, res) => {
    if (req.url === "/preview") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(previewStyle + '<meta name="viewport" content="width=device-width"><script>console.warn("Preview example")</script><h1>Local fixture</h1><button onclick="this.textContent=\'Complete\'">Start</button>');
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
    for(let file=1;file<=3;file++)fs.writeFileSync(path.join(cwd,"pattern"+file+".js"),"// Pattern\n// Keep\n// Local\n// Text\n");
    fs.mkdirSync(path.join(cwd,"lib"));
    fs.mkdirSync(path.join(cwd,"ui"));
    fs.mkdirSync(path.join(cwd,"billing"));
    fs.writeFileSync(path.join(cwd,"billing","pyproject.toml"),'[project]\nname = "billing"\n');
    for(let i=1;i<=3;i++)fs.writeFileSync(path.join(cwd,"billing","job"+i+".py"),"def run(active):\n    if active:\n        send()\n        return True\n    return False\n");
    fs.writeFileSync(path.join(cwd,"ui","package.json"),JSON.stringify({name:"@sample/ui"}));
    for(let i=1;i<=3;i++) fs.writeFileSync(path.join(cwd,"ui","style"+i+".css"),".example {\n\tdisplay: flex;\n\tgap: 1rem;\n\tmargin: 0;\n\tpadding: 0;\n}\n");
    fs.writeFileSync(path.join(cwd,"lib","render.ts"),"export function render() { return 42; }\n");
    fs.writeFileSync(path.join(cwd,"ui","screen.ts"),"import { render } from '../lib/render';\nfunction paint() { return render(); }\nexport const screen = () => paint();\n");
    fs.writeFileSync(path.join(cwd,"lib","events.ts"),"export function dispatch() { return true; }\n");
    const workers=path.join(cwd,"ui","jobs.ts");
    const jobs=['import * as events from "../lib/events";',
      ...Array.from({length:108},(_,i)=>"export function job"+String(i+1).padStart(3,"0")+"(){ return events.dispatch(); }")].join("\n");
    fs.writeFileSync(workers,jobs);
    fs.writeFileSync(path.join(cwd,"lib","cache.ts"),[
      "export class Cache {",
      "  read() { return this.lookup(); }",
      "  lookup() { return 42; }",
      "  static read() { return -1; }",
      "}"
    ].join("\n"));
    fs.writeFileSync(path.join(cwd,"ui","cache-consumer.ts"),[
      "import { Cache as Store } from '../lib/cache';",
      "export function load(cache: Store) { return cache.read(); }",
      "export function seed() { return Store.read(); }",
      "import type { Session } from './session';",
      "export function preview(session: Session) { return session.store.read(); }",
    ].join("\n"));
    fs.writeFileSync(path.join(cwd,"ui","session.ts"),[
      "import type { Cache as Reader } from '../lib/cache';",
      "export class Session { constructor(readonly store: Reader){} }",
    ].join("\n"));
    const publicEntry=path.join(cwd,"ui","index.ts");
    const entryText="export {screen as display} from './screen';\n";
    fs.writeFileSync(publicEntry,entryText);
    fs.writeFileSync(path.join(cwd,"main.ts"),"import { display as mount } from './ui/index.js';\nexport function start() { return mount(); }\n");
    fs.writeFileSync(path.join(cwd,"package.json"),JSON.stringify({name:"app",dependencies:{"@sample/backend":"*"}}));
    fs.writeFileSync(path.join(second,"package.json"),JSON.stringify({name:"@sample/backend"}));
    fs.writeFileSync(path.join(cwd,"api.ts"),'export function enqueue() { return fetch("/jobs", {method:"POST"}); }\nexport function all() { return fetch("/jobs"); }\n');
    fs.writeFileSync(path.join(cwd,"jobs.gql"),"mutation ScheduleJob($input: JobInput!) {\n  item: scheduleJob(input: $input) { id }\n}\n");
    const boardPath=path.join(cwd,"board.graphql");
    const boardDoc='#import Dashboard from "./dashboard.gql"\nquery JobBoard {\n  ...Dashboard\n}\n';
    const dashPath=path.join(cwd,"dashboard.gql");
    const dashboard='# import "./listing.graphql"\nfragment Dashboard on Query {\n  ...QueueRows\n}\n';
    fs.writeFileSync(boardPath,boardDoc);
    fs.writeFileSync(dashPath,dashboard);
    fs.writeFileSync(path.join(cwd,"listing.graphql"),'fragment QueueRows on Query {\n  recent: upcomingJobs { id }\n}\n');
    const contract=path.join(second,"jobs.proto");
    const rpcText='syntax = "proto3";\npackage jobs.v1;\nservice Jobs {\n  rpc Watch (WatchRequest) returns (stream JobEvent);\n  rpc Create (NewJob) returns (Job);\n}\n'+
      "message WatchRequest { string id = 1; }\nmessage JobEvent { string state = 1; }\nmessage NewJob { string name = 1; }\nmessage Job {string id=1;}\n";
    fs.writeFileSync(contract,rpcText);
    fs.writeFileSync(path.join(second,"registry.py"),'server.add_registered_method_handlers("jobs.v1.Jobs", {\n    "Watch": grpc.unary_stream_rpc_method_handler(service.Watch),\n})\n');
    fs.writeFileSync(path.join(cwd,"rpc.ts"),'client.makeServerStreamRequest("/jobs.v1.Jobs/Watch", encode, decode, job);\nclient.makeBidiStreamRequest("/jobs.v1.Jobs/Create",encode,decode);\n');
    const documentPath=path.join(cwd,"schedule.generated.ts");
    const documentText=[
      'export const ScheduleBatchDocument = {',
      '  kind: "Document", definitions: [{',
      '    kind: "OperationDefinition", operation: "mutation",',
      '    name: {kind:"Name",value:"ScheduleBatch"},',
      '    selectionSet: {kind:"SelectionSet",selections: [{',
      '      kind:"Field",',
      '      name:{kind:"Name",value:"scheduleJob"},',
      '    }]},',
      '  }],',
      '} as const;',
    ].join("\n");
    fs.writeFileSync(documentPath,documentText);
    const stubPath=path.join(cwd,"jobs_grpc_pb.cjs");
    const stubText=[
      'var grpc = require("@grpc/grpc-js");',
      'var JobsService = exports.JobsService = {',
      '  watch: {',
      '    path: "/jobs.v1.Jobs/Watch",',
      '    requestStream: false, responseStream: true,',
      '    requestSerialize: writeJob, responseDeserialize: readEvent,',
      '  },',
      '};',
      'exports.JobsClient = grpc.makeGenericClientConstructor(JobsService);',
    ].join("\n");
    fs.writeFileSync(stubPath,stubText);
    const schemaPath=path.join(second,"schema.graphql");
    const schemaDoc="type Mutation {\n  scheduleJob(input: JobInput!): Job!\n}\ntype Query { jobs: [Job!]!\n  upcomingJobs: [Job!]! }\n";
    fs.writeFileSync(schemaPath,schemaDoc);
    const resource=path.join(cwd,"jobs-client.ts");
    const sdk = [
      "import { APIResource } from '../core/resource';",
      "import { path } from '../internal/utils/path';",
      "export class Jobs extends APIResource {",
      "  remove(jobID: string) {",
      "    return this._client.delete(path`/jobs/${jobID}`);",
      "  }",
      "}",
    ].join("\n");
    fs.writeFileSync(resource,sdk);
    const usageFiles=5;
    for (let i=0;i<usageFiles;i++) fs.writeFileSync(path.join(second,"zz"+i+".js"),
      Array.from({length:100},(_,j)=>'fetch("/usage/'+i+'/'+j+'");').join("\n"));
    const billingPath = path.join(second,"billing.py");
    const billing = [
      "from fastapi import APIRouter",
      'billing = APIRouter(prefix="/v2/invoices")',
      "",
      '@billing.get("/{invoice_id}")',
      "async def read_invoice(invoice_id: str): pass",
    ].join("\n");
    fs.writeFileSync(billingPath,billing);
    const invoicePath = path.join(second,"invoices.yaml");
    const invoiceSpec = [
      "openapi: 3.1.0",
      "paths:",
      "  /v2/invoices/{id}:",
      "    get:",
      "      operationId: getInvoice",
      "      responses:",
      '        "200":',
      "          content:",
      "            application/json:",
      "              schema: { $ref: '#/components/schemas/Invoice' }",
      "components:",
      "  schemas:",
      "    Invoice: {type: object}",
    ].join("\n");
    fs.writeFileSync(invoicePath,invoiceSpec);
    fs.writeFileSync(path.join(cwd,"invoices.ts"),[
      "import { APIResource } from '../core/resource';",
      "import { path } from '../internal/utils/path';",
      "export class Invoices extends APIResource {",
      '  retrieve(invoice: string) { return this._client.get(path`/v2/invoices/${invoice}`); }',
      "}",
    ].join("\n"));
    const handler=path.join(second,"server.ts");
    const implementation='router.get("/jobs", list);\nrouter.post("/jobs", queue);\nrouter.delete("/jobs/:id", remove);\nexport const resolvers = { Mutation: { scheduleJob: queue },\n  Query: { upcomingJobs: list } };\n';
    fs.writeFileSync(handler,implementation);
    const schema=name=>({"content":{"application/json":{schema:{$ref:"#/components/schemas/"+name}}}});
    fs.writeFileSync(path.join(second,"openapi.json"),JSON.stringify({openapi:"3.1.0",components:{schemas:{Job:{},CreateJob:{}}},
      paths:{"/jobs/{id}":{delete:{operationId:"deleteJob",responses:{204:{}}}},"/jobs":{post:{operationId:"queueJob",requestBody:schema("CreateJob"),responses:{201:schema("Job"),400:{}}}}}}));
    for (const repo of [cwd, second]) {
      git("-C", repo, "init", "-q");
      git("-C", repo, "symbolic-ref", "HEAD", "refs/heads/main");
      // The isolation and landing assertions compare the exact bytes written by Node.
      git("-C", repo, "config", "core.autocrlf", "false");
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
      server = spawn(process.execPath, [require.resolve("../dist/cli/index.js"), "trace", "--inspect-app", env.OLLAMA_BASE_URL+"/preview", "--no-open", "--no-mcp", "--auto-edit", "--workers","2","--resume-scheduled","--prepare","node --version",...extras,
        "-p", "ollama", "--embedding-provider", "none", "--project", second, "--check", "node --check index.js"], supervised
          ? {cwd,env:{...env,OCE_TRACE_SUPERVISED:"1"},stdio:["ignore","pipe","pipe","ipc"],windowsHide:true}
          : {cwd,env});
      return new Promise((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(Error("Studio startup timeout")), 30000);
        server.on("exit", () => { clearTimeout(timer); reject(Error("Studio stopped")); });
        server.stderr.on("data", data => process.stderr.write(data));
        if (supervised) server.once("message", message => {
          clearTimeout(timer);
          if (message?.url) resolve(message.url);
          else reject(Error("Invalid Studio ready message"));
        });
        else server.stdout.on("data", data => {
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
    page.on("pageerror", e => {
      const detail = e.stack || e.message;
      console.error("Studio page error", detail);
      errors.push(detail);
    });
    const button = name => page.getByRole("button", { name });
    await page.addInitScript({path:require.resolve("axe-core/axe.min.js")});
    const shot = async name => {
      if (/^(?:callers-(limit|wide|method)|repair-memory|services-(sdk|wide|python)|graphql|grpc)/.test(name)) {
        const issues = await page.evaluate(async () => {
          await document.fonts.ready;
          const audit = await window.axe.run(document, {
            runOnly: {type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa"]},
          });
          return audit.violations.map(v => [v.id,v.nodes.map(n=>n.target)]);
        });
        assert.deepEqual(issues,[],name+" "+JSON.stringify(issues));
      }
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      if (process.env.STUDIO_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
    };
    await page.goto(url);
    await page.getByText("Work in sample-project").waitFor();
    await page.getByLabel("Project", { exact: true }).waitFor();
    await shot("desktop");
    await button("Workspace layout").click();
    await button(/^light$/i).click();
    await page.getByRole("slider",{name:"Navigation width"}).press("ArrowRight");
    await page.getByLabel("Layout name").fill("Debug");
    await page.getByRole("button",{name:"Save",exact:true}).click();
    await shot("layouts");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".wb-nav").evaluate(n=>n.offsetWidth),228);
    await shot("light");
    await button("Workspace layout").click();
    await button("Restore default layout").click();
    await button("Workspace layout").click();
    await button(/^dark$/i).click();
    await page.waitForFunction(()=>document.documentElement.dataset.scheme==="dark");
    await button(/^Debug$/).click();
    await page.waitForFunction(()=>document.documentElement.dataset.scheme==="light");
    assert.equal(await page.locator(".wb-nav").evaluate(n=>n.offsetWidth),228);
    await button("Workspace layout").click();
    await page.emulateMedia({colorScheme:"dark"});
    await button(/^system$/i).click();
    await page.waitForFunction(()=>document.documentElement.dataset.scheme==="dark");
    await page.emulateMedia({colorScheme:"light"});
    await page.waitForFunction(()=>document.documentElement.dataset.scheme==="light");
    await button(/^dark$/i).click();
    const popup=page.waitForEvent("popup");
    await button("Detach inspector").click();
    const panel=await popup;
    await panel.getByRole("button",{name:"Files",exact:true}).click({timeout:8000});
    await panel.getByRole("searchbox").fill("index.js");
    // The handler closes this same window synchronously. Chromium may
    // report target closure before it acknowledges the pointer event.
    const panelClosed = panel.waitForEvent("close");
    await panel.getByRole("button",{name:"Return to workspace"}).click().catch(error => {
      if (!panel.isClosed() || !/browser has been closed/.test(error.message)) throw error;
    });
    await panelClosed;
    assert(panel.isClosed());
    await page.locator(".wb-inspector").waitFor();
    assert.equal(await page.getByLabel("Filter files").inputValue(),"index.js");
    await page.getByLabel("Filter files").fill("");
    await page.locator(".wb-inspector > header").getByText("Evidence").click();
    await button("Workspace layout").click();
    await button("Restore default layout").click();
    // Exercise the browser adapter without ever requesting audio.
    await page.evaluate(()=>{
      window.SpeechRecognition=class {
        start(){this.onresult({results:[{0:{transcript:"/reset"},isFinal:true}]})}
        stop(){this.onend()}
        abort(){window.voiceStopped=true}
      };
    });
    await button("Dictate a message").click();
    await button("Start listening").click();
    await button("Stop listening").click();
    await button("Add to draft").click();
    assert.equal(await page.getByRole("textbox",{name:"Message",exact:true}).inputValue(),"Dictation · /reset");
    await page.getByRole("textbox",{name:"Message",exact:true}).fill("");
    await button("Dictate a message").click();
    await button("Start listening").click();
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(()=>window.voiceStopped),true);
    assert.equal(await page.getByRole("textbox",{name:"Message",exact:true}).inputValue(),"");
    await button("Toggle command console").click();
    await page.getByLabel("Shell command",{exact:true}).fill("unsubmitted");
    await button(/^Inbox/).click();
    await page.getByText("You're caught up").waitFor();
    await button("Close inbox").click();
    assert.equal(await page.getByLabel("Shell command",{exact:true}).inputValue(),"unsubmitted");
    await page.getByLabel("Shell command",{exact:true}).fill("");
    await button("Hide console").click();
    await page.keyboard.press("Control+k");
    await page.locator("[cmdk-input]").fill("scndjs");
    await page.locator("[cmdk-item]").filter({hasText:"second.js"}).first().click();
    await page.locator(".monaco-editor").first().waitFor();
    assert.equal(await page.getByLabel("Project",{exact:true}).inputValue(),"1");
    await page.keyboard.press("Escape");
    await page.getByLabel("Project", { exact: true }).selectOption("0");
    await button(/^Intelligence$/).click();
    await page.getByLabel("Search projects").fill("second");
    await page.locator(".desk").getByText(/second\.js/).first().waitFor();
    await shot("finder");
    await button("Explore architecture").click();
    await button("Service map").click();
    const services=page.locator(".service-map");
    await services.getByText("queueJob",{exact:true}).waitFor();
    await services.getByText(/In · CreateJob.*Out · Job/).waitFor();
    await shot("services");
    const routeQuery=page.getByLabel("Find a route or schema");
    await routeQuery.fill("Jobs.remove");
    await services.getByText("Jobs.remove",{exact:true}).waitFor();
    await services.getByText("deleteJob",{exact:true}).waitFor();
    await services.getByText("server.ts:3",{exact:true}).waitFor();
    await shot("services-sdk");
    let resumeScan;
    const waitScan=new Promise(r=>{resumeScan=r;});
    const pauseService=async route=>{
      const req=route.request();
      if(req.method()==="POST" && req.postDataJSON().wide) await waitScan;
      await route.continue().catch(()=>{});
    };
    await page.route("**/api/workspace**",pauseService);
    await button("Widen scan").click();
    await button("Cancel scan").click();
    resumeScan();
    await page.unroute("**/api/workspace**",pauseService);
    assert.equal(await routeQuery.inputValue(),"Jobs.remove");
    await page.setViewportSize({width:375,height:812});
    await services.locator(".arch-modules button").filter({hasText:"DELETE"}).click();
    await shot("services-sdk-mobile");
    await button("Widen scan").click();
    await page.locator(".service-count:focus").waitFor();
    await services.getByText("Jobs.remove",{exact:true}).waitFor();
    await shot("services-wide-mobile");
    await page.setViewportSize({width:1366,height:800});
    await button("Refresh services").click();
    await page.locator(".service-count").filter({hasText:"Wider scan"}).waitFor();
    assert.equal(await routeQuery.inputValue(),"Jobs.remove");
    await shot("services-wide");
    fs.writeFileSync(resource,sdk+"\n// changed");
    await services.getByRole("button",{name:/jobs-client.ts:5/}).click();
    await page.locator(".arch [role=alert]").filter({hasText:/Service evidence changed/}).waitFor();
    fs.writeFileSync(resource,sdk);
    await routeQuery.fill("usage/4/99");
    await services.locator("h2").filter({hasText:"usage/4/99"}).waitFor();
    await routeQuery.fill("");
    await page.setViewportSize({width:375,height:812});
    await button(/^Browse routes/).click();
    await routeQuery.fill("CreateJob");
    await services.locator(".arch-modules button").filter({hasText:"POST"}).click();
    assert(await services.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await shot("services-mobile");
    await page.setViewportSize({width:1366,height:800});
    fs.writeFileSync(handler,implementation+"// Changed\n");
    await services.getByRole("button",{name:/server.ts:2/}).click();
    await page.locator(".arch [role=alert]").filter({hasText:/Service evidence changed/}).waitFor();
    fs.writeFileSync(handler,implementation);
    async function verifyGeneratedJump(protocol,symbol,needle,id,text) {
      await page.setViewportSize({width:1366,height:800});
      await services.getByRole("button",{name:new RegExp(symbol)}).click();
      const lines=page.locator(".monaco-editor .view-lines").first();
      await lines.filter({hasText:needle}).waitFor();
      await page.keyboard.insertText("jumpMarker");
      await lines.locator(".view-line").filter({hasText:needle}).filter({hasText:"jumpMarker"}).waitFor();
      await page.keyboard.press("Control+z");
      await lines.filter({hasText:"jumpMarker"}).waitFor({state:"hidden"});
      await page.keyboard.press("Escape");
      await button(/^Intelligence$/).click();
      await button("Explore architecture").click();
      await button("Service map").click();
      await button(protocol).click();
      if(protocol==="HTTP routes") await routeQuery.fill(symbol);
      await services.getByText(symbol,{exact:true}).waitFor();
      fs.writeFileSync(id,text+"\n// updated");
      await services.getByRole("button",{name:new RegExp(symbol)}).click();
      await page.locator(".arch [role=alert]").filter({hasText:/Service evidence changed/}).waitFor();
      assert.equal(await page.locator(".notice").filter({hasText:/Service evidence changed/}).count(),0);
      fs.writeFileSync(id,text);
    }
    await routeQuery.fill("read_invoice");
    for(const label of ["invoices.ts:4","invoices.yaml:4","billing.py:4","getInvoice","read_invoice"])
      await services.getByText(label,{exact:true}).waitFor();
    await shot("services-python");
    await page.setViewportSize({width:375,height:812});
    await button(/^Browse routes/).click();
    await services.locator(".arch-modules button").filter({hasText:"GET"}).click();
    assert(await services.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await shot("services-python-mobile");
    await verifyGeneratedJump("HTTP routes","getInvoice","get:",invoicePath,invoiceSpec);
    await verifyGeneratedJump("HTTP routes","read_invoice","@billing.get",billingPath,billing);
    await button("GraphQL").click();
    await services.getByText("ScheduleJob",{exact:true}).waitFor();
    await services.getByText("In · JobInput! / Out · Job!",{exact:true}).waitFor();
    await services.getByText("server.ts:4",{exact:true}).waitFor();
    await page.getByLabel("Find a field or operation").fill("ScheduleBatchDocument");
    await services.getByText("schedule.generated.ts:7",{exact:true}).waitFor();
    await services.getByText("ScheduleBatchDocument",{exact:true}).waitFor();
    await shot("graphql");
    // Pause a source jump at the transport. Selecting a different field must abort
    // its fetch and never open the earlier document over the new selection.
    await page.evaluate(()=>{
      const original=window.fetch;
      window.slowJump="armed";
      window.fetch=async function(input,options){
        if(window.slowJump==="armed" && String(input).includes("/api/workspace") &&
           typeof options?.body==="string" && options.body.includes('"architectureLocation"')){
          window.fetch=original;
          window.slowJump="waiting";
          return new Promise((resolve,reject)=>{
            options.signal?.addEventListener("abort",()=>{
              window.slowJump="cancelled";
              reject(new DOMException("Aborted","AbortError"));
            },{once:true});
          });
        }
        return original.apply(this,arguments);
      };
    });
    await services.getByRole("button",{name:/ScheduleBatchDocument/}).click();
    await page.waitForFunction(()=>window.slowJump==="waiting");
    await page.getByLabel("Find a field or operation").fill("Query jobs");
    await page.waitForFunction(()=>window.slowJump==="cancelled");
    await services.locator("h2").filter({hasText:"jobs"}).waitFor();
    assert.equal(await page.locator(".arch [role=alert]").count(),0);
    await page.setViewportSize({width:375,height:812});
    await page.getByLabel("Find a field or operation").fill("JobInput");
    await services.locator(".arch-modules button").filter({hasText:"Mutation"}).click();
    await shot("graphql-mobile");
    assert(await services.evaluate(el=>el.scrollWidth<=el.clientWidth));
    fs.writeFileSync(schemaPath,schemaDoc+"# moved");
    await services.getByRole("button",{name:/schema.graphql:2/}).click();
    await page.locator(".arch [role=alert]").filter({hasText:/Service evidence changed/}).waitFor();
    fs.writeFileSync(schemaPath,schemaDoc);
    await verifyGeneratedJump("GraphQL","ScheduleBatchDocument","scheduleJob",documentPath,documentText);
    await page.setViewportSize({width:1366,height:800});
    const fragmentQuery=page.getByLabel("Find a field or operation");
    await fragmentQuery.fill("QueueRows");
    const trail=services.getByRole("group",{name:"Fragment path for JobBoard"});
    await trail.getByText("...Dashboard",{exact:true}).waitFor();
    await trail.getByText("...QueueRows",{exact:true}).waitFor();
    const finalSource=services.getByRole("button",{name:/listing.graphql:2/});
    await finalSource.waitFor();
    await services.getByText("schema.graphql:5",{exact:true}).waitFor();
    await services.getByText("server.ts:5",{exact:true}).waitFor();
    await shot("graphql-fragments");
    await page.setViewportSize({width:375,height:812});
    await services.locator(".arch-modules button").filter({hasText:"upcomingJobs"}).click();
    await shot("graphql-fragments-mobile");
    // A changed intermediate file breaks the chain even though the selected field still exists.
    fs.writeFileSync(dashPath,dashboard+"# changed");
    await finalSource.click();
    await page.locator(".arch [role=alert]").filter({hasText:/Service evidence changed/}).waitFor();
    fs.writeFileSync(dashPath,dashboard);
    await page.setViewportSize({width:1366,height:800});
    await fragmentQuery.fill("board.graphql");
    await trail.getByRole("button",{name:/board.graphql:3/}).press("Enter");
    const view=page.locator(".monaco-editor .view-lines").first();
    await view.filter({hasText:"...Dashboard"}).waitFor();
    await page.keyboard.insertText("jumpMarker");
    await view.locator(".view-line").filter({hasText:"...Dashboard"}).filter({hasText:"jumpMarker"}).waitFor();
    await page.keyboard.press("Control+z");
    await view.filter({hasText:"jumpMarker"}).waitFor({state:"hidden"});
    await page.keyboard.press("Escape");
    await button(/^Intelligence$/).click();
    await button("Explore architecture").click();
    await button("Service map").click();
    await button("gRPC").click();
    await services.getByText("In · WatchRequest / Out · JobEvent",{exact:true}).waitFor();
    await services.getByText("registry.py:2",{exact:true}).waitFor();
    await services.getByText("rpc.ts:1",{exact:true}).waitFor();
    await page.getByLabel("Find an RPC or message type").fill("JobsClient.watch");
    await services.getByText("jobs_grpc_pb.cjs:4",{exact:true}).waitFor();
    await services.getByText("JobsClient.watch",{exact:true}).waitFor();
    await shot("grpc");
    await page.getByLabel("Find an RPC or message type").fill("");
    await services.locator(".arch-modules button").filter({hasText:"Create"}).click();
    await services.getByText(/Streaming mismatch · compare/).waitFor();
    await page.setViewportSize({width:375,height:812});
    await button(/^Browse methods/).click();
    await page.getByLabel("Find an RPC or message type").fill("JobEvent");
    await services.locator(".arch-modules button").filter({hasText:"Watch"}).click();
    assert(await services.evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert(await page.locator(".service-choices").evaluate(el=>el.scrollWidth<=el.clientWidth));
    await shot("grpc-mobile");
    fs.writeFileSync(contract,rpcText+"// moved");
    await services.getByRole("button",{name:/jobs.proto:4/}).click();
    await page.locator(".arch [role=alert]").filter({hasText:/Service evidence changed/}).waitFor();
    fs.writeFileSync(contract,rpcText);
    await verifyGeneratedJump("gRPC","JobsClient.watch","/jobs.v1.Jobs/Watch",stubPath,stubText);
    await page.setViewportSize({width:1366,height:800});
    await button("HTTP routes").click();
    await services.getByText("queueJob",{exact:true}).waitFor();
    await routeQuery.fill("Jobs.remove");
    await services.getByRole("button",{name:/jobs-client.ts:5/}).click();
    const sdkLines=page.locator(".monaco-editor .view-lines").first();
    await sdkLines.filter({hasText:"this._client.delete"}).waitFor();
    assert.equal(await page.getByLabel("Project",{exact:true}).inputValue(),"0");
    await page.keyboard.insertText("cursorHere");
    await sdkLines.locator(".view-line").filter({hasText:"cursorHere"}).filter({hasText:"this._client.delete"}).waitFor();
    await page.keyboard.press("Control+z");
    await sdkLines.filter({hasText:"cursorHere"}).waitFor({state:"hidden"});
    await page.keyboard.press("Escape");
    await button(/^Intelligence$/).click();
    await button("Explore architecture").click();
    await page.getByLabel("Filter modules").fill("screen.ts");
    await page.locator(".arch-grid > aside .arch-modules button").filter({hasText:"ui"}).click();
    await page.locator(".arch-rows").getByText("lib/render.ts").first().waitFor();
    await shot("architecture");
    await page.locator(".arch-side button").filter({hasText:"lib"}).click();
    await page.locator(".arch-node").getByText("lib",{exact:true}).waitFor();
    assert.equal(await page.getByLabel("Filter modules").inputValue(), "");
    await page.locator('.arch-grid > aside .arch-modules [aria-pressed="true"]').filter({hasText:"lib"}).waitFor();
    await page.setViewportSize({width:375,height:812});
    await shot("architecture-mobile");
    const symbols = page.locator(".symbol-impact");
    await symbols.locator("summary").click();
    await symbols.getByLabel("Filter referenced symbols").fill("render");
    await symbols.getByRole("button",{name:/render.*lib\/render.ts/}).first().click();
    await symbols.getByText("Direct references · 1").waitFor();
    await symbols.getByText("Upstream files · 2").waitFor();
    await symbols.getByRole("button",{name:"main.ts"}).waitFor();
    await shot("symbol-impact-mobile");
    assert(await page.locator(".arch-body").evaluate(e=>e.scrollWidth<=e.clientWidth));
    await page.setViewportSize({width:1366,height:800});
    await shot("symbol-impact");
    await button("Trace callers").click();
    const callers=page.locator(".callers");
    await callers.getByText("start → render()").waitFor();
    await callers.getByText("03 · paint").waitFor();
    const exportLink=callers.getByRole("button",{name:/re-exports display.*ui\/index.ts:1/});
    await exportLink.waitFor();
    await shot("callers");
    await page.setViewportSize({width:375,height:812});
    await shot("callers-mobile");
    assert(await callers.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await button(/^Browse callers/).click();
    await page.getByLabel("Filter callers").fill("unmatched");
    await callers.getByText(/No matching callers/).waitFor();
    await page.getByLabel("Filter callers").fill("mount");
    await callers.locator(".arch-modules button").click();
    fs.writeFileSync(publicEntry,entryText+"// changed export");
    await exportLink.click();
    await callers.getByRole("alert").filter({hasText:/Caller evidence changed/}).waitFor();
    fs.writeFileSync(publicEntry,entryText);
    // The old rows can remain visible until React starts the refresh effect.
    // Don't mutate the next fixture until that read has finished.
    const refreshCallers = async () => {
      const next = page.waitForResponse(response => {
        const request = response.request();
        return response.url().includes("/api/workspace") && request.method()==="POST" &&
          request.postDataJSON().action==="callPaths";
      });
      await button("Refresh callers").click();
      const response = await next;
      assert.equal(response.status(),200);
      await response.finished();
    };
    await refreshCallers();
    await exportLink.waitFor();
    const middle=path.join(cwd,"ui","screen.ts");
    const savedScreen=fs.readFileSync(middle,"utf8");
    fs.writeFileSync(middle,savedScreen+"// unsaved revision");
    await callers.getByRole("button",{name:/main.ts:2/}).click();
    await callers.getByRole("alert").filter({hasText:/Caller evidence changed/}).waitFor();
    fs.writeFileSync(middle,savedScreen);
    await refreshCallers();
    await callers.getByText("03 · paint").waitFor();
    await page.setViewportSize({width:1366,height:800});
    await button("Symbol impact").click();
    await symbols.getByRole("button",{name:"Trace callers"}).waitFor();
    await symbols.getByRole("button",{name:"Symbols",exact:true}).click();
    await symbols.getByLabel("Filter referenced symbols").fill("Cache");
    await symbols.getByRole("button",{name:/Cache.*lib\/cache.ts/}).first().click();
    await button("Trace callers").click();
    const methods=callers.getByRole("region",{name:"Class methods"});
    await methods.getByText("Static methods",{exact:true}).waitFor();
    await shot("callers-methods");
    await page.setViewportSize({width:375,height:812});
    await shot("callers-methods-mobile");
    await methods.getByLabel("Filter methods").fill("unknown");
    await methods.getByText(/No matching methods/).waitFor();
    await methods.getByLabel("Filter methods").fill("lookup");
    const lookup=methods.getByRole("button",{name:/lookup.*Line 3/});
    await lookup.press("Enter");
    // Several callers can reach lookup. Select by name, independent of walk order.
    const loadCaller=callers.locator(".arch-modules button").filter({hasText:/^load/});
    await button(/^Browse callers/).click();
    await loadCaller.click();
    await callers.getByText("load → Cache.prototype.lookup()").waitFor();
    await callers.getByText("parameter type Store").waitFor();
    await shot("callers-method-path-mobile");
    await page.setViewportSize({width:1366,height:800});
    await shot("callers-method-path");
    const previewCaller=callers.locator(".arch-modules button").filter({hasText:"preview"});
    await previewCaller.click();
    await callers.getByText("session.store.read()",{exact:true}).waitFor();
    const readerType=callers.getByRole("button",{name:/declared type Reader.*ui\/session.ts:2:52/});
    await readerType.waitFor();
    await shot("callers-method-field");
    await page.setViewportSize({width:375,height:812});
    await shot("callers-method-field-mobile");
    assert(await callers.evaluate(el=>el.scrollWidth<=el.clientWidth));
    // Keep a known caller available but change an intermediate declaration
    // without updating the index. Refresh must not reuse cached evidence.
    const sessionTypeFile=path.join(cwd,"ui","session.ts");
    const sessionSource=fs.readFileSync(sessionTypeFile,"utf8");
    const why=callers.locator("summary").filter({hasText:"Why this scan is partial"});
    assert.equal(await why.count(),0);
    fs.writeFileSync(sessionTypeFile,sessionSource+"\n// changed declaration");
    try {
      await button("Refresh callers").click();
      await why.waitFor();
      await why.press("Enter");
      await callers.getByText("Update the project index, then refresh callers.").waitFor();
      assert.equal(await previewCaller.count(),0);
      assert.equal(await button("Widen scan").count(),0);
      await shot("callers-method-gaps-mobile");
      assert(await callers.evaluate(el=>el.scrollWidth<=el.clientWidth));
      await page.setViewportSize({width:1366,height:800});
      await shot("callers-method-gaps");
      await why.press("Space");
      assert.equal(await callers.locator("details[open].caller-gaps").count(),0);
    } finally {
      fs.writeFileSync(sessionTypeFile,sessionSource);
    }
    await button("Refresh callers").click();
    await previewCaller.waitFor();
    assert.equal(await why.count(),0);
    await button("Class methods").click();
    await lookup.waitFor();
    await page.waitForFunction(()=>document.activeElement?.getAttribute("data-method")===".prototype.lookup");
    await methods.getByLabel("Filter methods").fill("static");
    await methods.getByRole("button",{name:/read.*Line 4/}).click();
    await callers.getByText("seed → Cache.read()").waitFor();
    assert.equal(await callers.locator(".arch-modules button").count(),1);
    await button("Class methods").click();
    await button("Symbol impact").click();
    await symbols.getByRole("button",{name:"Symbols",exact:true}).click();
    await symbols.getByLabel("Filter referenced symbols").fill("dispatch");
    await symbols.getByRole("button",{name:/dispatch.*lib\/events.ts/}).first().click();
    await button("Trace callers").click();
    await callers.getByText("100 paths", {exact:true}).waitFor();
    await callers.locator(".arch-modules button").filter({hasText:"job002"}).click();
    await callers.getByText("job002 → dispatch()").waitFor();
    await shot("callers-limit");
    await page.setViewportSize({width:375,height:812});
    await shot("callers-limit-mobile");
    let release;
    const hold=new Promise(resolve=>{release=resolve;});
    const delayWider=async route=>{
      const req=route.request();
      if(req.method()==="POST" && req.postDataJSON().wide) await hold;
      await route.continue().catch(()=>{});
    };
    await page.route("**/api/workspace**",delayWider);
    await button("Widen scan").click();
    await button("Cancel scan").click();
    release();
    await page.unroute("**/api/workspace**",delayWider);
    await callers.getByText("job002 → dispatch()").waitFor();
    await button("Widen scan").click();
    await callers.getByText("108 paths", {exact:true}).waitFor();
    await callers.getByText("job002 → dispatch()").waitFor();
    assert(await callers.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await button("Refresh callers").click();
    await callers.getByText("108 paths", {exact:true}).waitFor();
    await shot("callers-wide-mobile");
    await button(/^Browse callers/).click();
    await page.getByLabel("Filter callers").fill("job108");
    await callers.locator(".arch-modules button").click();
    await page.setViewportSize({width:1366,height:800});
    await callers.getByText("job108 → dispatch()").waitFor();
    await shot("callers-wide");
    fs.writeFileSync(workers,jobs+"\n// moved");
    await callers.locator(".arch-body").getByRole("button",{name:/ui\/jobs.ts:109/}).click();
    await callers.getByRole("alert").filter({hasText:/Caller evidence changed/}).waitFor();
    fs.writeFileSync(workers,jobs);
    await button("Symbol impact").click();
    await button("Package links").click();
    await page.locator(".arch-rows").getByText(/Inferred package.*@sample/).waitFor();
    const targetManifest=path.join(second,"package.json");
    const indexedManifest=fs.readFileSync(targetManifest);
    fs.writeFileSync(targetManifest,'{"name":"@sample/renamed"}');
    await page.locator(".arch-rows button").last().click();
    await page.locator(".arch").getByRole("alert").filter({hasText:/changed since indexing/}).waitFor();
    fs.writeFileSync(targetManifest,indexedManifest);
    await page.locator(".arch-rows button").last().click();
    await page.locator(".monaco-editor").first().waitFor();
    assert.equal(await page.getByLabel("Project",{exact:true}).inputValue(),"1");
    await page.keyboard.press("Escape");
    await page.getByLabel("Project", { exact: true }).selectOption("0");
    async function openSecondHop(forward=false,wide=false){
      await button(/^Intelligence$/).click();
      await button("Explore architecture").click();
      await page.getByLabel("Filter modules").fill("lib/render.ts");
      await page.locator(".arch-grid > aside .arch-modules button").filter({hasText:"lib"}).click();
      await symbols.locator("summary").click();
      if(wide){
        await symbols.getByRole("button",{name:/dispatch.*lib\/events.ts/}).first().click();
        await button("Trace callers").click();
        await button("Widen scan").click();
        await callers.getByText("108 paths",{exact:true}).waitFor();
        await callers.locator(".arch-modules button").filter({hasText:"job108"}).click();
        await callers.locator(".arch-body").getByRole("button",{name:/ui\/jobs.ts:109/}).click();
        return;
      }
      await symbols.getByRole("button",{name:/render.*lib\/render.ts/}).first().click();
      await button("Trace callers").click();
      if(forward)await exportLink.click();
      else await callers.locator(".arch-body").getByRole("button",{name:/ui\/screen.ts:3/}).click();
    }
    for(const proof of ["parameter","definition","field"]){
      await button(/^Intelligence$/).click();
      await button("Explore architecture").click();
      await page.getByLabel("Filter modules").fill("lib/cache.ts");
      await page.locator(".arch-grid > aside .arch-modules button").filter({hasText:"lib"}).click();
      await symbols.locator("summary").click();
      await symbols.getByRole("button",{name:/Cache.*lib\/cache.ts/}).first().click();
      await button("Trace callers").click();
      await methods.getByRole("button",{name:/lookup.*Line 3/}).click();
      if(proof==="field"){
        await previewCaller.click();
        await readerType.press("Enter");
      }else{
        await loadCaller.click();
        await callers.getByRole("button",{name:proof==="parameter"?/parameter type Store.*cache-consumer.ts:2:29/:/Cache.prototype.lookup.*lib\/cache.ts:3:3/}).click();
      }
      const editor=page.locator(".monaco-editor .view-lines").first();
      const token=proof==="field"?"Reader":proof==="parameter"?"Store":"lookup";
      await editor.filter({hasText:token}).waitFor();
      await page.keyboard.insertText("cursorHere");
      await editor.filter({hasText:"cursorHere"+token}).waitFor();
      await page.keyboard.press("Control+z");
      await editor.filter({hasText:"cursorHere"}).waitFor({state:"hidden"});
      await page.keyboard.press("Escape");
    }
    await openSecondHop(false,true);
    const jobLines=page.locator(".monaco-editor .view-lines").first();
    await jobLines.filter({hasText:"job108"}).waitFor();
    await page.keyboard.insertText("cursorHere");
    await jobLines.filter({hasText:"cursorHereevents.dispatch"}).waitFor();
    await page.keyboard.press("Control+z");
    await jobLines.filter({hasText:"cursorHere"}).waitFor({state:"hidden"});
    await page.keyboard.press("Escape");
    await openSecondHop(true);
    const exportLines=page.locator(".monaco-editor .view-lines").first();
    await exportLines.filter({hasText:"display"}).waitFor();
    await page.keyboard.insertText("cursorHere");
    await exportLines.filter({hasText:"cursorHerescreen"}).waitFor();
    await page.keyboard.press("Control+z");
    await exportLines.filter({hasText:"cursorHere"}).waitFor({state:"hidden"});
    await page.keyboard.press("Escape");
    // Change the file between validating the path and fetching the editor document.
    async function changeBeforeOpen(route) {
      const req=route.request();
      if(req.method()==="POST" && req.postDataJSON().action==="document" && req.postDataJSON().file==="ui/screen.ts"){
        fs.writeFileSync(middle,savedScreen+"// late change");
      }
      await route.continue();
    }
    await page.route("**/api/workspace**",changeBeforeOpen);
    await openSecondHop();
    await page.getByRole("alert").filter({hasText:/Source changed/}).waitFor();
    await page.unroute("**/api/workspace**",changeBeforeOpen);
    fs.writeFileSync(middle,savedScreen);
    await page.keyboard.press("Escape");
    await openSecondHop();
    const sourceLines=page.locator(".monaco-editor .view-lines").first();
    await sourceLines.filter({hasText:"paint"}).waitFor();
    await page.keyboard.insertText("cursorHere");
    await sourceLines.filter({hasText:"cursorHerepaint"}).waitFor();
    await page.keyboard.press("Control+z");
    await sourceLines.filter({hasText:"cursorHere"}).waitFor({state:"hidden"});
    assert.equal(await page.getByLabel("Project",{exact:true}).inputValue(),"0");
    await page.keyboard.press("Escape");
    await button(/^Task queue/).click();
    await page.getByText("0 / 2 worker slots",{exact:false}).waitFor();
    await button("Close task queue").click();
    await button("Agent hub").click();
    if(extras.length) {
      const row=page.locator(".desk-engine").filter({hasText:"Custom agent"});
      await row.getByRole("button",{name:"Test"}).click();
      await button("Send test").click();
      await row.getByText(/Connected/).waitFor();
    }
    await shot("agents");
    await page.keyboard.press("Escape");
    if(extras.length) {
      await button("Interactive terminal").click();
      await page.waitForFunction(()=>!document.querySelector(".wb-modal footer button").disabled);
      await page.locator(".xterm-helper-textarea").focus();
      // Hold a write while the remaining keys and Enter queue behind it.
      // A fast local shell or a screenshot used to hide dropped input on close.
      let releaseWrite;
      const heldWrite = new Promise(resolve => { releaseWrite = resolve; });
      let held;
      const delayWrite = async route => {
        const body = route.request().postDataJSON();
        if (body?.action === "terminal" && body.control === "input" && body.input === "=") {
          held = heldWrite.then(() => route.continue());
          return held;
        }
        return route.continue();
      };
      await page.route("**/api/workspace**", delayWrite);
      try {
        await page.keyboard.type("export TRACE_DESK=retained");
        await page.keyboard.press("Enter");
        await page.waitForFunction(()=>document.querySelector(".xterm-rows").textContent.includes("TRACE_DESK"));
        await shot("terminal");
        await button("Close").first().click();
        await page.getByRole("status").filter({hasText:"Sending terminal input"}).waitFor({timeout:3000});
      } finally {
        releaseWrite();
        await held;
        await page.unroute("**/api/workspace**",delayWrite);
      }
      await page.getByRole("dialog",{name:"Terminal"}).waitFor({state:"hidden"});
      await button("Interactive terminal").click();
      await page.waitForFunction(()=>!document.querySelector(".wb-modal footer button").disabled);
      await page.locator(".xterm-helper-textarea").focus();
      await page.keyboard.type('echo test-$TRACE_DESK');
      await page.keyboard.press("Enter");
      await page.waitForFunction(()=>document.querySelector(".xterm-rows").textContent.includes("test-retained"));
      // A failed write must stop the suffix and Enter, even on Escape.
      const writes = [];
      let rejectFirst;
      const firstResponse = new Promise(resolve => { rejectFirst = resolve; });
      const dropWrite = async route => {
        const body = route.request().postDataJSON();
        if (body?.action === "terminal" && body.control === "input") {
          writes.push(body.input);
          await firstResponse;
          return route.fulfill({status:503,json:{error:"Simulated interruption"}});
        }
        return route.continue();
      };
      await page.route("**/api/workspace**",dropWrite);
      try {
        // Verify the first write is in flight *before* queuing the suffix.
        // Otherwise an immediate 503 can disable stdin before Enter arrives.
        const pending = page.waitForRequest(req => {
          if (!req.url().includes("/api/workspace") || req.method() !== "POST") return false;
          const body=req.postDataJSON();
          return body.action === "terminal" && body.control === "input" && body.input === "e";
        }, {timeout:5000});
        await page.locator(".xterm-helper-textarea").press("e");
        await pending;
        await page.keyboard.type("cho suffix");
        await page.keyboard.press("Enter");
      } finally {
        rejectFirst();
      }
      await page.getByRole("status").filter({hasText:"Delivery interrupted"}).waitFor();
      // xterm owns Escape inside its textarea. Exercise native dialog cancel.
      await page.getByRole("dialog",{name:"Terminal"}).getByRole("button",{name:"Close",exact:true}).focus();
      await page.keyboard.press("Escape");
      await page.getByRole("dialog",{name:"Terminal"}).waitFor({state:"hidden"});
      await page.unroute("**/api/workspace**",dropWrite);
      assert.deepEqual(writes,["e"]);
      await button("Interactive terminal").click();
      await page.waitForFunction(()=>!document.querySelector(".wb-modal footer button").disabled);
      await button("End shell").click();
      await page.locator(".wb-modal").waitFor({state:"hidden"});
      assert.equal(await page.locator(".wb-inspector").count(),1);
    }
    await page.getByLabel("Project", { exact: true }).selectOption("1");
    await page.locator(".taskname").getByText("main").waitFor();
    assert.equal(await page.locator(".wb-inspector").count(),1);
    await page.locator(".wb-inspector > header").getByRole("button",{name:"Files"}).click();
    await button(/second.js/).first().waitFor();
    assert.equal(await page.locator(".wb-file").count(),9+usageFiles);
    await button("Trace impact of billing.py").waitFor();
    await button("Trace impact of invoices.yaml").waitFor();
    await button("Trace impact of server.ts").waitFor();
    await button("Trace impact of openapi.json").waitFor();
    await button("Trace impact of package.json").waitFor();
    page.once("dialog", d => d.accept("Fix parser"));
    await button("New parallel session").click();
    await page.locator(".taskname").getByText("Fix parser").waitFor();
    const secondBranch = checkout(second);
    await page.getByLabel("Project", { exact: true }).selectOption("0");
    await page.getByText("Work in sample-project").waitFor();
    await page.locator(".wb-inspector > header").getByRole("button",{name:"Files"}).click();
    await button("Trace impact of ui/style1.css").click();
    const localRules=page.locator(".project-rules");
    await localRules.locator("summary").first().click();
    await localRules.getByRole("button",{name:"Package",exact:true}).click();
    await localRules.getByText("ui/package.json",{exact:true}).waitFor();
    const indent=localRules.locator(".rule-evidence").filter({hasText:"Indent with tabs."});
    await indent.getByRole("button",{name:"Use in package"}).click();
    await indent.getByText("Used by tasks").waitFor();
    await localRules.scrollIntoViewIfNeeded();
    await shot("package-conventions");
    await localRules.getByRole("button",{name:"Project",exact:true}).click();
    await localRules.getByText(/package rules take priority/).waitFor();
    assert.equal(await localRules.getByText("Used by tasks").count(),0);
    await localRules.getByRole("button",{name:"Package",exact:true}).click();
    await indent.getByRole("button",{name:"Forget rule"}).click();
    await indent.getByRole("button",{name:"Use in package"}).waitFor();
    await page.locator(".wb-inspector > header").getByRole("button",{name:"Files"}).click();
    await button("Trace impact of billing/job1.py").click();
    await localRules.locator("summary").first().click();
    await localRules.getByRole("button",{name:"Package",exact:true}).click();
    await localRules.getByText("billing/pyproject.toml",{exact:true}).waitFor();
    const four=localRules.locator(".rule-evidence").filter({hasText:"Indent with 4 spaces."});
    await four.getByRole("button",{name:"Use in package"}).click();
    await four.getByText("Used by tasks").waitFor();
    await localRules.scrollIntoViewIfNeeded();
    await shot("python-package");
    await four.getByRole("button",{name:"Forget rule"}).click();
    await four.getByRole("button",{name:"Use in package"}).waitFor();
    await page.locator(".wb-inspector > header").getByRole("button",{name:"Files"}).click();
    await button("Trace impact of index.js").click();
    await page.getByText("Candidate tests", {exact:false}).waitFor();
    const patterns = page.locator(".project-rules");
    await patterns.locator("summary").first().click();
    await patterns.getByText("3 of 3 agree").click();
    await patterns.getByRole("button",{name:"pattern2.js"}).waitFor();
    await patterns.getByRole("button",{name:"Use in tasks"}).click();
    await patterns.getByText("Used by tasks").waitFor();
    await shot("project-conventions");
    await patterns.locator("summary").first().click();
    await page.getByRole("textbox", { name: "Project note", exact: true }).fill("Keep module exports numeric.");
    await button("Save note").click();
    await page.getByText("Keep module exports numeric.").first().waitFor();
    await button("Edit note").click();
    await page.getByRole("textbox", { name: "Project note", exact: true }).fill("Keep module exports numeric. Test all changes.");
    const original = fs.readFileSync(path.join(cwd,"index.js"));
    fs.appendFileSync(path.join(cwd,"index.js"), "// concurrent edit\n");
    await button("Update note").click();
    await page.locator(".wb-map").getByRole("alert").filter({hasText:/Source or notes changed/}).waitFor();
    assert.equal(await page.getByRole("textbox",{name:"Project note",exact:true}).inputValue(),"Keep module exports numeric. Test all changes.");
    fs.writeFileSync(path.join(cwd,"index.js"), original);
    await button("Refresh project notes").click();
    await button("Update note").click();
    await page.locator(".wb-map .wb-file").filter({hasText:"Keep module exports numeric. Test all changes."}).waitFor();
    assert.equal(await page.getByRole("textbox",{name:"Project note",exact:true}).inputValue(),"");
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
    assert.match(await page.getByRole("textbox",{name:"Message",exact:true}).inputValue(), /entry points/);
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
    assert.equal(await page.getByRole("textbox",{name:"Message",exact:true}).inputValue(), "");
    const file = path.join(branch, "index.js");
    await page.getByRole("textbox",{name:"Message",exact:true}).fill("Update the parser export");
    await button("Send").click();
    await page.getByText("Ready for review.").first().waitFor();
    assert.match(fs.readFileSync(file, "utf8"), /exports = ;/);
    await button("Revise in composer").click();
    assert.match(await page.getByRole("textbox",{name:"Message",exact:true}).inputValue(), /Check parser exports/);
    await shot("agent");
    await button(/^Review( · [0-9]+)?$/).click();
    await button("Run checks").click();
    await page.getByText("Checks failed").waitFor();
    assert(await button("Land changes").isDisabled());
    fs.writeFileSync(file, "module.exports = 2;\n");
    await button("Refresh").click();
    await button("Run checks").click();
    await page.locator(".review").getByText("Checks passed").waitFor();
    const beforePlugin = count;
    const changePlugin = async (install, name = /Test companion/, grant = /Changed paths/) => {
      await page.locator(".review").getByRole("button",{name:"Close",exact:true}).first().click();
      await button("Plugins").click();
      const market = page.getByRole("dialog",{name:"Plugin marketplace"});
      await market.getByRole("button",{name}).click();
      if (install) {
        await market.getByLabel(grant).check();
        await button("Install and enable").click();
        await market.getByText(/Installed · Run/).waitFor();
      } else {
        await button("Remove plugin").click();
        await button("Confirm removal").click();
        await market.getByText(/Removed · Run/).waitFor();
      }
      await market.getByRole("button",{name:"Close",exact:true}).click();
      await button(/^Review( · [0-9]+)?$/).click();
      await page.locator(".review").getByText("Not checked").waitFor();
      assert(await button("Land changes").isDisabled());
      await button("Run checks").click();
    };
    const extraSource = path.join(branch,"new module.cjs");
    fs.writeFileSync(extraSource, "// extra source\nexports run() {}\n");
    await changePlugin(true, /Source syntax/, /Changed source paths/);
    await page.locator(".review").getByText("Checks failed").waitFor();
    const firstFailure = page.locator(".review .checks summary[data-passed]").first();
    assert.match(await firstFailure.innerText(),/plugin.source-syntax.v1/);
    assert(await firstFailure.evaluate(el => el.parentElement.open));
    await page.locator(".review").getByText(/"new module.cjs" near line 2/).waitFor();
    assert(await button("Land changes").isDisabled());
    await shot("syntax-blocked");
    await page.setViewportSize({ width: 375, height: 812 });
    assert(await page.locator(".checks details[open] pre").evaluate(el =>
      el.getBoundingClientRect().bottom <= el.closest(".checks").getBoundingClientRect().bottom));
    await shot("syntax-blocked-mobile");
    await page.setViewportSize({ width: 1366, height: 840 });
    fs.writeFileSync(extraSource,"module.exports = {};\n");
    await button("Refresh").click();
    await button("Run checks").click();
    await page.locator(".review").getByText("Checks passed").waitFor();
    fs.unlinkSync(extraSource);
    await changePlugin(false, /Source syntax/);
    await page.locator(".review").getByText("Checks passed").waitFor();
    await changePlugin(true);
    await page.locator(".review").getByText("Checks failed").waitFor();
    assert.match(await firstFailure.innerText(),/plugin.test-companion.v1/);
    await page.locator(".review").getByText(/0 companion updates/).waitFor();
    assert(await button("Land changes").isDisabled());
    await shot("plugin-blocked");
    await changePlugin(false);
    await page.locator(".review").getByText("Checks passed").waitFor();
    assert.equal(count,beforePlugin);
    await button("Split").click();
    await page.locator(".wb-split").first().waitFor();
    await shot("review");
    await button("Inline").click();
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("mobile-review");
    if (process.env.TRACE_TEST_LANDING_HOOK === "1") {
      const hooks = path.join(cwd, ".git", "hooks");
      fs.mkdirSync(hooks, { recursive: true });
      git("config","core.hooksPath",hooks.replace(/\\/g,"/"));
      fs.writeFileSync(path.join(hooks,"post-merge"),
        "#!/bin/sh\necho preserve > late.txt\ngit add -- late.txt\n", { mode: 0o755 });
      const original = git("rev-parse","HEAD").trim();
      await button("Land changes").click();
      const alert = page.locator(".review .checks").getByRole("alert");
      await alert.filter({ hasText: "target checkout has additional changes" }).waitFor();
      assert((await alert.innerText()).includes(git("rev-parse","HEAD").slice(0,8)));
      assert.equal(git("rev-parse","HEAD^1").trim(),original);
      assert.equal(git("rev-parse","HEAD^2"),git("-C",branch,"rev-parse","HEAD"));
      assert.equal(git("show",":late.txt").trim(),"preserve");
      assert(await button("Land changes").isDisabled());
      await page.locator(".review").getByText("Review out of date").waitFor();
      assert.equal(await button("Revert hunk").count(),0);
      assert.equal(await button("Run checks").count(),0);
      assert(await alert.evaluate(el=>el.scrollWidth<=el.clientWidth));
      await shot("git-merge-mobile");
      await page.setViewportSize({ width: 1366, height: 840 });
      await shot("git-merge");
      await button("Refresh").click();
      await page.locator(".review").getByText("This session has not changed anything yet.").waitFor();
      assert.equal(await alert.count(),0);
      await page.locator(".review").getByText("Review only",{exact:true}).waitFor();
      assert.equal(await button("Land changes").count(),0);
      assert.equal(git("show",":late.txt").trim(),"preserve");
      assert.deepEqual(errors, []);
      console.log("Post-merge warning, checkout preservation and disabled retry passed");
      return;
    }
    await button("Land changes").click();
    await page.locator(".review").waitFor({ state: "hidden" }).catch(async e => { throw Error(await page.locator(".review").innerText(), { cause: e }); });
    assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 2;\n");
    await page.locator(".taskname").getByText("main").waitFor();
    assert.match(await page.getByRole("textbox",{name:"Message",exact:true}).inputValue(), /entry points/);
    await shot("mobile");
    await button("Open inspector").click();
    await page.locator(".wb-inspector > header").getByRole("button",{name:"Files"}).click();
    await shot("mobile-files");
    await button("Trace impact of ui/style1.css").click();
    await localRules.locator("summary").first().click();
    await localRules.getByRole("button",{name:"Package",exact:true}).click();
    await localRules.getByText("ui/package.json",{exact:true}).waitFor();
    await indent.getByRole("button",{name:"Use in package"}).waitFor();
    await localRules.scrollIntoViewIfNeeded();
    assert(await localRules.evaluate(e=>e.scrollWidth<=e.clientWidth));
    await shot("package-conventions-mobile");
    await button("Close inspector").click();
    await page.setViewportSize({ width: 1366, height: 800 });
    const brokenExport = "exports = ;\n// unchanged marker\nconst privateValue = 7;";
    const repairExport = (n) => "exports = " + n + ";\n// unchanged marker";
    replies[count] = ["str-replace", { path: "index.js", old_str: "exports = 2;", new_str: brokenExport }];
    replies[count+2] = ["str-replace", { path: "index.js", old_str: brokenExport, new_str: repairExport(3) }];
    await button(/^Run task$/).click();
    await page.getByLabel("Goal and plan").fill("Update @index.js to export three");
    await page.locator(".wb-scope > summary").click();
    await page.locator(".wb-scope").getByText(/index.js/).first().waitFor();
    if (extras.length) {
      const routing=page.locator('select[name="agent"]');
      await routing.selectOption("by:fast");
      await page.getByText(/Need two eligible agents/).waitFor();
      assert(await button("Start task").isDisabled());
      await routing.selectOption("use:acp");
      await page.getByText(/Starting hands this session/).waitFor();
      await routing.selectOption("");
      await page.locator('select[name="reviewer"]').selectOption("acp");
    }
    if(extras.length){
      assert(await button("Start task").isDisabled());
      await page.getByRole("checkbox",{name:"Approve sharing for this task"}).check();
    }
    await shot("task-dialog");
    await page.setViewportSize({width:375,height:740});
    const taskSubmit=button("Start task");
    assert(await taskSubmit.evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
    assert(await page.locator(".wb-modal").evaluate(el=>el.scrollWidth<=el.clientWidth));
    await shot("task-mobile");
    await page.setViewportSize({width:1366,height:800});
    await taskSubmit.click();
    await page.locator(".wb-task").getByText(/Checks passed/).first().waitFor({timeout:30000});
    await page.getByText(/Repairs 1\/2/).waitFor();
    assert(prompts.some(p => p.includes("Indexed evidence") && p.includes("index.js")));
    assert(prompts.some(p => p.includes("SyntaxError")));
    assert(prompts.some(p => p.includes("Approved project convention for .js files: Use LF line endings.")));
    await shot("task-complete");
    const library=page.locator(".repair-library");
    await button(/^Intelligence$/).click();
    await button("Verified repairs").click();
    await library.getByText("Syntax error",{exact:true}).waitFor();
    await library.getByText("Filled a missing expression",{exact:true}).waitFor();
    await library.getByText("index.js:1",{exact:true}).waitFor();
    assert.equal(await library.getByText("Review only").count(),1);
    assert(!prompts.some(p=>p.includes("Approved repair evidence")));
    await library.getByText("index.js:3",{exact:true}).waitFor();
    const disclosure=library.getByText("Preview agent hint",{exact:true});
    await disclosure.focus();
    await page.keyboard.press("Enter");
    const preview=await library.locator(".repair-preview pre").innerText();
    assert(preview.includes("index.js:1 — Filled a missing expression"));
    assert(preview.includes("index.js:3 — Removed lines"));
    assert(!/index.js:2|privateValue|unchanged marker/.test(preview));
    await shot("repair-memory");
    await button("Use in repairs").click();
    await library.getByText("In use",{exact:true}).waitFor();
    await page.setViewportSize({width:375,height:812});
    assert(await library.evaluate(e=>e.scrollWidth<=e.clientWidth));
    await library.locator(".repair-preview").scrollIntoViewIfNeeded();
    assert(await library.locator(".repair-preview pre").evaluate(e=>e.scrollWidth<=e.clientWidth));
    await shot("repair-memory-mobile");
    await button("Pause reuse").click();
    await library.getByText("Reuse paused.").waitFor();
    await button("Use in repairs").click();
    await library.getByText("In use",{exact:true}).waitFor();
    await page.setViewportSize({width:1366,height:800});
    await page.keyboard.press("Escape");
    await button("Task reports").click();
    await page.locator(".run-report > summary").first().click();
    await page.locator(".report-attempt").filter({hasText:"Checks failed"}).waitFor();
    await page.locator(".report-attempt").filter({hasText:"Checks passed"}).waitFor();
    await page.locator(".run-report").getByText(/primary · .*call/).first().waitFor();
    if(extras.length) await page.locator(".run-report").getByText(/review · 1 call/).first().waitFor();
    await shot("reports");
    await page.getByText("Compare benchmarks",{exact:true}).click();
    const reportFile=(harness,model,ok)=>({name:harness+".json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify({
      harness, model, suite:"a".repeat(64), rates:{input:1,output:3},results:[{id:"parser",durationMs:123,ok,reportedTokens:230,repairs:ok?0:1,modelUSD:ok?0.00032:0.00044}]
    }))});
    const bench=page.locator(".benchmark");
    await bench.getByLabel("Run A").setInputFiles(reportFile("Trace","fixture",true));
    await bench.getByLabel("Run B").setInputFiles(reportFile("Baseline","other",false));
    await bench.getByText("Choose reports for the same model.").waitFor();
    await bench.getByLabel("Run B").setInputFiles(reportFile("Baseline","fixture",false));
    await bench.getByText("1/1 · 100%").waitFor();
    assert.equal(await bench.getByText("Failed",{exact:true}).count(),1);
    await bench.getByText("$0.000320",{exact:true}).waitFor();
    assert.equal(await bench.getByRole("row",{name:"Repair attempts 0 1"}).count(),1);
    await bench.getByText("Efficiency needs at least one task that passed in both runs.").waitFor();
    await bench.getByRole("combobox",{name:"Show",exact:true}).selectOption("passed");
    await bench.getByText("No tasks match this filter.").waitFor();
    await bench.getByRole("combobox",{name:"Show",exact:true}).selectOption("all");
    await shot("benchmarks");
    await page.setViewportSize({width:375,height:812});
    assert(await bench.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await shot("benchmarks-mobile");
    await page.setViewportSize({width:1366,height:800});
    await button("Close reports").click();
    await page.getByLabel("Project", { exact: true }).selectOption("1");
    await button(/^Inbox/).click();
    const inboxRow=page.locator(".inbox-row").filter({hasText:"export three"});
    await inboxRow.waitFor();
    await page.getByRole("button",{name:"Running",exact:true}).click();
    await page.getByText("No matching activity").waitFor();
    await page.getByRole("button",{name:"Action needed",exact:true}).click();
    await inboxRow.waitFor();
    await shot("inbox");
    await page.setViewportSize({width:375,height:812});
    await shot("inbox-mobile");
    await inboxRow.click();
    await page.setViewportSize({width:1366,height:800});
    await page.locator(".wb-task").getByText(/Checks passed/).first().waitFor();
    assert.equal(await page.getByLabel("Project",{exact:true}).inputValue(),"0");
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
    await button(/^Review( · [0-9]+)?$/).click();
    await page.locator(".review").getByText("Checks passed").waitFor();
    assert(await button("Land changes").isEnabled());
    await page.locator(".review").getByRole("button",{name:"Close",exact:true}).first().click();
    await button(/^History$/).click();
    await page.locator(".wb-modal .wb-path").first().click();
    await page.getByText("Ready for review.").first().waitFor();
    if(extras.length){
      await button("Select agent").click();
      await page.locator(".desk-engine").filter({hasText:"Custom agent"}).getByRole("button",{name:"Use"}).click();
      await button("Share and switch").click();
      await page.locator(".agent-button").filter({hasText:"Custom agent"}).waitFor();
      await page.getByRole("textbox",{name:"Message",exact:true}).fill("Did you receive previous turns?");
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
    await page.locator(".capture-review summary").filter({hasText:"Console"}).click();
    await page.locator(".capture-review").getByText(/Preview example/).waitFor();
    await page.locator(".capture-review summary").filter({hasText:"Network"}).click();
    await page.locator(".capture-review").getByText(/200 · GET \/preview/).waitFor();
    const baselineImage = await page.getByAltText("App snapshot").getAttribute("src");
    await button("Set baseline").click();
    previewStyle = '<style>h1 { color: #1161a1; border-bottom: 2px solid currentColor }</style>';
    await button("Inspect tablet").click();
    await page.getByText(/768×1024/).waitFor({timeout:30000});
    assert.equal(await button("Compare captures").count(),0);
    await button("Inspect mobile").click();
    await button("Compare captures").waitFor({timeout:30000});
    await button("Compare captures").click();
    assert.ok(baselineImage?.startsWith("data:image/jpeg"));
    assert.equal(await page.getByAltText("Before changes").getAttribute("src"),baselineImage);
    assert.notEqual(await page.getByAltText("App snapshot").getAttribute("src"),baselineImage);
    await page.getByLabel("Compare before and after").press("ArrowRight");
    assert.equal(await page.getByLabel("Compare before and after").inputValue(),"51");
    await shot("compare");
    await button("Finish comparison").click();
    page.once("dialog",d=>d.accept("Improve heading"));
    await button("Annotate h1 Local fixture").click();
    assert.match(await page.getByRole("textbox",{name:"Message",exact:true}).inputValue(),/Improve heading/);
    // The journal can reattach, but must never execute on restart.
    const beforeRestart = count;
    await page.goto("about:blank");
    const done = once(server, "exit");
    requestStop();
    const stopTimer=setTimeout(()=>server.kill("SIGTERM"),15000);
    const [code,signal]=await done;
    clearTimeout(stopTimer);
    assert.equal(signal,null,"Studio required a forced shutdown");
    assert.equal(code,0,"Studio did not exit cleanly");
    await page.goto(await launch());
    await button(/Reattach worktree/).click();
    await button("Resume task").waitFor();
    assert.equal(count, beforeRestart);
    await button(/^Review( · [0-9]+)?$/).click();
    assert(await button("Land changes").isDisabled());
    await page.keyboard.press("Escape");
    await button("Resume task").click();
    await page.locator(".wb-task > div > details > summary").filter({hasText:/Checks passed/}).waitFor();
    assert.equal(count, beforeRestart + 1);
    await button(/^Review( · [0-9]+)?$/).click();
    page.once("dialog",d=>d.accept("Keep the public API stable"));
    await button(/Comment on diff line/).last().click();
    await page.locator(".review").waitFor({state:"hidden"});
    assert.match(await page.getByRole("textbox",{name:"Message",exact:true}).inputValue(),/index.js[\s\S]*Keep the public API stable/);
    assert.equal(count,beforeRestart+1);
    await button(/^Review( · [0-9]+)?$/).click();
    page.once("dialog",d=>d.accept());
    await button("Revert hunk").first().click();
    await page.locator(".review").getByText(/has not changed anything/).waitFor();
    assert(await button("Land changes").isDisabled());
    assert.equal(fs.readFileSync(path.join(checkout(cwd),"index.js"),"utf8"), "module.exports = 2;\n");
    await page.keyboard.press("Escape");
    await page.getByLabel("Project", { exact:true }).selectOption("1");
    const scheduledCount = count;
    await button(/^Run task$/).click();
    await page.getByLabel("Goal and plan").fill("Investigate the export");
    await page.locator('[name="schedule"]').fill("2020-01-01T08:30");
    await button("Schedule task").click();
    await page.getByText("Choose a future local time.").waitFor();
    const next = new Date(Date.now()+3600000);
    await page.locator('[name="schedule"]').fill(new Date(+next-next.getTimezoneOffset()*60000).toISOString().slice(0,16));
    const restart = page.getByRole("checkbox", { name: "Recover after server restart" });
    assert.equal(await restart.isChecked(),false);
    await restart.check();
    const interval = page.locator('select[name="interval"]');
    assert.equal(await interval.inputValue(), "0");
    await interval.selectOption("6");
    await page.getByLabel("Extra checks").fill("3");
    await shot("schedule");
    await button("Schedule task").click();
    await page.locator(".wb-task > div > details > summary").filter({hasText:"Scheduled"}).waitFor();
    assert.equal(await page.getByText(/Restart recovery enabled/).count(),1);
    assert.equal(await page.getByText("Follow-up checks · 3 left · every 6 hours").count(),1);
    await button("Pause task").click();
    await button("Resume task").click();
    await page.getByText(/Restart recovery enabled/).waitFor({state:"detached"});
    await page.locator(".wb-task > div > details > summary").filter({hasText:"Scheduled"}).waitFor();
    await button("Cancel task").click();
    await page.locator(".wb-task > div > details > summary").filter({hasText:"cancelled"}).waitFor();
    assert.equal(count,scheduledCount,"A scheduled task ran before it was due");
    // A second worktree has a different path. Only the normalized diagnostic,
    // checks and failed tree can cause an approved hint to reach this repair.
    await page.getByLabel("Project", { exact:true }).selectOption("0");
    replies[count] = ["str-replace",{path:"index.js",old_str:"exports = 2;",new_str:brokenExport}];
    replies[count+2] = ["str-replace",{path:"index.js",old_str:brokenExport,new_str:repairExport(4)}];
    await button(/^Run task$/).click();
    await page.getByLabel("Goal and plan").fill("Update @index.js to export four");
    await button(/^Start task$/).click();
    // Same four model turns, two local checks and worktree creation as the first repair.
    await page.locator(".wb-task > div > details > summary").filter({hasText:"Checks passed"}).waitFor({timeout:30000})
      .catch(async error => {
        console.error("Repair turns",count-scheduledCount,"task status",await page.locator(".wb-task > div > details > summary").allTextContents());
        throw error;
      });
    assert.equal(count,scheduledCount+4);
    assert(!prompts[scheduledCount].includes("Approved repair evidence"));
    const payload=JSON.parse(prompts[scheduledCount+2]);
    const userText=payload.messages.filter(m=>m.role==="user").flatMap(m=>Array.isArray(m.content)?m.content.map(p=>p.text):[m.content]);
    assert(userText.some(text=>text?.includes(preview)),"The agent should see the exact approved preview");
    assert(prompts[scheduledCount+2].includes("index.js:1 — Filled a missing expression"));
    await page.locator(".wb-task > div > details > summary").click();
    await page.getByText(/Used approved repair/).waitFor();
    await button(/^Intelligence$/).click();
    await button("Verified repairs").click();
    await library.getByText("Review only",{exact:true}).waitFor();
    assert.equal(await library.locator("section").count(),2);
    page.once("dialog",d=>d.accept());
    await library.getByRole("button",{name:"Forget"}).last().click();
    await library.getByText("Repair forgotten.").waitFor();
    assert.equal(await library.locator("section").count(),1);
    await page.keyboard.press("Escape");
    await button("Review rollback").click();
    await button("Roll back task").click();
    await page.locator(".wb-task > div > details > summary").filter({hasText:"original Git tree verified"}).waitFor();
    await button(/^Intelligence$/).click();
    await button("Verified repairs").click();
    await library.getByText("No verified repairs yet").waitFor();
    assert.deepEqual(errors, []);
    console.log("Studio projects, editor conflicts, impact, tasks, history, review, failure, repair, verification, landing and session drafts passed");
  } finally {
    model.close();
    await browser?.close();
    if (server && server.exitCode === null && server.signalCode===null) {
      const done = once(server, "exit");
      requestStop();
      const stopTimer=setTimeout(()=>server.kill("SIGTERM"),15000);
      await done;
      clearTimeout(stopTimer);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
checkStudio().catch(err => { console.error(err); process.exitCode = 1; });
