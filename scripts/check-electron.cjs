// Run in a disposable build with a matching Electron SQLite binary, after npm run build.
// The bootstrap keeps the OS protocol registry, profile and user's repository untouched.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { _electron } = require("playwright");

async function check() {
  const packaged = process.env.TRACE_PACKAGED_BIN;
  const electron = packaged || process.env.TRACE_ELECTRON_BIN || require("electron");
  const main = require.resolve("../desktop/main.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-window-"));
  const repo = path.join(tmp, "sample");
  const bootstrap = path.join(tmp, "launch.cjs");
  let host;
  const calls = [];
  const model = require("node:http").createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = "";
    for await (const buf of req) body += buf;
    calls.push(JSON.parse(body));
    const edit = calls.length === 2;
    const delta = edit
      ? {
          tool_calls: [
            {
              id: "change",
              index: 0,
              type: "function",
              function: {
                name: "str-replace",
                arguments: JSON.stringify({
                  path: "index.js",
                  old_str: "exports = 1;",
                  new_str: "exports = 2;",
                }),
              },
            },
          ],
        }
      : { content: "Ready for review." };
    const response = {
      usage: { prompt_tokens: 30, completion_tokens: 10 },
      choices: [{ index: 0, delta, finish_reason: edit ? "tool_calls" : "stop" }],
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(response) + "\n\ndata: [DONE]\n\n");
  });
  try {
    model.listen(0, "127.0.0.1");
    await require("node:events").once(model, "listening");
    const env = {};
    for (const key of [
      "PATH",
      "Path",
      "PATHEXT",
      "ComSpec",
      "SystemRoot",
      "WINDIR",
      "DISPLAY",
      "XAUTHORITY",
      "LANG",
      "LD_LIBRARY_PATH",
    ])
      if (process.env[key]) env[key] = process.env[key];
    for (const key of [
      "HOME",
      "USERPROFILE",
      "TMP",
      "TEMP",
      "TMPDIR",
      "APPDATA",
      "LOCALAPPDATA",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
    ])
      env[key] = tmp;
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.OLLAMA_BASE_URL = "http://127.0.0.1:" + model.address().port;
    fs.mkdirSync(repo);
    // A new user has no workspace config, stored API keys or local model.
    fs.writeFileSync(path.join(repo, "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(
      path.join(repo, "index.test.js"),
      "require('node:assert/strict').equal(require('./index.js'),2);\n",
    );
    fs.writeFileSync(
      path.join(repo, "jobs.proto"),
      'syntax = "proto3";\npackage tests.v1;\nservice Jobs { rpc Watch (Request) returns (stream Update); }\nmessage Request {}\nmessage Update {}\n',
    );
    fs.mkdirSync(path.join(repo, "logic"));
    fs.writeFileSync(
      path.join(repo, "logic", "render.ts"),
      "interface Box<out T>{value:T}\nexport function render(){return 42}\nexport class Cache { read(){return this.lookup()} lookup(){return 42} static read(){return -1} }\n",
    );
    fs.writeFileSync(path.join(repo, "public.ts"), "export {render as display} from './logic/render.js';\n");
    fs.writeFileSync(
      path.join(repo, "app.ts"),
      ["import {display} from './public.js';", "export function start(){return display()}",
        "import {Cache} from './logic/render.js';","export function load(cache: Cache){return cache.read()}",
        ...Array.from({ length: 107 }, (_, n) => "export function page" + (n + 1) + "(){return display()}"),
      ].join("\n"),
    );
    const git = (...args) =>
      execFileSync("git", args, { env, cwd: repo, windowsHide: true, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("add", "index.js", "index.test.js", "jobs.proto", "logic/render.ts", "public.ts", "app.ts");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "seed");
    fs.writeFileSync(
      bootstrap,
      [
        'const { app,dialog,BrowserWindow }=require("electron");',
        'app.setPath("userData",__dirname);',
        "app.setAsDefaultProtocolClient=()=>true;",
        "dialog.showErrorBox=(title,message)=>{console.error(title,message);app.exit(1);};",
        'app.on("browser-window-created",(_,win)=>{ win.on("show",()=>win.hide()); win.webContents.setBackgroundThrottling(false); });',
        "require(" + JSON.stringify(main) + ");",
      ].join("\n"),
    );
    const launch = (explicit = false) =>
      _electron.launch({
        executablePath: electron,
        env,
        cwd: repo,
        args: [
          "--disable-gpu",
          "--user-data-dir=" + tmp,
          ...(packaged ? [] : [bootstrap]),
          "--workspace",
          repo,
          ...(explicit ? ["--check", "node --check index.js"] : [
            "--rates", "trace=1=3", "--daily-usd", "2", "--reserve-usd", "0.25",
            "--reserve-models", "trace=0.30", "--tool-rates", "run-command=0.10",
          ]),
        ],
        timeout: 30000,
      });
    host = await launch(true);
    const errors = [];
    host.on("window", (page) => page.on("pageerror", (err) => errors.push(err.message)));
    const page = await host.firstWindow({ timeout: 20000 });
    page.setDefaultTimeout(12000);
    const button = (p, name) => p.getByRole("button", { name, exact: true });
    await button(page, "Workspace layout").waitFor();
    assert.equal(await page.evaluate(() => window.traceDesktop?.version), 1);
    assert.equal(await page.evaluate(() => window.traceDesktop.chooseCheck("npm test")), false);
    const version = await host.evaluate(() => process.versions.electron);
    assert.equal(version, require("../desktop/package.json").devDependencies.electron);
    if (packaged) {
      const details = await host.evaluate(async ({ app }) => {
        const path = process.getBuiltinModule("node:path");
        const appPath = app.getAppPath();
        const req = process.getBuiltinModule("node:module").createRequire(path.join(appPath, "package.json"));
        const store = new (req("./dist/core/sqlite-store").SqliteStore)(
          path.join(app.getPath("userData"), "probe"),
          4,
        );
        try {
          await store.initialize();
          const language = await req("./dist/core/ast-graph-shared").loadLanguage("javascript");
          return {
            packaged: app.isPackaged,
            release: app.getVersion(),
            archive: path.basename(appPath),
            vector: store.isVectorAvailable(),
            grammar: !!language,
            sqlite: req.resolve("better-sqlite3").startsWith(appPath + path.sep),
            profile: app.getPath("userData"),
          };
        } finally {
          store.close();
        }
      });
      assert.equal(details.packaged, true);
      assert.equal(details.release, require("../package.json").version);
      assert.equal(details.archive, "app.asar");
      assert(details.sqlite && details.vector && details.grammar, JSON.stringify(details));
      assert.equal(fs.realpathSync(details.profile), fs.realpathSync(tmp));
      console.log(
        "Packaged app " + details.release + " resolved bundled SQLite, sqlite-vec and JavaScript grammar.",
      );
    }
    async function detach(name) {
      await button(page, "Workspace layout").click();
      const windowCreated = host.waitForEvent("window", { timeout: 10000 });
      await button(page, "Detach " + name).click();
      const panel = await windowCreated;
      panel.setDefaultTimeout(10000);
      await button(panel, "Return to workspace").waitFor();
      assert.equal(panel.url(), "about:blank");
      assert(
        await panel.evaluate(
          () => window.opener === null && typeof require === "undefined" && typeof process === "undefined",
        ),
      );
      const settings = await host.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => {
          const { nodeIntegration, contextIsolation, sandbox } = w.webContents.getLastWebPreferences();
          return !nodeIntegration && contextIsolation && sandbox;
        }),
      );
      assert(settings.length >= 2 && settings.every(Boolean));
      return panel;
    }
    await button(page, "Intelligence").click();
    await button(page, "Explore architecture").click();
    await button(page, "Service map").click();
    await button(page, "gRPC").click();
    await page.getByText("In · Request / Out · Update", { exact: true }).waitFor({ timeout: 20000 });
    await page.getByText("jobs.proto:3", { exact: true }).waitFor();
    console.log("Indexed gRPC contract inspected in the desktop service map.");
    await button(page, "Modules").click();
    await page.getByLabel("Filter modules").fill("render.ts");
    await page.locator(".arch-grid > aside .arch-modules button").filter({ hasText: "logic" }).click();
    const symbols = page.locator(".symbol-impact");
    await symbols.locator("summary").click();
    await symbols
      .getByRole("button", { name: /render.*logic\/render.ts/ })
      .first()
      .click();
    await button(page, "Trace callers").click();
    await page.locator(".callers").getByText("100 paths", { exact: true }).waitFor();
    await button(page, "Widen scan").click();
    await page.locator(".callers").getByText("108 paths", { exact: true }).waitFor();
    await page.getByLabel("Filter callers").fill("page107");
    await page.locator(".callers .arch-modules button").click();
    await page.locator(".callers").getByText("page107 → render()").waitFor();
    console.log("Widened the caller report and selected an additional route.");
    const forwards = page
      .locator(".callers")
      .getByRole("button", { name: /re-exports display.*public\.ts:1/ });
    await forwards.waitFor();
    if (process.env.STUDIO_SCREENSHOTS)
      await page.screenshot({
        path: path.join(process.env.STUDIO_SCREENSHOTS, "desktop-callers.png"),
        scale: "css",
      });
    await forwards.click();
    await page.locator(".monaco-editor .view-lines").filter({ hasText: "display" }).first().waitFor();
    console.log("Packaged Trace followed a TypeScript re-export into its source file.");
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await button(page, "Intelligence").click();
    await button(page, "Explore architecture").click();
    await page.getByLabel("Filter modules").fill("render.ts");
    await page.locator(".arch-grid > aside .arch-modules button").filter({ hasText: "logic" }).click();
    await symbols.locator("summary").click();
    await symbols.getByRole("button",{name:/Cache.*logic\/render.ts/}).first().click();
    await button(page,"Trace callers").click();
    await page.getByLabel("Filter methods").fill("lookup");
    await page.getByRole("button",{name:/lookup.*Line 3/}).click();
    const methodReport = page.locator(".callers");
    await methodReport.getByText("load → Cache.prototype.lookup()").waitFor();
    await methodReport.getByText("parameter type Cache").waitFor();
    if (process.env.STUDIO_SCREENSHOTS)
      await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS,"desktop-method.png"), scale:"css" });
    await methodReport.getByRole("button",{name:/Cache.prototype.lookup.*logic\/render.ts:3:51/}).click();
    const editorLines=page.locator(".monaco-editor .view-lines").first();
    await editorLines.filter({hasText:"lookup"}).waitFor();
    await page.keyboard.insertText("cursorHere");
    await editorLines.filter({hasText:"cursorHerelookup"}).waitFor();
    await page.keyboard.press("Control+z");
    await editorLines.filter({hasText:"cursorHere"}).waitFor({state:"hidden"});
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({state:"hidden"});
    console.log("Class method evidence reached the correct definition column in packaged Trace.");
    const inspector = await detach("inspector");
    await button(inspector, "Files").click();
    await inspector.getByRole("searchbox").fill("index.js");
    await button(inspector, "Trace impact of index.js").waitFor();
    await inspector.getByTitle("index.js", { exact: true }).click();
    await page.locator(".monaco-editor .view-lines").filter({ hasText: "exports" }).first().waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    const consolePane = await detach("console");
    assert.equal(host.windows().length, 3);
    await consolePane.getByLabel("Shell command").fill("unexecuted draft");
    await button(page, "Workspace layout").click();
    await page.getByRole("button", { name: /^light$/i }).click();
    for (const panel of [inspector, consolePane])
      await panel.waitForFunction(() => document.documentElement.dataset.scheme === "light");
    await page.getByLabel("Layout name").fill("Side by side");
    await button(page, "Save").click();
    await button(page, "Side by side").waitFor();
    await page.waitForFunction(() => window.traceDesktop.layout.read()?.includes("Side by side"));
    const originalPort = new URL(page.url()).port;
    await button(page, "Dock inspector").click();
    await page.keyboard.press("Escape");
    await page.getByRole("searchbox").waitFor();
    assert.equal(await page.getByRole("searchbox").inputValue(), "index.js");
    await consolePane.close();
    await page.getByLabel("Shell command").waitFor();
    assert.equal(await page.getByLabel("Shell command").inputValue(), "unexecuted draft");
    const again = await detach("console");
    assert.equal(await again.getByLabel("Shell command").inputValue(), "unexecuted draft");
    const closed = again.waitForEvent("close", { timeout: 10000 });
    await page.close();
    await closed;
    await host.close().catch(() => {});
    host = await launch();
    const restored = await host.firstWindow({ timeout: 20000 });
    restored.setDefaultTimeout(12000);
    await button(restored, "Workspace layout").click();
    await button(restored, "Side by side").waitFor();
    assert.equal(await restored.evaluate(() => document.documentElement.dataset.scheme), "light");
    assert.equal(await restored.evaluate(() => localStorage.getItem("trace.layout.v1")), null);
    assert(!fs.readFileSync(path.join(tmp, "studio-layout.json"), "utf8").includes("unexecuted draft"));
    console.log(
      "Restored the saved layout after restarting on " +
        (originalPort === new URL(restored.url()).port ? "the same port." : "a different port."),
    );
    await button(restored, "Delete Side by side").click();
    await restored.waitForFunction(() => JSON.parse(window.traceDesktop.layout.read()).saved.length === 0);
    await restored.keyboard.press("Escape");
    await button(restored, "Run task").click();
    await restored.getByLabel("Goal and plan").fill("Change @index.js to export two");
    await restored.getByText(/Daily task spend .* of .2/).waitFor();
    await restored.getByText(/Tool prices · 1 set/).click();
    await restored.getByLabel("Price per tool call").getByText("$0.10").waitFor();
    await restored.getByText(/Tool prices · 1 set/).click();
    const submit = button(restored, "Start task");
    assert(await submit.isDisabled());
    await host.evaluate(({ dialog }) => {
      const original = dialog.showMessageBox;
      globalThis.prompts = [];
      dialog.showMessageBox = async (_parent, options) => {
        globalThis.prompts.push(options);
        if (globalThis.prompts.length === 1) return { response: 0 };
        dialog.showMessageBox = original;
        return { response: 1 };
      };
    });
    assert.equal(await restored.evaluate(() => window.traceDesktop.chooseCheck("echo x")), false);
    await restored.getByLabel("Verification command").selectOption("node --test");
    const review = button(restored, "Review check");
    if (process.env.STUDIO_SCREENSHOTS)
      await restored.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, "desktop-check.png") });
    await review.click();
    await restored.getByText(/Check not enabled/).waitFor();
    assert(await submit.isDisabled());
    assert.equal(await restored.getByLabel("Goal and plan").inputValue(), "Change @index.js to export two");
    await review.click();
    await restored.getByText(/Checks run on the worktree/).waitFor();
    const prompts = await host.evaluate(() => globalThis.prompts);
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.equal(prompt.defaultId, 0);
      assert.equal(prompt.cancelId, 0);
      assert.match(prompt.message, /node --test/);
      assert(prompt.detail.includes(fs.realpathSync(repo)));
    }
    assert.equal(await restored.evaluate(() => window.traceDesktop.chooseCheck("npm test")), false);
    assert.equal(calls.length, 0);
    console.log("Verified launch checks, rejection, cancellation, native consent and draft retention.");
    await submit.click();
    const approval = restored.locator(".patch").getByRole("button", { name: /^Yes/ });
    await approval.waitFor({ timeout: 25000 }).catch(async (err) => {
      console.error("Before approval", calls.length, await restored.locator(".wb-task").allInnerTexts());
      throw err;
    });
    assert.equal(calls.length, 2);
    assert(calls[1].messages.at(-1).content.includes("previous response called no tools"));
    const trees = git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((s) => s.startsWith("worktree "))
      .map((s) => s.slice("worktree ".length));
    assert.equal(trees.length, 2);
    const file = path.join(trees[1], "index.js");
    assert.equal(fs.readFileSync(file, "utf8").trim(), "module.exports = 1;");
    await approval.click();
    await restored
      .locator(".wb-task")
      .getByText(/Checks passed/)
      .first()
      .waitFor({ timeout: 30000 })
      .catch(async (err) => {
        console.error("After approval", calls.length, await restored.locator(".wb-task").allInnerTexts());
        throw err;
      });
    assert.equal(calls.length, 3);
    assert.equal(fs.readFileSync(file, "utf8").trim(), "module.exports = 2;");
    assert.equal(fs.readFileSync(path.join(repo, "index.js"), "utf8").trim(), "module.exports = 1;");
    assert(
      calls[0].messages.some(
        (message) => typeof message.content === "string" && message.content.includes("Indexed evidence"),
      ),
    );
    console.log(
      "Scripted model, indexed evidence, one retry, explicit approval, isolated edit and real verification passed.",
    );
    await button(restored, "Task reports").click();
    const daily = restored.getByLabel("Project task spending");
    await daily.getByText("$0.0002",{exact:true}).waitFor();
    await daily.getByText(/Reservation overrides/).click();
    await daily.getByLabel("Reserved per request").getByText("$0.3000").waitFor();
    if (process.env.STUDIO_SCREENSHOTS)
      await restored.screenshot({path:path.join(process.env.STUDIO_SCREENSHOTS,"desktop-spending.png")});
    await button(restored,"Close reports").click();
    console.log("Desktop launch prices, task usage, model reservations and daily report passed.");
    const nativeNew = () =>
      host.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu().getMenuItemById("new-session");
        item.click(item);
      });
    await nativeNew();
    const sessionName = restored.getByLabel("What is this session for?");
    await sessionName.fill("First idea");
    await button(restored, "Cancel").click();
    assert.equal(await restored.locator(".wb-session").count(), 2);
    await button(restored, "New parallel session").click();
    await sessionName.fill("Review tests");
    const cancelBox = await button(restored, "Cancel").boundingBox();
    const submitBox = await button(restored, "Create session").boundingBox();
    assert(
      cancelBox &&
        submitBox &&
        Math.abs(cancelBox.y - submitBox.y) < 2 &&
        cancelBox.x + cancelBox.width <= submitBox.x,
    );
    assert(submitBox.height >= 40 && cancelBox.height >= 40);
    if (process.env.STUDIO_SCREENSHOTS)
      await restored.screenshot({
        path: path.join(process.env.STUDIO_SCREENSHOTS, "desktop-session.png"),
        scale: "css",
      });
    await button(restored, "Create session").click();
    await restored
      .locator('.wb-session[data-selected="true"] button[title="Review tests"]:enabled')
      .waitFor({ timeout: 25000 });
    assert.equal(await restored.locator(".wb-session").count(), 3);
    assert.equal(calls.length, 3);
    assert.equal(
      git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((s) => s.startsWith("worktree ")).length,
      3,
    );
    console.log("New Session menu, cancellation and creation in an independent worktree passed.");
    if (packaged) {
      // Exercise the real menu handler while intercepting the OS chooser and
      // relaunch. Changing projects must drop the previous command and URL.
      const switched = await host.evaluate(async ({ app, Menu, dialog }, next) => {
        const original = { quit: app.quit, relaunch: app.relaunch, choose: dialog.showOpenDialog };
        const events = [];
        try {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [next] });
          app.relaunch = (options) => {
            events.push(options.args);
          };
          app.quit = () => {
            events.push("quit");
          };
          const item = Menu.getApplicationMenu().getMenuItemById("open-workspace");
          item.click(item);
          await new Promise((resolve) => setImmediate(resolve));
          return events;
        } finally {
          app.quit = original.quit;
          app.relaunch = original.relaunch;
          dialog.showOpenDialog = original.choose;
        }
      }, trees[1]);
      assert.deepEqual(switched, [["--workspace", trees[1]], "quit"]);
      console.log("Workspace menu handed off a clean launch without prior commands.");
    }
    assert.deepEqual(errors, []);
    console.log(
      "Electron " +
        version +
        " passed native startup, detached inspector and console, isolation, theme sync, stateful docking and parent close.",
    );
  } finally {
    model.closeAllConnections();
    model.close();
    if (host) await host.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}
check().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
