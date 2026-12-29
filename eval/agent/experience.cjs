// A local, scripted end-to-end measurement. Use a built checkout and run
// npm run bench:studio. No hosted inference or machine account is used.
const { strict: assert } = require("node:assert");
const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { initialState, reduce } = require("../../dist/trace/view-model");

const rounded = (n) => Math.round(n * 10) / 10;
const stats = (samples) => {
  assert.ok(samples.length > 0 && samples.every((n) => Number.isFinite(n) && n >= 0));
  const sorted = samples.slice().sort((a, b) => a - b);
  const p = (n) => rounded(sorted[Math.ceil(sorted.length * n) - 1]);
  return { count: samples.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1) };
};

// Click-to-next-paint proxy. Keep browser and driver scheduling out of the
// interval. This measures the mode shell, not how fast external data arrives.
async function interactions(page) {
  return page.evaluate(async () => {
    const modes = ["Build", "Review", "Explore", "Fleet", "Focus"];
    const cold = [],
      warm = [],
      times = [],
      source = [],
      editor = [];
    let last,
      recording = false;
    const tick = (time) => {
      if (recording) {
        if (last !== undefined && time > last) times.push(time - last);
        last = time;
        requestAnimationFrame(tick);
      }
    };
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    for (let n = 0; n < 21; n++) {
      if (n === 1) {
        recording = true;
        requestAnimationFrame(tick);
      }
      for (const mode of modes) {
        const control = document.querySelector('button[aria-label="' + mode + ' mode"]');
        if (!control?.offsetWidth || document.hidden) throw Error("Studio must be visible.");
        await frame();
        const start = performance.now();
        control.click();
        let ok;
        do {
          await frame();
          ok =
            control.getAttribute("aria-pressed") === "true" &&
            !!document.querySelector(
              mode === "Focus" ? ".route-strip" : '[aria-label="' + mode + ' workspace"]',
            );
          if (performance.now() - start > 5000) throw Error("Mode did not mount: " + mode);
        } while (!ok);
        await frame();
        (n === 0 ? cold : warm).push({ mode, ms: performance.now() - start });
        // Record both first access to editable source and completion of
        // syntax support. A blocked bundle must not get a rich-editor score.
        if (mode === "Build") {
          for (;;) {
            const ready = document.querySelector('.build-code[aria-busy="false"] .view-lines');
            const plain = document.querySelector(".build-source textarea.build-text:not([readonly])");
            if (source.length === n && (ready || (plain?.offsetWidth && plain.value)))
              source.push(performance.now() - start);
            if (ready) break;
            if (performance.now() - start > 15000) throw Error("Editor did not become ready");
            await frame();
          }
          editor.push(performance.now() - start);
        }
      }
    }
    recording = false;
    return { cold, warm, times, editor, source };
  });
}

function api(root, route, body) {
  return fetch(new URL("/api/" + route, root), {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + root.hash.slice(7), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  }).then((r) => {
    if (!r.ok) throw Error("Local host refused " + route.split("?")[0] + " (" + r.status + ")");
    return r;
  });
}

async function stream(root, query = "") {
  const res = await api(root, "events" + query);
  const reader = res.body.getReader(),
    decoder = new TextDecoder();
  return async (target) => {
    let buffered = "",
      rows = [];
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) throw Error("Incomplete event stream");
        const lines = (buffered + decoder.decode(r.value, { stream: true })).split("\n\n");
        buffered = lines.pop();
        for (const line of lines) {
          const payload = /^data: (.+)$/m.exec(line);
          if (!payload) continue;
          const frame = JSON.parse(payload[1]);
          rows.push(frame);
          if (frame.seq === target) return rows;
          if (rows.length > 5000 || frame.seq > target) throw Error("Invalid stream cursor");
        }
      }
    } finally {
      await reader.cancel();
    }
  };
}

const fold = (s, envelope) => reduce(s, { type: "event", envelope });
function comparable(s) {
  return {
    turns: s.turns.map((t) => ({ turn: t.turn, prompt: t.prompt, blocks: t.blocks })),
    checkpointHashes: s.checkpoints.map((c) => c.hash),
    cursor: s.cursor,
    phase: s.phase,
    approval: s.approval?.id,
    usage: s.usage,
  };
}
function progress(root) {
  return api(root, "session").then((r) => r.json());
}

