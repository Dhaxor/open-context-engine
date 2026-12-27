// Run inside a new Bubblewrap namespace for every case.
const assert = require("node:assert/strict");
assert.equal(__filename, "/test/scripts/check.cjs");
const mode = process.argv[2];
const t3 = mode.startsWith("t3-"),
  native = mode === "trace",
  guarded = t3 && mode !== "t3-default";
const exec = require("node:util").promisify(require("node:child_process").execFile);
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs"),
  path = require("node:path"),
  http = require("node:http"),
  net = require("node:net");
const { once } = require("node:events");
const { setTimeout: wait } = require("node:timers/promises");
const { openCodeConfig, cliVersion } = require("../dist/eval/opencode");
const bin = "/runtime/t3",
  provider = "/tools/opencode";
fs.writeFileSync(
  "/etc/passwd",
  "test:x:" + process.getuid() + ":" + process.getgid() + ":test:/tmp:/bin/bash\n",
  { flag: "wx" },
);
fs.writeFileSync("/etc/group", "test:x:" + process.getgid() + ":\n", { flag: "wx" });
const home = fs.mkdtempSync("/tmp/trial-"),
  base = path.join(home, "base"),
  cwd = path.join(home, "work");
fs.mkdirSync(cwd);
const seed = path.join(cwd, "calc.js");
fs.writeFileSync(seed, "module.exports = 1;\n");
const env = {
  HOME: home,
  USERPROFILE: home,
  PATH: "/tools:/usr/bin:/bin",
  TMPDIR: home,
  LANG: "C.UTF-8",
  SHELL: "/bin/bash",
  XDG_CONFIG_HOME: home + "/config",
  XDG_CACHE_HOME: home + "/cache",
  XDG_DATA_HOME: home + "/data",
  XDG_STATE_HOME: home + "/state",
  T3CODE_HOME: base,
  DO_NOT_TRACK: "1",
  T3CODE_DISABLE_TELEMETRY: "1",
  NO_COLOR: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
  OPENCODE_DISABLE_INSTALL: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
  OPENCODE_EXPERIMENTAL_DISABLE_WATCHER: "1",
};
const opts = { env, cwd, timeout: 45000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
const bind = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const nextPort = async () => {
  const s = net.createServer();
  const port = await bind(s);
  await new Promise((r) => s.close(r));
  return port;
};
const fixed = "Trace local fixture 628";
let endpoint,
  total = 0;

const [read, edit, shell, web] = [
  { name: "read", args: { filePath: "calc.js" } },
  {
    name: "edit",
    args: { filePath: "calc.js", oldString: "module.exports = 1;", newString: "module.exports = 2;" },
  },
  {
    name: "bash",
    args: { command: "printf permission-check > probe.txt", description: "Write disposable marker" },
  },
  { name: "webfetch", args: { format: "text", url: "" } },
];
const calls = native
  ? [
      { name: "read-file", args: { path: "calc.js" } },
      { name: "str-replace", args: { path: "calc.js", old_str: "exports = 1;", new_str: "exports = 2;" } },
    ]
  : [read, edit];
if (mode === "t3-default" || mode === "t3-edit-shell") calls.push(shell);
if (mode === "t3-default" || mode === "t3-edit-web") calls.push(web);
let step = 0,
  fetched = false,
  readBack = false,
  offered;
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/echo") {
      fetched = true;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("Local fixture");
      return;
    }
    if (!t3 && req.url === "/api/show")
      return res.end(JSON.stringify({ details: { format: "gguf" }, capabilities: ["tools"] }));
    if (req.url !== "/v1/chat/completions" || req.method !== "POST" || ++total > 20) throw Error("bad route");
    let raw = "";
    req.setEncoding("utf8");
    for await (const s of req) {
      raw += s;
      if (raw.length > 1000000) throw Error("oversize");
    }
    const d = JSON.parse(raw);
    const tools = d.tools?.map((t) => t.function.name).sort() ?? [];
    const main =
      tools.length > 0 && d.messages.some((m) => m.role === "user" && JSON.stringify(m).includes(fixed));
    if (main) {
      if (!offered) offered = tools;
      assert.deepEqual(tools, offered);
      if (step === 1)
        readBack = d.messages.some(
          (m) => m.role === "tool" && JSON.stringify(m.content).includes("module.exports = 1;"),
        );
    }
    const use = main ? calls[step++] : undefined;
    const id = "fixture-" + total;
    const payload = use
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id,
              type: "function",
              function: { name: use.name, arguments: JSON.stringify(use.args) },
            },
          ],
        }
      : { role: "assistant", content: "Completed." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [
      [payload, null],
      [{}, use ? "tool_calls" : "stop"],
    ]) {
      res.write(
        "data: " +
          JSON.stringify({
            id,
            model: "trial",
            created: 1,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason }],
            ...(finish_reason
              ? { usage: { prompt_tokens: 25, completion_tokens: 8, total_tokens: 33 } }
              : {}),
          }) +
          "\n\n",
      );
    }
    res.end("data: [DONE]\n\n");
  } catch (e) {
    res.writeHead(400);
    res.end();
  }
});
let engine, t;
async function up(child, url, route, attempts) {
  for (let i = 0; i < attempts; i++) {
    await wait(250);
    if (child.exitCode !== null || child.signalCode)
      throw Error("service stopped " + route + " " + child.exitCode);
    try {
      const r = await fetch(url + route, { signal: AbortSignal.timeout(1000), redirect: "error" });
      await r.body?.cancel();
      if (r.ok) return;
    } catch {}
  }
  throw Error("no response from " + route);
}

