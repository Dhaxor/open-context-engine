// A TypeScript reader extracts static documents from Apollo Client tests.
// GraphQL.js's execution collector is the oracle. No upstream code runs.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("ts-oracle");
const { Kind, parse, buildSchema, print } = require("graphql");
const { collectFields } = require("graphql/execution/collectFields");
const { readFiles } = require("./check-protocol-accuracy.cjs");
const { OpenContext } = require("../dist/core/context");
const { WorkspaceTools } = require("../dist/trace/intelligence");
const { serviceMap } = require("../dist/trace/service-map");

const apollo = "6da69fa5053832fdc507536c07cc535510efb6bf";
const tools = "3c634b5f9846f3a02feb5165eafd71d065051f15";
const schema = buildSchema("type Query { x: ID } type Mutation { x: ID } type Subscription { x: ID }");

function samples(files) {
  const cases = [];
  for (const [file, src] of files) {
    if (!src.includes("...")) continue;
    const tree = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    function inspect(node) {
      if (
        ts.isTaggedTemplateExpression(node) &&
        node.tag.getText(tree) === "gql" &&
        ts.isNoSubstitutionTemplateLiteral(node.template)
      ) {
        const text = node.template.rawText;
        // Conditional execution is not what the static map predicts.
        if (!text.includes("...") || /@(skip|include)\b|\\/.test(text)) return;
        let doc;
        try {
          doc = parse(text);
        } catch {
          return;
        }
        const ops = doc.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
        if (!ops.some((d) => d.selectionSet.selections.some((s) => s.kind !== Kind.FIELD))) return;
        const fragments = Object.create(null);
        for (const f of doc.definitions) if (f.kind === Kind.FRAGMENT_DEFINITION) fragments[f.name.value] = f;
        const fields = [];
        for (const op of ops) {
          const type = schema.getRootType(op.operation);
          const collected = collectFields(schema, fragments, {}, type, op.selectionSet);
          for (const matches of collected.values())
            for (const field of matches) {
              if (field.name.value.startsWith("__")) continue;
              fields.push({
                method: type.name,
                operation: op.name?.value,
                route: field.name.value,
                line: field.name.loc.startToken.line,
                spread: !op.selectionSet.selections.includes(field),
              });
            }
        }
        cases.push({ file, text, fields, doc });
      }
      ts.forEachChild(node, inspect);
    }
    inspect(tree);
  }
  return cases;
}