async function challenge(root, requests, page, n) {
  const initial = await progress(root);
  const exact = await stream(root);
  // Disconnect the real browser during a long turn. Force a transport error
  // at the socket boundary. Do not substitute the recovery or reducer code.
  await page.context().setOffline(true);
  await page.evaluate(() => window.dropTraceStream());
  await api(root, "prompt", { text: "Stream the local reconnect fixture." });
  const deadline = Date.now() + 20000;
  let current;
  do {
    await delay(40);
    current = await progress(root);
    if (Date.now() > deadline) throw Error("Timed out waiting for long turn");
  } while (current.phase !== "idle" || requests.length < 3 || current.cursor <= initial.cursor);
  const end = current.cursor;
  assert.ok(
    end - initial.cursor > 2000,
    "The gap must exceed the exact event buffer. Observed " + (end - initial.cursor),
  );
  const frames = await exact(end);
  for (let i = 1; i < frames.length; i++) assert.equal(frames[i].seq, frames[i - 1].seq + 1);
  const original = frames.reduce(fold, initialState);
  assert.equal(original.turns.length, 2);
  await page.context().setOffline(false);
  await page.getByText("Stream the local reconnect fixture.", { exact: true }).first().waitFor();
  await page
    .getByText(/restored-complete/)
    .first()
    .waitFor();
  assert.equal(await page.getByText("The total is ready for review.", { exact: true }).count(), 1);
  const samples = [],
    failures = [];
  const expected = comparable(original);
  let compact = 0,
    state = initialState,
    at = 0;
  for (let i = 0; i < n; i++) {
    const index = 1 + Math.floor(((frames.length - 2) * i) / n);
    while (at <= index) state = fold(state, frames[at++]);
    const mark = performance.now();
    try {
      const changes = await (await stream(root, "?view=studio&since=" + state.cursor))(end);
      if (changes[0]?.presentation === "complete") compact++;
      assert.deepEqual(comparable(changes.reduce(fold, state)), expected);
      assert.equal(requests.length, 3, "Replaying evoked another model call");
      samples.push(performance.now() - mark);
    } catch (error) {
      // Deliberately omit raw envelopes, URLs and user data.
      failures.push({
        index,
        cursor: state.cursor,
        category: error.name === "AssertionError" ? "state mismatch" : "transport",
      });
    }
  }
  return {
    attempts: n,
    passed: samples.length,
    forcedHistoryResets: compact,
    missedEvents: end - initial.cursor,
    failures,
    ...(samples.length ? { milliseconds: stats(samples) } : {}),
    liveBrowserDisconnects: 1,
  };
}

async function run({ url, cwd, env, launched, requests, page, message, btn, errors }) {
  const trials = Number(process.env.TRACE_RECOVERY_TRIALS ?? 100);
  if (!Number.isInteger(trials) || trials < 2 || trials > 500) throw Error("Choose 2 to 500 replay cursors.");
  await page.getByText("Work in ledger-app").waitFor();
  await btn("Map the architecture").waitFor();
  const readyMs = Date.now() - launched;
  await message.fill("Correct the total in index.js");
  await btn("Send").click();
  await page.getByText("The total is ready for review.", { exact: true }).first().waitFor();
  assert.equal(requests.length, 2);
  const accepted = fs.readFileSync(path.join(cwd, "index.js"), "utf8");
  assert.equal(accepted, "module.exports = amount => amount * 2;\n");
  // These extra cases are outside the repository and model's instructions.
  execFileSync(
    process.execPath,
    [
      "-e",
      `const total=require("./index");for(const [input,want] of [[1,2],[0,0],[-9,-18],[2.5,5],[24,48]])require("node:assert/strict").equal(total(input),want);`,
    ],
    { cwd, env, timeout: 5000 },
  );
  const verifiedMs = Date.now() - launched;
  const { cold, warm, times, editor, source } = await interactions(page);
  assert.equal(editor.length, 21);
  assert.equal(source.length, editor.length);
  assert.ok(source.every((ms, i) => ms <= editor[i]));
  const recovery = await challenge(new URL(url), requests, page, trials);
  assert.equal(requests.length, 3);
  assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), accepted);
  const report = {
    format: "trace.experience/1",
    scripted: true,
    at: new Date().toISOString(),
    environment: {
      node: process.version,
      chromium: page.context().browser().version(),
      headless: true,
      platform: process.platform,
      arch: process.arch,
      cpus: os.availableParallelism(),
      viewport: page.viewportSize(),
    },
    firstEdit: { readyMs, verifiedMs, hiddenAssertions: 5 },
    modes: {
      coldMs: Object.fromEntries(cold.map((x) => [x.mode, rounded(x.ms)])),
      warmMs: stats(warm.map((x) => x.ms)),
      each: Object.fromEntries(
        cold.map((x) => [x.mode, stats(warm.filter((y) => y.mode === x.mode).map((y) => y.ms))]),
      ),
    },
    source: { coldMs: rounded(source[0]), warmMs: stats(source.slice(1)) },
    editor: { coldMs: rounded(editor[0]), warmMs: stats(editor.slice(1)) },
    frames: {
      intervalMs: stats(times),
      meanHz: rounded((1000 * times.length) / times.reduce((a, b) => a + b, 0)),
      over20ms: times.filter((n) => n > 20).length,
    },
    recovery,
    requests: requests.length,
    browserErrors: errors.length,
  };
  if (process.env.TRACE_BENCH_JSON)
    fs.writeFileSync(process.env.TRACE_BENCH_JSON, JSON.stringify(report, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  console.log(JSON.stringify(report));
  assert.deepEqual(errors, []);
  assert.deepEqual(recovery.failures, []);
  assert.ok(recovery.forcedHistoryResets > 0);
  assert.ok(recovery.forcedHistoryResets < trials);
}
module.exports = { run, progress, stats };
if (require.main === module) {
  process.env.TRACE_TEST_EXPERIENCE = "1";
  require("../../scripts/check-studio6.cjs")
    .check()
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    });
}
