// Both native clients exercise the production phone listener. The only
// stand-in is the agent session. Invitations travel on stdin and never in logs.
const { listenPhone, phoneConfig } = require("../../dist/trace/phone.js");
const { createServer } = require("node:http");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const { createInterface } = require("node:readline");
const path = require("node:path");
const assert = require("node:assert/strict");
async function open(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
async function run(type, executable, classpath) {
  const finder = createServer();
  const port = await open(finder);
  await new Promise((r) => finder.close(r));
  const { phone, close } = await listenPhone(
    phoneConfig(port),
    path.resolve(__dirname, "../../dist/trace/studio"),
  );
  let followed = 0;
  const oversized = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write(JSON.stringify({ key: "z".repeat(43), code: "123456", serverTime: 1, until: 1234 }));
    res.end(" ".repeat(192 * 1024));
  });
  const oversizedPort = await open(oversized);
  const redirect = createServer((req, res) => {
    if (req.url !== "/join") followed++;
    res.writeHead(307, { Location: "/not-allowed" });
    res.end();
  });
  const redirectPort = await open(redirect);
  const args =
    type === "java"
      ? [
          "-Dsun.net.http.allowRestrictedHeaders=true",
          "-cp",
          classpath,
          "com.opencontextengine.trace.PhoneTest",
        ]
      : [];
  const p = spawn(executable, args, { stdio: ["pipe", "pipe", "inherit"] });
  const finished = once(p, "exit").then(([code]) => code);
  const timer = setTimeout(() => p.kill(), 90000);
  const input = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  const next = async (expected) => assert.equal((await input.next()).value, expected);
  let revision, seen, listen, decisions;
  const trace = {
    cursor: () => 0,
    getPhase: () => "idle",
    meta: () => ({ turn: 5, id: "native-agent" }),
    subscribe(fn) {
      listen = fn;
      return () => {
        listen = undefined;
      };
    },
    pendingApproval: () => (seen ? ["one"] : []),
    workspaceTools: {
      document: () => ({ editable: true, text: "value=1", revision }),
      gitPathAllowed: () => true,
    },
    approve(id, answer) {
      assert.equal(id, "one");
      assert.equal(answer, "allow");
      assert.ok(seen);
      seen = false;
      decisions++;
      return true;
    },
  };
  const task = {
    session: "native-agent",
    stage: "ready",
    attached: true,
    checks: [{ passed: true }, { passed: true }],
  };
  const target = {
    session: "native-agent",
    project: 0,
    trace,
    registry: { get: () => trace, onChange: () => () => {}, tasks: { list: () => [task] } },
  };
  try {
    for (let i = 0; i < (type === "swift" ? 4 : 3); i++) {
      revision = "original";
      seen = false;
      decisions = 0;
      const panel = phone.manage(target, { op: "invite", session: "native-agent" });
      p.stdin.write(panel.url + "\n");
      await next("joined");
      const request = phone.view();
      assert.equal(request.state, "pending");
      phone.manage(target, {
        op: "approve",
        ticket: request.ticket,
        minutes: 5,
        monitor: i === 1 || i === 3,
        answers: false,
        edits: i !== 1 && i !== 3,
      });
      if (i !== 1 && i !== 3) {
        seen = true;
        listen({
          event: {
            type: "approval_request",
            request: {
              id: "one",
              kind: "edit",
              title: "edit index.js",
              call: {
                name: "str-replace",
                arguments: { path: "index.js", old_str: "value=1", new_str: "value=2" },
              },
            },
          },
        });
        if (i === 2) revision = "hand edit";
      }
      p.stdin.write("continue\n");
      if (i === 3) {
        await next("follow");
        task.stage = "blocked";
        task.checks = [{ passed: false }];
        p.stdin.write("blocked\n");
      }
      await next("left");
      assert.equal(phone.state().state, "off");
      assert.equal(decisions, i === 0 ? 1 : 0);
    }
    p.stdin.write(
      "http://127.0.0.1:" + redirectPort + "/#invite=" + randomBytes(32).toString("base64url") + "\n",
    );
    p.stdin.end(
      "http://127.0.0.1:" + oversizedPort + "/#invite=" + randomBytes(32).toString("base64url") + "\n",
    );
    await next("passed");
    assert.equal(await finished, 0);
    assert.equal(followed, 0);
    console.log(
      type +
        ": paired, checked consent and two passed checks, allowed once, rejected replay and stale revision, disconnected and refused redirection and oversized replies.",
    );
  } finally {
    clearTimeout(timer);
    if (p.exitCode === null) p.kill();
    oversized.close();
    oversized.closeAllConnections();
    redirect.close();
    redirect.closeAllConnections();
    await close();
  }
}
const [mode, binary, classpath] = process.argv.slice(2);
assert(["swift", "java"].includes(mode) && binary);
run(mode, binary, classpath).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
