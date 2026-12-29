// Offline sign-in test. Neither a real login location nor a live account is needed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const exec = require("node:util").promisify(require("node:child_process").execFile);
const check = require("./check-autopilot.cjs");
const cli = require.resolve("../dist/cli/index.js");
const bootstrap = require.resolve("../dist/cli/trace-login.js");
const paths = require.resolve("../dist/cli/login-entry.js");
const inside = (home, file) => {
  const rel = path.relative(home, file);
  assert(rel && !rel.startsWith("..") && !path.isAbsolute(rel), "Outside the test profile");
};
check(async ({ cwd, env, home, crash, calls, until, schedule, sessions, spend, useAddress }) => {
  const root = fs.realpathSync(cwd);
  const id = createHash("sha256").update(root).digest("hex");
  const run = async (program, args) =>
    (await exec(program, args, { env, cwd: home, windowsHide: true, timeout: 145000 })).stdout.trim();
  const node = (...args) => run(process.execPath, args);
  const service = (action, ...opts) => node(cli, "trace", "-w", root, "--service=" + action, ...opts);
  const [user, entry] = JSON.parse(
    await node(
      "-e",
      'console.log(JSON.stringify([require("node:os").homedir(),require(process.argv[1]).loginEntryPath(process.argv[2])]))',
      paths,
      id,
    ),
  );
  assert.equal(fs.realpathSync(user), fs.realpathSync(home));
  inside(home, entry);
  const profile = path.join(home, ".open-context", "studio", id, "service", "login.json");
  const options = [
    "--auto-edit",
    "--resume-scheduled",
    "--no-mcp",
    "--llm-model",
    "fixture:fast",
    "--rates",
    "trace=1=3,trace:ollama:fixture:fast=4=7,ollama=1=3",
    "--daily-usd",
    "2",
    "--reserve-usd",
    "0.25",
    "--reserve-models",
    "trace:ollama:fixture:fast=0.42,trace:ollama:fixture:deep=0.85",
    "--check",
    "node --check index.js",
    "-p",
    "ollama",
    "--embedding-provider",
    "none",
  ];
  try {
    assert.match(await service("status"), /sign-in launch is off/i);
    await assert.rejects(service("enable-login", "--full-auto"));
    await assert.rejects(service("enable-login", "--resume-scheduled"));
    assert(!fs.existsSync(entry));
    const started = Date.now();
    assert.match(await service("enable-login", ...options), /Registered/);
    console.log(`Created and verified the sign-in entry in ${Date.now() - started} ms.`);
    await assert.rejects(service("enable-login", ...options));
    assert.match(await service("status"), /stopped[\s\S]*registered/);
    const original = fs.readFileSync(profile, "utf8"),
      saved = JSON.parse(original);
    assert.equal(saved.profile.root, root);
    assert(saved.profile.args.includes("--check=node --check index.js"));
    assert(!original.includes(env.OLLAMA_BASE_URL));
    assert(!fs.readFileSync(entry).includes("index.js"));
    if (process.platform !== "win32") assert.equal(fs.statSync(profile).mode & 0o077, 0);
    if (process.platform === "darwin") await run("/usr/bin/plutil", ["-lint", entry]);
    const lost = await schedule("Removed checkout", 180000);
    const task = await schedule("Update the export", 9000);
    const parent = fs.realpathSync.native(path.join(home, ".open-context", "worktrees"));
    for (const row of [lost, task]) inside(parent, fs.realpathSync.native(row.workspace));
    await crash();
    assert.equal(calls(), 0);
    fs.renameSync(lost.workspace, path.join(home, "unavailable"));
    const fresh = path.join(home, "fresh-temp");
    fs.mkdirSync(fresh);
    env.TEMP = env.TMP = env.TMPDIR = fresh;
    if (process.platform === "linux" && fs.existsSync("/usr/lib/python3/dist-packages/gi")) {
      if (fs.existsSync("/usr/bin/desktop-file-validate"))
        await run("/usr/bin/desktop-file-validate", [entry]);
      await run("/usr/bin/python3", [
        "-c",
        "import sys; from gi.repository import Gio; assert Gio.DesktopAppInfo.new_from_filename(sys.argv[1]).launch([],None)",
        entry,
      ]);
    } else await node(bootstrap, id, saved.digest);
    await until(async () => /Trace is running/.test(await service("status")));
    useAddress(await service("url"));
    await until(async () => {
      const rows = (await sessions()).tasks;
      const current = rows.find((t) => t.id === task.id);
      if (["paused", "blocked", "cancelled"].includes(current.stage)) throw Error(current.detail);
      assert.equal(rows.find((t) => t.id === lost.id).stage, "paused");
      return current.stage === "ready";
    });
    assert(!fs.existsSync(lost.workspace));
    assert.equal(calls(), 2);
    assert.equal((await spend()).spent, (2 * (20 * 4 + 10 * 7)) / 1e6);
    assert.equal(fs.readFileSync(path.join(task.workspace, "index.js"), "utf8"), "module.exports = 2;\n");
    assert.equal(fs.readFileSync(path.join(root, "index.js"), "utf8"), "module.exports = 1;\n");
    await assert.rejects(service("start"));
    assert.match(await service("stop"), /stopped/);
    console.log(
      "Recovered one checked edit, skipped a missing worktree and rejected a duplicate supervisor.",
    );
    fs.writeFileSync(profile, original.replace("fixture:fast", "fixture:evil"));
    await assert.rejects(node(bootstrap, id, saved.digest));
    await assert.rejects(service("start"));
    fs.writeFileSync(profile, original);
    await assert.rejects(node(bootstrap, id, "0".repeat(64)));
    await assert.rejects(service("start", "--auto-edit"));
    assert.match(await service("start"), /started/);
    assert.match(await service("stop"), /stopped/);
    assert.equal(calls(), 2);
    const moved = path.join(home, "moved");
    fs.renameSync(root, moved);
    fs.mkdirSync(root);
    await assert.rejects(service("start"));
    fs.rmdirSync(root);
    assert.match(await service("status"), /stopped/);
    await service("disable-login");
    assert(!fs.existsSync(entry) && !fs.existsSync(profile));
    fs.renameSync(moved, root);
    await assert.rejects(node(bootstrap, id, saved.digest));
    console.log(
      "Verified profile integrity, checkout replacement, removal after a move and stale sign-in refusal.",
    );
  } finally {
    await service("stop").catch(() => {});
    await service("disable-login").catch(() => {});
  }
}).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
