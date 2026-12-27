// Exercise the packaged CLI entry, HTTP controls, worktrees and command
// descendants. The model runs on loopback and is the only scripted service.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const delay = require("node:timers/promises").setTimeout;
const harness = require("./check-autopilot.cjs");
const crashCheck = process.argv.includes("--crash");
const detached = crashCheck || process.argv.includes("--detached");
const isolated = process.argv.includes("--sandbox");
const policy = process.argv.includes("--policy");
const blocked = process.argv.includes("--blocked");
const ui = process.argv.includes("--browser");
const platformMode =
  { win32: "unavailable", darwin: "seatbelt", linux: "bwrap" }[process.platform] ?? "unavailable";
const mode = blocked ? "blocked" : isolated || policy ? platformMode : "host";
const denied = blocked || mode === "unavailable";
const cmd = mode === "bwrap" ? "npm test --silent" : "node control.cjs check";

function arrange({ cwd, home, env }) {
  const marker = path.join(home, "outside");
  fs.writeFileSync(marker, "outside");
  env.TRACE_CONTROL_PROBE = "host-only";
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".state/\n.open-context/\n");
  fs.writeFileSync(
    path.join(cwd, "package.json"),
    JSON.stringify({ name: "trace-control-fixture", scripts: { test: "node control.cjs check" } }),
  );
  if (policy || blocked) {
    fs.mkdirSync(path.join(cwd, ".open-context"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".open-context/policy.json"),
      JSON.stringify({ agent: { shell: blocked ? { enabled: false } : { sandbox: true } } }),
    );
  }
  fs.writeFileSync(
    path.join(cwd, "control.cjs"),
    `
    const fs=require("fs"),assert=require("assert/strict");
    const part=process.argv[2];
    fs.mkdirSync(".state",{recursive:true});
    if(${mode === "seatbelt"}){
      assert.throws(()=>fs.writeFileSync(${JSON.stringify(marker)},"changed"));
    }
    if(${mode === "bwrap"}){
      assert.equal(process.cwd(),"/workspace");
      assert.equal(fs.existsSync(${JSON.stringify(marker)}),false);
      assert.equal(process.env.TRACE_CONTROL_PROBE,undefined);
      assert.equal(process.env.SSH_AUTH_SOCK,undefined);
      assert(fs.statSync(".git").isCharacterDevice());
      assert.deepEqual(fs.readdirSync(".open-context"),[]);
      assert.throws(()=>fs.writeFileSync(".open-context/state","changed"));
      assert.equal(fs.existsSync("/sys"),false);
      assert(!fs.readFileSync("/proc/net/dev","utf8").split("\\n").some(line=>line.includes(":")&&!line.includes("lo:")));
      fs.writeFileSync("/tmp/only-this-command","private");
    }
    if(part==="check")assert.equal(require("./index.js"),2);
    if(part==="last" || fs.existsSync(".state/finish") || fs.existsSync(".state/"+part)){
      fs.writeFileSync(".state/"+part+"-done","ok");
    }else{
      // The detached case exits the intermediate process before cancellation.
      // The heartbeat lives in a separate session and holds no inherited pipes.
      const beat=\`
        const fs=require("fs");
        const base=".state/"+process.argv[1];
        fs.writeFileSync(base,String(process.pid));
        const tick=()=>{
          if(fs.existsSync(".state/fixture-stop")) process.exit(0);
          fs.writeFileSync(base+".beat",String(Date.now()));
        };
        tick();setInterval(tick,60);
        setTimeout(()=>process.exit(2),30000);
      \`;
      const {spawn}=require("node:child_process");
      if(${detached}){
        const relay=spawn(process.execPath,["-e",
          'require("node:child_process").spawn(process.execPath,["-e",process.argv[1],process.argv[2]],{detached:true,stdio:"ignore",windowsHide:true}).unref()',
          beat,part],{stdio:"inherit",windowsHide:true});
        relay.on("exit",code=>{
          if(code!==0)process.exit(1);
          fs.writeFileSync(".state/"+part+".relay","done");
        });
        setTimeout(()=>process.exit(2),30000);
      }else{
        const worker=spawn(process.execPath,["-e",beat,part],{stdio:"inherit"});
        worker.on("exit",code=>process.exit(code??1));
      }
    }
  `,
  );
}

