const { test } = require("node:test");
const assert = require("node:assert/strict");
const { indirectSites, verifyChain } = require("./caller-evidence.cjs");
const root = "util.ts#convert";
const site = (name, line = 1) => "file.ts:" + name + ":" + line + ":3";
const fn = (name) => "file.ts#" + name;
const calls = new Map([
  [site("a"), root],
  [site("b"), root],
  [site("both"), fn("a")],
  [site("both", 2), fn("b")],
  [site("start"), fn("both")],
  [site("start", 2), fn("both")],
  [site("run"), fn("start")],
  [site("main"), fn("run")],
  [site("cli"), fn("main")],
  [site("a", 2), fn("start")],
  [site("both", 3), fn("both")],
]);

test("counts shortest calls across diamonds, cycles, repeats and the depth boundary", () => {
  assert.deepEqual(
    indirectSites(calls, root),
    new Map([
      [site("both"), 2],
      [site("both", 2), 2],
      [site("start"), 3],
      [site("start", 2), 3],
      [site("run"), 4],
      [site("main"), 5],
    ]),
  );
});
test("checks the exact source jump and destination at every hop", () => {
  assert.equal(verifyChain(calls, root, [site("start"), site("both", 2), site("b")]), undefined);
  assert.equal(verifyChain(calls, root, [site("start"), site("both"), site("b")]).expected, fn("a"));
  assert.equal(verifyChain(calls, root, [site("start", 4), site("both"), site("a")]).expected, null);
  assert.equal(verifyChain(calls, root, [site("both", 3), site("both"), site("a")]).cycle, true);
  assert.throws(() => verifyChain(calls, root, []), /length/);
});

// Instrument the actual parser. A fast answer alone would not prove either
// that parsing was reused or that the files on the route were rechecked.
test("repeat scans reuse syntax without reusing stale caller evidence", async (t) => {
  const { ParserPool } = require("../dist/core/ast-graph-shared");
  const { computeBlobName } = require("../dist/core/utils");
  const { WorkspaceTools } = require("../dist/trace/intelligence");
  const { callerPaths, callLocation } = require("../dist/trace/call-paths");
  const parse = t.mock.method(ParserPool.prototype, "parseFile");
  const files = {
    "db.ts": "export class DB { read(){} }",
    "ctx.ts": "import type {DB} from './db'; export class Ctx{store:DB}",
  };
  const widgets = Array.from({ length: 80 }, (_, i) => "widget" + i + ".ts");
  for (const [i, name] of widgets.entries())
    files[name] =
      `import type {Ctx} from './ctx'; export function view${i}(ctx:Ctx){return ctx.store.read()}`;
  const hashes = new Map(Object.entries(files).map(([file, text]) => [file, computeBlobName(file, text)]));
  const store = {
    getFileHashes: () => new Map(hashes),
    getCallerSources: (file) => (file === "db.ts" ? ["ctx.ts"] : file === "ctx.ts" ? widgets : []),
  };
  const tools = new WorkspaceTools(
    {
      getIndexedPaths: () => Object.keys(files),
      getPolicy: () => ({ ignore: [] }),
      getStore: () => store,
    },
    {},
    "",
  );
  const read = new Set();
  tools.document = (path) => {
    read.add(path);
    return { path, text: files[path], revision: hashes.get(path), editable: false };
  };
  async function trace(callers, parses) {
    read.clear();
    const before = parse.mock.callCount();
    const report = await callerPaths(tools, "db.ts", "DB.prototype.read");
    assert.equal(report.chains.length, callers);
    assert.equal(parse.mock.callCount() - before, parses);
    if (callers) assert.deepEqual(read, new Set(Object.keys(files)));
    return report;
  }
  const first = await trace(80, 82);
  assert.equal((await trace(80, 0)).revision, first.revision);
  files["widget3.ts"] = files["widget3.ts"].replace("view3", "newName");
  assert.equal((await trace(79, 0)).skipped, 1);
  hashes.set("widget3.ts", computeBlobName("widget3.ts", files["widget3.ts"]));
  const updated = await trace(80, 1);
  assert.throws(() => callLocation(updated, first.revision, 0, 0), /changed/);
  files["ctx.ts"] += "// changed";
  assert.equal((await trace(0, 0)).skipped, 1);
  hashes.set("ctx.ts", computeBlobName("ctx.ts", files["ctx.ts"]));
  await trace(80, 1);
});
