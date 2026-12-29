// Exercise the built browser and CLI through real loopback socket losses.
// The only upstream is the temporary CLI launched by check-studio6.cjs.
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { check } = require("../../scripts/check-studio6.cjs");
const { progress, stats } = require("./experience.cjs");

async function bridge(endpoint) {
  const local = new URL(endpoint);
  const host = "127.0.0.1";
  assert.equal(local.hostname, host);
  assert.equal(local.protocol, "http:");
  const port = Number(local.port);
  assert.ok(port > 0);
  const connections = new Set();
  let blocked = false;
  const server = net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (blocked) return socket.destroy();
    const upstream = net.connect(port, host);
    connections.add(socket);
    const close = () => {
      connections.delete(socket);
      socket.destroy();
      upstream.destroy();
    };
    socket.on("close", close);
    upstream.on("close", close);
    upstream.on("error", close);
    socket.pipe(upstream).pipe(socket);
  });
  server.listen(0, host);
  await once(server, "listening");
  local.port = String(server.address().port);
  const sever = () => {
    blocked = true;
    for (const socket of connections) socket.destroy();
  };
  return {
    url: local.href,
    drop() {
      assert.ok(connections.size, "No live connection");
      sever();
    },
    restore() {
      blocked = false;
    },
    close() {
      sever();
      server.close();
    },
  };
}

async function until(ready) {
  const deadline = performance.now() + 30000;
  while (!(await ready())) {
    if (performance.now() > deadline) throw Error("Timed out waiting for the fixture");
    await delay(20);
  }
}

// Repeating this edit would insert the same line twice. Keep the stable
// anchor so an accidental retry cannot hide behind a failed replacement.
const line = (turn) => "// completed edit " + turn + "\n";
const result = (turn) => "Saved recovery edit #" + turn + ".";
const packet = (delta, finish_reason = null) =>
  "data: " +
  JSON.stringify({
    choices: [{ index: 0, delta, finish_reason }],
  }) +
  "\n\n";

