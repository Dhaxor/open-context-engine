// A controlled local trial with Trace alone or paired with OpenCode.
// Never reads user histories. Use trusted tasks on a disposable machine.
// Arguments: /path/to/opencode|--trace-only model output-directory [comma-separated tasks].
const fs = require("node:fs");
const http = require("node:http");
const { once } = require("node:events");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const exec = promisify(require("node:child_process").execFile);
const { parseAgentTasks, suiteDigest } = require("../../dist/eval/agent-runner");
const { openCodeConfig, localEndpoint, openCodeBinary, cliVersion } = require("../../dist/eval/opencode");
const { compareBenchmarks, readBenchmark } = require("../../dist/trace/benchmark");
const { matchesTrialTools } = require("../../dist/trace/permission-check");
const cli = require.resolve("../../dist/cli/index.js");
const settings = { temperature: 0, max_tokens: 512, reasoning_effort: "none" };
const { trialOptions, identifyModel, waitForIdle } = require("./local-model.cjs");

async function run() {
  const { timeoutMs, repairs, first } = trialOptions(process.env);
  const [binary, model, folder, only] = process.argv.slice(2);
  if (!binary || !model || !folder)
    throw Error("Pass the OpenCode executable, model and a new output directory.");
  const root = path.resolve(folder);
  const solo = binary === "--trace-only";
  if (solo && first) throw Error("Cannot start with OpenCode in Trace-only mode.");
  const bin = solo ? undefined : openCodeBinary(binary);
  const endpoint = localEndpoint(process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434");
  openCodeConfig(model, endpoint, false);
  const suite = parseAgentTasks(require("./tasks.json"));
  const requested = only ? new Set(only.split(",")) : undefined;
  const tasks = suite.filter((t) => !requested || requested.has(t.id)).map((t) => ({ ...t, timeoutMs }));
  if (!tasks.length || (requested && tasks.length !== requested.size) || tasks.some((t) => t.allowShell))
    throw Error("Select known shell-free tasks.");
  const identify = () => identifyModel(endpoint, model, process.env.TRACE_LLAMA_GGUF);
  const identity = await identify();
  const { digest } = identity;
  fs.mkdirSync(root, { mode: 0o700 });
  const save = (file, data) =>
    fs.writeFileSync(path.join(root, file + ".json"), JSON.stringify(data, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  const name = solo ? ["Trace"] : ["Trace", "OpenCode " + cliVersion];
  const reports = name.map((harness) => ({
    suite: suiteDigest(tasks, repairs),
    model,
    modelDigest: digest,
    harness,
    rates: { input: 0, output: 0 },
    results: [],
  }));
  const local = fs.mkdtempSync(path.join(os.tmpdir(), "trace-pair-"));
  const runs = [];
  let active;
  // Pin decoding settings equally, without modifying either system prompt or tool set.
  // Record the server's usage independently. Do not write prompt or response bodies.
  const relay = http.createServer(async (req, res) => {
    const job = active;
    if (!job || req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    const record = {};
    job.requests.push(record);
    const ctrl = new AbortController();
    res.once("close", () => ctrl.abort());
    try {
      let data = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        data += chunk;
        if (data.length > 4000000) throw Error();
      }
      const body = JSON.parse(data);
      const harness = job.harness === "Trace" ? "trace" : "opencode";
      if (body.model !== model || body.stream !== true || !matchesTrialTools(harness, body.tools)) {
        job.rejected = true;
        throw Error();
      }
      const response = await fetch(endpoint + "/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        signal: ctrl.signal,
        body: JSON.stringify({ ...body, ...settings, stream_options: { include_usage: true } }),
      });
      if (!response.ok) throw Error();
      res.writeHead(200, { "content-type": "text/event-stream" });
      let done = false;
      let carry = "";
      const decoder = new TextDecoder("utf-8", { fatal: true });
      for await (const chunk of response.body) {
        res.write(chunk);
        carry += decoder.decode(chunk, { stream: true });
        const lines = carry.split("\n");
        carry = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          if (done) throw Error();
          if (line.trim() === "data: [DONE]") {
            done = true;
            continue;
          }
          const usage = JSON.parse(line.slice(6)).usage;
          if (usage) {
            if (
              record.input !== undefined ||
              (usage.total_tokens !== undefined &&
                usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens)
            )
              throw Error();
            record.input = usage.prompt_tokens;
            record.output = usage.completion_tokens;
          }
        }
      }
      if (!done || (carry + decoder.decode()).trim()) throw Error();
      res.end();
    } catch {
      record.failed = true;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  try {
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const env = {
      HOME: local,
      USERPROFILE: local,
      PATH: process.env.PATH,
      TMPDIR: local,
      OCE_CONFIG_DIR: local,
      OLLAMA_BASE_URL: "http://127.0.0.1:" + relay.address().port,
    };
    for (const [i, t] of tasks.entries()) {
      const seed = path.join(local, "task.json");
      fs.writeFileSync(seed, JSON.stringify([t]));
      for (const n of solo ? [0] : [(i + first) % 2, (i + first + 1) % 2]) {
        const job = { task: t.id, harness: name[n], requests: [] };
        if (identity.runtime === "llama.cpp") job.idleWaitMs = await waitForIdle(endpoint);
        active = job;
        const flags = n ? ["--opencode", bin] : ["-p", "ollama", "--embedding-provider", "none"];
        console.log("Running", t.id, name[n]);
        const { stdout } = await exec(
          process.execPath,
          [
            cli,
            "eval-agent",
            "--tasks",
            seed,
            "--json",
            "--rates",
            "trace=0=0",
            "--repairs",
            String(repairs),
            "--llm-model",
            model,
            ...flags,
          ],
          { env, cwd: local, maxBuffer: 1024 * 1024 },
        );
        active = undefined;
        if (job.rejected) throw Error("Unexpected model, streaming mode or tools. Discard this trial.");
        const r = JSON.parse(stdout);
        if (
          r.suite !== suiteDigest([t], repairs) ||
          r.harness !== name[n] ||
          r.model !== model ||
          r.results.length !== 1 ||
          r.results[0].id !== t.id
        )
          throw Error("Unexpected task result.");
        const result = r.results[0];
        const complete =
          job.requests.length &&
          job.requests.every(
            (x) =>
              !x.failed &&
              Number.isSafeInteger(x.input) &&
              x.input > 0 &&
              Number.isSafeInteger(x.output) &&
              x.output > 0,
          );
        job.measured = complete ? job.requests.reduce((s, x) => s + x.input + x.output, 0) : null;
        job.consistent = job.measured !== null && job.measured === result.reportedTokens;
        runs.push(job);
        save(String(i + 1) + "-" + (n ? "opencode" : "trace"), { report: r, measurement: job });
        console.log(
          result.ok ? "PASS" : "FAIL",
          result.durationMs + "ms",
          job.requests.length + " calls",
          job.measured,
          "tokens",
          job.consistent ? "confirmed" : "incomplete",
          result.error?.slice(0, 100) ?? "",
        );
        const { verifyOutput, error, ...publicRow } = result;
        if (!job.consistent) {
          delete publicRow.reportedTokens;
          delete publicRow.modelUSD;
        }
        reports[n].results.push(publicRow);
      }
    }
    if (JSON.stringify(await identify()) !== JSON.stringify(identity))
      throw Error("The installed model changed during the run. Discard this comparison.");
    const checked = reports.map((r) => readBenchmark(JSON.stringify(r)));
    if (solo) {
      save("trace", reports[0]);
      save("trial", { ...identity, settings, timeoutMs, repairs, runs });
      console.log(
        "Trace-only trial ·",
        reports[0].results.filter((r) => r.ok).length,
        "of",
        tasks.length,
        "passed",
      );
      return;
    }
    const summary = compareBenchmarks(...checked);
    save("trace", reports[0]);
    save("opencode", reports[1]);
    save("summary", {
      ...identity,
      settings,
      timeoutMs,
      repairs,
      order: "Alternating, " + name[first] + " first",
      summary,
      runs,
    });
    console.log(summary.runs);
  } finally {
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(local, { recursive: true, force: true });
  }
}
run().catch((e) => {
  console.error(e.message.slice(0, 400));
  process.exitCode = 1;
});
