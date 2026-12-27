// Integration check with the real OpenCode CLI and an offline model fixture.
// Pass the path to a trusted native OpenCode executable as the only argument.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const exec = require("node:util").promisify(require("node:child_process").execFile);

const cli = require.resolve("../dist/cli/index.js");
const grader = "require('node:assert/strict').equal(require('./calc.js'),2)";
function task(id, allowShell = false) {
  return {
    id,
    allowShell,
    instruction: "Set the export in calc.js to 2. " + id,
    files: { "calc.js": "module.exports = 1;\n", "_verify.js": grader },
    verify: { command: "node _verify.js" },
    timeoutMs: 45000,
  };
}
async function main() {
  if (!process.argv[2]) throw Error("Pass the absolute path to OpenCode.");
  const bin = fs.realpathSync(process.argv[2]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-opencode-test-"));
  const requests = [];
  const gguf = path.join(root, "example.gguf");
  fs.writeFileSync(gguf, "GGUFfixture");
  let slots = 0;
  let cancelled = false;
  const server = http.createServer(async (req, res) => {
    if (req.url === "/slots") return res.end(JSON.stringify([{ is_processing: ++slots === 1 }]));
    if (req.url === "/props")
      return res.end(
        JSON.stringify({
          model_path: gguf,
          model_alias: "trial",
          build_info: "fixture",
          chat_template_caps: { supports_tools: true, supports_tool_calls: true },
        }),
      );
    if (req.url === "/v1/models")
      return res.end(JSON.stringify({ data: [{ id: "trial", owned_by: "llamacpp" }] }));
    if (req.url === "/api/tags")
      return res.end(JSON.stringify({ models: [{ name: "trial", digest: "d".repeat(64) }] }));
    if (req.url === "/api/show")
      return res.end(JSON.stringify({ details: { format: "gguf" }, capabilities: ["tools"] }));
    req.setEncoding("utf8");
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const { messages } = body;
    const users = messages.filter((m) => m.role === "user").map((m) => m.content);
    const last = messages.findLastIndex((m) => m.role === "user");
    const step = messages.slice(last).filter((m) => m.role === "tool").length;
    const tools = body.tools?.map((t) => t.function.name).sort();
    requests.push({
      settings: [body.temperature, body.max_tokens, body.reasoning_effort],
      users,
      tools,
      step,
      model: body.model,
      usage: body.stream_options?.include_usage,
      route: req.url,
    });
    if (users.some((u) => JSON.stringify(u).includes("timeout-trial"))) {
      res.once("close", () => {
        cancelled = true;
      });
      return;
    }
    const native = tools.includes("str-replace");
    const delay = users.some((u) => JSON.stringify(u).includes("repair-trial")) && users.length === 1;
    const read = { name: "read", arguments: JSON.stringify({ filePath: "calc.js" }) };
    const edit = {
      name: "edit",
      arguments: JSON.stringify({
        filePath: "calc.js",
        oldString: "exports = 1;",
        newString: "exports = 2;",
      }),
    };
    const replace = {
      name: "str-replace",
      arguments: JSON.stringify({ path: "calc.js", old_str: "exports = 1;", new_str: "exports = 2;" }),
    };
    if (JSON.stringify(users[0]).includes("addPercentages")) {
      const args = { oldString: "list.length - 1", newString: "list.length" };
      edit.arguments = JSON.stringify({ filePath: "calc.js", ...args });
      replace.arguments = JSON.stringify({
        path: "calc.js",
        old_str: args.oldString,
        new_str: args.newString,
      });
    }
    const call = delay ? undefined : (native ? [replace] : [read, edit])[step];
    const delta = call
      ? { tool_calls: [{ index: 0, id: "call_" + requests.length, type: "function", function: call }] }
      : { role: "assistant", content: delay ? "Try grading." : "Edited." };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [part, finish_reason] of [
      [delta, null],
      [{}, call ? "tool_calls" : "stop"],
    ]) {
      const msg = {
        id: "test",
        model: "trial",
        created: 1,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: part, finish_reason }],
        ...(finish_reason ? { usage: { prompt_tokens: 25, completion_tokens: 8, total_tokens: 33 } } : {}),
      };
      res.write("data: " + JSON.stringify(msg) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      OCE_CONFIG_DIR: root,
      OLLAMA_BASE_URL: "http://127.0.0.1:" + server.address().port,
    };
    const run = async (tasks, flags, repairs = "0", expected = tasks.length) => {
      fs.writeFileSync(path.join(root, "suite.json"), JSON.stringify(tasks));
      const { stdout } = await exec(
        process.execPath,
        [
          cli,
          "eval-agent",
          "--tasks",
          "suite.json",
          "--llm-model",
          "trial",
          "--json",
          "--repairs",
          repairs,
          "--rates",
          "trace=1=3",
          ...flags,
        ],
        { cwd: root, env, timeout: 130000 },
      );
      const report = JSON.parse(stdout);
      assert.equal(report.passed, expected, JSON.stringify(report.results));
      for (const r of requests) {
        assert.equal(r.model, "trial");
        assert.equal(r.route, "/v1/chat/completions");
        assert.equal(r.usage, true);
      }
      assert(
        !fs
          .readdirSync(root)
          .some((file) => file.startsWith("trace-opencode-") || file.startsWith("oce-agent-eval-")),
      );
      return report;
    };
    const cases = [task("regular"), task("trusted", true)];
    const flags = ["--opencode", bin];
    const control = await run(cases, ["-p", "ollama", "--embedding-provider", "none"]);
    assert.equal(control.results[0].reportedTokens, 66);
    requests.length = 0;
    const report = await run(cases, flags);
    assert.equal(report.suite, control.suite);
    assert.equal(report.model, control.model);
    assert.equal(report.harness, "OpenCode 1.19.6");
    assert.equal(requests.length, 6);
    for (const [i, c] of cases.entries()) {
      const expected = ["edit", "glob", "grep", "read", "write", ...(c.allowShell ? ["bash"] : [])].sort();
      for (const r of requests.slice(i * 3, i * 3 + 3)) {
        assert.deepEqual(r.users, [c.instruction]);
        assert.deepEqual(r.tools, expected);
      }
      const result = report.results[i];
      assert.deepEqual(
        [result.reportedTokens, result.modelUSD, result.steps, result.toolCalls],
        [99, 0.000147, 3, 2],
      );
    }
    requests.length = 0;
    const repaired = await run([task("repair-trial")], flags, "1");
    assert.equal(repaired.results[0].repairs, 1);
    assert.equal(repaired.results[0].reportedTokens, 132);
    assert.equal(requests.length, 4);
    assert.equal(requests.at(-1).users.length, 2);
    assert.equal(requests.at(-1).users[0], task("repair-trial").instruction);
    requests.length = 0;
    const unsafe = task("project-override");
    unsafe.files["opencode.json"] = JSON.stringify({ permission: { bash: "allow" } });
    const denied = await run([unsafe], flags, "0", 0);
    assert.equal(denied.results[0].failure, "agent");
    assert.equal(requests.length, 0);
    const timed = await run([{ ...task("timeout-trial"), timeoutMs: 15000 }], flags, "0", 0);
    assert.equal(timed.results[0].failure, "timeout");
    assert.equal(timed.results[0].reportedTokens, undefined);
    assert.equal(requests.length, 1);
    assert.equal(cancelled, true, "Timeout must disconnect the OpenCode request");
    requests.length = 0;
    const pair = path.join(root, "comparison");
    await exec(
      process.execPath,
      [require.resolve("../eval/agent/compare-local.cjs"), bin, "trial", pair, "fix-failing-test"],
      { cwd: root, env, timeout: 130000 },
    );
    const paired = JSON.parse(fs.readFileSync(path.join(pair, "summary.json"), "utf8"));
    assert.equal(paired.summary.shared, 1);
    assert.deepEqual(
      paired.runs.map((r) => [r.measured, r.consistent]),
      [
        [66, true],
        [99, true],
      ],
    );
    assert.equal(requests.length, 5);
    for (const r of requests) {
      assert.deepEqual(r.settings, [0, 512, "none"]);
      assert.equal(r.usage, true);
    }
    for (const name of ["trace", "opencode"]) {
      const saved = JSON.parse(fs.readFileSync(path.join(pair, name + ".json"), "utf8"));
      assert.equal(saved.modelDigest, "d".repeat(64));
      assert.equal(saved.results[0].ok, true);
      assert(!("verifyOutput" in saved.results[0]) && !("error" in saved.results[0]));
    }
    const solo = path.join(root, "solo");
    await exec(
      process.execPath,
      [require.resolve("../eval/agent/compare-local.cjs"), "--trace-only", "trial", solo, "fix-failing-test"],
      { cwd: root, env, timeout: 130000 },
    );
    const trial = JSON.parse(fs.readFileSync(path.join(solo, "trial.json"), "utf8"));
    assert.deepEqual(
      trial.runs.map((r) => [r.harness, r.measured, r.consistent]),
      [["Trace", 66, true]],
    );
    assert.deepEqual(fs.readdirSync(solo).sort(), ["1-trace.json", "trace.json", "trial.json"]);
    assert.deepEqual(fs.readFileSync(path.join(solo, "trace.json"), "utf8").includes("verifyOutput"), false);
    const reversed = path.join(root, "reversed");
    await exec(
      process.execPath,
      [require.resolve("../eval/agent/compare-local.cjs"), bin, "trial", reversed, "fix-failing-test"],
      {
        cwd: root,
        env: {
          ...env,
          TRACE_LLAMA_GGUF: gguf,
          TRACE_BENCH_FIRST: "opencode",
          TRACE_BENCH_TIMEOUT_MS: "120000",
          TRACE_BENCH_REPAIRS: "1",
        },
        timeout: 130000,
      },
    );
    const second = JSON.parse(fs.readFileSync(path.join(reversed, "summary.json"), "utf8"));
    assert.equal(second.summary.shared, 1);
    assert.equal(second.runtime, "llama.cpp");
    assert.equal(
      second.digest,
      require("node:crypto").createHash("sha256").update("GGUFfixture").digest("hex"),
    );
    assert.equal(second.timeoutMs, 120000);
    assert.equal(second.repairs, 1);
    assert.equal(slots, 5);
    assert.deepEqual(
      second.runs.map((r) => [r.harness, r.measured]),
      [
        ["OpenCode 1.19.6", 99],
        ["Trace", 66],
      ],
    );
    assert(second.runs.every((r) => r.idleWaitMs >= 200 && r.consistent));
    assert(!JSON.stringify(second).includes(root));
    console.log(
      "OpenCode and Trace passed identical graders. Verified tool exposure, exact prompts, metering, prices, session continuity, config rejection, cancellation, cleanup and paired relay.",
    );
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { force: true, recursive: true });
  }
}
main().catch((e) => {
  console.error(e.message.slice(-900));
  process.exitCode = 1;
});