async function run({ sessions, calls, until, address, cwd, home, stop, crash, launch }) {
  const initial = await sessions();
  assert.equal(initial.checkMode, mode);
  if (mode !== "host") assert.equal(initial.checkCleanup, undefined);
  if (detached && mode === "host")
    assert.equal(initial.checkCleanup, process.platform === "win32" ? "job" : "subreaper");
  let browser, page, fixtureStop;
  const button = (name) => page.getByRole("button", { name, exact: true });
  const current = async () => (await sessions()).tasks[0];
  const start = async (title) => {
    const entry = await sessions({ action: "create", title });
    assert.equal(entry.status, "ready", entry.error);
    return sessions({ action: "task", control: "start", id: entry.id, goal: title });
  };
  try {
    if (ui) {
      browser = await require("playwright").chromium.launch();
      page = await browser.newPage();
      await page.addInitScript({ path: require.resolve("axe-core/axe.min.js") });
      await page.goto(address().href);
      await button("Run task").click();
      await page.getByLabel("Goal and plan").fill("Change @index.js to export two");
      const info = page.getByLabel("Verification environment");
      await info
        .getByText(
          {
            host: "Local shell",
            blocked: "Checks blocked",
            unavailable: "Sandbox unavailable",
            seatbelt: "macOS · Seatbelt",
            bwrap: "Linux · Bubblewrap",
          }[mode],
          {
            exact: true,
          },
        )
        .waitFor();
      if (mode === "host")
        await info
          .getByText(initial.checkCleanup === "basic" ? /Detached workers/ : /stops background workers/)
          .waitFor();
      assert.equal(await button("Start task").isDisabled(), denied);
      for (const width of [1366, 375]) {
        await page.setViewportSize({ width, height: 840 });
        await info.scrollIntoViewIfNeeded();
        assert(
          await info.evaluate(
            (e) => e.scrollWidth <= e.clientWidth && document.documentElement.scrollWidth <= innerWidth,
          ),
        );
        const issues = await info.evaluate(async (e) =>
          (
            await window.axe.run(e, {
              runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
            })
          ).violations.map((v) => v.id),
        );
        assert.deepEqual(issues, []);
        if (process.env.STUDIO_SCREENSHOTS)
          await page.screenshot({
            path: path.join(
              process.env.STUDIO_SCREENSHOTS,
              "checks-" + mode + (width === 375 ? "-mobile" : "") + ".png",
            ),
          });
      }
      await page.setViewportSize({ width: 1366, height: 840 });
    }
    if (denied) {
      await assert.rejects(start("Blocked task"), blocked ? /blocked by policy/ : /sandbox unavailable/);
      assert.equal(calls(), 0);
      assert.equal((await sessions()).tasks.length, 0);
      console.log("Blocked launch rejected before model dispatch.");
      return;
    }
    if (ui) await button("Start task").click();
    else await start("Change the export");
    await until(async () => !!(await current()));
    const task = await current();
    const state = (name) => path.join(task.workspace, ".state", name);
    fixtureStop = state("fixture-stop");
    async function waitFor(part) {
      await until(async () => {
        const row = await current();
        if (["blocked", "cancelled", "ready"].includes(row.stage))
          throw Error(
            part +
              ": " +
              row.detail +
              " " +
              JSON.stringify((await sessions({ action: "review", id: task.session })).verification),
          );
        return fs.existsSync(state(part + ".beat")) && (!detached || fs.existsSync(state(part + ".relay")));
      });
    }
    async function control(action, stage) {
      if (ui) await button(action[0].toUpperCase() + action.slice(1) + " task").click();
      else await sessions({ action: "task", id: task.id, control: action });
      if (stage) await until(async () => (await current()).stage === stage);
    }
    async function stopped(part) {
      const before = fs.readFileSync(state(part + ".beat"), "utf8");
      await delay(550);
      assert.equal(fs.readFileSync(state(part + ".beat"), "utf8"), before, "child still running");
    }
    await waitFor("prepare");
    await control("pause", "paused");
    await stopped("prepare");
    assert.equal(calls(), 0);
    await control("resume");
    await waitFor("check");
    assert.equal((await current()).stage, "checking");
    if (crashCheck) {
      await crash();
      await launch();
      const saved = (await sessions()).tasks.find((t) => t.id === task.id);
      assert.equal(saved?.stage, "paused");
      await stopped("check");
      assert.equal(calls(), 2, "model replayed");
      assert(!fs.existsSync(state("last-done")));
      assert(!fs.existsSync(state("check-done")), "check was replayed");
      assert.equal(fs.readFileSync(path.join(task.workspace, "index.js"), "utf8"), "module.exports = 2;\n");
      assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 1;\n");
      console.log(
        mode +
          ": crashed during verification. Detached worker stopped, checkout preserved and task paused without replay.",
      );
      return;
    }
    await control("cancel", "cancelled");
    await stopped("check");
    assert(!fs.existsSync(state("last-done")));
    assert.equal(calls(), 2);
    assert.equal((await sessions({ action: "review", id: task.session })).verification, undefined);
    fs.writeFileSync(state("finish"), "ok");
    const review = await sessions({ action: "review", id: task.session });
    const result = await sessions({ action: "verify", id: task.session, revision: review.revision });
    assert(result.passed, JSON.stringify(result));
    assert.equal(result.checks.length, 3);
    assert(fs.existsSync(state("last-done")));
    if (process.platform !== "win32") {
      for (const marker of ["last-done", "finish", "check", "check.beat"]) fs.unlinkSync(state(marker));
      const pending = sessions({ action: "verify", id: task.session, revision: review.revision });
      const rejected = assert.rejects(pending, /closing/);
      await until(() => fs.existsSync(state("check.beat")));
      assert.equal(await stop(), 0);
      await rejected;
      await stopped("check");
      assert(!fs.existsSync(state("last-done")));
      console.log("Graceful shutdown drained an active review without starting the remaining check.");
    }
    assert.equal(fs.readFileSync(path.join(home, "outside"), "utf8"), "outside");
    assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 1;\n");
    console.log(
      mode +
        ": paused setup and cancelled verification stopped running descendants, skipped later checks, and left a fresh manual check available.",
    );
  } finally {
    if (detached && fixtureStop && fs.existsSync(path.dirname(fixtureStop))) {
      fs.writeFileSync(fixtureStop, "done");
      await delay(250);
    }
    await browser?.close();
  }
}
harness(run, {
  arrange,
  checkArgs: [
    ...(isolated ? ["--sandbox-shell"] : []),
    "--prepare",
    "node control.cjs prepare",
    "--check",
    cmd,
    "--check",
    "node control.cjs last",
  ],
}).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