function trial(session, turns, rows) {
  let gate;
  return {
    respond(response, number) {
      const turn = Math.ceil(number / 2);
      const edit = number % 2 === 1;
      const send = () => {
        if (response.destroyed) return;
        response.writeHead(200, { "content-type": "text/event-stream" });
        const anchor = "module.exports =";
        if (!edit && turn % 4 === 0) response.write(packet({ content: "x " }).repeat(2200));
        const body = edit
          ? {
              tool_calls: [
                {
                  index: 0,
                  type: "function",
                  id: "write-" + turn,
                  function: {
                    name: "str-replace",
                    arguments: JSON.stringify({
                      path: "index.js",
                      old_str: anchor,
                      new_str: line(turn) + anchor,
                    }),
                  },
                },
              ],
            }
          : { content: result(turn) };
        response.end(packet(body, edit ? "tool_calls" : "stop") + "data: [DONE]\n\n");
      };
      if (gate?.request === number) gate.send = send;
      else send();
    },
    async run({ url, page, cwd, requests, message, btn, errors }) {
      const endpoint = new URL(url);
      const relay = await bridge(endpoint);
      const links = [];
      page.on("response", (response) => {
        const address = new URL(response.url());
        if (address.pathname === "/api/events" && response.ok())
          links.push(Number(address.searchParams.get("since") || 0));
      });
      const file = path.join(cwd, "index.js");
      const contents = () => fs.readFileSync(file, "utf8");
      let expected = contents();
      try {
        page.setDefaultTimeout(30000);
        await page.goto(relay.url);
        await page.getByText("Work in ledger-app").waitFor();
        const reconnecting = page.locator(".reconnecting");
        for (let turn = 1; turn <= turns; turn++) {
          const label = "Record progress for edit #" + turn + ".";
          const after = (turn + session) % 2 !== 0;
          const draft = "Unsent follow-up " + turn;
          const next = expected.replace("module.exports =", line(turn) + "module.exports =");
          const item = { session, turn, phase: after ? "after edit" : "before edit", passed: false };
          rows.push(item);
          gate = { request: turn * 2 - (after ? 0 : 1) };
          await message.fill(label);
          const accepted = page.waitForResponse(
            (r) => new URL(r.url()).pathname === "/api/prompt" && r.status() === 202,
          );
          await btn("Send").click();
          await accepted;
          await until(() => gate.send);
          const transcript = page.locator(".turn").filter({ hasText: label });
          await transcript.locator(".turn-prompt").waitFor();
          await message.fill(draft);
          assert.equal(contents(), after ? next : expected);
          assert.equal(requests.length, gate.request);
          assert.equal(links.length, turn);
          relay.drop();
          await reconnecting.waitFor();
          gate.send();
          let end;
          // The observer talks directly to the host while the browser has
          // no route. A result must already exist before reconnection.
          await until(async () => {
            const state = await progress(endpoint);
            end = state.cursor;
            return requests.length >= 2 * turn && state.phase === "idle";
          });
          assert.equal(contents(), next);
          const connectedAt = performance.now();
          relay.restore();
          await reconnecting.waitFor({ state: "hidden" });
          await transcript.getByText(result(turn), { exact: false }).waitFor();
          assert.equal(await transcript.count(), 1);
          assert.equal(await message.inputValue(), draft);
          assert.equal(links.length, turn + 1);
          assert.ok(links[turn] > 0 && links[turn] < end);
          item.missedEvents = end - links[turn];
          assert.equal(item.missedEvents > 2000, turn % 4 === 0);
          item.recoveredMs = Math.round(performance.now() - connectedAt);
          assert.equal(requests.length, 2 * turn);
          assert.equal(contents(), next);
          assert.equal(errors.length, 0);
          const turnsInView = await page.locator(".turn").allTextContents();
          assert.equal(turnsInView.length, turn);
          for (let i = 0; i < turn; i++) {
            assert.equal(turnsInView[i].split("Record progress for edit #" + (i + 1) + ".").length, 2);
            assert.equal(turnsInView[i].split(result(i + 1)).length, 2);
          }
          item.passed = true;
          expected = next;
        }
        assert.equal(await page.locator(".turn").count(), turns);
        assert.equal(requests.length, turns * 2);
        return page.context().browser().version();
      } finally {
        relay.close();
      }
    },
  };
}

function count(name, label, max) {
  const n = Number(process.env[name] ?? 10);
  if (!Number.isInteger(n) || n < 1 || n > max) throw Error("Choose 1 to " + max + " " + label + ".");
  return n;
}

async function main() {
  const sessions = count("TRACE_RECOVERY_SESSIONS", "sessions", 20);
  const turns = count("TRACE_RECOVERY_TURNS", "turns", 20);
  const rows = [];
  let build;
  try {
    for (let session = 1; session <= sessions; session++) {
      const browser = await check(trial(session, turns, rows));
      assert.ok(browser);
      if (build) assert.equal(build, browser);
      build = browser;
      console.log("Completed isolated session", session, "of", sessions);
    }
  } finally {
    const ok = rows.filter((r) => r.passed);
    const report = {
      format: "trace.reconnect/1",
      scripted: true,
      at: new Date().toISOString(),
      chromium: build,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      sessions,
      turns,
      planned: sessions * turns,
      passed: ok.length,
      overRing: ok.filter((r) => r.missedEvents > 2000).length,
      ...(ok.length ? { recoveryMs: stats(ok.map((r) => r.recoveredMs)) } : {}),
      rows,
    };
    if (process.env.TRACE_BENCH_JSON)
      fs.writeFileSync(process.env.TRACE_BENCH_JSON, JSON.stringify(report, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    console.log(JSON.stringify({ ...report, rows: undefined }));
  }
}

if (require.main === module)
  main().catch((e) => {
    console.error(
      e?.name || "Error",
      "at",
      e?.stack
        ?.split("\n")
        .find((s) => s.includes("recovery.cjs:"))
        ?.match(/recovery\.cjs:\d+:\d+/)?.[0] || "fixture",
    );
    process.exitCode = 1;
  });
