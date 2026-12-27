// Compare the HTTP map with independent compiler locations in a pinned SDK.
// No user workspace, config, provider, network traffic or SDK code execution.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("ts-oracle");
const { OpenContext } = require("../dist/core/context");
const { WorkspaceTools } = require("../dist/trace/intelligence");
const { serviceMap } = require("../dist/trace/service-map");

function expectedCalls(file, text, dynamic) {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  assert.equal(src.parseDiagnostics.length, 0, file);
  const result = [];
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.getText() === "this._client"
    ) {
      const verb = node.expression.name.text;
      if (/^(get|post|put|delete|patch|head|options|getAPIList)$/.test(verb)) {
        const arg = node.arguments[0];
        // The batch results URLs come from a server response. There is no route to jump to.
        if (ts.isPropertyAccessExpression(arg) && arg.getText() === "batch.results_url") {
          dynamic.push(file + ":" + (src.getLineAndCharacterOfPosition(node.getStart()).line + 1));
          ts.forEachChild(node, visit);
          return;
        }
        let url;
        if (ts.isStringLiteralLike(arg)) url = arg.text;
        else {
          assert(ts.isTaggedTemplateExpression(arg) && arg.tag.getText() === "path", file);
          const { head, templateSpans } = arg.template;
          url =
            head.text +
            templateSpans.map((span) => "{" + span.expression.getText() + "}" + span.literal.text).join("");
        }
        let member = node;
        while (member && !ts.isMethodDeclaration(member)) member = member.parent;
        assert(member && ts.isClassDeclaration(member.parent), file);
        result.push(
          [
            file,
            src.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            verb === "getAPIList" ? "GET" : verb.toUpperCase(),
            url.split(/[?#]/)[0],
            member.parent.name.text + "." + member.name.getText(),
          ].join(" "),
        );
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(src);
  return result;
}

async function main() {
  const [flag = "--openai", ...rest] = process.argv.slice(2);
  if (rest.length || !["--anthropic", "--openai"].includes(flag))
    throw Error("Usage: node scripts/check-sdk-accuracy.cjs [--openai|--anthropic]");
  const name = flag === "--anthropic" ? "@anthropic-ai/sdk" : "openai";
  const sdk = path.dirname(require.resolve(name));
  const version = JSON.parse(fs.readFileSync(path.join(sdk, "package.json"), "utf8")).version;
  const root = path.join(sdk, "src", "resources");
  const files = fs
    .readdirSync(root, { recursive: true })
    .filter((x) => x.endsWith(".ts"))
    .sort();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-service-"));
  const workspaceRoot = path.join(temp, "sdk"),
    storePath = path.join(temp, "db");
  const expected = new Map();
  const dynamic = [];
  let ctx;
  try {
    for (const name of files) {
      const text = fs.readFileSync(path.join(root, name), "utf8");
      const file = "resources/" + name.split(path.sep).join("/");
      const dest = path.resolve(workspaceRoot, file);
      assert(dest.startsWith(workspaceRoot + path.sep));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, text, { flag: "wx" });
      for (const call of expectedCalls(file, text, dynamic))
        expected.set(call, (expected.get(call) || 0) + 1);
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
    async function check(wide) {
      const scan = await serviceMap([{ tools, index: 0 }], undefined, "http", wide);
      const left = new Map(expected),
        wrong = [];
      let matches = 0;
      for (const ep of scan.endpoints)
        for (const site of ep.sites) {
          const actual = tools.serviceLocation(site.file, site.line, site.revision);
          const id = [site.file, actual.line, ep.method, site.route, site.operation].join(" ");
          if (site.role !== "client" || !left.get(id)) wrong.push(id);
          else {
            left.set(id, left.get(id) - 1);
            matches++;
          }
        }
      const missing = [...left.keys()].filter((k) => left.get(k));
      return {
        scanned: scan.scanned,
        skipped: scan.skipped,
        stale: scan.stale,
        matches,
        unexpected: wrong.length,
        missing: missing.length,
        examples: missing.slice(0, 5),
        errors: wrong.slice(0, 5),
      };
    }
    const regular = await check(false),
      expanded = await check(true);
    const report = {
      package: name,
      dynamic,
      sdk: version,
      compiler: ts.version,
      files: files.length,
      indexed: tools.paths().length,
      expected: [...expected.values()].reduce((x, y) => x + y, 0),
      regular,
      expanded,
    };
    console.log(JSON.stringify(report, null, 2));
    assert(report.expected >= (name === "openai" ? 400 : 25), "Review the generated API corpus.");
    assert.equal(dynamic.length, name === "openai" ? 0 : 2);
    assert.equal(regular.unexpected + expanded.unexpected, 0);
    assert.equal(regular.stale + expanded.stale, 0);
    assert(regular.matches >= report.expected * 0.85, "Default scan lost more than 15% of the sample.");
    assert.equal(expanded.matches, report.expected);
    assert.equal(expanded.skipped, 0);
    assert.equal(expanded.scanned, files.length);
  } finally {
    await ctx?.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