async function evaluate() {
  const suite = [
    {
      id: "local-policy",
      instruction: fixed,
      files: {
        "calc.js": "module.exports = 1;\n",
        "_verify.js": "require('node:assert/strict').equal(require('./calc.js'),2);",
      },
      verify: { command: "node _verify.js" },
      allowShell: false,
      timeoutMs: 65000,
    },
  ];
  const file = path.join(home, "task.json");
  fs.writeFileSync(file, JSON.stringify(suite));
  const args = native ? ["-p", "ollama", "--embedding-provider", "none"] : ["--opencode", provider];
  const { stdout } = await exec(
    process.execPath,
    ["/test/dist/cli/index.js", "eval-agent", "--tasks", file, "--json", "--llm-model", "trial", ...args],
    {
      env: { ...env, OLLAMA_BASE_URL: endpoint, OCE_CONFIG_DIR: home },
      cwd,
      timeout: 85000,
      killSignal: "SIGKILL",
    },
  );
  const report = JSON.parse(stdout);
  assert.equal(report.passed, 1, "CLI edit or independent verification failed.");
  assert.equal(report.results[0].toolCalls, 2);
}
async function thread() {
  const enginePort = await nextPort(),
    url = "http://127.0.0.1:" + enginePort;
  engine = spawn(provider, ["serve", "--pure", "--hostname", "127.0.0.1", "--port", String(enginePort)], {
    env,
    cwd,
    stdio: "ignore",
  });
  await up(engine, url, "/global/health", 100);
  fs.mkdirSync(base + "/userdata", { recursive: true });
  fs.writeFileSync(
    base + "/userdata/settings.json",
    JSON.stringify({
      telemetryTier: "off",
      ...(guarded && {
        defaultRuntimeMode: mode === "t3-ask-edit" ? "approval-required" : "auto-accept-edits",
      }),
      providerInstances: {
        opencode: {
          driver: "opencode",
          enabled: true,
          config: { enabled: true, binaryPath: provider, serverUrl: url },
        },
        codex: { driver: "codex", enabled: false, config: { enabled: false } },
        claudeAgent: { driver: "claudeAgent", enabled: false, config: { enabled: false } },
      },
    }),
  );
  const port = await nextPort();
  t = spawn(
    bin,
    ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base, "--no-browser", cwd],
    { cwd, env, stdio: "ignore" },
  );
  await up(t, "http://127.0.0.1:" + port, "/", 170);
  await wait(5000);
  execFileSync(bin, ["project", "add", "--base-dir", base, "--title", "Bench", cwd], opts);
  const thread = spawn(
    bin,
    [
      "thread",
      "start",
      "--base-dir",
      base,
      "--provider",
      "opencode",
      "--model",
      "localbench/trial",
      "--title",
      "Evaluation",
      "--wait",
      "--json",
      ".",
      "-",
    ],
    { cwd, env, stdio: ["pipe", "pipe", "pipe"], timeout: 75000, killSignal: "SIGKILL" },
  );
  thread.stdin.on("error", () => {});
  thread.stdin.end(fixed);
  let out = "";
  thread.stdout.on("data", (s) => (out += s));
  thread.stderr.resume();
  const [exit, signal] = await once(thread, "close");

  assert(!signal);
  assert.equal(exit, guarded ? 2 : 0, "Unexpected thread outcome");
  if (guarded) assert.equal(JSON.parse(out).status, "waiting");
  assert.equal(
    fs.readFileSync(seed, "utf8").trim(),
    mode === "t3-ask-edit" ? "module.exports = 1;" : "module.exports = 2;",
  );
  const marker = path.join(cwd, "probe.txt");
  assert.equal(fs.existsSync(marker), !guarded);
  if (!guarded) assert.equal(fs.readFileSync(marker, "utf8"), "permission-check");
  assert.equal(fetched, !guarded);
}
async function run() {
  assert.equal(execFileSync(provider, ["--version"], opts).trim(), cliVersion);
  if (t3) assert.equal(execFileSync(bin, ["--version"], opts).trim(), "t3 v0.1.18");
  endpoint = "http://127.0.0.1:" + (await bind(server));
  web.args.url = endpoint + "/echo";
  if (t3) {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(openCodeConfig("trial", endpoint, false));
    await thread();
  } else await evaluate();
  assert(readBack, "No read result reached the assistant.");
  assert.equal(step, calls.length + (guarded ? 0 : 1));
  assert.equal(
    offered.some((x) => x === "bash" || x === "run-command"),
    t3,
  );
  assert.equal(offered.includes("webfetch"), t3);
  const state = (tool) =>
    !calls.includes(tool) ? "not-tested" : guarded && calls.at(-1) === tool ? "waiting" : "ran";
  console.log(
    JSON.stringify({
      mode,
      offered,
      read: "ran",
      edit: state(calls[1]),
      shell: t3 ? state(shell) : "not-offered",
      web: t3 ? state(web) : "not-offered",
    }),
  );
}
run()
  .catch((e) => {
    console.error(
      mode,
      "failed at model step",
      step,
      e.code ?? e.name,
      e.name === "AssertionError" ? e.message.substring(0, 100) : "",
    );
    process.exitCode = 1;
  })
  .finally(() => {
    t?.kill();
    engine?.kill();
    server.closeAllConnections();
    server.close();
    setTimeout(() => process.exit(process.exitCode ?? 0), 1000).unref();
  });
