// Run after npm run build with ts-oracle on NODE_PATH. The archives are
// input data only. Never install them, follow imports, or load their code.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { gunzipSync } = require("node:zlib");
const tar = require("tar-stream");
const ts = require("ts-oracle");
const { OpenContext } = require("../dist/core/context");
const { WorkspaceTools } = require("../dist/trace/intelligence");
const { serviceMap } = require("../dist/trace/service-map");
const fabric = "baeb2970deaae117a1cb9cbdca21c60b359bfa68";
const fixtures = [
  [
    "Shopify CLI Kit 3.84.1",
    "shopify-cli-kit-3.84.1.tgz",
    "https://registry.npmjs.org/@shopify/cli-kit/-/cli-kit-3.84.1.tgz",
    "adf53d7e7e014313d2153deafc9c580749cab049fe1dd10f245f7ef332c5de1d",
    /^package\/dist\/cli\/api\/graphql\/admin\/generated\/[\w-]+\.js$/,
  ],
  [
    "GraphQL Hive CLI 0.50.0",
    "graphql-hive-cli-0.50.0.tgz",
    "https://registry.npmjs.org/@graphql-hive/cli/-/cli-0.50.0.tgz",
    "2b63ffb05e5db7f3e319bb0a5dd6a86adcef6dfed2ba4e8bb91549ac5bca49ff",
    /^package\/dist\/gql\/graphql\.js$/,
  ],
  [
    "Fabric client 0.3.7",
    "hyperledger-fabric-protos-0.3.7.tgz",
    "https://registry.npmjs.org/@hyperledger/fabric-protos/-/fabric-protos-0.3.7.tgz",
    "132a9591d83a8b7040237618f8dd983d364597751a5643c099334185a5205f20",
    /^package\/lib\/\w+\/\w+_grpc_pb\.js$/,
  ],
  [
    "Fabric contracts " + fabric,
    "contracts.tgz",
    "https://codeload.github.com/hyperledger/fabric-protos/tar.gz/" + fabric,
    "a1ca60d642dc499e76d195557a9c00a74d24a866578a3cd2a42f561cbc7efb49",
    /^fabric-protos-\w+\/[\w/]+\.proto$/,
  ],
];
async function readFiles([, archive, url, digest, pattern], input) {
  let bytes;
  if (input === "--fetch") {
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
    assert(res.ok, archive + " " + res.status);
    bytes = Buffer.from(await res.arrayBuffer());
  } else bytes = fs.readFileSync(path.join(input, archive));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, archive);
  const unpack = tar.extract(),
    result = new Map();
  await new Promise((resolve, reject) => {
    unpack.on("entry", (header, stream, next) => {
      const chunks = [];
      stream
        .on("error", reject)
        .on("data", (chunk) => chunks.push(chunk))
        .on("end", () => {
          if (header.type === "file" && pattern.test(header.name))
            result.set(header.name.split("/").slice(1).join("/"), Buffer.concat(chunks).toString("utf8"));
          next();
        });
    });
    unpack.once("finish", resolve).once("error", reject);
    unpack.end(gunzipSync(bytes, { maxOutputLength: 32 * 1024 * 1024 }));
  });
  return result;
}

