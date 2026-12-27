// Compare production Tree-sitter call extraction and binding with TypeScript's
// independent name resolution. No project code, tsconfig, plugins or emit.
const ts = require("ts-oracle");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { ParserPool } = require("../dist/core/ast-graph-shared");
const { bindingResolver } = require("../dist/trace/call-bindings");
const { callSites } = require("../dist/trace/call-sites");
const { indirectSites, verifyChain } = require("./caller-evidence.cjs");
const { callerResolver } = require("../dist/trace/call-paths");

const args = process.argv.slice(2);
const indexed = args.at(-1) === "--indexed";
if (indexed) args.pop();
if (
  args.length > 1 ||
  (args.length && !/^--(zod|openai|query-core|rxjs|effect|msal-browser|msal-common|msal-node)$/.test(args[0]))
)
  throw Error(
    "Usage: node scripts/check-call-accuracy.cjs [--zod|--openai|--query-core|--rxjs|--effect|--msal-browser|--msal-common|--msal-node] [--indexed]",
  );
const corpus = args[0]?.slice(2);
const packageName =
  corpus === "query-core"
    ? "@tanstack/query-core"
    : corpus?.startsWith("msal-")
      ? "@azure/" + corpus
      : corpus;
const root = corpus
  ? path.dirname(require.resolve(corpus === "openai" ? "openai" : packageName + "/package.json"))
  : path.resolve(__dirname, "..");
// Read distributed sources without loading project JS, build hooks or tsconfig.
const paths = corpus
  ? fs
      .readdirSync(path.join(root, "src"), { recursive: true })
      .map((file) => "src/" + file.split(path.sep).join("/"))
      .filter((file) => !/\/(tests|benchmarks)\//.test(file))
  : execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "src", "extension/src"],
      { cwd: root, encoding: "utf8" },
    ).split("\0");
