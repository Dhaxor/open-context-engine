// Two isolated Studio processes and two browser contexts. Only synthetic
// fixture data is exchanged between them and no real accounts are connected.
const { chromium } = require("playwright");
const { once } = require("node:events");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const sample = "visible example used by automation";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-devices-"));
const processes = [],
  errors = [],
  violations = [];
let browser, current;
async function studio(name, width) {
  const home = path.join(tmp, name);
  const cwd = path.join(home, "ledger-app");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, "index.js"), "module.exports=42;\n");
  const env = {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    APPDATA: home,
    LOCALAPPDATA: home,
  };
  for (const k of ["PATH", "SystemRoot", "PATHEXT", "ComSpec", "NODE_PATH"])
    if (process.env[k]) env[k] = process.env[k];
  const git = (...args) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  git("init");
  git("add", "index.js");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "Test");
  const server = spawn(
    process.execPath,
    [
      require.resolve("../dist/cli/index.js"),
      "trace",
      "--no-open",
      "--no-mcp",
      "--zero-cost",
      "--embedding-provider",
      "none",
      "-p",
      "ollama",
      "--llm-model",
      "test-local",
    ],
    { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  processes.push(server);
  const url = await new Promise((resolve, reject) => {
    let data = "";
    const timer = setTimeout(() => reject(Error("Studio startup timed out")), 45000);
    server.once("exit", () => {
      clearTimeout(timer);
      reject(Error("Studio exited"));
    });
    server.stderr.on("data", (d) => process.stderr.write(d));
    server.stdout.on("data", (d) => {
      data += d;
      const result = data.match(/http:\/\/\S+#token=\S+/);
      if (result) {
        clearTimeout(timer);
        resolve(result[0]);
      }
    });
  });
  const api = async (action, params = {}) => {
    const response = await fetch(new URL("/api/workspace", url), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + new URL(url).hash.slice(7) },
      body: JSON.stringify({ action, ...params }),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    return result;
  };
  const p = (current = await browser.newPage({ viewport: { width, height: width < 400 ? 760 : 840 } }));
  p.setDefaultTimeout(25000);
  await p.addInitScript({ path: require.resolve("axe-core/axe.min.js") });
  p.on("request", (req) => {
    if (req.postData()?.includes(sample) || req.url().includes(encodeURIComponent(sample)))
      errors.push("Sync phrase on the wire");
    if (/^https?:/.test(req.url()) && new URL(req.url()).origin !== new URL(url).origin)
      errors.push("External request");
  });
  p.on("pageerror", (e) => errors.push(e.message));
  await p.addInitScript(
    ({ name }) => {
      localStorage.setItem(
        "trace.layout.v1",
        JSON.stringify({
          saved: [{ name: "Reading", theme: name === "a" ? "dark" : "light", navigation: name === "a" }],
        }),
      );
    },
    { name },
  );
  const btn = (name) => p.getByRole("button", { name, exact: typeof name === "string" });
  const shot = async (tag) => {
    await p.evaluate(() => document.fonts.ready);
    if (process.env.STUDIO_SCREENSHOTS)
      await p.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, tag + ".png") });
    const issues = await p.evaluate(async () => {
      const over = [
        ...document.querySelectorAll(".wb-modal[open],.sync-form,.sync-rows,.sync-actions"),
      ].filter((n) => n.scrollWidth > n.clientWidth + 1);
      const audit = await window.axe.run(document, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      });
      return [
        ...over.map((n) => n.className),
        ...audit.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
      ];
    });
    if (issues.length) violations.push([tag, issues]);
  };
  await p.goto(url);
  await p.getByText("Work in ledger-app").waitFor();
  const open = async () => {
    current = p;
    await btn("Project setup").click();
    await btn("Workspace controls").click();
    await btn("Device sync").click();
  };
  const save = async () => {
    await btn("Save encrypted file").click();
    await p.getByLabel("File passphrase").fill(sample);
    await p.getByLabel("Repeat passphrase").fill(sample);
    await shot("sync-save-" + name);
    const [file] = await Promise.all([p.waitForEvent("download"), btn("Download copy").click()]);
    assert.equal(file.suggestedFilename(), "workspace.trace-sync");
    const bytes = fs.readFileSync(await file.path());
    assert(
      !/workspace|verified sample|bookmarks|Reading|ledger-app|Test instructions|visible example/.test(
        bytes.toString(),
      ),
    );
    await p.getByText(/Encrypted download requested/).waitFor();
    return bytes;
  };
  const unlock = async (bytes, wrong = false) => {
    await p
      .getByLabel("Encrypted sync file")
      .setInputFiles({ name: "fixture.trace-sync", mimeType: "application/octet-stream", buffer: bytes });
    if (wrong) {
      await p.getByLabel("File passphrase").fill("mismatched sample text");
      await btn("Unlock file").click();
      await p
        .getByRole("alert")
        .filter({ hasText: /Unable to unlock/ })
        .waitFor();
    }
    await p.getByLabel("File passphrase").fill(sample);
    await btn("Unlock file").click();
    await p.getByText(/Comparing with/).waitFor();
  };
  const apply = async () => {
    assert(await btn("Apply here").isDisabled());
    await p.getByLabel(/I reviewed this item/).check();
    await btn("Apply here").click();
    await p.getByText("Applied to this workspace.").waitFor();
  };
  return { p, api, open, btn, shot, save, unlock, apply, cwd };
}
async function check() {
  browser = await chromium.launch();
  const a = await studio("a", 1366),
    b = await studio("b", 320);
  const control = { approved: true, confidence: "confirmed", category: "product" };
  await a.api("note", { file: "index.js", text: "Preserve bookmarks across devices.", control });
  await a.api("note", { file: "index.js", text: "Offline only.", control: { ...control, approved: false } });
  const engines = (await a.api("agents")).engines;
  const e = engines.find((x) => x.id === "trace");
  const binding = JSON.stringify([e.id, e.protocol, e.label, e.provider, ...(e.digest ? [e.digest] : [])]);
  const profile = {
    format: "trace.profile/1",
    name: "Quality",
    agent: "trace",
    budget: 4500,
    limit: 1,
    skills: [{ name: "Test instructions", text: "Read the verified sample." }],
  };
  await a.api("profiles", { change: { op: "save", body: profile, bindings: [binding] } });
  await a.open();
  await a.btn("Create encrypted file").click();
  await a.btn(/Memory.*index.js/).waitFor();
  assert.equal(await a.p.locator(".sync-rows button").count(), 3);
  await a.shot("sync-create");
  for (const label of [/Layout.*Reading/, /Memory.*index.js/, /Profile.*Quality/]) {
    await a.btn(label).click();
    await a.btn("Add to file").click();
  }
  const bytes = await a.save();
  await a.p.keyboard.press("Escape");
  await b.open();
  await b.unlock(bytes, true);
  await b.shot("sync-mobile");
  await b.btn(/Layout.*Reading.*Different/).click();
  await b.shot("sync-layout-conflict");
  await b.btn("Use local in file").click();
  await b.btn(/Profile.*Quality/).click();
  await b.shot("sync-import");
  await b.apply();
  assert.deepEqual((await b.api("profiles"))[0].body, profile);
  await b.btn(/Memory.*index.js/).click();
  const file = path.join(b.cwd, "index.js");
  fs.writeFileSync(file, "// changed during review\n");
  await b.p.getByLabel(/I reviewed this item/).check();
  await b.btn("Apply here").click();
  await b.p
    .getByRole("alert")
    .filter({ hasText: /Source changed/ })
    .waitFor();
  assert.deepEqual(await b.api("memory"), []);
  fs.writeFileSync(file, "module.exports=42;\n");
  await b.btn("Apply here").click();
  await b.p.getByText("Applied to this workspace.").waitFor();
  const copy = await b.api("memory");
  assert.equal(copy.length, 1);
  assert.equal(copy[0].text, "Preserve bookmarks across devices.");
  assert.equal(copy[0].id, (await a.api("memory")).find((n) => n.control.approved).id);
  const edited = await b.save();
  await a.open();
  await a.unlock(edited);
  await a.btn(/Layout.*Reading.*Different/).click();
  await a.apply();
  assert.equal(
    await a.p.evaluate(() => JSON.parse(localStorage.getItem("trace.layout.v1")).saved[0].theme),
    "light",
  );
  await a.shot("sync-return");
  for (const view of [a.p, b.p])
    assert(!(await view.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).includes(sample));
  assert.deepEqual(errors, []);
  assert.deepEqual(violations, []);
  console.log(
    "Two isolated workspaces synced profiles, layouts and approved memories. Wrong phrase, source drift, conflict choices, plaintext boundaries and accessibility passed.",
  );
}
check()
  .catch(async (e) => {
    console.error(e);
    if (current) {
      if (process.env.STUDIO_SCREENSHOTS)
        await current
          .screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, "sync-error.png") })
          .catch(() => {});
      console.error(
        (
          await current
            .locator("body")
            .innerText()
            .catch(() => "")
        ).slice(-520),
      );
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await browser?.close();
    for (const child of processes)
      if (child.exitCode === null) {
        child.kill("SIGINT");
        await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 2000))]);
        if (child.exitCode === null) child.kill();
      }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
