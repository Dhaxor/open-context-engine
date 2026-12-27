// Offline location ablation on five libraries already in the lockfile.
// Copy only the pinned, self-contained CommonJS entry into a throwaway
// checkout. No dependency sources, patches or model output in reports.
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { ParserPool } = require("../dist/core/ast-graph-shared");
const pool = new ParserPool();
const { WorktreeManager } = require("../dist/trace/worktree");
const { TaskWriter } = require("../dist/trace/scheduler");
const { failureSignal, provenLesson } = require("../dist/trace/repair-memory");
const { verifyChanges } = require("../dist/trace/verification");

const budget = 8;
const suites = [
  {
    name: "ms",
    hash: "e5f0b6a946a9b2b356a28557728410717df54ea2f599edb619f9839df6b7b0e9",
    defects: [
      [81, "*"],
      [124, ">="],
    ],
    check(fn, eq) {
      eq(fn("2h"), 7200000);
      eq(fn(1000), "1s");
    },
    grade(fn, eq) {
      eq(fn("3 hrs"), 10800000);
      eq(fn(-1000), "-1s");
      eq(fn(999), "999ms");
    },
  },
  {
    name: "bytes",
    hash: "893fcbbbe962dc00e40dc2e4b20e76e92d874dd257345003c6575d940e91a37f",
    defects: [
      [105, ">="],
      [169, "*"],
    ],
    check(fn, eq) {
      eq(fn(1024), "1KB");
      eq(fn("1.5kb"), 1536);
    },
    grade(fn, eq) {
      eq(fn(-1024), "-1KB");
      eq(fn("3MB"), 3145728);
      eq(fn(1023), "1023B");
    },
  },
  {
    name: "fast-deep-equal",
    hash: "eb469e206280321a3878f2335ec98aa2104a155079d8ed83a23029098dccd215",
    defects: [
      [16, "!="],
      [30, "!=="],
    ],
    check(fn, eq) {
      eq(fn([3], [3]), true);
      eq(fn({ x: 1 }, { x: 1 }), true);
    },
    grade(fn, eq) {
      eq(fn([{ a: 1 }], [{ a: 1 }]), true);
      eq(fn([1, 2], [1]), false);
      eq(fn({ b: 3 }, { b: 3, c: 4 }), false);
    },
  },
  {
    name: "range-parser",
    hash: "38786526d000475300728db07455aa21d1e37b0f24e48fbc4cb30136ae30b07b",
    defects: [
      [53, "-"],
      [99, ">"],
    ],
    check(fn, eq) {
      eq(fn(100, "bytes=-7")[0].start, 93);
      eq(fn(20, "bytes=0-1,2-3", { combine: true }).length, 1);
    },
    grade(fn, eq) {
      eq(fn(63, "bytes=-13")[0], { start: 50, end: 62 });
      eq(fn(21, "bytes=8-10,5-7", { combine: true })[0], { start: 5, end: 10 });
      eq(fn(30, "bytes=1-4,7-9", { combine: true }).length, 2);
    },
  },
  {
    name: "vary",
    hash: "8e40311960636d40473c57e335bbca115036766bf150df296b941256432ab410",
    defects: [
      [69, "!=="],
      [77, "==="],
    ],
    check(fn, eq) {
      eq(fn.append("Accept", "Origin"), "Accept, Origin");
      eq(fn.append("Accept", "*"), "*");
    },
    grade(fn, eq) {
      eq(fn.append("Origin", "origin"), "Origin");
      eq(fn.append("", "Accept"), "Accept");
      eq(fn.append("Origin", "Cookie, Accept"), "Origin, Cookie, Accept");
    },
  },
];
// An early-location control where source-order search can succeed unaided.
suites.push({
  ...suites[3],
  defects: [
    [28, "!=="],
    [34, "==="],
  ],
  control: true,
});

// A fixed repair algorithm, independent of the planted edits. Try operator
// substitutions in source order except for locations in the worker's hint.
const flip = new Map(
  [
    ["*", "/"],
    ["+", "-"],
    [">", ">="],
    ["<", "<="],
    ["===", "!=="],
    ["==", "!="],
  ].flatMap(([a, b]) => [
    [a, b],
    [b, a],
  ]),
);
async function sites(source) {
  const parsed = await pool.parseFile("index.js", source, { verbatim: true });
  assert(parsed);
  try {
    const root = parsed.tree.rootNode;
    assert(!root.hasError);
    const positions = [];
    function visit(node) {
      if (node.type === "for_statement") return visit(node.childForFieldName("body"));
      if (node.type === "binary_expression") {
        const token = node.childForFieldName("operator");
        if (token && flip.has(token.text))
          positions.push({
            line: token.startPosition.row + 1,
            start: token.startIndex,
            end: token.endIndex,
            original: token.text,
          });
      }
      for (const child of node.namedChildren) if (child) visit(child);
    }
    visit(root);
    return positions.sort((a, b) => a.start - b.start);
  } finally {
    parsed.dispose();
  }
}
function replace(source, operators) {
  for (const { start, end, original } of operators.slice().sort((a, b) => b.start - a.start))
    source = source.slice(0, start) + flip.get(original) + source.slice(end);
  return source;
}

