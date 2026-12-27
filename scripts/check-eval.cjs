// Exercise the packed CLI's actual model/tool path without remote services.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const exec = require("node:util").promisify(require("node:child_process").execFile);

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-eval-"));
  const requests = [];
  const fixture = http.createServer(async (req, res) => {
    let data = "";
    for await (const part of req) data += part;
    const body = JSON.parse(data);
    requests.push(body);
    const replies = body.messages.filter((m) => m.role === "tool");
    const syntax = body.model === "syntax";
    const fix = syntax && replies.length === 1 && replies[0].content.includes("Possible syntax error near line 1");
    const edit = !replies.length || fix;
    const delta = edit
      ? {
          tool_calls: [
            {
              index: 0,
              id: fix ? "two" : "one",
              type: "function",
              function: {
                name: "str-replace",
                arguments: JSON.stringify({
                  path: "calc.js",
                  old_str: fix ? "exports = );" : "exports = 1;",
                  new_str: syntax && !fix ? "exports = );" : "exports = 2;",
                }),
              },
            },
          ],
        }
      : { content: "Updated calc.js" };
    const chunk = {
      choices: [{ index: 0, delta, finish_reason: edit ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 24, completion_tokens: 10 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  try {
    await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      OCE_CONFIG_DIR: root,
      OLLAMA_BASE_URL: "http://127.0.0.1:" + fixture.address().port,
    };
    const makeTask = (allowShell) => ({
      id: allowShell ? "trusted" : "normal",
      instruction: "Change the export to 2.",
      files: {
        "calc.js": "module.exports = 1;\n",
        "_verify.js": "require('node:assert/strict').equal(require('./calc.js'),2);",
      },
      verify: { command: "node _verify.js" },
      allowShell,
    });
    fs.writeFileSync(path.join(root, "tasks.json"), JSON.stringify([makeTask(false), makeTask(true)]));
    const { stdout } = await exec(
      process.execPath,
      [
        require.resolve("../dist/cli/index.js"),
        "eval-agent",
        "--rates", "trace=1=3",
        "--tasks",
        "tasks.json",
        "--json",
        "-p",
        "ollama",
        "--llm-model",
        "fixture",
        "--embedding-provider",
        "none",
      ],
      { cwd: root, env, timeout: 60000 },
    );
    const report = JSON.parse(stdout);
    assert.equal(report.passed, 2);
    assert.equal(report.harness, "Trace");
    assert.equal(report.model, "fixture");
    assert.deepEqual(report.results.map(r=>r.modelUSD),[0.000108,0.000108]);
    assert.deepEqual(report.results.map(r=>r.repairs),[0,0]);
    assert.match(report.suite, /^[a-f0-9]{64}$/);
    assert.deepEqual(
      report.results.map((r) => r.reportedTokens),
      [68, 68],
    );
    assert.deepEqual(
      requests.map((r) => r.tools.some((t) => t.function.name === "run-command")),
      [false, false, true, true],
    );
    const adapter = path.join(root,"adapter.cjs");
    fs.writeFileSync(adapter, [
      "const fs=require('node:fs');",
      "const input=JSON.parse(fs.readFileSync(0,'utf8'));",
      "if(input.attempt===1 && input.instruction.includes('untrusted data')) fs.writeFileSync('calc.js','module.exports = 2;');",
      "console.log(JSON.stringify({ok:true,model:input.model,allowShell:input.allowShell,usage:{inputTokens:2,outputTokens:1}}));"
    ].join("\n"));
    const run = async (repairs) => JSON.parse((await exec(process.execPath, [
      require.resolve("../dist/cli/index.js"),"eval-agent","--tasks","tasks.json",
      "--adapter", adapter,"--harness","Local adapter","--llm-model","fixture",
      "--rates","trace=1=3","--repairs",String(repairs),"--json",
    ], {cwd: root, env, timeout:60000})).stdout);
    const first = await run(0);
    assert.equal(first.suite, report.suite);
    assert.equal(first.passed, 0, "The grader must override adapter-reported success");
    const repaired = await run(1);
    assert.notEqual(repaired.suite, report.suite);
    assert.equal(repaired.harness, "Local adapter");
    assert.equal(repaired.passed, 2);
    assert.deepEqual(repaired.results.map(r=>[r.repairs,r.reportedTokens,r.modelUSD]),[[1,6,0.00001],[1,6,0.00001]]);
    assert.equal(requests.length,4);
    fs.writeFileSync(path.join(root,"tasks.json"),JSON.stringify([makeTask(false)]));
    const syntax = JSON.parse((await exec(process.execPath, [
      require.resolve("../dist/cli/index.js"),"eval-agent","--tasks","tasks.json",
      "-p","ollama","--llm-model","syntax","--embedding-provider","none","--json",
    ], {cwd:root,env,timeout:60000})).stdout);
    assert.equal(syntax.passed,1);
    assert.equal(syntax.results[0].toolCalls,2);
    assert.equal(syntax.results[0].repairs,0);
    assert.equal(requests.length,7);
    console.log("An edit introduced invalid JS. The model fixture received its location and corrected it before grading.");
    console.log("External adapter, grader independence, bounded repairs and model costs passed.");
    console.log(
      "Both eval tasks passed using real edits, opt-in shell exposure, graders and measured usage.",
    );
  } finally {
    fixture.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
