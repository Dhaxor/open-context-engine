// Offline retrieval benchmark. Fixed reference edits never enter a model
// prompt. Run the real grader before and after each edit and in a different
// checkout. Keep this file outside eval/agent, the fixture source for agents.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const tasks = require("../eval/agent/tasks.json");
const { WorktreeManager } = require("../dist/trace/worktree");
const { TaskWriter } = require("../dist/trace/scheduler");
const { failureSignal, provenLesson } = require("../dist/trace/repair-memory");
const { verifyChanges } = require("../dist/trace/verification");

// File and line anchors chosen from the failing inputs, independently of
// Trace's summary. A new file uses line 1. Exact span length isn't graded.
const anchors = {
  "fix-failing-test": { "calc.js": 3 },
  "create-module": { "stats.js": 1 },
  "rename-symbol": { "user-store.js": [1, 5], "profile.js": [1, 4], "session.js": [1, 4] },
  "delete-dead-code": { "legacy-billing.js": 1, "index.js": [1, 5] },
  "add-endpoint": { "router.js": 4 },
  "test-driven-feature": { "rate-limiter.js": 1 },
  "cross-file-dependency": { "config-loader.js": 3, "server.js": 4, "worker.js": 4 },
  "precision-edit": { "utils.js": 5 },
};
function repairs({ id, files: f }) {
  switch (id) {
    case "fix-failing-test":
      return { "calc.js": f["calc.js"].replace("list.length - 1", "list.length") };
    case "create-module":
      return {
        "stats.js": [
          "function mean(xs) {return xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : 0;}",
          "function median(xs) {const s=[...xs].sort((a,b)=>a-b), i=Math.floor(s.length/2);return s.length%2?s[i]:mean(s.slice(i-1,i+1));}",
          "module.exports={mean,median};",
          "",
        ].join("\n"),
      };
    case "rename-symbol":
      return Object.fromEntries(
        ["user-store.js", "profile.js", "session.js"].map((k) => [
          k,
          f[k].replaceAll("getUserData", "fetchUserProfile"),
        ]),
      );
    case "delete-dead-code":
      return {
        "legacy-billing.js": null,
        "index.js": f["index.js"]
          .split("\n")
          .filter((l) => !l.includes("legacyChargeCents"))
          .join("\n"),
      };
    case "add-endpoint":
      return { "router.js": f["router.js"].replace("};", "  'GET /health': () => ({ status: 'ok' }),\n};") };
    case "test-driven-feature":
      return {
        "rate-limiter.js": [
          "class RateLimiter {",
          "  constructor(max,ms,now=Date.now){Object.assign(this,{max,ms,now,entries:new Map()});}",
          "  allow(key){const now=this.now(); let e=this.entries.get(key);",
          "    if(!e || now-e.start>=this.ms){e={start:now,count:0};this.entries.set(key,e);}",
          "    return ++e.count<=this.max;}",
          "}",
          "module.exports={RateLimiter};",
          "",
        ].join("\n"),
      };
    case "cross-file-dependency":
      return {
        "config-loader.js":
          "const fs = require('fs');\n\nasync function loadConfig(path){return JSON.parse(await fs.promises.readFile(path,'utf8'));}\nmodule.exports={loadConfig};\n",
        "server.js":
          f["server.js"].split("function start")[0] +
          "async function start(){try{return 'retries:'+(await loadConfig('config.json')).retries;}catch{return 'startup-failed';}}\nmodule.exports={start};\n",
        "worker.js":
          f["worker.js"].split("function tick")[0] +
          "async function tick(){try{return 'ok:'+(await loadConfig('missing.json')).verbose;}catch{return 'no-config';}}\nmodule.exports={tick};\n",
      };
    case "precision-edit":
      return {
        "utils.js":
          "function slugify(title) {\n  return title.toLowerCase().replace(/[^a-z0-9\\s]/g,'').trim().replace(/\\s+/g,'-');\n}\n\n" +
          f["utils.js"].slice(f["utils.js"].indexOf("function shout")),
      };
    default:
      throw Error("Unrecognized fixture");
  }
}
const allow = () => true;
async function main(root) {
  const journal = join(root, "journal");
  const trials = [];
  const negative = [];
  for (const task of tasks) {
    const { id, files } = task;
    assert(Object.hasOwn(anchors, id));
    const a = join(root, id),
      b = join(root, "replay " + id);
    fs.mkdirSync(a);
    const git = (...args) => execFileSync("git", args, { cwd: a, stdio: "pipe" });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    for (const [name, body] of Object.entries(files)) {
      assert(/^[\w-]+(\.[\w-]+)+$/.test(name));
      fs.writeFileSync(join(a, name), body);
    }
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "seed",
    );
    git("worktree", "add", "--detach", b, "HEAD");
    const manager = new WorktreeManager({ repoRoot: a });
    const revision = async (cwd) => (await manager.snapshot(cwd, true)).revision;
    const verify = async (cwd) =>
      verifyChanges(manager, cwd, true, await revision(cwd), { commands: ["node _verify.js"] });
    const bad = await verify(a);
    assert(!bad.passed && !bad.stale && bad.checks[0].passed && !bad.checks[1].passed, id);
    const signal = failureSignal(bad, a);
    const edits = Object.entries(repairs(task)).map(([path, newContents]) => {
      assert(Object.hasOwn(anchors[id], path));
      const oldContents = files[path];
      if (newContents === null) fs.unlinkSync(join(a, path));
      else fs.writeFileSync(join(a, path), newContents);
      return {
        id: randomUUID(),
        path,
        oldContents,
        newContents,
        diff: "",
        kind: newContents === null ? "remove" : oldContents === undefined ? "create" : "str-replace",
      };
    });
    const passed = await verify(a);
    assert(passed.passed, id);
    const lesson = await provenLesson(randomUUID(), a, signal, passed, edits, () => revision(a));
    assert(lesson, id);
    const writer = new TaskWriter(journal);
    let card;
    try {
      const book = writer.repairs;
      book.record(lesson);
      [card] = book.list();
      negative.push(["unapproved", !!book.hint(signal, allow)]);
      book.decide(card.id, card.version, "approve");
    } finally {
      writer.close();
    }
    trials.push({ id, card, verify, b });
  }
  const reopened = new TaskWriter(journal);
  const rows = [];
  try {
    const book = reopened.repairs;
    for (const { id, card, verify, b } of trials) {
      const again = await verify(b);
      const same = failureSignal(again, b);
      assert(same, id);
      const hit = book.hint(same, allow);
      const correct = hit?.id === card.id;
      const expected = Object.entries(anchors[id]).flatMap(([name, lines]) =>
        [lines].flat().map((line) => [name, line]),
      );
      // Grade the actual evidence shown to the worker, including its line ranges.
      const spans = [...(hit?.text ?? "").matchAll(/^([^:\n]+):(\d+)(?:-(\d+))? — .+$/gm)];
      // Require a one-to-one mapping. A single broad range must never
      // receive credit for two independent edits in the same file.
      for (const [, file, start, end] of spans) {
        const points = expected.filter(
          ([name, line]) => file === name && Number(start) <= line && line <= Number(end ?? start),
        );
        assert.equal(points.length, 1, id + " " + file);
        if (Array.isArray(anchors[id][file])) assert.equal(start, end ?? start, id + " " + file);
      }
      const matched = correct
        ? expected.filter(([name, line]) =>
            spans.some(
              ([, file, start, end]) =>
                file === name && Number(start) <= line && line <= Number(end ?? start),
            ),
          ).length
        : 0;
      rows.push({
        id,
        returned: !!hit,
        correct,
        anchors: expected.length,
        matched,
        reported: spans.length,
      });
      const changed = (patch) =>
        failureSignal({ ...again, checks: [again.checks[0], { ...again.checks[1], ...patch }] }, b);
      negative.push(
        ["diagnostic", !!book.hint(changed({ output: "Different error" }), allow)],
        ["truncated", !!book.hint({ ...same, truncated: true }, allow)],
        ["command", !!book.hint(changed({ name: "node different.js" }), allow)],
        ["permission", !!book.hint(same, () => false)],
      );
      fs.writeFileSync(join(b, "unrelated.txt"), "change");
      const other = failureSignal(await verify(b), b);
      assert(other && other.from !== same.from);
      negative.push(["tree", !!book.hint(other, allow)]);
      const current = book.list().find((r) => r.id === card.id);
      book.decide(current.id, current.version, "pause");
      negative.push(["paused", !!book.hint(same, allow)]);
      const paused = book.list().find((r) => r.id === card.id);
      book.decide(paused.id, paused.version, "approve");
    }
  } finally {
    reopened.close();
  }
  const sum = (field) => rows.reduce((a, b) => a + Number(b[field]), 0);
  const stats = {
    trials: rows.length,
    returned: sum("returned"),
    correct: sum("correct"),
    matched: sum("matched"),
    anchors: sum("anchors"),
    reported: sum("reported"),
    controls: negative.length,
    falseHints: negative.filter(([, shown]) => shown).length,
  };
  console.log(JSON.stringify({ stats, rows }, null, 2));
  assert.equal(stats.trials, Object.keys(anchors).length);
  assert.equal(stats.correct, stats.trials);
  assert.equal(stats.controls, stats.trials * 7);
  assert.equal(stats.falseHints, 0);
  assert.equal(stats.matched, stats.anchors);
  assert.equal(stats.reported, stats.anchors);
}
const root = fs.mkdtempSync(join(tmpdir(), "trace-hints-"));
main(root)
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
