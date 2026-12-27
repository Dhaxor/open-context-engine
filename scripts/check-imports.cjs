// Exercise built Studio and the project journal without loading personal directories.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");
const check = require("./check-autopilot.cjs");
const button = (p, name) => p.getByRole("button", { name, exact: true });
const shots = process.env.STUDIO_SCREENSHOTS;
function file(name, raw) {
  return { name, mimeType: "application/json", buffer: Buffer.from(raw) };
}
function log(name, rows) {
  return file(name, rows.map((r) => JSON.stringify(r)).join("\n"));
}
const fixture = file(
  "example.json",
  JSON.stringify({
    info: { directory: "DIR_NEVER_UPLOAD" },
    messages: [
      {
        info: { role: "user" },
        parts: [{ type: "text", text: "Why does the webhook fire twice after a network timeout?" }],
      },
      {
        info: { role: "assistant" },
        parts: [
          { type: "reasoning", text: "REASONING_EXCLUDED" },
          {
            type: "text",
            text: "The retry loop treats a lost response as a failed write. Reuse the same delivery ID on every attempt.",
          },
          { type: "tool", output: "TOOL_NEVER_UPLOAD" },
        ],
      },
      { info: { role: "user" }, parts: [{ type: "text", text: "token=FILTER_THIS" }] },
      {
        info: { role: "user" },
        parts: [{ type: "text", text: "Can we prove that without sending a second webhook?" }],
      },
      {
        info: { role: "assistant" },
        parts: [
          {
            type: "text",
            text: "Simulate a timeout after the receiver stores the delivery ID. Assert two attempts, one persisted event and a successful acknowledgement.",
          },
        ],
      },
      {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "Does this cover concurrent deliveries too?" }],
      },
    ],
  }),
);
const codex = log("rollout.jsonl", [
  { type: "event_msg", payload: { type: "user_message", message: "Where does the retry policy belong?" } },
  {
    type: "event_msg",
    payload: { type: "agent_message", message: "The retry policy belongs in the transport layer." },
  },
]);
const claude = log("chat.jsonl", [
  {
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "!unsafe\n/reset\n@index.js <img src='bad'>" }],
    },
  },
]);
async function flow({ address, calls, crash, launch }) {
  const b = await chromium.launch();
  try {
    const p = await b.newPage({ viewport: { width: 1366, height: 850 } });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const posts = [];
    p.on("request", (r) => {
      if (r.method() === "POST") posts.push(r.postData() || "");
    });
    p.setDefaultTimeout(14000);
    const panel = p.getByRole("dialog", { name: "Imported conversations" });
    const click = (name) => button(panel, name).click();
    const pick = async (data) => {
      await panel.getByLabel("Transcript file").setInputFiles(data);
    };
    const goto = async () => {
      await p.goto(address().href);
      await button(p, "History").click();
      await button(p, "Imported conversations").click();
      await panel.getByLabel("Search imports").waitFor();
    };
    const shot = async (name) => {
      await p.evaluate(() => document.fonts.ready);
      assert(
        await panel.evaluate((dialog) =>
          [dialog, ...dialog.querySelectorAll(".imports,.imports-scroll")].every(
            (el) => el.scrollWidth <= el.clientWidth + 1,
          ),
        ),
      );
      if (shots) await p.screenshot({ path: path.join(shots, "import-" + name + ".png") });
    };
    await goto();
    await pick(file("bad.json", "{"));
    await panel.getByRole("alert").waitFor();
    for (const data of [process.env.TRACE_TEST_CODEX_LOG || codex, process.env.TRACE_TEST_OPENCODE_LOG]) {
      if (!data) continue;
      await pick(data);
      await panel
        .getByText("The retry policy belongs in the transport layer.", { exact: false })
        .last()
        .waitFor();
      assert.equal(await panel.getByRole("checkbox").count(), 2);
      await click("Library");
    }
    await pick(claude);
    await panel.getByText(/!unsafe/).waitFor();
    assert.equal(await panel.locator("img").count(), 0);
    await click("Library");
    await pick(fixture);
    await panel.getByLabel("Import title").fill("Webhook retry policy");
    assert(await button(panel, "Review selection").isDisabled());
    assert.equal(await panel.getByRole("checkbox").count(), 5);
    for (const n of [1, 2, 4]) await panel.getByLabel("Message " + n, { exact: true }).check();
    await p.mouse.move(4, 4);
    await shot("select");
    await panel.getByLabel("Find messages").fill("persisted");
    await panel.getByLabel("Message 5").check();
    await click("Review selection");
    assert.equal(await panel.getByRole("checkbox").count(), 4);
    assert.equal(await panel.getByText(/concurrent deliveries|FILTER_THIS|REASONING_EXCLUDED/).count(), 0);
    await click("Save import");
    await button(panel, "Remove").waitFor();
    assert.equal(await panel.getByRole("checkbox", { checked: true }).count(), 0);
    assert.equal(calls(), 0);
    assert(
      !posts.some((s) => /concurrent deliveries|NEVER_UPLOAD|FILTER_THIS|REASONING_EXCLUDED|!unsafe/.test(s)),
    );
    await p.goto("about:blank");
    await crash();
    await launch();
    await goto();
    const search = panel.getByLabel("Search imports");
    await search.fill("no match");
    await panel.getByText("No matching imports.").waitFor();
    await search.fill("delivery id");
    await panel.getByRole("button", { name: /Webhook retry policy/ }).click();
    await panel.getByLabel("Message 2").check();
    await panel.getByLabel("Message 5").check();
    await click("Review selection");
    const quote = await panel.locator("pre").innerText();
    assert(quote.includes("Untrusted OpenCode") && !quote.includes("webhook fire twice"));
    await p.setViewportSize({ width: 375, height: 812 });
    await shot("quote");
    await p.setViewportSize({ width: 1366, height: 850 });
    await click("Add to draft");
    const composer = p.getByRole("textbox", { name: "Message", exact: true });
    assert.equal(await composer.inputValue(), quote);
    await composer.fill("!echo example");
    await button(p, "History").click();
    await button(p, "Imported conversations").click();
    await panel.getByRole("button", { name: /Webhook retry policy/ }).click();
    await panel.getByLabel("Message 1").check();
    assert(await button(panel, "Review selection").isDisabled());
    await click("Remove");
    await click("Remove from project");
    await panel.getByText("No saved conversations from other agents yet.").waitFor();
    await click("Close");
    assert.equal(await composer.inputValue(), "!echo example");
    assert.equal(calls(), 0);
    assert.deepEqual(errors, []);
    console.log(
      "Transcript import passed preview privacy, selection, search, restart, safe quotes, blocked commands and removal.",
    );
  } finally {
    await b.close();
  }
}
check(flow).catch((e) => {
  console.error(e.message.slice(-680));
  process.exitCode = 1;
});
