// The tracker fixtures replace fetch only in the isolated CLI child. No secrets,
// cloud account, model, or tracker write is needed. --public only reads GitLab.
const assert = require("node:assert/strict");
const path = require("node:path");
const team = "00000000-0000-4000-8000-000000000001";
const updated = "2026-09-15T10:20:00Z";
const cli = require.resolve("../dist/cli/index.js");
if (process.argv[1] === cli) {
  const send = global.fetch;
  let reads = 0;
  global.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === "127.0.0.1") return send(url, init);
    assert(!process.env.OCE_LINEAR_ACCESS_TOKEN && !process.env.OCE_JIRA_ACCESS_TOKEN);
    if (u.hostname === "gitlab.com") {
      assert(!init.headers.authorization);
      const row = {
        id: 1,
        project_id: 27,
        iid: 142,
        state: "opened",
        issue_type: "issue",
        confidential: false,
        updated_at: reads >= 6 ? "2026-09-15T13:10:00Z" : updated,
        title:
          ++reads === 1
            ? "Keep the current export"
            : reads >= 7
              ? "Update index.js to export two"
              : "Update the public export",
        description: "Return two from index.js. Keep the public API stable.",
        author: { name: "excluded-actor" },
      };
      return Response.json([
        { ...row, state: reads === 5 ? "closed" : "opened" },
        {
          ...row,
          id: 2,
          iid: 147,
          title: "Keep settings when switching branches",
          description: "owner@example.invalid",
        },
        { ...row, id: 3, iid: 154, title: "Resume the last verified run" },
        { ...row, id: 4, iid: 159, title: "Track changes across worktrees" },
        { ...row, id: 5, iid: 168, title: "Hidden title", confidential: true },
      ]);
    }
    if (u.hostname === "api.linear.app") {
      assert.equal(init.headers.authorization, "Bearer mock-linear-only");
      return Response.json({
        data: {
          team: {
            id: team,
            key: "UX",
            issues: {
              nodes: [
                {
                  id: "item",
                  identifier: "UX-4",
                  title: "Save filters",
                  description: "Keep focus",
                  updatedAt: updated,
                  state: { type: "started" },
                },
              ],
            },
          },
        },
      });
    }
    if (u.hostname === "api.atlassian.com") {
      assert.equal(init.headers.authorization, "Bearer mock-jira-only");
      if (init.method === "POST") {
        assert.equal(u.pathname, "/ex/jira/" + team + "/rest/api/3/issue/80/comment");
        const doc = JSON.parse(init.body).body;
        assert.equal(doc.content[0].content[0].text, "Focus retained after verification.");
        return Response.json({ id: "900" });
      }
      return Response.json({
        issues: [
          {
            id: "80",
            key: "APP-42",
            fields: {
              project: { key: "APP" },
              summary: "Improve focus",
              description: null,
              updated,
              status: { statusCategory: { key: "new" } },
            },
          },
        ],
      });
    }
    throw Error("Unexpected request");
  };
} else if (require.main === module) {
  const { chromium } = require("playwright");
  const publicRead = process.argv.includes("--public");
  const feed = publicRead ? { id: "278964" } : { id: "27", mock: __filename, team };
  async function run({ address, calls, sessions }) {
    const url = new URL("/api/workspace", address());
    const probe = () =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "issue-feeds", op: "sources" }),
      });
    assert.equal((await probe()).status, 401);
    url.searchParams.set("token", address().hash.slice(7));
    assert.equal((await probe()).status, 403);
    const b = await chromium.launch();
    try {
      const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
      p.setDefaultTimeout(18000);
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.message));
      p.on("request", (r) => {
        if (/mock-linear-only|mock-jira-only|excluded-actor|owner@example/.test(r.postData() || ""))
          errors.push("private request");
      });
      await p.addInitScript({ path: require.resolve("axe-core/axe.min.js") });
      await p.goto(address().href);
      const button = (name) => p.getByRole("button", { name, exact: typeof name === "string" });
      const dialog = p.getByRole("dialog", { name: "Import issue" });
      const quote = dialog.locator("pre");
      const goal = p.getByLabel("Goal and plan");
      async function inspect(name, panel = dialog) {
        await p.evaluate(() => document.fonts.ready);
        const result = await p.evaluate(async () => {
          const a = await window.axe.run(document, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
          });
          return a.violations.map((v) => [v.id, v.nodes.map((n) => n.target.join(" "))]);
        });
        assert.deepEqual(result, [], name + " " + JSON.stringify(result));
        assert.deepEqual(
          await panel.evaluate((el) =>
            [el, ...el.querySelectorAll(".issue-file,.issue-list,.issue-source,.issue-proof,footer,pre")]
              .filter((x) => x.scrollWidth > x.clientWidth + 1)
              .map((x) => x.className),
          ),
          [],
        );
        if (process.env.STUDIO_SCREENSHOTS)
          await p.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
      }
      if (!publicRead) {
        const reply = p.getByRole("dialog", { name: "Issue comment" });
        await button("Fleet mode").click();
        await button("Issue comment").click();
        await reply.getByLabel("Destination").selectOption({ label: "Jira · APP · " + team });
        await reply.getByRole("combobox", {name:"Issue",exact:true}).selectOption("APP-42").catch(async e=>{console.error(await reply.innerText());throw e;});
        await reply.getByLabel("Comment", { exact: true }).fill("Focus retained after verification.");
        await button("Review comment").click();
        await button("Post to Jira").waitFor();
        await inspect("comment-review", reply);
        await p.setViewportSize({ width: 375, height: 812 });
        await inspect("comment-mobile", reply);
        await button("Post to Jira").click();
        await reply.getByText("Posted to Jira · APP-42.").waitFor();
        await button("Done").click();
        await p.setViewportSize({ width: 1440, height: 900 });
        await button("Focus mode").click();
        assert.equal(calls(), 0);
      }
      await button("Run task").click();
      await goal.fill("Keep the module public.");
      await button("Import issue").click();
      await button("GitLab").click();
      await quote.waitFor();
      if (publicRead) {
        assert.match(await quote.innerText(), /Investigate GitLab 278964#/);
        await button("Refresh").click();
        await quote.waitFor();
        await button("Add to goal").click();
        await dialog.waitFor({ state: "hidden" });
        assert.match(await goal.inputValue(), /Investigate GitLab 278964#/);
        await p.keyboard.press("Escape");
        assert.equal(calls(), 0);
        assert.equal((await sessions()).tasks.length, 0);
        console.log(
          "Live public GitLab selection, refresh, validated addition and cancellation passed. No task or model call.",
        );
        return;
      }
      assert.doesNotMatch(await dialog.innerText(), /Hidden title|excluded-actor|owner@example/);
      await button("Add to goal").click();
      await dialog.getByRole("alert").filter({ hasText: "Issue changed" }).waitFor();
      assert(await button("Add to goal").isDisabled());
      assert.equal(await goal.inputValue(), "Keep the module public.");
      await inspect("issue-stale");
      await button("Refresh").click();
      await quote.filter({ hasText: "Update the public export" }).waitFor();
      await dialog.getByRole("checkbox").check();
      await inspect("issue-feed");
      await p.setViewportSize({ width: 375, height: 812 });
      await inspect("issue-feed-mobile");
      await button("Add to goal").click();
      await button("Remove quote 27#142").waitFor();
      await button("Start task").click();
      await p.locator(".task-submit [role=alert]").filter({ hasText: "Issue changed" }).waitFor();
      assert.equal((await sessions()).tasks.length, 0);
      assert.equal(calls(), 0);
      const review = p.getByRole("dialog", { name: "Review linked issue" });
      await button("Review quote 27#142").click();
      await button("Update quote").waitFor();
      await review.getByLabel("New quote").getByText("Include description").waitFor();
      await button("Refresh").click();
      await review
        .getByLabel("New quote")
        .getByText(/Update index.js to export two/)
        .waitFor();
      assert.equal(await review.getByRole("checkbox").isChecked(), false);
      await inspect("issue-review-mobile", review);
      assert(
        await review
          .locator("pre")
          .evaluateAll((nodes) =>
            nodes.every(
              (n) => n.getBoundingClientRect().bottom <= n.parentElement.getBoundingClientRect().bottom,
            ),
          ),
      );
      await p.setViewportSize({ width: 1440, height: 900 });
      await inspect("issue-review", review);
      const quotes = review.locator("pre");
      assert(
        await quotes.evaluateAll(
          (nodes) =>
            nodes.length === 2 &&
            nodes[0].getBoundingClientRect().top === nodes[1].getBoundingClientRect().top,
        ),
      );
      assert.match(await review.locator("ins").first().textContent(), /Update index.js/);
      assert.match(await review.locator("del").first().textContent(), /Update the public/);
      await button("Update quote").click();
      await review.waitFor({ state: "hidden" });
      assert.match(await goal.inputValue(), /^Keep the module public\.\s+Investigate GitLab 27#142/);
      assert.match(await goal.inputValue(), /Update index.js to export two/);
      assert.doesNotMatch(await goal.inputValue(), /Update the public export|Keep the public API/);
      await button("Remove quote 27#142").click();
      assert.equal(await goal.inputValue(), "Keep the module public.");
      await button("Import issue").click();
      await button("Linear").click();
      await quote.filter({ hasText: "UX-4" }).waitFor();
      await dialog.getByRole("checkbox").check();
      await button("Add to goal").click();
      await button("Remove quote UX-4").waitFor();
      await goal.fill((await goal.inputValue()) + " with my edits");
      await button("Unlink UX-4").click();
      assert.match(await goal.inputValue(), /with my edits$/);
      await goal.fill("Keep the module public.");
      await button("Import issue").click();
      await button("Linear").click();
      await quote.filter({ hasText: "UX-4" }).waitFor();
      await dialog.getByRole("checkbox").check();
      await button("Jira").click();
      await quote.filter({ hasText: "APP-42" }).waitFor();
      assert(!/Keep focus|UX-4/.test(await dialog.innerText()));
      await p.setViewportSize({ width: 1440, height: 900 });
      await button("GitLab").click();
      await quote.filter({ hasText: "27#142" }).waitFor();
      assert(!(await dialog.getByRole("checkbox").isChecked()));
      await button("Add to goal").click();
      await button("Remove quote 27#142").waitFor();
      await button("Start task").click();
      let task;
      for (let i = 0; i < 100; i++) {
        task = (await sessions()).tasks[0];
        if (task && ["ready", "blocked"].includes(task.stage)) break;
        await p.waitForTimeout(200);
      }
      assert.equal(task?.stage, "ready", task?.detail);
      assert.match(task.goal, /27#142/);
      assert.doesNotMatch(task.goal, /Keep the public API|excluded-actor|UX-4|APP-42/);
      assert.deepEqual(errors, []);
      console.log(
        "Live issue fixtures passed refresh, stale and closed checks, source isolation, removal, seven accessibility scans, reviewed Jira comment, mobile and verified worktree.",
      );
    } finally {
      await b.close();
    }
  }
  require("./check-autopilot.cjs")(run, { feed }).catch((e) => {
    console.error(e.message.slice(0, 700));
    process.exitCode = 1;
  });
}
