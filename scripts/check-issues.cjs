// Offline issue intake through an actual Studio session and task. The model is simulated.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");
const model = [];
async function test({ address, calls, sessions }) {
  const b = await chromium.launch();
  try {
    const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
    p.setDefaultTimeout(8000);
    const errors = [],
      sent = [];
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("request", (r) => sent.push(r.url() + " " + (r.postData() || "")));
    await p.goto(address().href);
    const button = (name) => p.getByRole("button", { name, exact: typeof name === "string" });
    const goal = p.getByLabel("Goal and plan");
    const dialog = p.getByRole("dialog", { name: "Import issue" });
    const load = async (value) =>
      dialog
        .locator("input[type=file]")
        .setInputFiles({
          name: "issues.json",
          mimeType: "application/json",
          buffer: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)),
        });
    const preview = dialog.locator("pre");
    const shot = async (name) => {
      await p.evaluate(() => document.fonts.ready);
      assert.deepEqual(
        await dialog.evaluate((el) =>
          [el, ...el.querySelectorAll(".issue-list,.issue-proof,footer,pre")]
            .filter((n) => n.scrollWidth > n.clientWidth + 1)
            .map((n) => n.className),
        ),
        [],
      );
      if (process.env.STUDIO_SCREENSHOTS)
        await p.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
    };
    await button("Run task").click();
    await goal.fill("Keep the module public.");
    await button("Import issue").click();
    await load("bad json");
    await dialog.getByRole("alert").waitFor();
    await load({
      data: {
        issues: {
          nodes: [{ identifier: "ENG-7", title: "Preserve trial workspace", description: "internal-marker" }],
        },
      },
    });
    await preview.getByText(/ENG-7/).waitFor();
    await p.keyboard.press("Escape");
    assert.equal(await goal.inputValue(), "Keep the module public.");
    await goal.fill("x".repeat(11998));
    await button("Import issue").click();
    await load([{ project_id: 9, iid: 10, title: "Fix saved state" }]);
    await dialog.getByRole("alert").waitFor();
    assert(await button("Add to goal").isDisabled());
    await p.keyboard.press("Escape");
    await goal.fill("Keep the module public.");
    await button("Import issue").click();
    await load([
      {
        number: 7,
        html_url: "https://github.com/acme/ui/issues/7",
        title: "Render toolbar",
        body: "internal-marker",
      },
    ]);
    await preview.getByText(/acme\/ui#7/).waitFor();
    await dialog.getByRole("checkbox").check();
    await load({
      issues: [
        {
          key: "APP-122",
          fields: { summary: "Restore focus when the editor reopens", description: "internal-marker" },
        },
        {
          key: "APP-128",
          fields: {
            summary: "Return two from the public entry point",
            description: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Update index.js and check the exported value." }],
                },
              ],
            },
            comment: "internal-marker",
            creator: { name: "private-author" },
          },
        },
        { key: "APP-133", fields: { summary: "Keep workspace filters on reload" } },
        { key: "APP-139", fields: { summary: "Preserve draft names across tabs" } },
        { key: "APP-140", fields: { summary: "Add coverage for empty projects" } },
        { key: "APP-142", fields: { summary: "Highlight missing references in review" } },
        { key: "APP-150", fields: { summary: "Review timeout handling" } },
        { key: "APP-160", fields: { summary: "private-author@example.invalid" } },
      ],
    });
    await preview.getByText(/APP-122/).waitFor();
    assert(!(await dialog.getByRole("checkbox").isChecked()));
    await button(/APP-128/).click();
    assert(!(await preview.innerText()).includes("index.js"));
    await dialog.getByRole("checkbox").check();
    await shot("issues");
    await p.setViewportSize({ width: 375, height: 812 });
    await shot("issues-mobile");
    const filter = dialog.getByRole("searchbox");
    await filter.fill("nothing");
    assert(await button("Add to goal").isDisabled());
    await filter.fill("128");
    await button(/APP-128/).click();
    await dialog.getByRole("checkbox").check();
    const approved = await preview.textContent();
    assert(!sent.join("\n").includes("APP-128"));
    await button("Add to goal").click();
    assert.equal(await goal.inputValue(), "Keep the module public.\n\n" + approved);
    assert.equal(calls(), 0);
    await button("Start task").click();
    let task;
    for (let i = 0; i < 100; i++) {
      task = (await sessions()).tasks[0];
      if (task && ["blocked", "ready"].includes(task.stage)) break;
      await p.waitForTimeout(200);
    }
    assert.equal(task?.stage, "ready", task?.detail);
    assert.equal(task.goal, "Keep the module public.\n\n" + approved);
    assert.equal(calls(), 2);
    assert(model[0].messages.at(-1).content.includes(approved));
    assert.doesNotMatch(
      JSON.stringify([sent, model, task]),
      /private-author|internal-marker|APP-122|APP-140|ENG-7|acme\/ui#7/,
    );
    assert.deepEqual(errors, []);
    console.log(
      "Four tracker formats, opt-in description, goal limits, desktop and mobile, local-only selection and verified worktree passed.",
    );
  } finally {
    await b.close();
  }
}
require("./check-autopilot.cjs")(test, {
  editAt(turn, request) {
    model.push(request);
    return turn === 1;
  },
}).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
