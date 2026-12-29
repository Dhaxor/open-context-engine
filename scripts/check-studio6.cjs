// A real Studio host and Git repo, deterministic local inference, no developer settings.
const { chromium } = require("playwright");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");
const assert = require("node:assert/strict");

async function check(scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio6-"));
  const cwd = path.join(root, "ledger-app");
  const env = {
    HOME: root,
    USERPROFILE: root,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    APPDATA: root,
    LOCALAPPDATA: root,
  };
  for (const k of ["PATH", "SystemRoot", "PATHEXT", "ComSpec", "NODE_PATH"])
    if (process.env[k]) env[k] = process.env[k];
  // The CLI also launches a browser. Its temporary HOME has no Playwright cache.
  env.PLAYWRIGHT_BROWSERS_PATH = require("./browser-cache.cjs")(chromium.executablePath());
  const report = process.env.TRACE_TEST_REPORT === "1";
  const startup = process.env.TRACE_TEST_START;
  const experience = process.env.TRACE_TEST_EXPERIENCE === "1";
  const unknownSize = startup === "unknown";
  const compare = process.env.TRACE_TEST_PAIRS === "1";
  const regression =
    "if (require('./index')(-5) !== -10) throw Error('wrong refund');\nconsole.log('refund case passed');\n";
  const requests = [];
  let phase = "baseline";
  let browser, server, page;
  const model = http.createServer(async (req, res) => {
    if (req.url === "/demo") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(
        "<!doctype html><html lang='en'><title>Account</title><meta name='viewport' content='width=device-width'><main><h1>Account</h1><button data-testid='confirm' style='height:48px'>Confirm payment</button></main></html>",
      );
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "sable.gguf" }, { id: "paid:cloud" }] }));
    }
    if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [] }));
    if (req.url === "/api/tags") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          models:
            startup === "empty"
              ? []
              : [
                  {
                    name: "local",
                    ...(startup ? { size: unknownSize ? undefined : 500000000, digest: "b".repeat(64) } : {}),
                  },
                  ...(startup
                    ? [
                        { name: "code:cloud", size: 800000000 },
                        { name: "coder", size: 600000000, remote_model: "remote" },
                      ]
                    : []),
                  ...(compare
                    ? [
                        {
                          name: "peer",
                          size: 800000000,
                          digest: "a".repeat(64),
                          details: { parameter_size: "1B" },
                        },
                      ]
                    : []),
                ],
        }),
      );
    }
    const body = [];
    for await (const b of req) body.push(b);
    if (req.url === "/api/show") {
      const lookup = JSON.parse(Buffer.concat(body).toString());
      assert.ok(["local", ...(compare ? ["peer"] : [])].includes(lookup.model));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          details: { parameter_size: "1B" },
          capabilities: ["tools", "vision", "completion"],
        }),
      );
    }
    if (!req.url.endsWith("/chat/completions")) {
      console.error("Unexpected fixture route", req.method, req.url.split("?")[0]);
      res.writeHead(404);
      return res.end();
    }
    requests.push(JSON.parse(Buffer.concat(body).toString()));
    if (scenario) return scenario.respond(res, requests.length);
    if (experience && requests.length === 3) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 2400; i++)
        res.write(
          "data: " +
            JSON.stringify({ choices: [{ index: 0, delta: { content: "a " }, finish_reason: null }] }) +
            "\n\n",
        );
      return res.end(
        "data: " +
          JSON.stringify({
            usage: { prompt_tokens: 24, completion_tokens: 2406 },
            choices: [{ index: 0, delta: { content: "restored-complete" }, finish_reason: "stop" }],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
    }
    const engine = requests.at(-1).model;
    const first =
      !report &&
      !startup &&
      (compare ? requests.filter((r) => r.model === engine).length === 1 : phase === "baseline");
    phase = "done";
    const delta = first
      ? {
          tool_calls: [
            ...(compare
              ? [
                  {
                    id: "test-1",
                    index: 0,
                    type: "function",
                    function: {
                      name: "create-file",
                      arguments: JSON.stringify({ path: "refund.test.js", contents: regression }),
                    },
                  },
                ]
              : []),
            {
              id: "edit-1",
              index: compare ? 1 : 0,
              type: "function",
              function: {
                name: "str-replace",
                arguments: JSON.stringify({
                  path: "index.js",
                  old_str: "amount * 3",
                  new_str: engine === "peer" ? "amount + amount" : "amount * 2",
                }),
              },
            },
            // The peer updates the existing test's diagnostic, leaving the
            // assertion intact. A passing run still needs an explicit review.
            ...(compare && engine === "peer"
              ? [
                  {
                    id: "test-2",
                    index: 2,
                    type: "function",
                    function: {
                      name: "str-replace",
                      arguments: JSON.stringify({
                        path: "index.test.js",
                        old_str: "unexpected total",
                        new_str: "wrong total",
                      }),
                    },
                  },
                ]
              : []),
          ],
        }
      : {
          content: report
            ? "index.js has an incorrect factor. Test the total before merging."
            : startup
              ? "The entry point multiplies the amount by three (index.js:1)."
              : "The total is ready for review.",
        };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({
          usage: { prompt_tokens: 24, completion_tokens: 9 },
          choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : "stop" }],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  try {
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const origin = "http://127.0.0.1:" + model.address().port;
    env.OLLAMA_BASE_URL = origin;
    fs.mkdirSync(cwd);
    const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
    git("init");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    // Exercise Git's Windows checkout conversion in Linux CI as well.
    if (process.env.TRACE_TEST_SESSION || process.platform === "win32") {
      git("config", "core.autocrlf", "true");
      git("config", "core.safecrlf", "false");
    }
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.org");
    const program = "module.exports = amount => amount * 3;\n";
    fs.writeFileSync(path.join(cwd, "index.js"), program);
    for (const dir of ["orders", "checkout", "reports", "currency"]) fs.mkdirSync(path.join(cwd, dir));
    fs.writeFileSync(
      path.join(cwd, "orders/total.ts"),
      "import {rate} from '../currency/rate';\nexport function total(v:number){ return v*rate; }\n",
    );
    for (const dir of ["checkout", "reports"])
      fs.writeFileSync(
        path.join(cwd, dir, "page.ts"),
        "import {total} from '../orders/total';\nexport const order=total(5);\n",
      );
    fs.writeFileSync(path.join(cwd, "currency/rate.ts"), "export const rate = 2;\n");
    fs.writeFileSync(
      path.join(cwd, "Payment.tsx"),
      'export function Payment() {\n  return <button data-testid="confirm">Confirm payment</button>;\n}\n',
    );
    fs.writeFileSync(
      path.join(cwd, "index.test.js"),
      "if(require('./index')(2)!==4)throw Error('unexpected total');\n",
    );
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        scripts: { test: "node index.test.js", build: "node --check index.js" },
        dependencies: { react: "19" },
      }),
    );
    if (compare) {
      // The original command succeeds, then discovers exactly the new test
      // during both the candidate run and the clean detached replay.
      fs.writeFileSync(
        path.join(cwd, "run-refund.js"),
        "if (require('fs').existsSync('refund.test.js')) require('./refund.test.js');\n",
      );
    }
    fs.writeFileSync(path.join(cwd, ".gitignore"), ".open-context/\n");
    git("add", ".");
    git("commit", "-m", "fixture");
    if (report) {
      if (process.platform === "win32") throw Error("Use a Unix PATH for the gh fixture.");
      const gh = path.join(root, "gh");
      env.PATH = root + path.delimiter + env.PATH;
      fs.writeFileSync(path.join(root, "patch.txt"), "9");
      fs.writeFileSync(
        gh,
        `#!/usr/bin/env node
const args=process.argv.slice(2);
const count=require("fs").readFileSync(__dirname+"/patch.txt","utf8");
const number=7,title="Fix wrong order amount",oid="b".repeat(40);
if(args[0]==="issue")console.log("[]");
else if(args[0]==="pr" && args[1]==="list")console.log(JSON.stringify([{number,title,headRefOid:oid,statusCheckRollup:[{name:"test",conclusion:"FAILURE"}]}]));
else if(args[0]==="api"&&args[3].includes("files?"))console.log(JSON.stringify([{filename:"index.js",status:"modified",additions:1,deletions:1,patch:"@@ -1 +1 @@\\n-return amount * 3;\\n+return amount * "+count+";"}]));
else if(args[0]==="api"&&args[3].endsWith("pulls/7"))console.log(JSON.stringify({number,title,head:{sha:oid},base:{sha:"a".repeat(40)},changed_files:1,state:"open"}));
else process.exit(2);
`,
        { mode: 0o700 },
      );
    }
    // The fixture's tiny endpoint runs whether or not an actual model would fit.
    // Make the two RAM cases reproducible even on busy or constrained runners.
    // Only this test's CLI receives the preload. The host policy is unchanged.
    const memory = path.join(root, "test-memory.cjs");
    if (startup) {
      assert.ok(["bare", "offline", "memory", "unknown", "empty"].includes(startup));
      fs.writeFileSync(
        memory,
        [
          'require("node:os").totalmem = () => 16e9;',
          "process.constrainedMemory = () => 0;",
          "process.availableMemory = () => " + (startup === "memory" ? "1e9" : "8e9") + ";",
        ].join("\n"),
        { flag: "wx" },
      );
    }
    const launched = Date.now();
    server = spawn(
      process.execPath,
      [
        ...(startup ? ["--require", memory] : []),
        require.resolve("../dist/cli/index.js"),
        "trace",
        "--no-open",
        ...(startup
          ? startup === "offline"
            ? ["--offline", "--llm-base-url", origin]
            : []
          : [
              "--no-mcp",
              "--auto-edit",
              ...(compare ||
              experience ||
              scenario ||
              process.env.TRACE_TEST_SESSION ||
              process.env.TRACE_TEST_VOICE
                ? ["--zero-cost", "--llm-base-url", origin]
                : []),
              ...(process.env.TRACE_TEST_VOICE ? ["--manage-models", "--hub", "ollama"] : []),
              "--workers",
              "2",
              "--embedding-provider",
              "none",
              "--inspect-app",
              origin + "/demo",
              "-p",
              "ollama",
              "--llm-model",
              "local",
              ...(report ? ["--github", "trace/example"] : []),
              "--check",
              report ? "node --check index.js" : "node index.test.js",
              ...(compare ? ["--check", "node run-refund.js"] : []),
            ]),
      ],
      { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Studio startup timeout")), 30000);
      let data = "";
      server.stderr.on("data", (d) => process.stderr.write(d));
      server.once("exit", () => {
        clearTimeout(timer);
        reject(Error("Studio exited"));
      });
      server.stdout.on("data", (d) => {
        data += d;
        const hit = data.match(/http:\/\/\S+#token=\S+/);
        if (hit) {
          clearTimeout(timer);
          resolve(hit[0]);
        }
      });
    });
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(14500);
    const errors = [],
      violations = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript({ path: require.resolve("axe-core/axe.min.js") });
    const btn = (name, region = page) =>
      region.getByRole("button", { name, exact: typeof name === "string" });
    const message = page.getByRole("textbox", { name: "Message", exact: true });
    const shot = async (name, audit = false) => {
      await page.evaluate(() => document.fonts.ready);
      // A visible notice can still be midway through its entrance fade.
      // Audit the finished colors and layout, without pausing ongoing activity.
      await page.waitForFunction(() =>
        document.getAnimations().every(
          (animation) =>
            animation.playState !== "running" || animation.effect?.getComputedTiming().endTime === Infinity,
        ),
      );
      const root = process.env.STUDIO_SCREENSHOTS;
      if (root) await page.screenshot({ path: path.join(root, name + ".png") });
      const defects = await page.evaluate(async (run) => {
        const overflow = [
          ...document.querySelectorAll(
            ".arch-body,.graph-canvas,.main,.taskbar,.mode-page,.wb-modal[open],.trace-home,.route-strip,.timeline-grid,.wb-run,.wb-form",
          ),
        ]
          .filter((n) => n.offsetWidth && n.scrollWidth > n.offsetWidth + 2)
          .map((n) => n.className);
        if (document.documentElement.scrollWidth > innerWidth) overflow.push("page");
        const a = run
          ? await window.axe.run(document, {
              runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
            })
          : { violations: [] };
        return [...overflow, ...a.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])];
      }, audit);
      if (defects.length) {
        violations.push([name, defects]);
        console.error("layout/a11y", name, JSON.stringify(defects).slice(0, 420));
      }
    };
    const widths = [
      { width: 1440, height: 900 },
      { width: 1024, height: 768 },
      { width: 375, height: 812 },
      { width: 320, height: 680 },
    ];
    const resizeWorkspace = async (viewport) => {
      await page.setViewportSize(viewport);
      // CSS resizes before the media query listener closes or docks the drawer.
      // A still-mounted drawer dims the whole workspace, including its dialogs.
      await page.locator(".wb-nav").waitFor({
        state: viewport.width > 900 ? "visible" : "detached",
      });
    };
    const go = async (name) => {
      if (await page.getByLabel("Workspace mode", { exact: true }).isVisible())
        await page.getByLabel("Workspace mode", { exact: true }).selectOption({ label: name });
      else await btn(name + " mode").click();
    };
    const exit = async () => {
      await page.keyboard.press("Escape");
      await page.locator("dialog[open]").waitFor({ state: "hidden" });
    };
    if (scenario) return await scenario.run({ url, cwd, requests, page, message, btn, errors });
    if (process.env.TRACE_TEST_SESSION) {
      // A second client can change the registry's active id while the first
      // tab is in a child worktree. Its saved conversation id is different.
      const service = new URL("/api/sessions", url);
      const call = async (body) => {
        const auth = new URLSearchParams(new URL(url).hash.slice(1)).get("token");
        const r = await fetch(service, {
          method: body ? "POST" : "GET",
          headers: { Authorization: "Bearer " + auth, "Content-Type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        });
        const data = await r.json();
        if (!r.ok) throw Error(data.error);
        return data;
      };
      const primary = (await call()).sessions.find((s) => s.primary);
      assert.ok(primary);
      const { id, status } = await call({ action: "create", title: "Offline sync" });
      assert.equal(status, "ready");
      const child = (await call()).sessions.find((s) => s.id === id);
      assert.notEqual(child.workspace, cwd);
      const changed = path.join(child.workspace, "index.js");
      assert.equal(fs.readFileSync(changed, "utf8"), program.replace(/\n/g, "\r\n"));
      await call({ action: "activate", id });
      const actions = [];
      page.on("request", (r) => {
        const u = new URL(r.url());
        if (
          ["/api/prompt", "/api/events"].includes(u.pathname) ||
          (u.pathname === "/api/workspace" && r.postDataJSON()?.action === "save")
        )
          actions.push([u.pathname, u.searchParams.get("session")]);
      });
      await page.addInitScript(() => {
        const Source = window.EventSource;
        window.EventSource = class extends Source {
          constructor(...args) {
            super(...args);
            window.reconnect = () => {
              this.close();
              this.dispatchEvent(new Event("error"));
            };
          }
        };
      });
      page.setDefaultTimeout(35000);
      await page.goto(url);
      await page.locator(".wb-run").getByText("Offline sync", { exact: true }).waitFor();
      await call({ action: "activate", id: primary.id });
      await page.evaluate(() => window.reconnect());
      await page.locator(".reconnecting").waitFor({ state: "hidden" });
      await message.fill("Fix the total on the selected branch");
      await btn("Send").click();
      await page.getByText("The total is ready for review.", { exact: true }).first().waitFor();
      assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), program);
      const edited = program.replace("amount * 3", "amount * 2");
      const nativeEdit = edited.replace(/\n/g, "\r\n");
      assert.equal(fs.readFileSync(changed, "utf8"), nativeEdit);
      const wouldLoseDraft = () =>
        page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
      assert.equal(await wouldLoseDraft(), false);
      await message.fill("An unsent follow-up");
      assert.equal(await wouldLoseDraft(), true);
      await go("Build");
      await resizeWorkspace(widths[2]);
      const narrow = page.getByLabel("Source for index.js", { exact: true });
      await page.getByLabel("Build file", { exact: true }).selectOption({ value: "index.js" });
      await narrow.fill("// ship\n" + edited);
      await btn("Save file").click();
      await btn("Discard unsaved edits").waitFor({ state: "hidden" });
      assert.equal(fs.readFileSync(changed, "utf8"), "// ship\r\n" + nativeEdit);
      assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), program);
      assert.ok(actions.filter(([route]) => route === "/api/events").length >= 2);
      assert.equal(actions[0][1], null);
      assert.ok(actions.slice(1).every(([_, key]) => key === id));
      await narrow.fill("// unsaved notes\n" + edited);
      await call({ action: "close", id });
      await page.getByText("Session closed elsewhere").waitFor();
      await btn("Recover drafts (2)").click();
      const box = page.getByLabel("Draft contents");
      assert.equal(await box.inputValue(), "An unsent follow-up");
      assert.match(await page.locator(".recover-draft select option:checked").innerText(), /Offline sync/);
      await shot("closed-session-375", true);
      await page.locator(".recover-draft select").selectOption({ index: 1 });
      assert.equal(await box.inputValue(), "// unsaved notes\n" + edited);
      await exit();
      await btn("Open project session").click();
      await page.getByText("Drafts from a closed session").waitFor();
      assert.equal(await message.inputValue(), "");
      await btn("Recover drafts (2)").click();
      await resizeWorkspace(widths[0]);
      await shot("closed-session-1440", true);
      for (let n = 0; n < 2; n++) {
        await btn("Discard").click();
        await btn("Confirm discard").click();
      }
      await page.locator(".closed-session").waitFor({ state: "hidden" });
      assert.equal(await wouldLoseDraft(), false);
      assert.equal(requests.length, 2);
      assert.deepEqual(errors, []);
      assert.deepEqual(violations, []);
      console.log(
        "Active changes, pinned reconnect, isolated save, external close and both drafts recovered.",
      );
      return;
    }
    if (process.env.TRACE_TEST_VOICE) {
      const draft = "Plan offline reading. Verify that bookmarks still work. Also verify that notes persist.";
      await page.addInitScript((draft) => {
        window.voiceEvents = [];
        // Simulate browser permission and availability. Never request real audio.
        window.SpeechRecognition = class {
          set processLocally(on) {
            window.voiceEvents.push(on);
            this.local = on;
          }
          get processLocally() {
            return this.local;
          }
          start() {
            window.voiceEvents.push("start");
            if (!window.grant) this.onerror({ error: "not-allowed" });
            else this.onresult({ results: [{ 0: { transcript: draft }, isFinal: true }] });
          }
          stop() {
            this.onend();
          }
          abort() {
            window.voiceEvents.push("abort");
          }
        };
      }, draft);
      await page.goto(url);
      page.setDefaultTimeout(35000);
      await page.getByText("Work in ledger-app").waitFor();
      const voice = () => btn("Dictate a message").click();
      const box = page.getByLabel("Dictation transcript");
      await message.fill("unsent");
      await voice();
      assert.equal(await page.getByLabel("On-device recognition only").isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => window.voiceEvents), []);
      await btn("Start listening").click();
      await page.getByText(/Microphone permission denied/).waitFor();
      await page.evaluate(() => {
        window.grant = true;
      });
      await btn("Start listening").click();
      assert.equal(await box.inputValue(), draft);
      assert.equal(await btn("Review task").count(), 0);
      await btn("Stop listening").click();
      assert.deepEqual(await page.evaluate(() => window.voiceEvents), [true, "start", true, "start"]);
      for (const n of [0, 2, 3]) {
        await resizeWorkspace(widths[n]);
        await shot("voice-" + widths[n].width, true);
      }
      await btn("Review task").click();
      assert.equal(await page.getByLabel("Goal and plan").inputValue(), "offline reading");
      assert.equal(await page.locator("select[name=planning]").inputValue(), "plan");
      assert.equal(await page.getByLabel("Success condition 2").inputValue(), "notes persist");
      assert.equal(await page.getByLabel("Approve this goal and evidence plan").isChecked(), false);
      assert.equal(await btn("Create plan").isDisabled(), true);
      await shot("voice-criteria", true);
      await exit();
      await resizeWorkspace(widths[0]);
      assert.equal(await message.inputValue(), "unsent");
      await page.evaluate(() => {
        window.SpeechRecognition = class {
          start() {
            window.voiceEvents.push("remote");
          }
        };
      });
      await voice();
      assert.equal(await btn("Start listening").count(), 0);
      await box.fill("Search this project for total");
      await btn("Review search").click();
      assert.equal(await page.getByLabel("Search projects", { exact: true }).inputValue(), "total");
      await exit();
      await voice();
      await box.fill("Show inbox");
      await btn("Open view").click();
      await page.getByRole("region", { name: "Project inbox" }).waitFor();
      await go("Focus");
      await voice();
      await box.fill("/reset @src/a.ts");
      await btn("Add to draft").click();
      assert.equal(await message.inputValue(), "unsent\nDictation · /reset @ src/a.ts");
      assert.deepEqual(await page.evaluate(() => window.voiceEvents), [true, "start", true, "start"]);
      assert.equal(requests.length, 0);
      assert.deepEqual(errors, []);
      assert.deepEqual(violations, []);
      console.log(
        "Spoken drafts, protected criteria, local-only speech, denied microphone, navigation, no inference and three sizes passed.",
      );
      return;
    }
    if (process.env.TRACE_TEST_ALERTS) {
      // Exercise the real controls and polling path. Simulate OS prompts and a
      // second task, so no host notification is actually generated.
      let attention = false;
      await page.addInitScript(() => {
        window.announced = [];
        window.Notification = class {
          static permission = "default";
          static async requestPermission() {
            return (this.permission = window.canNotify ? "granted" : "denied");
          }
          constructor(title, options) {
            this.title = title;
            this.body = options.body;
            window.announced.push(this);
          }
          close() {
            this.closed = true;
          }
        };
        document.hasFocus = () => !window.behind;
      });
      await page.route(/\/api\/sessions(?:\?|$)/, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        const response = await route.fetch(),
          data = await response.json();
        if (attention)
          data.alerts = [{ project: 0, session: data.sessions[0].id, type: "approval", stamp: "new" }];
        await route.fulfill({ response, json: data });
      });
      await page.goto(url);
      page.setDefaultTimeout(45000);
      await page.getByText("Work in ledger-app").waitFor();
      await btn(/^Inbox/).click();
      await btn("Private alerts").click();
      const box = page.getByRole("dialog", { name: "Private alerts" });
      await box.getByLabel(/Include results/).check();
      await box.getByLabel("Quiet hours").check();
      for (const n of [0, 2, 3]) {
        await resizeWorkspace(widths[n]);
        await shot("alerts-" + widths[n].width, true);
      }
      await btn("Pause for one hour").click();
      await btn("Resume alerts").click();
      await box.getByLabel("Quiet hours").uncheck();
      await btn("Save alerts").click();
      await box.getByText(/Allow notifications/).waitFor();
      await page.evaluate(() => {
        window.canNotify = true;
      });
      await btn("Save alerts").click();
      await box.waitFor({ state: "hidden" });
      assert.equal(
        await page.evaluate(() => JSON.parse(localStorage.getItem("trace.alerts.v1")).mode),
        "all",
      );
      await page.evaluate(() => {
        window.behind = true;
      });
      attention = true;
      await page.waitForFunction(() => window.announced.length === 1);
      assert.deepEqual(await page.evaluate(() => window.announced.map((n) => [n.title, n.body])), [
        ["Trace needs approval", "A decision is waiting in Studio."],
      ]);
      await page.evaluate(() => window.announced[0].onclick());
      await page.getByRole("region", { name: "Project inbox" }).waitFor({ state: "hidden" });
      await page.getByText("Work in ledger-app").waitFor();
      assert.deepEqual(errors, []);
      assert.deepEqual(violations, []);
      console.log(
        "Inbox alerts, permission retry, private text, snooze, click-through and accessibility at 3 sizes passed.",
      );
      return;
    }
    if (experience) {
      await page.addInitScript(() => {
        const Native = window.EventSource;
        window.EventSource = class extends Native {
          constructor(...args) {
            super(...args);
            window.dropTraceStream = () => {
              this.close();
              this.dispatchEvent(new Event("error"));
            };
          }
        };
      });
      await page.goto(url);
      page.setDefaultTimeout(35000);
      return await require("../eval/agent/experience.cjs").run({
        url,
        cwd,
        env,
        launched,
        requests,
        page,
        message,
        btn,
        errors,
      });
    }
    if (startup === "bare") {
      // Drop the first listing without breaking the SSE connection.
      let drop = true;
      await page.route(/\/api\/sessions(?:\?|$)/, async (route) => {
        if (!drop || route.request().method() !== "GET") return route.continue();
        drop = false;
        await route.fulfill({ status: 503, json: { error: "temporarily unavailable" } });
      });
    }
    await page.goto(url);
    if (startup === "bare") {
      await page.getByRole("heading", { name: "Waiting for the workspace" }).waitFor();
      assert.equal(await btn("Map the architecture").count(), 0);
      assert.equal(requests.length, 0);
    }
    if (process.env.TRACE_TEST_BUILD) {
      await btn("Map the architecture").waitFor();
      // A failed or slow editor asset must not block verified source. Focus,
      // selection and the pending draft belong to the person who started typing.
      const script = /\/editor\.js(?:\?|$)/;
      let attempts = 0;
      const delayed = Promise.withResolvers();
      await page.route(script, async (route) => {
        if (++attempts === 1) return route.abort();
        await delayed.promise;
        await route.continue();
      });
      await go("Build");
      const fallback = page.locator(".build-source textarea");
      await page.getByText("Plain text · reload to retry the editor").waitFor();
      const before = await fallback.inputValue();
      assert.ok(before.length);
      await shot("build-plain", true);
      await btn("Reload source").click();
      await page.getByText("Plain text · loading syntax…").waitFor();
      await fallback.focus();
      await fallback.press("Control+Home");
      await page.keyboard.insertText("/*early*/");
      const cursor = () =>
        fallback.evaluate((el) => [el.selectionStart, el.selectionEnd, document.activeElement === el]);
      assert.deepEqual(await cursor(), [9, 9, true]);
      delayed.resolve();
      await page.waitForFunction(() => !!window.TraceEditor);
      await page.unroute(script);
      assert.deepEqual(await cursor(), [9, 9, true]);
      assert.equal(await fallback.inputValue(), "/*early*/" + before);
      await btn("Reload source").click();
      await page.locator(".build-code .view-lines").filter({ hasText: "early" }).first().waitFor();
      assert.equal(attempts, 2);
      page.once("dialog", (dialog) => dialog.accept());
      await btn("Discard unsaved edits").click();
      await btn("Discard unsaved edits").waitFor({ state: "hidden" });
      const select = page.getByLabel("Build file", { exact: true }),
        pathOnDisk = path.join(cwd, "index.js");
      const editor = page.locator(".build-code .view-lines").first();
      const edit = async (text) => {
        await editor.click();
        await page.keyboard.press("Control+Home");
        await page.keyboard.insertText(text);
        await btn("Discard unsaved edits").waitFor();
      };
      await select.selectOption({ value: "index.js" });
      await btn("Load local app").click();
      await page.frameLocator('iframe[title="Running application"]').getByText("Confirm payment").waitFor();
      await edit("/*myDraft*/");
      await shot("build-draft-1440", true);
      // Remounts retain selection and history only for the same checked file.
      await go("Review");
      await go("Build");
      await editor.filter({ hasText: "myDraft" }).waitFor();
      await editor.click();
      await page.keyboard.press("Control+z");
      await btn("Discard unsaved edits").waitFor({ state: "hidden" });
      assert.equal(fs.readFileSync(pathOnDisk, "utf8"), program);
      await edit("/*myDraft*/");
      await select.selectOption({ value: "index.test.js" });
      await editor.filter({ hasText: "unexpected" }).waitFor();
      await go("Focus");
      await go("Build");
      await select.selectOption({ value: "index.js" });
      await editor.filter({ hasText: "myDraft" }).waitFor();
      // Another edit lands between open and save. Never overwrite it.
      fs.writeFileSync(pathOnDisk, "/*incoming*/" + program);
      await btn("Save file").click();
      await page.locator(".build-source [role=alert]").filter({ hasText: "changed on disk" }).waitFor();
      assert.equal(fs.readFileSync(pathOnDisk, "utf8"), "/*incoming*/" + program);
      await go("Explore");
      await go("Build");
      await editor.filter({ hasText: "myDraft" }).waitFor();
      await page.locator(".build-source [role=alert]").filter({ hasText: "changed on disk" }).waitFor();
      assert.ok(await btn("Save file").isDisabled());
      await shot("build-conflict", true);
      await resizeWorkspace(widths[2]);
      const narrow = page.getByLabel("Source for index.js", { exact: true });
      await narrow.waitFor();
      assert.equal(await narrow.inputValue(), "/*myDraft*/" + program);
      page.once("dialog", (d) => d.accept());
      await btn("Discard unsaved edits").click();
      await page.locator(".build-source [role=alert]").waitFor({ state: "hidden" });
      await narrow.waitFor();
      assert.equal(await narrow.inputValue(), "/*incoming*/" + program);
      await narrow.fill("/*revised*/" + program);
      await shot("build-375", true);
      await resizeWorkspace(widths[3]);
      await shot("build-320", true);
      await resizeWorkspace(widths[0]);
      await editor.filter({ hasText: "revised" }).waitFor();
      await editor.click();
      await page.keyboard.press("Control+s");
      await btn("Discard unsaved edits").waitFor({ state: "hidden" });
      assert.equal(fs.readFileSync(pathOnDisk, "utf8"), "/*revised*/" + program);
      assert.equal(await page.locator(".notice").filter({ hasText: "changed on disk" }).count(), 0);
      await btn("Load local app").click();
      await resizeWorkspace(widths[1]);
      await shot("build-1024", true);
      await resizeWorkspace(widths[0]);
      await shot("build-1440", true);
      assert.equal(requests.length, 0);
      assert.deepEqual(violations, []);
      assert.deepEqual(errors, []);
      console.log(
        "Offline editor fallback, late syntax, caret, editor + preview, file & mode drafts, stale source, mobile, discard, keyboard save and four widths passed.",
      );
      return;
    }
    if (report) {
      await page.getByText("Work in ledger-app").waitFor();
      const baseline = git("rev-parse", "HEAD");
      await go("Fleet");
      await btn("Engineering rules").click();
      await btn("New rule").click();
      await page.locator(".engineering select").first().selectOption("pull");
      await page.locator(".engineering select").nth(1).selectOption("github:trace/example");
      await btn("Review rule").click();
      await btn("Enable rule").click();
      await btn("Refresh events").click();
      await btn("Inspect patch").click();
      const snapshot = page.getByLabel("Reviewed pull request input");
      await snapshot.locator('[data-prefix="+"]').filter({ hasText: "amount * 9" }).waitFor();
      assert.equal(requests.length, 0);
      await resizeWorkspace(widths[2]);
      await shot("event-patch", true);
      await resizeWorkspace(widths[0]);
      fs.writeFileSync(path.join(root, "patch.txt"), "8");
      await btn("Share and review").click();
      await page
        .getByRole("alert")
        .getByText(/changed/)
        .or(page.getByText(/checks changed/))
        .first()
        .waitFor();
      assert.equal(requests.length, 0);
      await btn("Refresh patch").click();
      await snapshot.locator('[data-prefix="+"]').filter({ hasText: "amount * 8" }).waitFor();
      await btn("Share and review").click();
      await btn("Inspect task").waitFor({ timeout: 30000 });
      await btn("Inspect task").click();
      const job = page.locator(".wb-task");
      await job
        .locator("summary")
        .filter({ hasText: /Advisory report ready/ })
        .waitFor({ timeout: 40000 });
      const outcome = page.getByRole("article", { name: "Advisory report" });
      await outcome.getByText(/incorrect factor/).waitFor();
      const download = page.waitForEvent("download");
      await btn("Export report", outcome).click();
      const exported = JSON.parse(fs.readFileSync(await (await download).path(), "utf8"));
      assert.equal(exported.format, "trace.advisory/1");
      assert.equal(exported.revision, baseline);
      assert.deepEqual(exported.event, {
        source: "github:trace/example",
        ref: "#7",
        version: "b".repeat(40),
      });
      await outcome.getByRole("heading", { name: "New pull request #7" }).waitFor();
      assert.equal(exported.checks.length, 2);
      assert.match(exported.report, /incorrect factor/);
      await shot("event-report", true);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].tools?.length ?? 0, 0);
      const promptText = JSON.stringify(requests[0].messages);
      assert.ok(promptText.includes("amount * 8") && !promptText.includes("amount * 9"));
      assert.ok(promptText.includes("verifiedLocally") && !promptText.includes("node --check"));
      assert.equal(git("rev-parse", "HEAD"), baseline);
      const worktrees = git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree "))
        .map((l) => l.slice(9));
      assert.equal(worktrees.length, 2);
      for (const dir of worktrees)
        assert.equal(fs.readFileSync(path.join(dir, "index.js"), "utf-8"), program);
      assert.deepEqual(violations, []);
      assert.deepEqual(errors, []);
      console.log(
        "Approved remote patch report passed. Changed evidence rejected, local checks only, one read-only request, both worktrees intact.",
      );
      return;
    }
    if (startup) {
      await page.getByText("Work in ledger-app").waitFor();
      await btn("Map the architecture").waitFor();
      const hint = page.getByLabel("Local model recommendation");
      await hint.waitFor();
      const unavailable = startup === "empty" || startup === "memory" || unknownSize;
      assert.match(
        await hint.innerText(),
        startup === "empty"
          ? /No local model installed/
          : startup === "memory"
            ? /1\.0 GB free at launch · about 2\.6 GB needed/
            : unknownSize
              ? /Local model sizes unavailable/
              : /Local model · local/,
      );
      assert.match(await page.locator(".trace-home").innerText(), /React/);
      if (startup === "offline") await page.locator(".route-tag").getByText("Offline").waitFor();
      const readyMs = Date.now() - launched;
      assert.equal(requests.length, 0);
      for (const width of [widths[3], widths[0]]) {
        await resizeWorkspace(width);
        await hint.waitFor();
        await shot("onboarding-" + startup + "-" + width.width, true);
      }
      await hint
        .getByRole("button", { name: unavailable ? "Find local models" : "Check edit support" })
        .click();
      const pick = page.getByLabel("Local model", { exact: true });
      await pick.waitFor();
      if (startup === "memory") {
        await page.getByLabel("Memory estimate").getByText("Check memory", { exact: true }).waitFor();
        await shot("onboarding-memory-detail", true);
      }
      if (!unavailable) {
        assert.equal(await pick.inputValue(), "local");
        await btn("Try sample edit").waitFor();
      }
      await exit();
      assert.equal(requests.length, 0, "opening the sample cannot submit a request");
      await btn("Map the architecture").click();
      const prompt = await message.inputValue();
      assert.match(prompt, /@index\.js/);
      await btn("Send").click();
      if (unavailable) {
        await page.locator("dialog[open]").getByText("Agent hub", { exact: true }).first().waitFor();
        await exit();
        assert.equal(await message.inputValue(), prompt);
        assert.equal(requests.length, 0);
      } else {
        await page
          .getByText(/entry point multiplies the amount/)
          .first()
          .waitFor();
        const elapsed = Date.now() - launched;
        assert.ok(elapsed < 180000);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].model, "local");
        assert.ok(
          JSON.stringify(requests[0].messages).includes("amount * 3"),
          "the source should be attached to the first turn",
        );
        if (startup === "offline")
          assert.deepEqual(
            requests[0].tools.filter((t) => /^(run-command|web-|mcp__)/.test(t.function.name)),
            [],
          );
        console.log(JSON.stringify({ startup, readyMs, elapsedMs: elapsed, fixture: true }));
        const saved = await page.evaluate(() => [
          location.href,
          JSON.stringify(localStorage),
          JSON.stringify(sessionStorage),
        ]);
        const fragment = new URL(url).hash.slice(7);
        assert.ok(fragment && saved.every((text) => !text.includes(fragment)), "no saved launch key");
        await page.reload();
        await page.getByRole("heading", { name: "Open the Studio link again" }).waitFor();
        await page.setViewportSize(widths[3]); // The locked page has no workspace.
        await shot("link-required-320", true);
        assert.equal(await message.count(), 0);
        await page.goto(url);
        await page
          .getByText(/entry point multiplies the amount/)
          .first()
          .waitFor();
        assert.equal(requests.length, 1, "returning to an authorized session only replays the conversation");
        assert.equal(new URL(page.url()).hash, "");
      }
      if (unavailable) {
        await btn("Explore without AI").click();
        await page.locator(".graph-canvas").waitFor();
        assert.equal(requests.length, 0);
      }
      assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), program);
      assert.deepEqual(violations, []);
      assert.deepEqual(errors, []);
      console.log("First launch " + startup + " passed.");
      return;
    }
    if (compare) {
      page.setDefaultTimeout(60000);
      await page.getByText("Work in ledger-app").waitFor();
      await btn("Select agent").click();
      await btn("Accounts").click();
      await page.getByText("Hosted providers are disabled in $0 mode.").waitFor();
      assert.equal(await btn("Connect for this project").count(), 0);
      await btn("Find local API models").click();
      await page.getByText("sable.gguf", { exact: true }).waitFor();
      assert.equal(await page.getByText("paid:cloud").count(), 0);
      assert.equal(await btn("Connect for this project").isDisabled(), true);
      await shot("account-1440", true);
      await resizeWorkspace(widths[3]);
      await page.getByRole("checkbox", { name: /Allow this local/ }).check();
      await shot("account-320", true);
      await btn("Connect for this project").click();
      await btn("Disconnect").waitFor();
      await resizeWorkspace(widths[0]);
      await btn("Agent hub", page.locator("dialog")).click();
      await page
        .locator(".desk-engine")
        .filter({ hasText: "sable.gguf" })
        .getByRole("button", { name: "Use" })
        .waitFor();
      await btn("Accounts").click();
      await page.getByLabel("Provider account").selectOption("local:sable.gguf");
      await btn("Disconnect").click();
      await btn("Connect for this project").waitFor();
      await btn("Agent hub", page.locator("dialog")).click();
      assert.equal(
        await page
          .locator(".desk-engine")
          .filter({ hasText: "sable.gguf" })
          .getByRole("button", { name: "Use" })
          .count(),
        0,
      );
      assert.equal(requests.length, 0);
      await btn("Local models").click();
      await page
        .locator('select[aria-label="Local model"] option[value="peer"]')
        .waitFor({ state: "attached" });
      await exit();
      await btn("Run task").click();
      const form = page.locator(".wb-modal[open]");
      await form.locator("textarea").first().fill("Ensure total equals double the amount in @index.js");
      const routing = form.locator('[name="agent"]');
      await routing.selectOption("fit");
      await form
        .getByRole("region", { name: "Task recommendation" })
        .getByText(/Capability match/)
        .waitFor();
      assert.equal(await form.getByText(/Consider hosted/).count(), 0);
      await form.locator("textarea").first().fill("Review a patch");
      await form.getByText(/different from local/).waitFor();
      assert.equal(await btn("Start task").isDisabled(), true);
      await form.getByLabel("Approve sharing for this task").check();
      await form.locator("textarea").first().fill("Review the updated patch");
      assert.equal(await form.getByLabel("Approve sharing for this task").isChecked(), false);
      await shot("agent-fit", true);
      await routing.selectOption("");
      await form.locator("textarea").first().fill("Ensure total equals double the amount in @index.js");
      await form.locator('[name="planning"]').selectOption("compare");
      assert.equal(await form.locator('[name="compare"] option[value="ollama:local"]').count(), 0);
      await form.locator('[name="compare"]').selectOption("ollama:peer");
      await form.locator(".criteria-editor summary").click();
      await btn("Add criterion").click();
      await form.getByLabel("Success condition 1").fill("The total matches expected values");
      await form.locator(".criterion select").first().selectOption("fix");
      await form.getByLabel("Expected failure text").fill("unexpected total");
      await btn("Add criterion").click();
      await form.getByLabel("Success condition 2").fill("Review the implementation");
      await form.locator(".criterion").last().locator("select").first().selectOption("review");
      await btn("Add criterion").click();
      await form.getByLabel("Success condition 3").fill("Handle refunds without overpaying");
      const red = form.locator(".criterion").last();
      await red.locator("select").first().selectOption("regression");
      await red.getByLabel("Required check").selectOption("1");
      await red.getByLabel("New test path").fill("refund.test.js");
      await red.getByLabel("Expected success text").fill("refund case passed");
      await red.getByLabel("Expected failure text").fill("wrong refund");
      assert.ok(await btn("Start both").isDisabled());
      await form.getByLabel("Approve this goal and evidence plan").check();
      await form.getByLabel("Success condition 2").fill("Review both alternatives");
      assert.ok(await btn("Start both").isDisabled(), "edits require fresh consent");
      await form.getByLabel("Approve this goal and evidence plan").check();
      await shot("pair-review", true);
      assert.equal(requests.length, 0);
      await btn("Start both").click();
      await form.waitFor({ state: "hidden" });
      const pair = page.getByRole("region", { name: "Solution comparison" });
      if (!(await pair.isVisible()))
        await btn(/^Task queue/)
          .first()
          .click();
      await pair
        .getByText(/review the remaining criteria/)
        .nth(1)
        .waitFor({ timeout: 120000 });
      assert.deepEqual(requests.map((r) => r.model).sort(), ["local", "local", "peer", "peer"]);
      await shot("pair-criteria", true);
      let changedChecks = 0;
      for (let i = 0; i < 2; i++) {
        await pair.getByRole("button").nth(i).click();
        await btn("Review criteria").first().click();
        const proof = page.locator(".criteria-proof");
        await proof.getByText(/passed.*Original failed with expected text.*candidate passed/).waitFor();
        const changed = proof.locator(".changed-check");
        const edited = (await changed.count()) > 0;
        if (edited) {
          changedChecks++;
          assert.equal(await changed.count(), 1);
          assert.ok(
            await changed.evaluate((element) => {
              const style = getComputedStyle(element);
              const canvas = document.createElement("canvas").getContext("2d");
              canvas.fillStyle = style.color;
              return canvas.fillStyle === style.getPropertyValue("--warn").trim().toLowerCase();
            }),
            "the changed test should use the theme's warning color",
          );
          assert.match(await changed.innerText(), /index\.test\.js/);
          assert.equal(await proof.getByText(/passed.*fixed/).count(), 0);
          await proof.getByText(/Verify that it still tests the original behavior/).waitFor();
        } else await proof.getByText(/passed.*fixed/).waitFor();
        await proof.getByText(/Original \+ test · exit 1 .*blob [a-f0-9]{12}/).waitFor();
        await resizeWorkspace(widths[2]);
        await shot(edited ? "changed-check-phone" : "pair-proof-phone", true);
        await resizeWorkspace(widths[0]);
        const decisions = proof.getByLabel("Decision");
        assert.equal(await decisions.count(), edited ? 2 : 1);
        for (let n = 0; n < (await decisions.count()); n++) {
          await decisions.nth(n).selectOption("confirmed");
          await proof
            .getByLabel("Evidence or reason")
            .nth(n)
            .fill(edited && !n ? "Same assertion, new message." : "Checked both totals.");
        }
        // A narrower viewport must not leave the focused evidence field
        // under the action bar. Check the actual scrollable part of the dialog.
        await resizeWorkspace(widths[2]);
        await page.waitForFunction(
          () => {
            const form = document.querySelector(".criteria-proof");
            const input = form?.querySelector("input:focus");
            if (!input) return false;
            const bounds = form.getBoundingClientRect(),
              box = input.getBoundingClientRect();
            return box.top >= bounds.top + 4 && box.bottom <= bounds.bottom - 4;
          },
          null,
          { timeout: 4000 },
        );
        if (edited) await shot("changed-check-focus-phone", true);
        await resizeWorkspace(widths[0]);
        await btn("Record decisions").click();
        await form.waitFor({ state: "hidden" });
        if (edited) {
          await btn("Review criteria").first().click();
          await proof.getByText(/confirmed.*Same assertion, new message/).waitFor({ timeout: 10000 });
          assert.match(await proof.locator(".changed-check").innerText(), /index\.test\.js/);
          assert.equal(await decisions.count(), 0);
          await page.keyboard.press("Escape");
          await form.waitFor({ state: "hidden" });
        }
        await btn(/^Task queue/)
          .first()
          .click();
      }
      assert.equal(changedChecks, 1, "only edits to an existing test should require another decision");
      await pair
        .getByText(/Verified/)
        .nth(1)
        .waitFor();
      await shot("pair-verified", true);
      const dirs = git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree "))
        .map((l) => l.slice(9));
      assert.equal(dirs.length, 3, "both detached regression checkouts were cleaned up");
      assert.equal(fs.existsSync(path.join(cwd, "refund.test.js")), false);
      for (const dir of dirs.filter((d) => path.resolve(d) !== path.resolve(cwd))) {
        assert.equal(
          fs.readFileSync(path.join(dir, "refund.test.js"), "utf8").replace(/\r\n/g, "\n"),
          regression,
        );
      }
      const actual = dirs.map((d) => fs.readFileSync(path.join(d, "index.js"), "utf8"));
      assert.ok(
        actual.includes(program) &&
          actual.some((v) => v.includes("amount * 2")) &&
          actual.some((v) => v.includes("amount + amount")),
      );
      assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), program);
      assert.deepEqual(violations, []);
      assert.deepEqual(errors, []);
      console.log(
        "Two reviewed solutions on one base, both evidence decisions, zero-cost loopback and isolated worktrees passed.",
      );
      return;
    }
    await page.getByText("Work in ledger-app").waitFor();
    await btn("Map the architecture").waitFor();
    await btn("Project setup").click();
    await page.getByText("npm test", { exact: true }).waitFor();
    await shot("setup", true);
    await btn("Workspace controls").click();
    await btn("Save environment").waitFor();
    const download = page.waitForEvent("download");
    await btn("Save environment").click();
    const saved = await (await download).path();
    const lock = JSON.parse(fs.readFileSync(saved, "utf8"));
    assert.equal(lock.format, "trace.environment/1");
    assert.ok(lock.files.some((x) => x.path === "package.json"));
    const envCompare = page.locator(".control-view input[type=file]");
    await envCompare.setInputFiles(saved);
    await page.getByText("All captured inputs match.").waitFor();
    await shot("policy-controls", true);
    await resizeWorkspace(widths[2]);
    lock.runtime.node = "0.0.0";
    await envCompare.setInputFiles({
      name: "other.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(lock)),
    });
    await page.getByText("Environment differs").waitFor();
    await shot("environment-drift", true);
    await resizeWorkspace(widths[0]);
    await exit();
    await btn("Project setup").click();
    await btn("Draft first question").click();
    assert.match(await message.inputValue(), /index.js/);
    await message.fill("Compare totals");
    for (const width of widths) {
      await resizeWorkspace(width);
      await go("Focus");
      await shot("focus-" + width.width, width.width === 1440 || width.width === 375);
      for (const name of ["Build", "Review", "Explore", "Fleet"]) {
        await go(name);
        const view = page.getByRole("region", { name: name + " workspace" });
        await view.waitFor();
        if (name === "Explore") {
          if (width.width < 680) await btn(/^Browse modules/).click();
          await page.getByLabel("Filter modules").waitFor();
          await page.locator(".arch-grid > aside .arch-modules button").filter({ hasText: "orders" }).click();
          const graph = page.locator(".graph-canvas");
          await graph.locator("g").nth(2).waitFor({ state: "attached" });
          if (width.width === 1440 || width.width === 375) {
            await graph.locator("button").filter({ hasText: "currency" }).press("Enter");
            await graph.locator(".arch-node").getByText("currency", { exact: true }).waitFor();
            assert.ok(await graph.locator(".arch-node").evaluate((n) => n === document.activeElement));
            await page.locator(".graph-trail button").last().click();
            await btn("File map").click();
            await graph.getByText("orders/total.ts", { exact: true }).waitFor();
            const inbound = graph.locator('[data-side="in"]');
            const labels = await inbound
              .locator("span small")
              .evaluateAll((els) =>
                els.map((el) => ({ folder: el.innerText, clipped: el.scrollWidth > el.clientWidth + 1 })),
              );
            assert.deepEqual(labels.map((el) => el.folder).sort(), ["checkout/", "reports/"]);
            assert.ok(labels.every((el) => !el.clipped));
            for (const folder of ["checkout", "reports"]) {
              assert.match(
                await inbound.filter({ hasText: folder }).getAttribute("aria-label"),
                new RegExp(folder + "/page\\.ts"),
              );
            }
            await shot("file-graph-" + width.width, true);
            await graph.getByRole("button", { name: "Module", exact: true }).click();
          }
        }
        if (name === "Build" && width.width === 1440) {
          await btn("Load local app").click();
          await page
            .frameLocator('iframe[title="Running application"]')
            .getByText("Confirm payment")
            .waitFor();
        }
        await shot(name.toLowerCase() + "-" + width.width, width.width === 1440);
      }
      await go("Focus");
      assert.equal(await message.inputValue(), "Compare totals");
    }
    await resizeWorkspace(widths[0]);
    await btn("Local preview").click();
    await btn("All sizes").click();
    await page.getByRole("group", { name: "Responsive previews" }).waitFor({ timeout: 60000 });
    assert.equal(await page.locator(".visual-sizes img").count(), 3);
    await page.locator(".visual-sources summary").click();
    await page.getByLabel("Rendered element").selectOption({ index: 1 });
    await page
      .locator(".visual-sources")
      .getByText(/Payment.tsx:2/)
      .waitFor();
    await shot("source-inspection", true);
    await btn("Set baseline").click();
    await btn("Inspect desktop").click();
    await page
      .locator(".visual-compare")
      .getByText(/Within tolerance/)
      .waitFor();
    await exit();
    await page.keyboard.press("Alt+3");
    await page.getByRole("region", { name: "Review workspace" }).waitFor();
    await page.keyboard.press("Escape");
    await btn("Run task").click();
    const form = page.locator(".wb-modal[open]");
    await form.locator("textarea").first().fill("Fix the total in index.js");
    await form.locator(".criteria-editor summary").click();
    await btn("Add criterion").click();
    await form.getByLabel("Success condition 1").fill("The total matches expected values");
    await form.locator(".criterion select").first().selectOption("fix");
    await form.getByLabel("Expected failure text").fill("unexpected total");
    await form.locator(".wb-scope > summary").click();
    await form.locator(".compiled summary").first().click();
    await shot("criteria", true);
    await resizeWorkspace(widths[2]);
    await shot("criteria-phone", true);
    await resizeWorkspace(widths[0]);
    await exit();
    await message.fill("Correct the total in index.js");
    await btn("Send").click();
    await page.getByText("The total is ready for review.", { exact: true }).first().waitFor();
    assert.equal(
      await btn("Inspect checks").isDisabled(),
      true,
      "a checkpoint is not a passing verification",
    );
    await page.locator('.route-strip button[aria-label="Inspect result"][aria-current="step"]').waitFor();
    await btn("Inspect work").click();
    await page.getByLabel("Event details").getByText("Edited index.js", { exact: true }).waitFor();
    await exit();
    await btn("Open timeline").click();
    await page
      .getByLabel("Recorded events")
      .getByRole("button", { name: /Checkpoint [a-z0-9]+/ })
      .last()
      .click();
    await page.locator(".event-frame > summary").click();
    await page.locator(".event-frame button").filter({ hasText: "index.js" }).first().click();
    await page
      .getByLabel("Event details")
      .getByText(/Edited index.js/)
      .waitFor();
    await shot("timeline-edit", true);
    await btn(/End of this turn/).click();
    await btn("Compare changes").click();
    await page.locator(".trace-delta").filter({ hasText: "amount * 2" }).waitFor();
    await shot("checkpoint-compare", true);
    await btn("Checkpoint").click();
    await btn("Replay").click();
    await btn("Pause").click();
    await page
      .getByLabel("Recorded events")
      .getByRole("button", { name: /Checkpoint [a-z0-9]+/ })
      .last()
      .click();
    await btn("Branch from here").click();
    await page.getByLabel("Replay recorded agent edits").check();
    await page.locator(".trace-delta").filter({ hasText: "amount * 2" }).waitFor();
    await resizeWorkspace(widths[2]);
    await page.waitForFunction(
      () => {
        const current = document.querySelector('.timeline-grid nav [aria-current="step"]');
        if (!current || !current.parentElement) return false;
        const item = current.getBoundingClientRect();
        const nav = current.parentElement.getBoundingClientRect();
        return item.top >= nav.top - 1 && item.bottom <= nav.bottom + 1;
      },
      null,
      { timeout: 5000 },
    );
    assert.match(
      await page.getByLabel("Event position").getAttribute("aria-valuetext"),
      /of \d+ · Checkpoint/,
    );
    assert.ok(await page.getByLabel("Replay recorded agent edits").isChecked());
    await shot("checkpoint-branch-phone", true);
    await resizeWorkspace(widths[0]);
    await page.getByText("1 recorded file change", { exact: true }).waitFor();
    await shot("checkpoint-branch", true);
    await btn("Create branch").click();
    await page
      .getByText(/^Branched from .+ with 1 recorded file change\./)
      .first()
      .waitFor();
    assert.equal(requests.length, 2, "replay and branch do not call inference");
    const copies = git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice(9));
    assert.equal(copies.length, 2);
    for (const copy of copies)
      assert.match(fs.readFileSync(path.join(copy, "index.js"), "utf8"), /amount \* 2/);
    await shot("branched", true);

    const png = await page.locator(".taskbar").screenshot({ type: "png" });
    await btn("Attach reference files").click();
    await page.getByLabel("Reference files", { exact: true }).setInputFiles({
      name: "sample.trace-frame",
      mimeType: "application/json",
      buffer: Buffer.from(
        JSON.stringify({
          format: "trace.frame/1",
          width: 960,
          height: 60,
          image: png.toString("base64"),
          layers: [{ type: "FRAME", width: 960, height: 60, depth: 0 }],
        }),
      ),
    });
    await page.getByRole("img", { name: "Preview design-frame.png" }).waitFor();
    await page.getByText("design-layout.json", { exact: true }).waitFor();
    await btn("Draft implementation").click();
    await shot("frame-review", true);
    await exit();
    assert.equal(requests.length, 2, "Figma drafts are not sent without confirmation");
    assert.match(await message.inputValue(), /visual reference/);

    await go("Fleet");
    await btn("Engineering rules").click();
    await btn("New rule").click();
    await page.locator(".engineering select").first().selectOption("bug");
    await page.getByLabel("Title or reference contains").fill("bug-");
    await page
      .getByLabel("Project instructions")
      .fill("Correct the total in index.js and demonstrate a passing check.");
    await btn("Review rule").click();
    await btn("Enable rule").waitFor();
    await shot("rule-review", true);
    await btn("Enable rule").click();
    await btn("Record event").click();
    await page.getByLabel("Event reference").fill("UI-12");
    await page.getByLabel("Short description").fill("Incorrect total");
    await btn("Record for review").click();
    await page.getByText(/matches the rule/).waitFor();
    await page.getByLabel("Event reference").fill("BUG-12");
    await btn("Record for review").click();
    await btn("Approve run").waitFor();
    await shot("review-event", true);
    assert.equal(requests.length, 2, "a pending event cannot dispatch a model call");
    const before = git("rev-parse", "HEAD");
    const primary = fs.readFileSync(path.join(cwd, "index.js"), "utf8");
    phase = "baseline";
    // Lose one journal read. A queue refresh must recover the result
    // without any manual button, tracker refresh or repeated approval.
    let journalReads = 0,
      trackerPolls = 0;
    await page.route(/\/api\/workspace(?:\?|$)/, (route) => {
      const r = route.request();
      if (r.method() === "POST") {
        const body = r.postDataJSON();
        if (body.action === "engineering") {
          if (body.change?.op === "poll") trackerPolls++;
          if (!body.change && ++journalReads === 1) return route.abort();
        }
      }
      return route.continue();
    });
    const req = page.waitForRequest(
      (r) =>
        r.url().includes("/api/workspace") &&
        r.method() === "POST" &&
        r.postDataJSON()?.change?.op === "approve",
    );
    await btn("Approve run").click();
    const issued = await req;
    await btn("Inspect task").waitFor({ timeout: 30000 });
    const replay = await page.request.post(issued.url(), {
      headers: issued.headers(),
      data: issued.postData(),
    });
    assert.ok(replay.status() >= 400, "A replayed event approval must fail");
    await page.getByText(/Waiting for the latest task result/).waitFor({ timeout: 120000 });
    await page.getByText("Review the resulting task.").waitFor({ timeout: 120000 });
    await page.getByText(/Run limit reached/).waitFor();
    assert.equal(trackerPolls, 0, "passive status reads never refresh external trackers");
    assert.ok(journalReads >= 2, "the interrupted local read was retried");
    assert.equal(requests.length, 4, "event dispatch once");
    assert.equal(
      git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree ")).length,
      3,
    );
    assert.equal(git("rev-parse", "HEAD"), before);
    assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), primary);
    await shot("event-result", true);
    assert.deepEqual(errors, []);
    assert.deepEqual(violations, []);
    console.log(
      "Studio 6 · four widths, five modes, retained drafts, criteria, project setup, timeline, real isolated branch, no replay calls and accessibility passed.",
    );
  } catch (e) {
    if (page) {
      if (process.env.STUDIO_SCREENSHOTS)
        await page
          .screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, "error-6.png") })
          .catch(() => {});
      console.error(
        (
          await page
            .locator("body")
            .innerText()
            .catch(() => "")
        ).slice(-560),
      );
    }
    throw e;
  } finally {
    await browser?.close();
    if (server && server.exitCode === null) {
      server.kill("SIGINT");
      await Promise.race([once(server, "exit"), new Promise((r) => setTimeout(r, 3500))]);
      if (server.exitCode === null) server.kill();
    }
    model.closeAllConnections();
    model.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
module.exports = { check };
if (require.main === module)
  check().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
