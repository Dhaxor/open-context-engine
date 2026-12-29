// A paired, offline measurement of evidence supplied before any model calls.
// Expected paths and symbols are scored only AFTER both prompts have been built.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { OpenContext } = require("../../dist/core/context");
const { WorkspaceTools } = require("../../dist/trace/intelligence");
const { SessionStore } = require("../../dist/agent/session-store");
const { estimateTokens, truncateToolResult } = require("../../dist/agent/utils");
const validation = process.env.TRACE_CONTEXT_VALIDATION === "1";
const cases = validation ? require("./context-validation.json") : require("./context.json");

function corpus(root) {
  const hash = createHash("sha256");
  const files = new Map();
  for (const dir of ["src/core", "src/agent", "src/trace"]) {
    const full = path.resolve(__dirname, "../..", dir);
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    for (const name of fs
      .readdirSync(full)
      .filter((n) => n.endsWith(".ts"))
      .sort()) {
      const file = dir + "/" + name;
      const source = path.join(full, name);
      assert.ok(fs.lstatSync(source).isFile(), file);
      const contents = fs.readFileSync(source, "utf8").replace(/\r\n/g, "\n");
      fs.writeFileSync(path.join(root, file), contents);
      hash.update(JSON.stringify([file, contents]));
      files.set(file, contents);
    }
  }
  return { hash: hash.digest("hex"), files };
}
function measure(goal, prompt, sources, tools) {
  const { implementation, symbol, test } = goal;
  const files = new Set(sources.map((s) => s.path).filter(Boolean));
  const hasSymbol = new RegExp("\\b" + symbol + "\\b");
  const hit = files.has(implementation);
  // Only credit symbols in that source's own entry. The agent's truncation
  // marker can splice two different files into one apparent section.
  const sections = prompt.split(/(?=^## src\/|^\[\w+ · src\/)|^… \[truncated \d+ chars\] …$/gm);
  const anchor =
    hit &&
    sections.some((text) => {
      const header = tools
        ? text.startsWith("[source · " + implementation + ":") ||
          text.startsWith("[source · " + implementation + "]")
        : text.startsWith("## " + implementation + "\n");
      return header && hasSymbol.test(text);
    });
  if (tools) {
    for (const row of sources) {
      if (!row.path) continue;
      const doc = tools.document(row.path);
      assert.equal(row.revision, doc.revision.slice(0, 12));
      if (row.line) assert.ok(row.line >= 1 && row.line <= doc.text.split("\n").length);
    }
  }
  return {
    estimatedTokens: estimateTokens(prompt),
    files: files.size,
    implementation: hit,
    symbol: anchor,
    test: files.has(test),
  };
}
function baseline(goal, output) {
  const prompt = truncateToolResult(output, 24000);
  const sources = Array.from(prompt.matchAll(/^## (src\/[^\r\n]*?\.ts)$/gm), (m) => ({ path: m[1] }));
  return measure(goal, prompt, sources);
}
function totals(rows, key) {
  const observations = rows.map((r) => r[key]);
  return {
    estimatedTokens: observations.reduce((a, v) => a + v.estimatedTokens, 0),
    ...Object.fromEntries(
      ["implementation", "symbol", "test"].map((k) => [k, observations.filter((v) => v[k]).length]),
    ),
    missed: rows.filter((r) => !r[key].implementation).map((r) => r.id),
  };
}
async function benchmark(temp) {
  const workspaceRoot = path.join(temp, "project");
  const { hash, files } = corpus(workspaceRoot);
  const ctx = await OpenContext.create({
    workspaceRoot,
    storePath: path.join(temp, "store"),
    parallelism: false,
    policy: false,
    embedCache: false,
    embedding: { provider: "none", model: "none" },
  });
  try {
    await ctx.indexWorkspace();
    const health = ctx.getIndexHealth();
    assert.equal(health.state, "ready", JSON.stringify(health));
    const tools = new WorkspaceTools(
      ctx,
      new SessionStore(path.join(temp, "history")),
      path.join(temp, "studio"),
    );
    const paths = new Set(tools.paths());
    const rows = [];
    for (const goal of cases) {
      assert.ok(files.get(goal.implementation)?.includes(goal.symbol), goal.id + " symbol drift");
      for (const file of [goal.test, goal.implementation]) assert.ok(paths.has(file), file + " not indexed");
      const { prompt, id } = goal;
      const ordinary = await ctx.searchTraced(prompt);
      const matched = await ctx.searchTraced(prompt, 6400);
      const compiled = await tools.planContext(
        prompt,
        tools.related(prompt),
        { includeSource: true },
        new AbortController().signal,
      );
      const { summary } = compiled;
      assert.equal(summary.stale, 0);
      assert.ok(estimateTokens(compiled.prompt) <= summary.estimated && summary.estimated <= summary.budget);
      rows.push({
        id,
        group: goal.group,
        search: baseline(goal, ordinary.output),
        searchAtBudget: baseline(goal, matched.output),
        compiled: measure(goal, compiled.prompt, summary.sources, tools),
      });
    }
    const search = totals(rows, "search"),
      searchAtBudget = totals(rows, "searchAtBudget"),
      compiled = totals(rows, "compiled");
    assert.ok(search.estimatedTokens && compiled.estimatedTokens && compiled.implementation);
    const reduction = (b) => Math.round((1 - compiled.estimatedTokens / b.estimatedTokens) * 1000) / 10;
    return {
      format: "trace.context-study/1",
      corpus: { sha256: hash, sourceFiles: files.size, indexed: paths.size },
      estimator: "ceil(UTF-16 length / 4)",
      cases: rows.length,
      groups: Object.fromEntries(
        (validation ? ["validation"] : ["development", "additional"]).map((k) => {
          const set = rows.filter((r) => r.group === k);
          return [
            k,
            {
              count: set.length,
              ...Object.fromEntries(
                ["search", "searchAtBudget", "compiled"].map((key) => [key, totals(set, key)]),
              ),
            },
          ];
        }),
      ),
      search,
      searchAtBudget,
      compiled,
      reductionPct: { search: reduction(search), searchAtBudget: reduction(searchAtBudget) },
      rows,
    };
  } finally {
    ctx.close();
  }
}
(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-context-"));
  try {
    const report = await benchmark(temp);
    const { rows, ...summary } = report;
    console.log(JSON.stringify(summary));
    console.table(
      rows.map((row) => ({
        id: row.id,
        ...Object.fromEntries(
          ["search", "searchAtBudget", "compiled"].map((key) => {
            const r = row[key];
            return [
              key,
              [r.implementation ? "I" : "-", r.symbol ? "S" : "-", r.test ? "T" : "-"].join("") +
                " " +
                r.estimatedTokens,
            ];
          }),
        ),
      })),
    );
    if (process.env.TRACE_BENCH_JSON)
      fs.writeFileSync(process.env.TRACE_BENCH_JSON, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
