// Exercise the built CLI and Chromium against an ephemeral, Git-backed HTTP app.
const { chromium } = require("playwright");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
async function check() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-server-test-"));
  const cwd = path.join(root, "dispatch");
  fs.mkdirSync(cwd);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    USERPROFILE: root,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    GIT_CONFIG_NOSYSTEM: "1",
    NODE_PATH: process.env.NODE_PATH,
    PLAYWRIGHT_BROWSERS_PATH: require("./browser-cache.cjs")(chromium.executablePath()),
  };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  const write = (name, value) => fs.writeFileSync(path.join(cwd, name), value);
  const copies = () => fs.readdirSync(root).filter((name) => name.startsWith("trace-preview-"));
  async function until(predicate) {
    for (let i = 0; i < 200; i++) {
      if (predicate()) return;
      await delay(50);
    }
    throw Error("Preview lifecycle timed out");
  }
  const requests = [];
  const model = require("node:http").createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.end("{}");
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/api/show") {
      assert.deepEqual(JSON.parse(body), { model: "dispatch-vision" });
      res.end(JSON.stringify({ capabilities: ["vision", "completion"] }));
      return;
    }
    requests.push(JSON.parse(body));
    const event = {
      choices: [
        {
          index: 0,
          delta: { content: requests.length === 1 ? "The labels match." : "No further changes." },
          finish_reason: "stop",
        },
      ],
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n");
  });
  let server, browser, page;
  try {
    write(
      "index.html",
      '<!DOCTYPE html><html lang="en"><meta charset="UTF-8"><meta name=viewport content="width=device-width"><title>Dispatch</title>\n<style>\n*{box-sizing:border-box}body{margin:0;background:#f2f1ec;color:#222521;font:16px Arial,sans-serif}\nmain{width:min(90%,660px);margin:6vh auto}\nheader,section,footer{display:flex;align-items:center;justify-content:space-between;gap:12px}\nheader{font-size:18px;font-weight:bold;border-bottom:1px solid #cccac1;padding:20px 0}\nh1{font-size:clamp(32px,5vw,56px);letter-spacing:-.06em;margin:36px 0}\nbutton{font:14px Arial;background:#202520;color:#fff;padding:14px 18px;border-radius:8px;border:0}\nsection{margin-top:12px;background:white;padding:24px;flex-wrap:wrap;border-radius:10px}\nb{font-size:24px;letter-spacing:-.04em}\nmeter{height:16px;width:100%;appearance:none}meter::-webkit-meter-bar{background:#eee;border:0}meter::-webkit-meter-optimum-value{background:#277153}\nfooter{font:14px monospace;color:#446354;margin-top:24px}\n</style>\n<main><header>Dispatch<button onclick="refresh()">Refresh totals</button></header>\n<h1>Today’s shipments</h1>\n<section>Delivered<b id=done>—</b><meter max=100 value=0></meter></section>\n<section>In transit<b id=pending>—</b><meter max=100 value=0></meter></section>\n<footer><span id=state>Waiting</span>100 parcels</footer></main>\n<script>async function refresh(){\n const count=+(await (await fetch("/api/count",{method:"POST"})).text());\n done.textContent=count;pending.textContent=100-count;\n document.querySelectorAll("meter")[0].value=count;document.querySelectorAll("meter")[1].value=100-count;\n state.textContent="Complete · "+count;\n}</script>',
    );
    write(
      "index.html",
      fs.readFileSync(path.join(cwd, "index.html"), "utf8") +
        `
<script>
  new MutationObserver(()=>{
    if(!state.textContent.startsWith("Complete")||document.getElementById("show"))return;
    const link=document.createElement("button");
    link.id="show";link.textContent="Show summary";
    link.onclick=()=>state.textContent="Summary ready";
    document.querySelector("main").append(link);
  }).observe(state,{childList:true});
</script>`,
    );
    write("value.txt", "22");
    write(
      "build.cjs",
      `const fs=require("fs");if(fs.existsSync(".env"))process.exit(1);
 fs.copyFileSync("value.txt","built.txt");
 if(fs.readFileSync("built.txt","utf8")==="stall")setInterval(()=>{},2000);`,
    );
    write(
      "app.cjs",
      `const fs=require("fs");
 require("http").createServer((req,res)=>{
 if(req.url==="/jobs"){res.setHeader("Content-Type","text/html");res.end(fs.readFileSync("index.html"));}
 else if(req.method==="POST"&&req.url==="/api/count"){setTimeout(()=>res.end(fs.readFileSync("built.txt")),100);}
 else{res.writeHead(404);res.end();}
 }).listen(+process.env.PORT,process.env.HOST);`,
    );
    git("init", "-q");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    git("config", "user.name", "Test");
    git("config", "user.email", "fixture@example.invalid");
    git("add", ".");
    git("commit", "-qm", "seed");
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    env.OLLAMA_BASE_URL = "http://127.0.0.1:" + model.address().port;
    server = spawn(
      process.execPath,
      [
        require.resolve("../dist/cli/index.js"),
        "trace",
        "--no-open",
        "--no-mcp",
        "--inspect-server",
        "node app.cjs",
        "--inspect-build",
        "node build.cjs",
        "--inspect-path",
        "/jobs",
        "-p",
        "ollama",
        "--llm-model",
        "dispatch-vision",
        "--embedding-provider",
        "none",
      ],
      { cwd, env },
    );
    const url = await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(Error("Server startup timeout")), 30000);
      server.once("exit", (code) => {
        clearTimeout(timer);
        reject(Error("Studio exited " + code));
      });
      server.stdout.on("data", (chunk) => {
        buffer += chunk;
        const found = buffer.match(/http:\/\/\S+#token=\S+/);
        if (found) {
          clearTimeout(timer);
          resolve(found[0]);
        }
      });
    });
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 1366, height: 840 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.addInitScript({ path: require.resolve("axe-core/axe.min.js") });
    async function shot(name) {
      if (name.startsWith("sequence-")) {
        const issues = await page.evaluate(async () => {
          await document.fonts.ready;
          const result = await window.axe.run(document.querySelector("dialog[open]"), {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
          });
          return result.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]);
        });
        assert.deepEqual(issues, [], name + " " + JSON.stringify(issues));
      }
      assert(await page.locator("dialog[open]").evaluate((el) => el.scrollWidth <= el.clientWidth));
      if (process.env.STUDIO_SCREENSHOTS)
        await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
    }
    await page.goto(url);
    await button("Local preview").click();
    await page.getByLabel("Click before capture").fill("Refresh totals");
    await page.getByLabel("Wait for visible text").fill("Complete");
    const keep=page.getByLabel("Keep server running for 30 minutes");
    await keep.check();
    await button("Review launch").click();
    await button("Run and capture").click();
    await button("Stop server").waitFor();
    const activeCopy=copies();
    assert.equal(activeCopy.length,1);
    await button("Review launch").click();
    await button("Capture again").click();
    await page.locator(".server-result").filter({hasText:"Server running"}).waitFor();
    assert.deepEqual(copies(),activeCopy);
    await page.setViewportSize({width:375,height:812});
    await shot("sequence-running-mobile");
    await button("Stop server").click();
    await page.locator(".server-result").filter({hasText:"Server stopped"}).waitFor();
    assert.equal(copies().length,0);
    await page.setViewportSize({width:1366,height:840});
    await button("Edit capture").click();
    assert.equal(await keep.isChecked(),false);
    const review = async () => {
      await button("Review launch").click();
      await button("Run and capture").waitFor();
      assert.match(await page.locator(".server-approval").innerText(), /node build.cjs[\s\S]*node app.cjs/);
      assert.equal(copies().length, 0);
    };
    await review();
    await button("Cancel").click();
    await review();
    await shot("server-review");
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("server-phone");
    const rect = await button("Run and capture").boundingBox();
    assert(rect && rect.y > 0 && rect.y + rect.height <= 812);
    await page.setViewportSize({ width: 1366, height: 840 });
    write("value.txt", "35");
    await button("Run and capture").click();
    await page
      .locator(".server-stage [role=alert]")
      .filter({ hasText: /checkout changed/ })
      .waitFor();
    assert.equal(copies().length, 0);
    async function capture() {
      await review();
      await button("Run and capture").click();
      await page
        .locator(".server-result")
        .filter({ hasText: /Found “Complete”/ })
        .waitFor();
      assert.equal(copies().length, 0);
      assert.equal(fs.existsSync(path.join(cwd, "built.txt")), false);
      assert.match(await page.locator(".capture-review").textContent(), /200 · POST \/api\/count/);
      await page
        .locator(".desk-snapshot img")
        .first()
        .evaluate((el) => el.decode());
      return (await page.locator(".server-result").textContent()).match(/Tree (\w+)/)[1];
    }
    const before = await capture();
    await button("Set baseline").click();
    write("value.txt", "81");
    const after = await capture();
    assert.notEqual(before, after);
    await shot("server-result");
    await page.setViewportSize({ width: 375, height: 812 });
    await button("Edit capture").waitFor();
    await shot("server-phone-result");
    await page.setViewportSize({ width: 1366, height: 840 });
    await button("Compare captures").click();
    await page.getByLabel("Compare before and after").waitFor();
    await button("Finish comparison").click();
    page.once("dialog", (d) => d.accept("Check this count"));
    await page.getByRole("button", { name: /^Annotate h1 Today/ }).click();
    const draft = await page.getByRole("textbox", { name: "Message", exact: true }).inputValue();
    assert(draft.includes(after) && draft.includes("after clicking Refresh totals · found Complete"));
    await button("Local preview").click();
    await page.getByLabel("Click before capture").fill("Refresh totals");
    await page.getByLabel("Wait for visible text").fill("Complete");
    await capture();
    // The preview belongs to the full interaction, not just the route and final button.
    await button("Edit capture").click();
    await button("Add step").press("Enter");
    const stepButton = (n) => page.getByLabel("Step " + n + " click button");
    const expected = (n) => page.getByLabel("Step " + n + " wait for visible text");
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("aria-label") === "Step 2 click button",
    );
    assert(await button("Review launch").isDisabled());
    await stepButton(2).fill("Show summary");
    await expected(2).fill("Summary ready");
    await button("Move step 2 up").press("Enter");
    assert.equal(await stepButton(1).inputValue(), "Show summary");
    assert.equal(await expected(1).inputValue(), "Summary ready");
    await button("Move step 1 down").click();
    await button("Add step").click();
    await button("Remove step 3").click();
    assert.equal(await button("Remove step 1").evaluate(el=>getComputedStyle(el).borderTopWidth),"0px");
    await shot("sequence-setup");
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("sequence-setup-phone");
    const launchBox = await button("Review launch").boundingBox();
    const dialogBox = await page.locator("dialog[open]").boundingBox();
    assert(launchBox.y + launchBox.height <= dialogBox.y + dialogBox.height);
    await review();
    assert.equal(await page.locator(".preview-actions li").count(), 2);
    assert.match(
      await page.locator(".preview-actions").innerText(),
      /Refresh totals[\s\S]*Complete[\s\S]*Show summary[\s\S]*Summary ready/,
    );
    await shot("sequence-review-phone");
    await page.setViewportSize({ width: 1366, height: 840 });
    await shot("sequence-review");
    await button("Run and capture").click();
    await page.getByText("2 steps complete", { exact: true }).waitFor();
    assert.equal(await button("Compare captures").count(), 0);
    await page.getByText("Completed steps", { exact: true }).press("Enter");
    await page.getByText("Found “Summary ready”", { exact: true }).waitFor();
    await shot("sequence-result");
    await button("Set baseline").click();
    await button("Edit capture").click();
    await expected(1).fill("Complete · 81");
    await review();
    await button("Run and capture").click();
    await page.getByText("2 steps complete", { exact: true }).waitFor();
    assert.equal(await button("Compare captures").count(), 0);
    await button("Edit capture").click();
    await expected(1).fill("Complete");
    await review();
    await button("Run and capture").click();
    await button("Compare captures").waitFor();
    page.once("dialog", (d) => d.accept("Inspect the summary"));
    await page.getByRole("button", { name: /^Annotate h1 Today/ }).click();
    const evidence = await page.getByRole("textbox", { name: "Message", exact: true }).inputValue();
    assert(
      evidence.includes(
        "1. after clicking Refresh totals · found Complete\n2. after clicking Show summary · found Summary ready",
      ),
    );
    console.log(
      "Ordered server steps passed · keyboard, review, focus, comparison identity, annotated draft and accessibility.",
    );
    await button("Local preview").click();
    await page.getByLabel("Click before capture").fill("Refresh totals");
    await page.getByLabel("Wait for visible text").fill("Complete");
    await capture();
    const uploaded = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.postData()) uploaded.push(r.postData());
    });
    const reviewDialog = page.getByRole("dialog", { name: "Review references" });
    const msg = page.getByRole("textbox", { name: "Message", exact: true });
    const addText = async (name, content) => {
      await reviewDialog
        .locator("input[type=file]")
        .setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(content) });
    };
    const drop = async (kind) => {
      await page.locator(".composer textarea").evaluate((el, kind) => {
        const files = new DataTransfer();
        files.items.add(new File(["private-cancel-marker"], "discard.md", { type: "text/plain" }));
        const evt =
          kind === "drop"
            ? new DragEvent("drop", { dataTransfer: files, bubbles: true, cancelable: true })
            : new ClipboardEvent("paste", { clipboardData: files, bubbles: true, cancelable: true });
        el.dispatchEvent(evt);
      }, kind);
      await reviewDialog.getByText("discard.md", { exact: true }).waitFor();
    };
    await button("Attach capture").click();
    await reviewDialog.getByText("dispatch-vision", { exact: true }).waitFor();
    await reviewDialog.getByText(/Reported by Ollama/).waitFor();
    await reviewDialog.locator("img").waitFor();
    await reviewDialog.getByRole("button", { name: /^Inspect capture/ }).click();
    await page.getByAltText("Prepared reference").evaluate((el) => el.decode());
    await button("Actual size").click();
    await button("Fit to window").click();
    await button("Back to files").click();
    await addText("brief.md", "Use short status labels. reference-private-marker");
    await reviewDialog.getByText("brief.md", { exact: true }).waitFor();
    await reviewDialog
      .locator("textarea")
      .fill("Compare the shipment totals with the design brief. Suggest one change.");
    await reviewDialog.locator("textarea").press("Enter");
    await reviewDialog.getByText("Read text", { exact: true }).click();
    await reviewDialog.getByText(/reference-private-marker/).waitFor();
    await shot("reference-review");
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("reference-phone");
    const fits = await reviewDialog.evaluate((el) => {
      const send = el.querySelector(".ref-actions .wb-primary").getBoundingClientRect();
      return send.bottom <= el.getBoundingClientRect().bottom - 4 && send.left >= 0;
    });
    assert(fits, "Send should fit inside the mobile dialog");
    await page.setViewportSize({ width: 1366, height: 840 });
    assert(
      !uploaded.some(
        (b) => b.includes("reference-private-marker") || b.includes("brief.md") || b.includes("capture-"),
      ),
    );
    assert.equal(requests.length, 0);
    await button("Send 2 files").click();
    await page.getByText("The labels match.", { exact: true }).waitFor();
    assert.equal(requests.length, 1);
    const payload = requests[0].messages.at(-1).content;
    assert(payload.some((p) => p.image_url?.url.startsWith("data:image/jpeg;base64,")));
    assert(payload.some((p) => p.text?.includes("reference-private-marker")));
    assert.equal(uploaded.filter((b) => b.includes("reference-private-marker")).length, 1);
    await button("Attach reference files").click();
    await addText("credentials.json", "denied-marker");
    await reviewDialog
      .getByRole("alert")
      .filter({ hasText: /non-credential/ })
      .waitFor();
    await addText("layout.pdf", "%PDF-1.5\nfixture\n%%EOF");
    await reviewDialog
      .getByRole("alert")
      .filter({ hasText: /PDF input is unavailable/ })
      .waitFor();
    assert(await button("Send 1 file").isDisabled());
    await button("Remove layout.pdf").click();
    await button("Cancel").click();
    await drop("drop");
    await button("Cancel").click();
    await drop("paste");
    await page.keyboard.press("Escape");
    await reviewDialog.waitFor({ state: "hidden" });
    assert(!uploaded.some((b) => /private-cancel-marker|denied-marker|layout.pdf/.test(b)));
    await msg.fill("What was the change?");
    await msg.press("Enter");
    await page.getByText("No further changes.", { exact: true }).waitFor();
    assert.equal(requests.length, 2);
    const parsed = new URL(url);
    const replay = await (
      await page.request.get(parsed.origin + "/api/since", {
        headers: { Authorization: "Bearer " + parsed.hash.slice(7) },
      })
    ).text();
    assert(replay.includes("2 reference files"));
    const saved = path.join(cwd, ".open-context", "sessions");
    const onDisk = () =>
      fs
        .readdirSync(saved, { recursive: true })
        .filter((p) => p.endsWith(".json"))
        .map((file) => fs.readFileSync(path.join(saved, file), "utf8"))
        .join("\n");
    await until(() => fs.existsSync(saved) && onDisk().includes("No further changes."));
    const disk = onDisk();
    assert(disk.includes("Compare the shipment totals"));
    for (const marker of [
      "reference-private-marker",
      "brief.md",
      "data:image/jpeg;base64,",
      payload
        .find((p) => p.image_url)
        .image_url.url.split(",")[1]
        .slice(40, 120),
    ]) {
      assert(!disk.includes(marker));
      assert(!replay.includes(marker));
      assert(!JSON.stringify(requests[1]).includes(marker));
    }
    console.log(
      "Reference review, drop, paste, blocks, model payload, follow-up, disk persistence and event replay passed.",
    );
    await button("Local preview").click();
    write("value.txt", "stall");
    await review();
    await button("Run and capture").click();
    await until(() => copies().some((dir) => fs.existsSync(path.join(root, dir, "app", "built.txt"))));
    await page.locator(".server-progress button").click();
    await page.getByText("Capture stopped.", { exact: true }).waitFor();
    await until(() => !copies().length);
    assert.deepEqual(errors, []);
    console.log(
      "Server preview passed · approval, stale tree, build, POST, assertion, comparison, annotation, cancellation, cleanup",
    );
  } catch (err) {
    if (page) {
      console.error(
        (await page.locator(".server-stage, .ref-review [role=alert], .notice").allInnerTexts())
          .join("")
          .slice(-320),
      );
      if (process.env.STUDIO_SCREENSHOTS)
        await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, "failure.png") });
    }
    throw err;
  } finally {
    model.closeAllConnections();
    model.close();
    await browser?.close();
    if (server && server.exitCode === null && server.signalCode === null) {
      const exit = once(server, "exit");
      server.kill("SIGTERM");
      await exit;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
check().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
