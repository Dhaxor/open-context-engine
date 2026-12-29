// Run after npm run build. No external models, accounts or inherited provider settings.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");
const exec = require("node:util").promisify(require("node:child_process").execFile);
const cli = path.resolve(__dirname, "../dist/cli/index.js");
const listen = (server) =>
  new Promise((resolve, reject) =>
    server
      .on("error", reject)
      .listen(0, "127.0.0.1", () => resolve("http://127.0.0.1:" + server.address().port)),
  );
async function check() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-zero-"));
  const env = {
    HOME: root,
    USERPROFILE: root,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    APPDATA: root,
    LOCALAPPDATA: root,
  };
  for (const key of ["PATH", "SystemRoot", "PATHEXT", "ComSpec"])
    if (process.env[key]) env[key] = process.env[key];
  let cwd = path.join(root, "project");
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, cwd, timeout: 25000 });
  let secondaryCalls = 0,
    redirect = false,
    requests = [];
  const secondary = http.createServer((req, res) => {
    secondaryCalls++;
    res.writeHead(500).end();
  });
  let secondaryURL;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ path: req.url, body });
    if (redirect) return res.writeHead(307, { location: secondaryURL + "/v1/chat/completions" }).end();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({
          usage: { prompt_tokens: 20, completion_tokens: 10 },
          choices: [{ index: 0, delta: { content: "Verified local." }, finish_reason: "stop" }],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  try {
    secondaryURL = await listen(secondary);
    const address = (await listen(server)) + "/v1";
    fs.mkdirSync(path.join(cwd, ".open-context"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".open-context", "config.json"),
      JSON.stringify({
        llm: { provider: "openai", model: "other", baseUrl: secondaryURL + "/v1" },
        embedding: { provider: "voyage", baseUrl: secondaryURL },
      }),
    );
    const request = ["agent", "--no-index", "--print", "Verify the local runtime"];
    const local = ["--zero-cost", "-p", "custom", "--llm-model", "demo", "--llm-base-url", address];
    assert.match((await run(...request, ...local)).stdout, /Verified local/);
    await run("setup", ...local);
    assert.match((await run(...request)).stdout, /Verified local/);
    for (const more of [
      ["-p", "openai"],
      ["--route"],
      ["--allow-shell"],
      ["--embedding-provider", "voyage"],
      ["--llm-base-url", secondaryURL],
    ])
      await assert.rejects(run(...request, ...more), /zero-cost|new local endpoint/i);
    assert.equal(requests.length, 2);
    for (const { path: url, body } of requests) {
      assert.equal(url, "/v1/chat/completions");
      assert.equal(body.model, "demo");
      assert.equal(
        (body.tools || []).some((t) => /run_command|web_search|mcp/i.test(t.function.name)),
        false,
      );
    }
    redirect = true;
    await assert.rejects(run(...request));
    assert.ok(requests.length > 2);
    assert.equal(secondaryCalls, 0);
    await run("setup", "--allow-paid");
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(root, ".open-context", "inference.json"), "utf8")).zero,
      false,
    );
    console.log(
      "Passed · per-session and persisted local inference, no hosted overrides or redirects, explicit opt-out",
    );
    // Switch an existing populated semantic store to $0, first just for one
    // session and then persistently. No networked embedder is involved.
    redirect = false;
    cwd = path.join(root, "existing-vectors");
    const primary = path.join(cwd, ".open-context");
    fs.mkdirSync(primary, { recursive: true });
    fs.writeFileSync(path.join(cwd, "fixture.ts"), "export function sundial() { return 3; }\n");
    const { SqliteStore, readStoreIdentity } = require("../dist/core/sqlite-store.js");
    const vector = new SqliteStore(primary, 4, { embeddingModel: "voyage:fixture" });
    await vector.initialize();
    try {
      vector.add({
        id: "original",
        path: "fixture.ts",
        startLine: 1,
        endLine: 1,
        contents: "original semantic chunk",
        vector: [0, 1, 0, 0],
      });
    } finally {
      vector.close();
    }
    const identity = readStoreIdentity(primary);
    assert.ok(identity?.hasVectors && identity.populated);
    const original = () => fs.readFileSync(path.join(primary, "context.db"));
    const snapshot = original();
    const sibling = path.join(primary, "keyword");
    const query = ["agent", "--print", "Verify the local runtime"];
    assert.match((await run(...query, ...local)).stdout, /Verified local/);
    assert.ok(readStoreIdentity(sibling)?.populated);
    await run("setup", ...local);
    await run("index");
    assert.match((await run("search", "sundial")).stdout, /fixture\.ts/);
    assert.match((await run(...query)).stdout, /Verified local/);
    const status = JSON.parse((await run("status", "--json")).stdout);
    assert.equal(status.store.dir, sibling);
    assert.equal(status.store.preserved, primary);
    assert.ok(status.index.chunks > 0);
    await run("memory", "add", "Keep these preferences");
    assert.match((await run("memory", "list", "--json")).stdout, /Keep these preferences/);
    assert.ok(fs.existsSync(path.join(primary, "memories.json")));
    assert.ok(!fs.existsSync(path.join(sibling, "memories.json")));
    await assert.rejects(run("clean", "--yes"), /preserves your vector index/);
    assert.ok(readStoreIdentity(sibling)?.populated);
    await run("clean", "--yes", "--store-path", sibling);
    assert.ok(!fs.existsSync(path.join(sibling, "context.db")));
    await run("setup", "--allow-paid");
    assert.deepEqual(readStoreIdentity(primary), identity);
    assert.ok(snapshot.equals(original()), "opt-out must restore the exact original vector database");
    assert.equal(secondaryCalls, 0);
    console.log("Passed · retained vector index, separate local search, memory and explicit cleanup");
  } finally {
    for (const s of [server, secondary]) {
      s.closeAllConnections();
      s.close();
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
check().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
