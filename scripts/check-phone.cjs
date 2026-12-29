// Built Studio plus a distinct mobile browser context. Decode the rendered
// invitation QR as a phone camera would. No public listener or device secrets.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const jsQR = require("jsqr");
const fs = require("node:fs");
const net = require("node:net");
const { once } = require("node:events");
const path = require("node:path");
const shots = process.env.STUDIO_SCREENSHOTS;
const button = (p, name) => p.getByRole("button", { name, exact: true });
async function shot(p, name) {
  await p.evaluate(() => document.fonts.ready);
  assert(
    await p.evaluate(() =>
      [document.body, ...document.querySelectorAll(".observer-panel,.handset,.hand-proposal")].every(
        (n) => n.scrollWidth <= n.clientWidth + 1,
      ),
    ),
  );
  if (shots) await p.screenshot({ path: path.join(shots, "phone-" + name + ".png"), fullPage: true });
}
async function main(proxy = false) {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const loopback = "http://127.0.0.1:" + port;
  const base = proxy ? "https://companion.invalid" : loopback;
  await require("./check-autopilot.cjs")(
    async ({ address, cwd, calls }) => {
      const b = await chromium.launch();
      const errors = [];
      try {
        const desktop = await b.newPage({ viewport: { width: 1366, height: 850 } });
        const phone = await b.newPage({
          viewport: { width: 375, height: 812 },
          isMobile: true,
          hasTouch: true,
        });
        for (const p of [phone, desktop]) {
          p.setDefaultTimeout(16000);
          p.on("pageerror", (e) => errors.push(e.name));
        }
        // Emulate forwarding inside the browser test. Never send requests to
        // a real external proxy. The phone still runs on a distinct HTTPS origin.
        if (proxy)
          await phone.route("**/*", async (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== base) return route.abort();
            const response = await route.fetch({
              url: loopback + url.pathname + url.search,
              maxRedirects: 0,
            });
            await route.fulfill({ response });
          });
        const observed = [];
        phone.on("request", (r) => {
          if (!r.url().startsWith(base + "/") || r.url().includes("invite=") || r.url().includes("token="))
            errors.push("unrelated URL");
        });
        phone.on("response", async (r) => {
          if (r.url() === base + "/state") observed.push(await r.text().catch(() => ""));
        });
        for (const route of [
          "/api/session",
          "/api/sessions",
          "/studio.js",
          "/health",
          "/phone.html",
          "/api/events",
          "/api/prompt",
        ])
          assert.equal((await fetch(loopback + route)).status, 404);
        const post = (origin, url, body) =>
          fetch(loopback + url, {
            method: "POST",
            headers: { "Content-Type": "application/json", origin },
            body: JSON.stringify(body),
          });
        assert.equal((await post(base, "/state", {})).status, 401);
        assert.equal((await post("https://other.invalid", "/join", {})).status, 403);
        assert.equal((await post(base, "/decide?token=anything", {})).status, 404);
        assert.equal((await post(base, "/api/prompt", {})).status, 404);
        await desktop.goto(address().href);
        const panel = desktop.getByRole("dialog", { name: "Phone access" });
        const pair = async () => {
          await button(desktop, "Phone access").click();
          await button(panel, "Create invitation").click();
          const image = await panel.locator("img").evaluate(async (img) => {
            await img.decode();
            const c = document.createElement("canvas");
            c.width = img.naturalWidth;
            c.height = img.naturalHeight;
            const ctx = c.getContext("2d");
            ctx.drawImage(img, 0, 0);
            return { data: Array.from(ctx.getImageData(0, 0, c.width, c.height).data), w: c.width };
          });
          const qr = jsQR(Uint8ClampedArray.from(image.data), image.w, image.w);
          assert(qr?.data.startsWith(base + "/#invite="));
          await phone.clock.setFixedTime(new Date(Date.now() + 300000));
          await phone.goto(qr.data);
          await phone.getByLabel("Device name").fill("Personal phone");
          assert(!phone.url().includes("#"));
          await button(phone, "Request access").click();
          const comparison = await phone.getByLabel("Comparison code").innerText();
          assert((await panel.getByLabel("Comparison code").innerText()) === comparison);
          const replay = await post(base, "/join", {
            invite: new URL(qr.data).hash.slice(8),
            device: "Another phone",
          });
          assert.equal(replay.status, 403);
          assert(await button(panel, "Connect phone").isDisabled());
          await panel.getByLabel(/codes match/).check();
        };
        await pair();
        await panel.getByLabel("Share future model responses").check();
        assert(await panel.getByLabel("Allow status after going offline").isDisabled());
        await panel.getByLabel("Review and decide single file edits").check();
        assert.equal(await panel.getByLabel("Share future model responses").isChecked(), true);
        await shot(desktop, "permissions");
        await button(panel, "Connect phone").click();
        await button(panel, "Done").click();
        await phone.getByText("Live", { exact: true }).waitFor();
        await desktop
          .getByRole("textbox", { name: "Message", exact: true })
          .fill("Private phone test question. Change the export to two.");
        await button(desktop, "Send").click();
        await button(phone, "Allow once").waitFor();
        assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 1;\n");
        await shot(phone, "edit");
        await button(phone, "Allow once").click();
        assert.equal(calls(), 1);
        if (proxy) await phone.route(base + "/state", (route) => route.abort());
        else await phone.context().setOffline(true);
        await phone.getByText(/Reconnecting/).waitFor();
        assert.equal(await button(phone, "Confirm edit").count(), 0);
        if (proxy) await phone.unroute(base + "/state");
        else await phone.context().setOffline(false);
        await button(phone, "Allow once").click();
        await button(phone, "Confirm edit").click();
        await phone.getByText("Ready for review.", { exact: true }).waitFor();
        assert.equal(calls(), 2);
        assert.equal(fs.readFileSync(path.join(cwd, "index.js"), "utf8"), "module.exports = 2;\n");
        assert(
          observed.every(
            (r) => !r.includes("Private phone test") && !r.includes(cwd) && !r.includes("old_str"),
          ),
        );
        await shot(phone, "live");
        await desktop
          .locator(".observer-indicator")
          .filter({ hasText: /Phone connected/ })
          .click();
        await button(panel, "Revoke phone").click();
        await phone.getByText("Not connected").waitFor();
        assert.equal(await phone.getByText("Ready for review.", { exact: true }).count(), 0);
        await button(panel, "Close").click();
        await phone.goto("about:blank");
        await pair();
        await panel.getByLabel("Allow status after going offline").check();
        assert(await panel.getByLabel("Review and decide single file edits").isDisabled());
        await button(panel, "Connect phone").click();
        await phone.getByText(/Reconnect until expiry/).waitFor();
        await phone.getByText("Live", { exact: true }).waitFor();
        assert.equal(await phone.getByText("Ready for review.", { exact: true }).count(), 0);
        await button(phone, "Disconnect").click();
        await button(panel, "Create invitation").waitFor();
        assert.deepEqual(errors, []);
        console.log(
          (proxy ? "Simulated forwarding. " : "Loopback. ") +
            "Phone QR, two browsers, consent, one-time edit, reconnect, clock skew, redaction, isolated routes, revocation, fresh pairing and disconnect passed.",
        );
      } finally {
        await b.close();
      }
    },
    { phonePort: port, phoneOrigin: proxy ? base : undefined },
  );
}
main()
  .then(() => main(true))
  .catch((e) => {
    console.error(e.message.replace(/#(invite|token)=\S+/g, "").slice(-600));
    process.exitCode = 1;
  });