async function compare(files, expected) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "trace-fragments-"));
  let ctx;
  try {
    const dir = path.join(home, "project");
    fs.mkdirSync(dir);
    for (const [name, text] of files) {
      assert.match(name, /^[\w.-]+\.(?:gql|graphql|ts)$/);
      fs.writeFileSync(path.join(dir, name), text, { flag: "wx" });
    }
    ctx = await OpenContext.create({
      workspaceRoot: dir,
      storePath: path.join(home, "index"),
      embedding: { provider: "none", model: "none" },
      keywordOnly: "explicit",
      policy: false,
    });
    await ctx.indexWorkspace();
    const owner = new WorkspaceTools(ctx, undefined, path.join(home, "index"));
    const report = await serviceMap([{ tools: owner, index: 0 }], undefined, "graphql", true);
    assert.equal(report.scanned, files.size);
    assert.equal(report.stale + report.skipped, 0);
    const left = [...expected];
    let unexpected = 0,
      jumps = 0;
    for (const ep of report.endpoints)
      for (const site of ep.sites) {
        for (const loc of [site, ...(site.via ?? [])]) {
          owner.serviceLocation(loc.file, loc.line, loc.revision);
          jumps++;
        }
        const i = left.findIndex(
          (e) =>
            e.file === site.file &&
            e.operation === site.operation &&
            e.method === site.method &&
            e.route === site.route &&
            e.spread === !!site.via &&
            e.symbol === site.symbol &&
            (e.line === undefined || e.line === site.line),
        );
        if (i < 0) unexpected++;
        else left.splice(i, 1);
        if (site.symbol)
          assert(files.get(site.file).split("\n")[site.line - 1].includes(JSON.stringify(site.route)));
      }
    return {
      files: files.size,
      expected: expected.length,
      throughFragments: expected.filter((f) => f.spread).length,
      matched: expected.length - left.length,
      unexpected,
      unresolvedOperations: report.fragmentGaps,
      jumps,
    };
  } finally {
    ctx?.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function main(input) {
  assert(input, "Pass --fetch or the directory containing apollo.tgz and tools.tgz.");
  const fixtures = await readFiles(
    [
      "Apollo",
      "apollo.tgz",
      "https://codeload.github.com/apollographql/apollo-client/tar.gz/" + apollo,
      "e2de8b711368812d753dd8a9c2604d88658492b4049a7e483475a03a6593318a",
      /\/src\/(?:.*\/)?__tests__\/.*\.tsx?$/,
    ],
    input,
  );
  const cases = samples(fixtures);
  const documents = new Map(),
    generated = new Map(),
    split = new Map();
  const fields = [],
    bindings = [],
    shared = [];
  for (const [i, { text, doc, fields: expected }] of cases.entries()) {
    const file = "query" + i + ".graphql";
    documents.set(file, text);
    fields.push(...expected.map((e) => ({ ...e, file })));
    const symbol = "Apollo" + i + "Document";
    const module = "doc" + i + ".ts";
    generated.set(
      module,
      "export const " +
        symbol +
        " = " +
        JSON.stringify(parse(text, { noLocation: true }), null, 2) +
        " as const;",
    );
    bindings.push(...expected.map((e) => ({ ...e, file: module, line: undefined, symbol })));
    const ops = doc.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
    const fragments = doc.definitions.filter((d) => d.kind === Kind.FRAGMENT_DEFINITION);
    if (!fragments.length) continue;
    const fragmentFile = "shared" + i + ".gql";
    const body = ops.map((o) => print(o)).join("\n");
    split.set(file, '#import "./' + fragmentFile + '"\n' + body);
    split.set(fragmentFile, fragments.map((f) => print(f)).join("\n"));
    for (const e of expected) {
      const inFile = fragments.some((f) => e.line >= f.loc.startToken.line && e.line <= f.loc.endToken.line);
      shared.push({ ...e, file: inFile ? fragmentFile : file, line: undefined });
    }
  }
  const importTests = await readFiles(
    [
      "GraphQL Tools",
      "tools.tgz",
      "https://codeload.github.com/ardatan/graphql-tools/tar.gz/" + tools,
      "cce36b0e25c68645a0a344a117e1eb4aa93d34b13c521b0bfc00464329515ff3",
      /\/packages\/import\/tests\/documents\/import-test\/default\/[\w-]+\.g(?:raph)?ql$/,
    ],
    input,
  );
  const imports = new Map([...importTests].map(([name, text]) => [path.basename(name), text]));
  const report = {
    apollo,
    tools,
    originalSourceFiles: new Set(cases.map((c) => c.file)).size,
    documents: await compare(documents, fields),
    generated: await compare(generated, bindings),
    distributed: await compare(split, shared),
    imports: await compare(imports, [
      { file: "a.graphql", operation: "FooQuery", method: "Query", line: 4, route: "foo", spread: false },
      { file: "d.gql", operation: "User", method: "Query", line: 4, route: "user", spread: false },
    ]),
  };
  console.log(JSON.stringify(report, null, 2));
  for (const row of [report.documents, report.generated, report.distributed, report.imports]) {
    assert(row.expected > 0);
    assert.equal(row.matched, row.expected);
    assert.equal(row.unexpected, 0);
  }
  assert.equal(report.originalSourceFiles, 19);
  assert.deepEqual(
    [report.documents, report.generated, report.distributed, report.imports].map((r) => [
      r.files,
      r.expected,
      r.throughFragments,
    ]),
    [
      [109, 165, 116],
      [109, 165, 116],
      [110, 96, 64],
      [6, 2, 0],
    ],
  );
  assert.equal(report.imports.unresolvedOperations, 1);
}
main(process.argv[2]).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