function grader(method) {
  // Only the public test is present in the checkout. The second test is
  // supplied after a passing candidate is chosen and never used to rank.
  return (
    '("use strict");\n(function ' +
    method.toString() +
    ')(require("./index.js"),require("node:assert/strict").deepStrictEqual);\n'
  );
}
function run(dir, body) {
  const res = spawnSync(process.execPath, ["-e", body], {
    cwd: dir,
    timeout: 5000,
    windowsHide: true,
    stdio: "ignore",
  });
  if (res.error) throw res.error;
  return res.status === 0;
}
function search(source, ops, ranges, trial) {
  const rank = (op) => Number(ranges.some(([start, end]) => start <= op.line && op.line <= end));
  const pairs = ops.flatMap((a, i) => ops.slice(i + 1).map((b) => [a, b]));
  pairs.sort(([a, b], [c, d]) => rank(c) + rank(d) - rank(a) - rank(b));
  for (const [index, pair] of pairs.slice(0, budget).entries()) {
    const candidate = replace(source, pair);
    if (trial(candidate)) return { attempts: index + 1, candidate };
  }
  return { attempts: Math.min(budget, pairs.length) };
}
const allow = (file) => file === "index.js";
async function main(root) {
  const cases = [];
  const journal = join(root, "journal");
  for (const [number, suite] of suites.entries()) {
    const { name, defects } = suite;
    const original = fs.readFileSync(require.resolve(name), "utf8");
    assert.equal(
      createHash("sha256").update(original).digest("hex"),
      suite.hash,
      "Review updated dependency before running " + name,
    );
    const originalOps = await sites(original);
    const selected = defects.map(([line, token]) =>
      originalOps.find((s) => s.line === line && s.original === token),
    );
    assert(selected.every(Boolean), name);
    const a = join(root, "learn " + number),
      b = join(root, "replay " + number);
    fs.mkdirSync(a);
    const git = (...args) => execFileSync("git", args, { cwd: a, stdio: "pipe" });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    const path = join(a, "index.js");
    const check = grader(suite.check),
      grade = grader(suite.grade);
    const failing = replace(original, selected);
    fs.writeFileSync(path, original);
    assert(run(a, check) && run(a, grade), name + " baseline");
    // Require each defect to matter in isolation on both graders.
    for (const site of selected) {
      fs.writeFileSync(path, replace(original, [site]));
      assert(!run(a, check) && !run(a, grade), name + " single mutation " + site.line);
    }
    fs.writeFileSync(path, failing);
    fs.writeFileSync(join(a, "test.cjs"), check);
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
    git("worktree", "add", "--detach", b, "HEAD");
    const manager = new WorktreeManager({ repoRoot: a });
    const revision = async (dir) => (await manager.snapshot(dir, true)).revision;
    const verify = async (dir) =>
      verifyChanges(manager, dir, true, await revision(dir), { commands: ["node test.cjs"] });
    const signal = failureSignal(await verify(a), a);
    assert(signal, name);
    fs.writeFileSync(path, original);
    const lesson = await provenLesson(
      randomUUID(),
      a,
      signal,
      await verify(a),
      [
        {
          id: randomUUID(),
          path: "index.js",
          oldContents: failing,
          newContents: original,
          diff: "",
          kind: "str-replace",
        },
      ],
      () => revision(a),
    );
    assert(lesson, name);
    const writer = new TaskWriter(journal);
    let card;
    try {
      writer.repairs.record(lesson);
      [card] = writer.repairs.list();
      assert(!writer.repairs.hint(signal, allow));
      writer.repairs.decide(card.id, card.version, "approve");
    } finally {
      writer.close();
    }
    cases.push({ suite, verify, b, card, check, grade });
  }
  const writer = new TaskWriter(journal);
  const rows = [];
  try {
    for (const { suite, verify, b, card, check, grade } of cases) {
      const signal = failureSignal(await verify(b), b);
      assert(signal);
      const hit = writer.repairs.hint(signal, allow);
      assert.equal(hit?.id, card.id, suite.name);
      assert(!writer.repairs.hint(signal, () => false));
      const spans = [...hit.text.matchAll(/^index\.js:(\d+)(?:-(\d+))? — .+$/gm)].map(([, a, b]) => [
        +a,
        +(b ?? a),
      ]);
      const covered = spans.reduce((count, [a, b]) => count + b - a + 1, 0);
      const target = join(b, "index.js"),
        source = fs.readFileSync(target, "utf8");
      const ops = await sites(source);
      function evaluate(ranges) {
        const { candidate, attempts } = search(source, ops, ranges, (text) => {
          fs.writeFileSync(target, text);
          return run(b, check);
        });
        const passed = !!candidate && run(b, grade);
        fs.writeFileSync(target, source);
        return { attempts, passed };
      }
      const envelope = [[Math.min(...spans.map(([a]) => a)), Math.max(...spans.map(([, b]) => b))]];
      rows.push({
        name: suite.name,
        control: !!suite.control,
        spans,
        covered,
        unaided: evaluate([]),
        envelope: evaluate(envelope),
        hint: evaluate(spans),
      });
    }
  } finally {
    writer.close();
  }
  const passed = (arm) => rows.filter((row) => row[arm].passed).length;
  const stats = {
    budget,
    cases: rows.length,
    lines: rows.reduce((n, r) => n + r.covered, 0),
    unaided: passed("unaided"),
    envelope: passed("envelope"),
    hint: passed("hint"),
  };
  console.log(JSON.stringify({ stats, rows }, null, 2));
  assert.equal(stats.lines, suites.length * 2);
  for (const [index, row] of rows.entries())
    assert.deepEqual(
      row.spans,
      suites[index].defects.map(([line]) => [line, line]),
    );
  assert.equal(stats.hint, suites.length);
  assert(rows.at(-1).unaided.passed);
}
const root = fs.mkdtempSync(join(tmpdir(), "trace-repair-trials-"));
main(root)
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.disposeAll())
  .finally(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
