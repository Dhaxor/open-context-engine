// Use separate origins and isolated browsers. Never send the Studio address to the reviewer.
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { once } = require("node:events");
const { chromium } = require("playwright");
const harness = require("./check-autopilot.cjs");
const button = (p, name) => p.getByRole("button", { name, exact: typeof name === "string" });
async function check() {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const loopback = "http://127.0.0.1:" + port;
  const proxy = process.argv.includes("--forwarded");
  const origin = proxy ? "https://review.invalid" : loopback;
  await harness(
    async ({ address, cwd, calls, crash, launch }) => {
      const browser = await chromium.launch();
      const main = path.join(cwd, "index.js");
      const source = [
        "function parsePort(value) {",
        "  const port = Number(value);",
        "  return Number.isFinite(port) ? port : 3000;",
        "}",
        "module.exports = { parsePort };",
        "const secret = 'HIDDEN_IN_SOURCE';",
        "const unrelated = 10;",
        "",
      ].join("\n");
      fs.writeFileSync(main, source);
      const errors = [],
        sent = [];
      try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const guest = await browser.newPage({ viewport: { width: 1320, height: 860 } });
        const other = await browser.newPage({ viewport: { width: 375, height: 812 } });
        const extra = await Promise.all([0, 1].map(() => browser.newPage()));
        const owner = page.locator("dialog:has(.peer-panel),dialog:has(.pair-content)");
        // Keep every request on loopback. The browser still enforces a distinct
        // HTTPS origin and the listener checks the original Origin header.
        for (const reviewer of [guest, other, ...extra]) {
          if (proxy)
            await reviewer.route("**/*", async (route) => {
              const u = new URL(route.request().url());
              if (u.origin !== origin) return route.abort();
              const response = await route.fetch({ url: loopback + u.pathname + u.search, maxRedirects: 0 });
              await route.fulfill({ response });
            });
          reviewer.on("request", (request) => {
            if (new URL(request.url()).origin !== origin) errors.push("unexpected guest origin");
          });
        }
        for (const p of [guest, other, page, ...extra]) {
          p.setDefaultTimeout(15000);
          p.on("pageerror", (e) => errors.push(e.message));
          await p.addInitScript({ path: require.resolve("axe-core/axe.min.js") });
        }
        guest.on("response", (r) => {
          if (r.request().method() === "POST") sent.push(r.text().catch(() => ""));
        });
        const shot = async (p, name, save = true) => {
          await p.evaluate(() => document.fonts.ready);
          const item = p !== page ? p.locator("main") : owner;
          const details = await item.evaluate(async (el) => {
            const sizes = [
              el,
              ...el.querySelectorAll(
                ".peer-files,.live-grid,.live-panel,.live-notes,.live-excerpts,.live-feed",
              ),
            ];
            const overflow = sizes.filter((n) => n.clientWidth + 1 < n.scrollWidth).map((n) => n.className);
            const issues = (
              await window.axe.run(el, {
                runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
              })
            ).violations.map((v) => [v.id, v.nodes[0]?.target]);
            return { issues, overflow };
          });
          if (save && process.env.STUDIO_SCREENSHOTS)
            await p.screenshot({
              path: path.join(process.env.STUDIO_SCREENSHOTS, "live-" + name + ".png"),
              fullPage: true,
            });
          assert.deepEqual(details, { issues: [], overflow: [] }, name + " " + JSON.stringify(details));
        };
        if (process.argv.includes("--collaboration")) {
          page.setDefaultTimeout(50000);
          guest.setDefaultTimeout(50000);
          await page.goto(address().href);
          await button(page, "Fleet mode").click();
          await button(page, "Collaborate").click();
          const brief = "Verify offline bookmarks with no provider calls";
          await owner.getByLabel("Shared brief").fill(brief);
          await button(owner, "Create collaboration link").click();
          const url = await owner.getByLabel("Collaboration link").inputValue();
          assert.equal(new URL(url).origin, origin);
          assert(!url.includes("token="));
          await guest.goto(url);
          await guest.getByLabel("Display name").fill("Robin");
          await button(guest, "Request access").click();
          const digits = await guest.locator(".pair-digits").innerText();
          assert.match(digits, /^\d{6}$/);
          assert.equal(guest.url(), origin + "/");
          assert(!JSON.stringify(await Promise.all(sent)).includes(brief));
          await owner.getByLabel("Teammate code").fill(digits);
          await button(owner, "Share for 15 minutes").click();
          await guest.getByText(brief).waitFor();
          await button(owner, "Keep open in background").click();
          await guest.getByLabel("Propose next prompt").check();
          const idea = "Please check the fallback when @cache.ts is missing.";
          await guest.getByLabel("Suggested next instruction").fill(idea);
          await button(guest, "Propose").click();
          await page.locator(".pair-live").filter({ hasText: "1 new" }).click();
          await owner.getByText(idea).waitFor();
          await owner.getByLabel("Shared note").fill("I will include the offline case.");
          await button(owner, "Send note").click();
          await guest.getByText(/include the offline/).waitFor();
          await shot(page, "session-host");
          await guest.setViewportSize({ width: 320, height: 680 });
          await shot(guest, "session-guest");
          await page.setViewportSize({ width: 375, height: 812 });
          await shot(page, "session-host-mobile");
          await button(owner, "Add to draft").click();
          await guest.getByText("Copied to the owner’s draft").waitFor();
          const text = await page.getByRole("textbox", { name: "Message", exact: true }).inputValue();
          assert(!text.includes("@") && text.includes("check the fallback"));
          assert.equal(calls(), 0);
          await page.locator(".pair-live").click();
          await button(owner, "End collaboration").click();
          await guest.getByText(/Collaboration ended or/).waitFor();
          assert(!/HIDDEN|unrelated|parsePort|token=|ticket/.test((await Promise.all(sent)).join("")));
          assert.equal(calls(), 0);
          assert.deepEqual(errors, []);
          console.log(
            "Shared session passed owner confirmation, live notes, private activity, handoff to an unsent draft, mobile and revocation.",
          );
          return;
        }
        const visit = async () => {
          await page.goto(address().href);
          await button(page, /^Review( · [0-9]+)?$/).click();
          await button(page, "Peer review").click();
          await owner.getByText("Select lines", { exact: true }).waitFor();
        };
        async function start(group = false) {
          const boxes = owner.getByRole("checkbox");
          for (let i = 0; i < 6; i++) await boxes.nth(i).check();
          await button(owner, /Preview selection/).click();
          if (group) await owner.getByLabel(/Group review/).check();
          await button(owner, group ? "Start group review" : "Invite reviewer").click();
          const url = await owner.getByLabel("Review link").inputValue();
          assert(new URL(url).origin === origin);
          assert(!url.includes("token="));
          await guest.goto(url);
          await guest.getByLabel("Display name").fill("Morgan");
          await button(guest, group ? "Request group access" : "Request access").click();
          const code = (await guest.locator(".live-code").innerText()).replace(/ /g, "");
          assert.equal(guest.url(), origin + "/");
          const linkBody = {
            invite: new URLSearchParams(new URL(url).hash.slice(1)).get("invite"),
            name: "Other",
          };
          const post = (route, headers) =>
            fetch(loopback + route, {
              method: "POST",
              headers: { "content-type": "application/json", origin, ...headers },
              body: JSON.stringify(linkBody),
            });
          assert.equal((await post("/join")).status, 403);
          assert.equal((await post("/state")).status, 401);
          assert.equal((await post("/state", { origin: "https://other.invalid" })).status, 403);
          assert.equal((await post("/api/workspace")).status, 404);
          assert.equal((await post("/decide")).status, 404);
          assert.equal((await fetch(loopback + "/api/events")).status, 404);
          await owner.getByLabel("Reviewer code").fill("000000");
          await button(owner, "Share for 15 minutes").click();
          await owner
            .getByRole("alert")
            .filter({ hasText: /pairing code/ })
            .waitFor();
          assert(!(await Promise.all(sent)).join("").includes("parsePort"));
          assert.equal(await guest.getByText(/parsePort/).count(), 0);
          await owner.getByLabel("Reviewer code").fill(code);
          await button(owner, "Share for 15 minutes").click();
          await guest.getByLabel("Comment", { exact: true }).waitFor();
        }
        await visit();
        await start();
        const choose = async (p) => button(p, /Comment on index.js · after line 3/).click();
        await choose(guest);
        await guest
          .getByLabel("Comment", { exact: true })
          .fill("Should we reject zero and fractional ports here?");
        await button(guest, "Send comment").click();
        await owner.getByText("1 open", { exact: false }).waitFor();
        await button(owner, "Next open").click();
        await owner
          .getByLabel("Reply", { exact: true })
          .fill("Yes. I’ll check the integer range before returning the port.");
        await button(owner, "Send reply").click();
        await guest.getByText(/integer range/).waitFor();
        await shot(guest, "guest");
        await shot(page, "host");
        for (const p of [guest, page]) {
          await p.setViewportSize({ width: 375, height: 840 });
          await shot(p, p === guest ? "guest-mobile" : "host-mobile");
        }
        await button(owner, "Resolve").click();
        await guest.getByText("Resolved", { exact: true }).waitFor();
        assert.equal(await button(guest, "Send reply").count(), 0);
        await button(owner, "End review").click();
        await guest.getByText("Review closed").waitFor();
        assert(!/parsePort|integer range/.test(await guest.locator("main").innerText()));
        await button(owner, "View feedback").click();
        await button(owner, "Reopen").waitFor();
        await page.goto("about:blank");
        await crash();
        await launch();
        await visit();
        await owner.getByText(/integer range/).waitFor();
        await button(owner, "Reopen").click();
        await button(owner, "Resolve").waitFor();
        await shot(page, "saved-mobile");
        await page.goto("about:blank");
        await visit();
        await button(owner, "Select lines").click();
        assert(!/HIDDEN|unrelated|token=|ticket/.test((await Promise.all(sent)).join("")));
        sent.length = 0;
        await page.setViewportSize({ width: 1440, height: 900 });
        await guest.setViewportSize({ width: 1320, height: 860 });
        await start(true);
        await choose(guest);
        await guest.getByLabel("Comment", { exact: true }).fill("Can a caller pass an empty port?");
        await button(guest, "Send comment").click();
        await owner.getByText("1 open", { exact: false }).waitFor();
        await button(owner, "Next open").click();
        await owner.locator(".live-roster summary").click();
        await button(owner, "Invite another").click();
        const secondURL = await owner.getByLabel("Review link").inputValue();
        assert.equal(new URL(secondURL).origin, origin);
        await other.goto(secondURL);
        await other.getByLabel("Display name").fill("River");
        await button(other, "Request group access").click();
        const challenge = (await other.locator(".live-code").innerText()).replace(/ /g, "");
        await owner.getByText("Confirm River").waitFor();
        assert(!/empty port|parsePort/.test(await other.locator("main").innerText()));
        assert(!/River|invite=/.test((await Promise.all(sent)).join("")));
        assert.equal(await guest.locator(".live-code").count(), 0);
        await owner.getByLabel("Reviewer code").fill(challenge);
        await button(owner, "Admit reviewer").click();
        await other.getByText("1 open", { exact: false }).waitFor();
        await button(other, "Next open").click();
        await other.getByText(/empty port/).waitFor();
        await other.getByLabel("Reply", { exact: true }).fill("The parser should reject blank input.");
        await button(other, "Send reply").click();
        for (const viewer of [owner, guest, other]) {
          await viewer.getByText(/reject blank/).waitFor();
          assert.deepEqual(await viewer.locator(".live-message strong").allTextContents(), [
            "Morgan",
            "River",
          ]);
        }
        await owner.getByLabel("Reply", { exact: true }).fill("I’ll cover both cases in the parser tests.");
        await button(owner, "Send reply").click();
        await guest.getByText(/cover both/).waitFor();
        await other.getByText(/cover both/).waitFor();
        await shot(page, "group-host");
        await other.locator(".live-roster summary").click();
        await shot(other, "group-guest-mobile");
        await page.setViewportSize({ width: 375, height: 812 });
        await shot(page, "group-host-mobile");
        // Fill all four seats. Each browser starts with a separate session.
        for (const [i, reviewer] of extra.entries()) {
          const display = ["Robin", "Taylor"][i];
          await button(owner, "Invite another").click();
          await reviewer.goto(await owner.getByLabel("Review link").inputValue());
          await reviewer.getByLabel("Display name").fill(display);
          await button(reviewer, "Request group access").click();
          const digits = (await reviewer.locator(".live-code").innerText()).replace(/ /g, "");
          await owner.getByText("Confirm " + display).waitFor();
          assert(!/empty port|parsePort|reject blank/.test(await reviewer.locator("main").innerText()));
          await owner.getByLabel("Reviewer code").fill(digits);
          await button(owner, "Admit reviewer").click();
          await button(reviewer, "Next open").click();
          await reviewer.getByText(/cover both/).waitFor();
        }
        for (const p of [owner, guest, other, ...extra]) {
          await p.locator(".live-roster summary").filter({ hasText: "4 online" }).waitFor();
        }
        assert.equal(await button(owner, "Invite another").count(), 0);
        await shot(page, "full-host");
        await button(extra[0], "Leave review").click();
        await extra[0].getByText("Review closed").waitFor();
        await owner.locator(".live-roster summary").filter({ hasText: "3 online" }).waitFor();
        await button(owner, "Remove River").click();
        await other.getByText("Review closed").waitFor();
        assert(!/empty port|parsePort|cover both/.test(await other.locator("main").innerText()));
        await guest.locator(".live-roster summary").filter({ hasText: "2 online" }).waitFor();
        await guest.getByLabel("Reply", { exact: true }).fill("Thanks, that covers my concern.");
        await button(guest, "Send reply").click();
        await owner.getByText(/covers my concern/).waitFor();
        assert(!/HIDDEN|unrelated|token=|integer range|ticket/.test((await Promise.all(sent)).join("")));
        console.log(
          "Group review passed four separate approvals, pending privacy, shared thread, attribution and individual revocation.",
        );
        assert.equal(await guest.getByText(/integer range/).count(), 0);
        fs.appendFileSync(main, "// changed\n");
        await guest.getByText("Review closed").waitFor();
        await owner.getByText("Review closed").waitFor();
        await extra[1].getByText("Review closed").waitFor();
        assert(!/HIDDEN|unrelated|token=|integer range|ticket/.test((await Promise.all(sent)).join("")));
        assert.equal(calls(), 0);
        assert.deepEqual(errors, []);
        console.log(
          (proxy ? "Simulated forwarding. " : "Loopback. ") +
            "Paired live review passed selection, confirmation, route isolation, two-way threads, resolution, revocation, restart and revision change.",
        );
      } finally {
        await browser.close();
      }
    },
    {
      checkArgs: [
        "--review-port",
        String(port),
        ...(proxy ? ["--review-origin", origin] : []),
        "--check",
        "node --check index.js",
      ],
    },
  );
}
check().catch((e) => {
  console.error((e.stack ?? "failed").replace(/#(?:invite|token|pair)=\S+/g, ""));
  process.exitCode = 1;
});
