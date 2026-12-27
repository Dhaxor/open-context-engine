// Real OpenCode ACP compatibility check. Uses an isolated home and a loopback
// model only. The executable must be the same trusted version as the benchmark.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const exec = require("node:util").promisify(require("node:child_process").execFile);
const { openCodeBinary, openCodeConfig, cliVersion } = require("../dist/eval/opencode");
const { AgentHub } = require("../dist/trace/hub");

async function probe() {
  // This entry point is private to the child with the isolated environment.
  assert.equal(process.cwd(), process.env.HOME);
  assert.equal(process.env.OPENCODE_DISABLE_INSTALL, "1");
  const settings = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
  assert.match(settings.provider.localbench.options.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.deepEqual(settings.permission, { "*": "deny" });
  const hub = new AgentHub({ hub: "opencode", rates: "opencode=1=2" }, "fixture");
  const meter = [];
  const answer = await hub.consult(
    "opencode",
    "Respond with exactly 'Check complete'.",
    AbortSignal.timeout(45000),
    {
      before: (id) => assert.equal(id, "opencode"),
      record: (tokens, estimate, cost) => meter.push({ tokens, estimate, cost }),
    },
  );
  assert.equal(answer.trim(), "Check complete");
  assert.equal(meter.length, 1);
  process.stdout.write(JSON.stringify(meter[0]));
}

async function check(file) {
  const bin = openCodeBinary(file);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-acp-usage-"));
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
      req.resume();
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    requests++;
    const common = { id: "fixture-" + requests, model: "trial", created: 1 };
    const usage = { prompt_tokens: 25, completion_tokens: 8, total_tokens: 33 };
    const message = { role: "assistant", content: "Check complete" };
    if (!input.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ...common,
          object: "chat.completion",
          choices: [{ message, finish_reason: "stop", index: 0 }],
          usage,
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [
      [message, null],
      [{}, "stop"],
    ]) {
      const body = {
        ...common,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason }],
        ...(finish_reason ? { usage } : {}),
      };
      res.write("data: " + JSON.stringify(body) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const config = openCodeConfig("trial", "http://127.0.0.1:" + server.address().port, false);
    config.model = config.small_model = "localbench/trial";
    config.permission = { "*": "deny" };
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir);
    fs.symlinkSync(bin, path.join(binDir, "opencode"));
    const { stdout } = await exec(process.execPath, [__filename, "--probe"], {
      timeout: 65000,
      cwd: root,
      env: {
        PATH: [binDir, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
        HOME: root,
        USERPROFILE: root,
        TMPDIR: root,
        TEMP: root,
        TMP: root,
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_DATA_HOME: path.join(root, "data"),
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_INSTALL: "1",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      },
    });
    const result = JSON.parse(stdout);
    assert(requests > 0);
    if (result.estimate) {
      assert.equal(result.cost, undefined);
      assert(result.tokens > 0);
    } else {
      assert.equal(result.tokens, requests * 33);
      assert(Math.abs(result.cost - (requests * 41) / 1e6) < 1e-10);
    }
    console.log(
      JSON.stringify({
        version: cliVersion,
        requests,
        reported: !result.estimate,
        priced: result.cost !== undefined,
      }),
    );
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
(process.argv[2] === "--probe" ? probe() : check(process.argv[2])).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
