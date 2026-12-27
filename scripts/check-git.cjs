// Run after building Studio with Playwright and Chromium installed.
// Every edit, commit, branch and merge is confined to a disposable repository.
const { chromium } = require("playwright");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const assert = require("node:assert/strict");
const { once } = require("node:events");
async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "trace-git-e2e-"));
  const cwd = path.join(home, "fixture");
  fs.mkdirSync(cwd);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    USERPROFILE: home,
    TEMP: home,
    TMP: home,
    GIT_CONFIG_NOSYSTEM: "1",
    ComSpec: process.env.ComSpec,
    SystemRoot: process.env.SystemRoot,
    PATHEXT: process.env.PATHEXT,
  };
  const git = (...args) => execFileSync("git", args, { cwd, env, stdio: "pipe", encoding: "utf8" }).trim();
  const write = (name, body) => fs.writeFileSync(path.join(cwd, name), body);
  let server, browser, page;
  const shot = async (label) => {
    if (!process.env.STUDIO_SCREENSHOTS || !page) return;
    fs.mkdirSync(process.env.STUDIO_SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, label + ".png") });
  };
  try {
    git("init", "-q");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "user.name", "Fixture");
    git("config", "core.autocrlf", "false");
    const original = Array.from({ length: 30 }, (_, i) => "export const item" + i + " = " + i + ";\n").join(
      "",
    );
    write("list.ts", original);
    write("mode.ts", "export const mode = 'initial';\n");
    git("add", ".");
    git("commit", "-qm", "Initial");
    git("checkout", "-qb", "preview");
    write("mode.ts", "export const mode = 'preview';\n");
    git("commit", "-qam", "Preview");
    git("checkout", "main");
    write("mode.ts", "export const mode = 'current';\n");
    git("commit", "-qam", "Current");
    const hubArgs = [];
    const receipt = path.join(home, "review.json");
    if (process.platform !== "win32") {
      // Prepend a local executable in the fixture's private home. No remote calls.
      fs.writeFileSync(
        path.join(home, "gh"),
        String.raw`#!/usr/bin/env node
const args=process.argv.slice(2), fs=require("node:fs");
const send=value=>console.log(JSON.stringify(value));
const number=27,title="Update the display mode",sha="a".repeat(40);
if(args[0]==="issue")send([]);
else if(args[0]==="pr")send([{number,title,headRefName:"preview",headRefOid:sha}]);
else if(args.includes("POST")){
 const data=JSON.parse(fs.readFileSync(0,"utf8"));
 fs.writeFileSync(process.env.RECEIPT,JSON.stringify(data),{flag:"wx"});
 send({commit_id:data.commit_id,id:511});
}else if(args[3].includes("/files?"))send([{filename:"mode.ts",status:"modified",patch:"@@ -1 +1 @@\n-export const mode = 'current';\n+export const mode = 'preview';",additions:1,deletions:1}]);
else send({number,title,base:{ref:"main",sha:"b".repeat(40)},head:{ref:"preview",sha},draft:false,state:"open",changed_files:1});
`,
        { mode: 0o700 },
      );
      env.PATH = home + path.delimiter + env.PATH;
      env.RECEIPT = receipt;
      hubArgs.push("--github", "fixture/source");
    }
    server = spawn(
      process.execPath,
      [
        require.resolve("../dist/cli/index.js"),
        "trace",
        "--git",
        ...hubArgs,
        "--no-mcp",
        "--no-open",
        "-p",
        "ollama",
        "--embedding-provider",
        "none",
      ],
      { cwd, env },
    );
    const url = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(Error("Server timed out")), 40000);
      server.on("exit", () => {
        clearTimeout(timer);
        reject(Error("Server stopped"));
      });
      server.stderr.on("data", (d) => process.stderr.write(d));
      server.stdout.on("data", (d) => {
        output += d;
        const match = output.match(/http:\/\/\S+#token=\S+/);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
    });
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 1366, height: 845 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(12000);
    await page.goto(url);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const click = async (name) => button(name).click();
    const done = async () => page.locator('.sc-layout[aria-busy="false"]').waitFor();
    const accept = () => page.once("dialog", (d) => d.accept());
    if (hubArgs.length) {
      await click("GitHub");
      await page.getByText(/#27 Update the display mode/).click();
      await click("Review pull request");
      page.once("dialog", (d) => d.accept("Add an accessibility test."));
      await click("Comment on new line 1");
      await page.getByLabel("Review summary").fill("Please include coverage for the new mode.");
      await page.getByLabel("Review action").selectOption("REQUEST_CHANGES");
      await shot("git-pr");
      page.once("dialog", (d) => d.dismiss());
      await click("Submit review");
      assert(!fs.existsSync(receipt));
      accept();
      await click("Submit review");
      await page.getByText(/Review sent/).waitFor();
      const posted = JSON.parse(fs.readFileSync(receipt, "utf8"));
      assert.equal(posted.event, "REQUEST_CHANGES");
      assert.deepEqual(posted.comments, [
        { path: "mode.ts", line: 1, side: "RIGHT", body: "Add an accessibility test." },
      ]);
      await page.keyboard.press("Escape");
    }
    await click("Source control");
    await page.getByText("Working tree clean.").waitFor();
    assert.throws(() => git("merge", "preview"));
    await click("Refresh source control");
    await button("Keep incoming").waitFor();
    await shot("git-conflict");
    accept();
    await click("Keep incoming");
    await done();
    assert.equal(fs.readFileSync(path.join(cwd, "mode.ts"), "utf8"), "export const mode = 'preview';\n");
    assert(git("ls-files", "-u"));
    await click("Mark resolved");
    await done();
    assert.equal(git("ls-files", "-u"), "");
    await page.getByLabel("Commit message").fill("Finish merging preview");
    accept();
    await click("Commit staged · 1");
    await done();
    assert.equal(git("rev-list", "--parents", "-1", "HEAD").split(" ").length, 3);
    assert.equal(await button("Undo local commit").count(), 0);
    const changed = original.replace("item1 = 1", "item1 = 8").replace("item28 = 28", "item28 = 10");
    write("list.ts", changed);
    write("draft.ts", "export const draft = true;\n");
    await click("Refresh source control");
    await done();
    await page.locator(".sc-change").filter({ hasText: "list.ts" }).locator("button").first().click();
    await done();
    assert.equal(await button("Stage hunk").count(), 2);
    await shot("git-changes");
    write("draft.ts", "export const draft = false;\n");
    await button("Stage hunk").first().click();
    await page
      .locator(".sc-note")
      .filter({ hasText: /changed/ })
      .waitFor();
    assert.equal(git("diff", "--cached"), "");
    await click("Refresh source control");
    await done();
    await button("Stage hunk").last().click();
    await done();
    assert.match(git("diff", "--cached"), /item28 = 10/);
    assert.doesNotMatch(git("diff", "--cached"), /item1 = 8/);
    await click("Unstage hunk");
    await done();
    assert.equal(git("diff", "--cached"), "");
    await button("Stage hunk").first().click();
    await done();
    await page.getByLabel("Commit message").fill("Update the first item");
    await shot("git-stage");
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("git-mobile");
    assert(await page.locator(".wb-modal").evaluate((n) => n.scrollWidth <= n.clientWidth));
    await click("Files · 2");
    await button("Stage draft.ts").waitFor();
    await click("Files · 2");
    page.once("dialog", (d) => d.dismiss());
    await click("Commit staged · 1");
    await done();
    assert.equal(git("log", "-1", "--format=%s"), "Finish merging preview");
    // A real pre-commit veto must leave the draft, index and working copy intact.
    const staged = git("diff", "--cached");
    const hook = path.join(cwd, ".git", "hooks", "pre-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho vetoed > .git/veto\nexit 1\n", { mode: 0o755 });
    accept();
    await click("Commit staged · 1");
    await page.getByRole("alert").filter({ hasText: "Git could not commit" }).waitFor();
    assert.equal(fs.readFileSync(path.join(cwd, ".git", "veto"), "utf8").trim(), "vetoed");
    assert.equal(git("log", "-1", "--format=%s"), "Finish merging preview");
    assert.equal(git("diff", "--cached"), staged);
    assert.equal(fs.readFileSync(path.join(cwd, "list.ts"), "utf8"), changed);
    assert.equal(await page.getByLabel("Commit message").inputValue(), "Update the first item");
    fs.unlinkSync(hook);
    await click("Refresh source control");
    await done();
    accept();
    await click("Commit staged · 1");
    await done();
    assert.equal(git("log", "-1", "--format=%s"), "Update the first item");
    assert.match(git("diff"), /item28 = 10/);
    accept();
    await click("Undo local commit");
    await done();
    assert.match(git("diff", "--cached"), /item1 = 8/);
    assert.equal(fs.readFileSync(path.join(cwd, "list.ts"), "utf8"), changed);
    // A second commit reaches a local mirror after the undo control is visible.
    // Fetch from a disposable bare repo. Nothing leaves this temporary directory.
    await page.getByLabel("Commit message").fill("Shared revision");
    accept();
    await click("Commit staged · 1");
    await done();
    const shared = git("rev-parse", "HEAD");
    assert.equal(git("log", "-1", "--format=%s"), "Shared revision");
    const mirror = path.join(home, "mirror.git");
    git("clone", "-q", "--bare", "--no-hardlinks", ".", mirror);
    git("fetch", "-q", mirror, "refs/heads/main:refs/remotes/mirror/main");
    assert.equal(git("rev-parse", "refs/remotes/mirror/main"), shared);
    accept();
    await click("Undo local commit");
    await page.getByRole("alert").filter({ hasText: "remote tracking branch" }).waitFor();
    assert.equal(git("rev-parse", "HEAD"), shared);
    assert.equal(git("diff", "--cached"), "");
    assert.equal(fs.readFileSync(path.join(cwd, "list.ts"), "utf8"), changed);
    await click("Refresh source control");
    await done();
    await page.setViewportSize({ width: 1366, height: 845 });
    accept();
    await page.getByLabel("Switch local branch").selectOption("preview");
    await page.locator(".taskname").getByText("preview").waitFor();
    assert.equal(git("branch", "--show-current"), "main");
    assert.equal(fs.readFileSync(path.join(cwd, "list.ts"), "utf8"), changed);
    await click("Source control");
    await page.getByText("Working tree clean.").waitFor();
    await page.getByLabel("Switch local branch").selectOption("main");
    await page.locator(".taskname").getByText("main").waitFor();
    accept();
    await click("Close preview");
    await button("Close preview").waitFor({ state: "detached" });
    assert(git("rev-parse", "preview"));
    // A hook adds an unexpected file to an otherwise successful commit.
    await click("Source control");
    await click("Stage draft.ts");
    await done();
    await page.getByLabel("Commit message").fill("Save draft");
    fs.writeFileSync(hook, "#!/bin/sh\necho changed > extra.txt\ngit add -- extra.txt\n", { mode: 0o755 });
    accept();
    await click("Commit staged · 1");
    const warning = page.getByRole("alert").filter({ hasText: "differs from the staged files" });
    await warning.waitFor();
    await done();
    assert.equal(git("show", "HEAD:extra.txt"), "changed");
    assert((await warning.innerText()).includes(git("rev-parse", "HEAD").slice(0, 8)));
    assert.equal(await button("Undo local commit").count(), 0);
    assert.equal(await page.getByLabel("Commit message").inputValue(), "");
    assert.match(git("diff"), /item28 = 10/);
    assert(
      await warning.evaluate((el) => {
        const swatch = document.createElement("span");
        swatch.style.color = "var(--warn)";
        el.append(swatch);
        const match = getComputedStyle(el).color === getComputedStyle(swatch).color;
        swatch.remove();
        return match;
      }),
    );
    await shot("git-hook");
    await page.setViewportSize({ width: 375, height: 812 });
    assert(await page.locator(".wb-modal").evaluate((n) => n.scrollWidth <= n.clientWidth));
    await shot("git-hook-mobile");
    assert.deepEqual(errors, []);
    console.log(
      "Studio Git conflict resolution, hunk staging, stale rejection, hook veto, hook mutation alert, commit, undo, remote tracking, branch switching and mobile layout passed.",
    );
  } catch (e) {
    await shot("git-failure");
    throw e;
  } finally {
    await browser?.close();
    if (server && server.exitCode === null && !server.signalCode) {
      const end = once(server, "exit");
      server.kill("SIGTERM");
      await end;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
