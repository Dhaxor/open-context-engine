// Exercise the real index, candidate graph, lookup and source validation
// against the lockfile's Zod sources. No package scripts, credentials or model.
const { OpenContext } = require("../dist/core/context");
const { WorkspaceTools } = require("../dist/trace/intelligence");
const { callerPaths, callLocation } = require("../dist/trace/call-paths");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  assert = require("node:assert/strict");
async function check() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-caller-"));
  const workspaceRoot = path.join(dir, "src"),
    storePath = path.join(dir, "index");
  const root = path.join(path.dirname(require.resolve("zod/package.json")), "src");
  let ctx;
  try {
    const copied = [];
    fs.mkdirSync(workspaceRoot);
    for (const item of fs.readdirSync(root, { recursive: true })) {
      const file = item.split(path.sep).join("/");
      if (
        !/\.tsx?$/.test(file) ||
        /(^|\/)(tests|benchmarks)\//.test(file) ||
        /\.(?:spec|test|d)\.tsx?$/.test(file)
      )
        continue;
      const source = path.join(root, file);
      assert(fs.lstatSync(source).isFile() && fs.realpathSync(source) === source);
      const target = path.join(workspaceRoot, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      copied.push(file);
    }
    ctx = await OpenContext.create({
      workspaceRoot,
      storePath,
      embedding: { provider: "none", model: "none" },
      keywordOnly: "explicit",
      policy: false,
    });
    await ctx.indexWorkspace();
    const tools = new WorkspaceTools(ctx, undefined, storePath);
    assert.deepEqual(tools.paths().sort(), copied.sort());
    console.log("Indexed", copied.length, "files via SQLite");
    for (const [file, symbol, caller, viaFile, anchor] of [
      ["v4/core/api.ts", "_coercedString", "v4/classic/coerce.ts", "v4/core/index.ts", "export *"],
      [
        "v4/classic/schemas.ts",
        "any",
        "v4/classic/from-json-schema.ts",
        "v4/classic/from-json-schema.ts",
        "_schemas",
      ],
      ["v4/core/util.ts", "normalizeParams", "v4/classic/schemas.ts", "v4/core/index.ts", "util"],
    ]) {
      const report = await callerPaths(tools, file, symbol);
      const chain = report.chains.findIndex((c) => c.length === 1 && c[0].file === caller);
      console.log(
        file,
        symbol,
        "found",
        report.chains.length,
        "chains",
        report.scanned,
        "scanned",
        report.skipped,
        "skipped",
        report.partial ? "partial" : "complete",
        chain >= 0 ? report.chains[chain][0] : "missing",
      );
      if (chain < 0) process.exitCode = 1;
      else {
        const site = report.chains[chain][0];
        const jump = callLocation(report, report.revision, chain, 0);
        const line = tools.document(jump.file).text.split("\n")[jump.line - 1];
        assert.equal(
          line.slice(jump.column - 1, jump.column - 1 + site.spelling.split(".")[0].length),
          site.spelling.split(".")[0],
        );
        assert(site.via?.length);
        const forward = callLocation(report, report.revision, chain, 0, 0);
        assert.equal(forward.file, viaFile);
        const document = tools.document(forward.file);
        assert.equal(forward.revision, document.revision);
        assert(
          document.text
            .split("\n")
            [forward.line - 1].slice(forward.column - 1)
            .startsWith(anchor),
        );
      }
    }
  } finally {
    ctx?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}
check().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