const files = paths.filter((p) => /\.tsx?$/.test(p) && !/(?:\.test|\.spec|\.d)\.tsx?$/.test(p)).sort();
const input = new Map();
const digest = createHash("sha256");
for (const file of files) {
  const absolute = path.join(root, file);
  if (!fs.lstatSync(absolute).isFile() || fs.realpathSync(absolute) !== absolute)
    throw Error("Expected a regular file: " + file);
  const text = fs.readFileSync(absolute, "utf8");
  input.set(file, text);
  digest.update(file + "\0" + text + "\0");
}
const options = {
  noLib: true,
  types: [],
  noEmit: true,
  target: ts.ScriptTarget.Latest,
  jsx: ts.JsxEmit.Preserve,
  moduleResolution: ts.ModuleResolutionKind.Node10,
};
const host = ts.createCompilerHost(options);
host.getCurrentDirectory = () => "/";
const normalize = (name) => name.replace(/^\//, "");
host.fileExists = (name) => input.has(normalize(name));
host.directoryExists = (dir) => !dir.includes("node_modules");
host.readFile = (name) => input.get(normalize(name));
host.getSourceFile = (name, version) => {
  const text = host.readFile(name);
  return text === undefined ? undefined : ts.createSourceFile(name, text, version, true);
};
const program = ts.createProgram(files, options, host);
const checker = program.getTypeChecker();

// Bodies are owned by their nearest named callable. Include compiler-resolved
// receivers even where static syntax alone cannot establish the instance.
function topLevel(decl) {
  if (
    ts.isMethodDeclaration(decl) &&
    decl.body &&
    ts.isIdentifier(decl.name) &&
    ts.isClassDeclaration(decl.parent) &&
    decl.parent.name &&
    ts.isSourceFile(decl.parent.parent)
  ) {
    const prefix = decl.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) ? "." : ".prototype.";
    return { name: decl.parent.name.text + prefix + decl.name.text, body: decl.body };
  }
  if (ts.isFunctionDeclaration(decl) && ts.isSourceFile(decl.parent) && decl.name && decl.body)
    return { name: decl.name.text, body: decl.body };
  if (
    ts.isVariableDeclaration(decl) &&
    ts.isIdentifier(decl.name) &&
    decl.initializer &&
    (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) &&
    decl.parent.flags & ts.NodeFlags.Const &&
    ts.isVariableStatement(decl.parent.parent) &&
    ts.isSourceFile(decl.parent.parent.parent)
  )
    return { name: decl.name.text, body: decl.initializer.body };
}
function resolved(expr) {
  let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expr) ? expr.name : expr);
  if (!symbol) return;
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  // For overloads valueDeclaration can be the first signature. Compare
  // against the actual implementation, as we do when visiting callers.
  const decl = symbol.declarations?.find((candidate) => topLevel(candidate));
  if (!decl) return;
  const target = topLevel(decl);
  if (target) return normalize(decl.getSourceFile().fileName) + "#" + target.name;
}
const expected = new Map();
const fieldSites = new Set();
const methodLocations = new Map();
for (const file of files) {
  const unit = program.getSourceFile(file);
  if (!unit || unit.parseDiagnostics.length) throw Error("Cannot obtain compiler baseline for " + file);
  for (const item of unit.statements) {
    const declarations = ts.isClassDeclaration(item)
      ? item.members
      : ts.isVariableStatement(item)
        ? item.declarationList.declarations
        : [item];
    for (const decl of declarations) {
      const fn = topLevel(decl);
      if (!fn) continue;
      if (ts.isMethodDeclaration(decl))
        methodLocations.set(
          file + "#" + fn.name,
          unit.getLineAndCharacterOfPosition(decl.name.getStart(unit)),
        );
      function visit(node) {
        if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
        if (ts.isCallExpression(node)) {
          const expr = node.expression;
          if (
            ts.isIdentifier(expr) ||
            (ts.isPropertyAccessExpression(expr) &&
              (ts.isIdentifier(expr.expression) ||
                ts.isPropertyAccessExpression(expr.expression) ||
                expr.expression.kind === ts.SyntaxKind.ThisKeyword ||
                expr.expression.kind === ts.SyntaxKind.SuperKeyword ||
                ts.isNewExpression(expr.expression)))
          ) {
            const to = resolved(expr);
            if (to) {
              const at = unit.getLineAndCharacterOfPosition(expr.getStart(unit));
              const site = [file, fn.name, at.line + 1, at.character + 1].join(":");
              expected.set(site, to);
              if (ts.isPropertyAccessExpression(expr) && ts.isPropertyAccessExpression(expr.expression))
                fieldSites.add(site);
            }
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(fn.body);
    }
  }
}
// Sample definitions by stable hash *before* reading any Trace result. Measure
// direct cross-file calls reachable from a named export through the real index.
// Separately verify all jumps and measure two-to-five-hop caller paths.
async function sampleIndex(cross) {
  const { OpenContext } = require("../dist/core/context");
  const { WorkspaceTools } = require("../dist/trace/intelligence");
  const { callerPaths, callLocation } = require("../dist/trace/call-paths");
  const os = require("node:os");
  const eligible = new Map();
  for (const [site, target] of cross) {
    const [file, name] = target.split("#");
    const unit = program.getSourceFile(file);
    const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(unit));
    const [owner, member] = name.split(".");
    if (
      !exports.some(
        (e) =>
          e.name === owner && e.declarations?.some((d) => (member ? ts.isClassDeclaration(d) : topLevel(d))),
      )
    )
      continue;
    if (!eligible.has(target)) eligible.set(target, new Set());
    eligible.get(target).add(site);
  }
  const sample = [...eligible.keys()]
    .map((target) => [createHash("sha256").update(target).digest("hex"), target])
    .sort()
    .slice(0, 32);
  if (!sample.length) throw Error("No cross-file named exports available.");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-call-eval-"));
  const workspaceRoot = path.join(dir, "tree"),
    storePath = path.join(dir, "db");
  let ctx;
  try {
    for (const [file, text] of input) {
      const dest = path.resolve(workspaceRoot, file);
      if (!dest.startsWith(workspaceRoot + path.sep)) throw Error("Invalid input path.");
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, text, { flag: "wx" });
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
    const records = [];
    for (const [, target] of sample) {
      const [file, name] = target.split("#");
      const truth = eligible.get(target);
      async function measure(wide) {
        const found = new Set();
        const upstream = indirectSites(expected, target);
        const recovered = new Set();
        const invalid = [];
        const record = { target, expected: truth.size };
        try {
          const report = await callerPaths(tools, file, name, undefined, wide);
          record.reached = report.reached;
          record.partial = report.partial;
          record.gaps = report.gaps;
          if (report.partial !== Boolean(report.reached.length || Object.values(report.gaps).some(Boolean)))
            throw Error("Caller scan status lacks a matching reason");
          if (Object.values(report.gaps).some((n) => !Number.isSafeInteger(n) || n < 0))
            throw Error("Invalid scan counts");
          record.scanned = report.scanned;
          record.skipped = report.skipped;
          if (report.target.file !== file || report.target.name !== name)
            throw Error("Different selected definition");
          const position = methodLocations.get(target);
          if (position) {
            const jump = callLocation(report, report.revision, -1, 0);
            if (
              !jump.revision ||
              jump.file !== file ||
              jump.column !== position.character + 1 ||
              jump.line !== position.line + 1
            )
              throw Error("Method definition jump differs from compiler");
          }
          for (const [i, chain] of report.chains.entries()) {
            const sites = chain.map((step, hop) => {
              const jump = callLocation(report, report.revision, i, hop);
              if (!jump.revision || jump.file !== step.file) throw Error("Invalid source jump");
              return [jump.file, step.name, jump.line, jump.column].join(":");
            });
            const error = verifyChain(expected, target, sites);
            if (error) invalid.push(error);
            if (chain.length === 1 && chain[0].file !== file) found.add(sites[0]);
            if (!error && upstream.get(sites[0]) === chain.length) recovered.add(sites[0]);
          }
        } catch (error) {
          record.error = error.message;
        }
        record.matched = [...found].filter((site) => truth.has(site)).length;
        record.missed = [...truth].filter((site) => !found.has(site));
        record.incorrect = [...found].filter((site) => !truth.has(site));
        record.indirect = {
          expected: upstream.size,
          matched: recovered.size,
          missed: [...upstream].filter(([site]) => !recovered.has(site)),
          invalid,
        };
        return record;
      }
      const record = await measure(false);
      if (record.reached?.length) record.wider = await measure(true);
      records.push(record);
    }
    const expanded = records.map((r) => r.wider ?? r);
    // A report can have several causes. Count affected reports, not potential
    // missing callers. A site with an unknown destination may be unrelated.
    const count = (key) => records.reduce((n, r) => n + r[key], 0);
    const affected = Object.fromEntries(
      Object.keys(expanded.find((r) => r.gaps)?.gaps ?? {}).map((key) => [
        key, expanded.filter((r) => r.gaps?.[key] > 0).length,
      ]),
    );
    return {
      indexedFiles: tools.paths().length,
      eligibleDefinitions: eligible.size,
      sampled: records.length,
      sampledMethods: records.filter((row) => methodLocations.has(row.target)).length,
      expected: count("expected"),
      matched: count("matched"),
      incorrect: records.flatMap((r) => r.incorrect).length,
      indirect: {
        expected: records.reduce((n, r) => n + r.indirect.expected, 0),
        matched: records.reduce((n, r) => n + r.indirect.matched, 0),
        invalid: records.reduce((n, r) => n + r.indirect.invalid.length, 0),
      },
      expanded: {
        requested: records.filter((r) => r.wider).length,
        affected,
        limited: expanded.filter((r) => r.reached?.length).length,
        partial: expanded.filter((r) => r.partial).length,
        matched: expanded.reduce((sum, r) => sum + r.matched, 0),
        indirectMatched: expanded.reduce((sum, r) => sum + r.indirect.matched, 0),
        errors: expanded.filter((r) => r.error || r.incorrect.length || r.indirect.invalid.length).length,
      },
      partial: records.filter((r) => r.partial).length,
      errors: records.filter((r) => r.error).length,
      records,
    };
  } finally {
    ctx?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}
async function check() {
  const resolve = callerResolver(files);
  const pool = new ParserPool();
  const parsed = new Map();
  const skipped = [];
  try {
    for (const [file, text] of input) {
      try {
        parsed.set(file, await callSites(pool, file, text, resolve));
      } catch {
        skipped.push(file);
      }
    }
  } finally {
    pool.disposeAll();
  }
  const bind = bindingResolver(async (file) => parsed.get(file));
  const actual = new Map();
  const candidateFiles = new Map();
  for (const [file, data] of parsed) {
    for (const { name, line, column, destination, local } of data.calls) {
      const site = [file, name, line, column].join(":");
      candidateFiles.set(site, destination.file);
      const result = await bind(destination, local);
      if (result) actual.set(site, result.target.file + "#" + result.target.name);
    }
  }
  const incorrect = [...actual].filter(([site, to]) => expected.get(site) !== to);
  const missed = [...expected].filter(([site, to]) => actual.get(site) !== to);
  // Record the first observable gap, without guessing at runtime dispatch.
  const missedByStage = {
    callerSkipped: 0,
    targetSkipped: 0,
    noCandidate: 0,
    differentModule: 0,
    binding: 0,
  };
  for (const [site, to] of missed) {
    const caller = site.split(":")[0];
    const target = to.split("#")[0];
    if (!parsed.has(caller)) missedByStage.callerSkipped++;
    else if (!parsed.has(target)) missedByStage.targetSkipped++;
    else if (!candidateFiles.has(site)) missedByStage.noCandidate++;
    else if (candidateFiles.get(site) !== target) missedByStage.differentModule++;
    else missedByStage.binding++;
  }
  const methods = [...expected].filter(
    ([site, to]) => site.split(":")[1].includes(".") || to.split("#")[1].includes("."),
  );
  const methodMisses = methods.filter(([site, to]) => actual.get(site) !== to);
  const matched = actual.size - incorrect.length;
  const fieldMatches = fieldSites.size - missed.filter(([site]) => fieldSites.has(site)).length;
  const simple = { expected: expected.size - fieldSites.size, matched: matched - fieldMatches };
  const cross = [...expected].filter(([site, to]) => site.split(":")[0] !== to.split("#")[0]);
  const sample = indexed ? await sampleIndex(cross) : undefined;
  console.log(
    JSON.stringify(
      {
        compiler: ts.version,
        indexed: sample,
        corpus: digest.digest("hex"),
        files: files.length,
        skipped,
        expected: expected.size,
        reported: actual.size,
        simple,
        fields: { expected: fieldSites.size, matched: fieldMatches },
        matched,
        crossFile: cross.length,
        crossFileMatched: cross.filter(([site, to]) => actual.get(site) === to).length,
        precision: matched / actual.size,
        recall: matched / expected.size,
        incorrect: incorrect.slice(0, 12),
        methods: { expected: methods.length, matched: methods.length - methodMisses.length },
        missedByStage,
        missed: missed.slice(0, 12),
      },
      null,
      2,
    ),
  );
  if (
    sample &&
    (sample.incorrect ||
      sample.indirect.invalid ||
      sample.errors ||
      sample.matched / sample.expected < 0.9 ||
      sample.expanded.errors ||
      sample.expanded.matched < sample.matched ||
      sample.expanded.indirectMatched < sample.indirect.matched ||
      sample.expanded.indirectMatched < 0.9 * sample.indirect.expected)
  )
    throw Error("Indexed caller evidence needs review.");
  if (
    simple.matched < 0.9 * simple.expected ||
    methods.length < 20 ||
    matched - (methods.length - methodMisses.length) < 0.9 * (expected.size - methods.length)
  )
    throw Error("Missing method coverage or regression in top-level functions.");
  if (incorrect.length || expected.size < 100 || cross.length < 20 || matched / expected.size < 0.9)
    throw Error("Caller evidence needs review.");
}
check().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
