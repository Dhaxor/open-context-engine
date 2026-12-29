// Real supervisor, Git worktrees, Studio and local inference. SSH/Docker
// commands use process fixtures so running this script cannot contact a host.
const { spawn, execFile, execFileSync } = require("node:child_process");
const exec = require("node:util").promisify(execFile);
const { once } = require("node:events");
const wait = require("node:timers/promises").setTimeout;
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  http = require("node:http"),
  os = require("node:os");
const cli = require.resolve("../dist/cli/index.js");
const { saveInference } = require("../dist/core/inference-policy");
async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace6-worker-")),
    cwd = path.join(root, "job with space");
  fs.mkdirSync(cwd);
  const env = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const k of ["PATH", "SystemRoot", "PATHEXT", "ComSpec"]) if (process.env[k]) env[k] = process.env[k];
  const unix = process.platform !== "win32";
  const git = (...args) => execFileSync("git", args, { cwd, env, stdio: "pipe", encoding: "utf8" }).trim();
  const target = unix ? ["--ssh", "dev@fixture"] : [];
  const command = async (...args) =>
    (await exec(process.execPath, [cli, "worker", ...args, "-w", cwd], { cwd, env, timeout: 90000 })).stdout;
  let bridge,
    url,
    calls = 0,
    hold = true,
    started = false,
    logs = "";
  const model = http.createServer(async (req, res) => {
    if (req.url === "/api/tags" || req.url === "/api/show") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ models: [{ name: "sample:local" }], capabilities: ["tools"] }));
    }
    if (!req.url.endsWith("/chat/completions")) {
      res.writeHead(404);
      return res.end();
    }
    let input = "";
    for await (const c of req) input += c;
    const body = JSON.parse(input);
    assert.equal(body.model, "sample:local");
    calls++;
    const edit = calls === 1;
    while (hold) await wait(50);
    const delta = edit
      ? {
          tool_calls: [
            {
              id: "edit",
              index: 0,
              type: "function",
              function: {
                name: "str-replace",
                arguments: JSON.stringify({
                  path: "index.js",
                  old_str: "exports = 1",
                  new_str: "exports = 2",
                }),
              },
            },
          ],
        }
      : { content: "Change ready for review." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: edit ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5 },
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  const until = async (fn, label) => {
    const end = Date.now() + 40000;
    while (Date.now() < end) {
      if (await fn()) return;
      await wait(125);
    }
    throw Error("Timeout: " + label);
  };
  function api(pathname, body, headers = {}) {
    return fetch(new URL(pathname, url), {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + url.hash.slice(7),
        "content-type": "application/json",
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  }
  async function sessions(body) {
    const res = await api("/api/sessions", body);
    const data = await res.json();
    if (!res.ok) throw Error("Sessions " + res.status + ": " + data.error);
    return data;
  }
  async function connect() {
    logs = "";
    bridge = spawn(process.execPath, [cli, "worker", "connect", ...target, "-w", cwd], {
      env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    bridge.stdout.on("data", (d) => (logs += d));
    bridge.stderr.on("data", (d) => (logs += d));
    await until(() => {
      if (bridge.exitCode !== null) throw Error("Bridge exited before connecting.");
      const m = logs.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+/);
      if (m) url = new URL(m[0]);
      return m;
    }, "attach");
  }
  async function disconnect() {
    if (bridge && bridge.exitCode === null && bridge.signalCode === null) {
      const done = once(bridge, "exit");
      bridge.kill("SIGTERM");
      await done;
    }
  }
  try {
    git("init", "-q");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    git("config", "user.name", "Worker fixture");
    git("config", "user.email", "fixture@example.invalid");
    fs.writeFileSync(path.join(cwd, "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(
      path.join(cwd, "verify.js"),
      "if(require('./index')!==2)throw Error('unexpected value');",
    );
    fs.writeFileSync(path.join(cwd, ".gitignore"), ".open-context/\n");
    git("add", ".");
    git("commit", "-qm", "Base");
    const head = git("rev-parse", "HEAD");
    if (unix) {
      for (const name of ["ssh", "docker"]) {
        const expected = name === "ssh" ? "dev@fixture" : "trace-fixture";
        fs.writeFileSync(
          path.join(root, name),
          "#!/usr/bin/env node\nconst a=process.argv.slice(2); if(JSON.stringify(a.slice(-4))!==JSON.stringify([" +
            JSON.stringify(expected) +
            ",'oce','worker','stdio']))process.exit(2); require('node:fs').writeFileSync(process.env.TRACE_FIXTURE, String(process.pid)); process.argv=[process.execPath,process.env.TRACE_CLI,'worker','stdio']; require('node:module').runMain();\n",
          { mode: 0o700 },
        );
      }
      env.TRACE_FIXTURE = path.join(root, "pid");
      env.TRACE_CLI = cli;
      env.PATH = root + path.delimiter + env.PATH;
    }
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    saveInference(
      {
        model: "sample:local",
        provider: "ollama",
        address: "http://127.0.0.1:" + model.address().port,
        embedding: "none",
      },
      root,
    );
    assert.match(await command("status"), /stopped/);
    if (unix) assert.match(await command("status", "--container", "trace-fixture"), /stopped/);
    const receipt = path.join(root, "environment.json");
    const checkEnvironment = (...args) => exec(process.execPath, [cli, "environment", ...args], { cwd, env });
    await checkEnvironment("--save", receipt);
    await checkEnvironment("--compare", receipt);
    fs.writeFileSync(path.join(cwd, "package.json"), "{}");
    await assert.rejects(checkEnvironment("--compare", receipt));
    await assert.rejects(
      exec(
        process.execPath,
        [cli, "trace", "--environment", receipt, "--no-open", "--no-mcp", "--zero-cost"],
        { cwd, env, timeout: 20000 },
      ),
      /environment changed/i,
    );
    fs.unlinkSync(path.join(cwd, "package.json"));
    const listener = http.createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const phonePort = String(listener.address().port);
    const phoneOrigin = "https://phone.example.test";
    await new Promise((resolve) => listener.close(resolve));
    await assert.rejects(command("connect", "--phone-port", phonePort), /only apply to start/);
    await assert.rejects(command("start", "--phone-origin", phoneOrigin), /phone-port/);
    started = true;
    assert.match(
      await command(
        "start",
        "--environment",
        receipt,
        "--auto-edit",
        "--phone-port",
        phonePort,
        "--phone-origin",
        phoneOrigin,
        "--model",
        "sample:local",
        "--check",
        "node verify.js",
        ...target,
      ),
      /running/,
    );
    assert.match(await command("status"), /running/);
    await connect();
    const direct = new URL(
      (
        await exec(process.execPath, [cli, "trace", "--service", "url", "-w", cwd], { cwd, env })
      ).stdout.trim(),
    );
    assert.ok(url.hash !== direct.hash, "The browser must only see the local gateway grant");
    const index = await fetch(new URL("/", url));
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<html/);
    assert.equal((await fetch(new URL("/api/sessions", url))).status, 401);
    assert.equal((await api("/api/sessions", null, { Origin: "https://different.invalid" })).status, 401);
    const ctrl = new AbortController();
    const events = await fetch(new URL("/api/events?token=" + url.hash.slice(7), url), {
      signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(35000)]),
    });
    assert.equal(events.status, 200);
    const stream = events.body.getReader();
    let received = "";
    for (let i = 0; i < 6 && !/event:\s*trace/.test(received); i++) {
      const part = await stream.read();
      if (part.done) break;
      received += Buffer.from(part.value).toString();
    }
    assert.ok(/event:\s*trace/.test(received), "Trace snapshot over SSE");
    const entry = await sessions({ action: "create", title: "Fix exports" });
    assert.equal(entry.status, "ready", entry.error);
    // A private HTTPS forwarder would preserve this Origin. The fixture
    // makes every request directly to the worker-side loopback listener.
    const manage = async (change) => {
      const r = await api("/api/workspace?session=" + entry.id, { action: "phone", change });
      assert.equal(r.status, 200);
      return r.json();
    };
    const phone = async (route, body = {}, key, status = 200) => {
      const r = await fetch("http://127.0.0.1:" + phonePort + "/" + route, {
        method: "POST",
        headers: {
          Origin: phoneOrigin,
          "content-type": "application/json",
          ...(key ? { Authorization: "Bearer " + key } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      assert.equal(r.status, status, route);
      return r.json();
    };
    const invitation = await manage({ op: "invite", session: entry.id });
    const targetURL = new URL(invitation.url);
    assert.equal(targetURL.origin, phoneOrigin);
    const joined = await phone("join", { device: "Test handset", invite: targetURL.hash.slice(8) });
    const pending = await manage();
    assert.equal(pending.code, joined.code);
    const paired = await manage({
      op: "approve",
      ticket: pending.ticket,
      monitor: true,
      minutes: 5,
      edits: false,
      answers: false,
    });
    assert.equal(paired.state, "active");
    await phone("api/sessions", {}, joined.key, 404);
    await phone("decide", {}, joined.key, 409);
    assert.equal((await api("/api/sessions", null, { authorization: "Bearer " + joined.key })).status, 401);
    await sessions({
      action: "task",
      control: "start",
      id: entry.id,
      goal: "Set the public export to two in index.js.",
    });
    await until(() => calls === 1, "first inference");
    ctrl.abort();
    if (unix) {
      const pid = Number(fs.readFileSync(env.TRACE_FIXTURE, "utf8"));
      if (!Number.isInteger(pid) || pid <= 1) throw Error("Invalid child PID");
      process.kill(pid, "SIGKILL");
      await until(() => /Worker reconnected/.test(logs), "recover bridge");
      assert.equal((await sessions()).tasks.length, 1);
    }
    await disconnect();
    hold = false;
    await until(async () => {
      const res = await fetch(new URL("/api/sessions", direct), {
        headers: { authorization: "Bearer " + direct.hash.slice(7) },
      });
      const task = (await res.json()).tasks[0];
      if (task.stage === "blocked") throw Error(task.detail);
      return task.stage === "ready";
    }, "finish without client");
    const progress = await phone("state", {}, joined.key);
    assert.equal(progress.state, "active");
    assert.equal(progress.monitor, true);
    assert.equal(progress.work?.stage, "ready");
    assert.ok(progress.work.passed >= 1);
    assert.equal(progress.work.failed, 0);
    assert.doesNotMatch(JSON.stringify(progress), /module\.exports|index\.js|Set the public/);
    await connect();
    const last = await sessions();
    assert.equal(last.tasks[0].stage, "ready");
    assert.equal(last.tasks[0].session, entry.id);
    await manage({ op: "stop", ticket: paired.ticket });
    await phone("state", {}, joined.key, 401);
    assert.equal(calls, 2);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 1;\n");
    await disconnect();
    await command("stop");
    assert.match(await command("status"), /stopped/);
    started = false;
    console.log(
      "Worker · background task, restricted gateway, SSE, disconnect, independent phone progress, revocation, reattach and isolated verification passed" +
        (unix ? " with SSH/Docker process fixtures." : "."),
    );
  } finally {
    hold = false;
    await disconnect();
    if (started) await command("stop").catch(() => {});
    model.closeAllConnections();
    model.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch((e) => {
  console.error(String(e.stack || e).replace(/token=[\w-]+/g, "[private]"));
  process.exitCode = 1;
});