// The independent oracle uses the TS compiler on published JS. Extract
// literal properties only, keeping compiler nodes for line comparisons.
function prop(obj, key) {
  assert(ts.isObjectLiteralExpression(obj));
  return obj.properties.find((p) => p.name?.text === key)?.initializer;
}
function oracle(file, text) {
  const calls = [];
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  assert.equal(src.parseDiagnostics.length, 0, file);
  const line = (n) => src.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  function visit(node) {
    if (ts.isObjectLiteralExpression(node)) {
      if (prop(node, "kind")?.text === "Document") {
        const symbol = ts.isVariableDeclaration(node.parent)
          ? node.parent.name.text
          : node.parent.left.name.text;
        for (const def of prop(node, "definitions").elements) {
          if (prop(def, "kind").text !== "OperationDefinition") continue;
          const op = prop(prop(def, "name"), "value").text;
          const type = prop(def, "operation").text;
          for (const item of prop(prop(def, "selectionSet"), "selections").elements) {
            assert.equal(prop(item, "kind").text, "Field", file);
            const name = prop(prop(item, "name"), "value");
            calls.push([file, line(name), type[0].toUpperCase() + type.slice(1), name.text, op, symbol]);
          }
        }
      } else if (prop(node, "path") && prop(node, "requestStream")) {
        const route = prop(node, "path"),
          symbol = node.parent.name.text;
        const mode =
          Number(prop(node, "requestStream").kind === ts.SyntaxKind.TrueKeyword) +
          2 * Number(prop(node, "responseStream").kind === ts.SyntaxKind.TrueKeyword);
        const service = node.parent.parent.parent.left.name.text;
        const client = src.statements.find(
          (s) => ts.isExpressionStatement(s) && s.expression.right?.arguments?.[0]?.text === service,
        );
        const label = client.expression.left.name.text + "." + symbol;
        calls.push([file, line(route), "RPC", route.text, shapes[mode], label]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(src);
  return calls;
}
const shapes = ["Unary", "Client streaming", "Server streaming", "Bidirectional streaming"];
// Each Fabric RPC in this source revision has a single-line signature.
// Check it directly, independently of the production protobuf parser.
function contracts(file, text) {
  const pkg = text.match(/^package\s+([\w.]+);/m)?.[1];
  const entries = [];
  let service;
  text.split("\n").forEach((s, i) => {
    const start = s.match(/^service\s+(\w+)\s*\{/);
    if (start) service = start[1];
    if (!/^\s*rpc\s/.test(s)) return;
    const [, name, out, req, inc, resp] = s.match(
      /^\s*rpc\s+(\w+)\s*\(\s*(stream\s+)?([\w.]+)\s*\)\s*returns\s*\(\s*(stream\s+)?([\w.]+)\s*\)/,
    );
    assert(pkg && service);
    entries.push([
      file,
      i + 1,
      "RPC",
      "/" + pkg + "." + service + "/" + name,
      shapes[+!!out + 2 * !!inc],
      req,
      resp,
    ]);
  });
  return entries;
}

async function main() {
  const input = process.argv[2];
  if (!input) throw Error("Pass --fetch or a directory containing the four pinned archives.");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-protocols-"));
  const contexts = [],
    sources = [],
    rows = [];
  try {
    for (const [index, fixture] of fixtures.entries()) {
      const files = await readFiles(fixture, input);
      const workspaceRoot = path.join(tmp, "project" + index),
        storePath = workspaceRoot + "-db";
      const expected = [];
      for (const [name, text] of files) {
        // The two GraphQL packages publish JS under dist. Open that directory as the project root.
        const file = name.replace(/^dist\//, "");
        const dest = path.resolve(workspaceRoot, file);
        assert(dest.startsWith(workspaceRoot + path.sep));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, text, { flag: "wx" });
        expected.push(...(index === 3 ? contracts : oracle)(file, text));
      }
      const ctx = await OpenContext.create({
        workspaceRoot,
        storePath,
        embedding: { provider: "none", model: "none" },
        keywordOnly: "explicit",
        policy: false,
      });
      contexts.push(ctx);
      await ctx.indexWorkspace();
      const tools = new WorkspaceTools(ctx, undefined, storePath);
      sources.push({ index, tools });
      rows.push({
        source: fixture[0],
        files: files.size,
        indexed: tools.paths().length,
        expected: expected.map(JSON.stringify),
        observed: [],
      });
    }
    const graphql = await serviceMap(sources.slice(0, 2), undefined, "graphql");
    const grpc = await serviceMap(sources.slice(2), undefined, "grpc");
    for (const ep of [...graphql.endpoints, ...grpc.endpoints])
      for (const s of ep.sites) {
        const n = s.project;
        const { line } = sources[n].tools.serviceLocation(s.file, s.line, s.revision);
        const ref = [s.file, line, ep.method, ep.route, s.operation];
        if (n === 3) ref.push(s.input, s.output);
        else ref.push(s.symbol);
        assert.equal(s.role, n === 3 ? "contract" : "client");
        rows[n].observed.push(JSON.stringify(ref));
      }
    const paired = grpc.endpoints.filter((e) => e.roles === 2 && !e.mismatch && !e.ambiguous).length;
    const report = rows.map(({ source, files, indexed, expected, observed }) => {
      const left = [...expected];
      let unexpected = 0;
      for (const seen of observed) {
        const i = left.indexOf(seen);
        if (i === -1) unexpected++;
        else left.splice(i, 1);
      }
      return {
        source,
        files,
        indexed,
        expected: expected.length,
        matched: expected.length - left.length,
        unexpected,
        missing: left.slice(0, 2),
      };
    });
    console.log(JSON.stringify({ compiler: ts.version, paired, report }, null, 2));
    assert.deepEqual(
      report.map((r) => r.expected),
      [14, 11, 21, 21],
    );
    for (const row of report) {
      assert.equal(row.files, row.indexed);
      assert.equal(row.unexpected, 0);
      assert.equal(row.expected, row.matched);
    }
    assert.equal(paired, 21);
    assert.equal(graphql.skipped + graphql.stale + grpc.skipped + grpc.stale, 0);
  } finally {
    for (const ctx of contexts) ctx.close();
    fs.rmSync(tmp, { force: true, recursive: true });
  }
}
module.exports = { readFiles };
if (require.main === module) main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
