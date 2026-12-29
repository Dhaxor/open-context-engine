const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const execFile = require("node:util").promisify(require("node:child_process").execFile);
const { chromium } = require("playwright");
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-visual-"));
  const env = {
    HOME: tmp,
    USERPROFILE: tmp,
    NODE_PATH: process.env.NODE_PATH,
    PLAYWRIGHT_BROWSERS_PATH: require("./browser-cache.cjs")(chromium.executablePath()),
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
  };
  let page = "first";
  const host = http.createServer((_, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=UTF-8" });
    res.end(
      '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Example</title><style>body{background:' +
        (page === "first" ? "white" : "black") +
        "}button{width:140px;height:48px}</style><h1>Review</h1>" +
        (page === "issues" ? "<button></button><img>" : "<button>Continue</button>") +
        "</html>",
    );
  });
  try {
    host.listen(0, "127.0.0.1");
    await once(host, "listening");
    const address = "http://127.0.0.1:" + host.address().port + "/demo";
    const file = path.join(tmp, "visual.json");
    const cli = (...args) =>
      execFile(
        process.execPath,
        [require.resolve("../dist/cli/index.js"), "browser-test", address, ...args],
        { cwd: tmp, timeout: 35000, env },
      );
    await cli("--record-visual", file, "--audit-ui");
    const original = fs.readFileSync(file);
    assert(!original.toString().includes(address));
    await cli("--compare-visual", file, "--max-change", "0");
    await assert.rejects(cli("--compare-visual", file, "--mobile"), /same viewport/);
    page = "second";
    await assert.rejects(cli("--compare-visual", file), /exceeded/);
    await assert.rejects(cli("--record-visual", file), /EEXIST|already exists/);
    assert.deepEqual(fs.readFileSync(file), original);
    page = "issues";
    await assert.rejects(cli("--tablet", "--audit-ui"), /accessible name/);
    console.log("Visual baselines · unchanged, changed, mismatch, no clobber and UI diagnostics passed.");
  } finally {
    host.closeAllConnections();
    host.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
