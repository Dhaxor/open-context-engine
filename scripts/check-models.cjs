// Local-only model and routing exercise. The default child preloads a fake
// runtime. TRACE_TEST_INSTALLED=1 requires a local qwen3:0.6b and never pulls.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const model = process.env.TRACE_TEST_INSTALLED === "1" ? "qwen3:0.6b" : "qwen2.5-coder:7b";
const base = "http://127.0.0.1:11434";
function simulate() {
  let installed = false;
  let loaded = false,
    sampleRuns = 0;
  const fetch = global.fetch;
  const row = {
    name: model,
    size: 4700000000,
    digest: "e".repeat(64),
    details: { parameter_size: "7B", quantization_level: "Q4_K_M" },
  };
  global.fetch = async (url, opts) => {
    const dest = String(url);
    if (!dest.startsWith(base + "/")) return fetch(url, opts);
    if (dest.endsWith("/api/tags")) return Response.json({ models: installed ? [row] : [] });
    if (dest.endsWith("/api/generate")) {
      assert.equal(JSON.parse(opts.body).keep_alive, 0);
      loaded = false;
      return Response.json({ done: true });
    }
    if (dest.endsWith("/api/ps"))
      return Response.json({ models: loaded ? [{ ...row, size: 5450000000, size_vram: 0 }] : [] });
    if (dest.endsWith("/api/show"))
      return Response.json({
        details: row.details,
        capabilities: ["tools", "completion"],
        model_info: { "qwen3.context_length": 40960 },
      });
    if (dest.endsWith("/api/pull")) {
      assert.equal(JSON.parse(opts.body).model, model);
      const encode = (o) => new TextEncoder().encode(JSON.stringify(o) + "\n");
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encode({ status: "pulling", digest: "first", completed: 200000000, total: row.size }));
            const timer = setTimeout(() => {
              installed = true;
              c.enqueue(encode({ status: "success" }));
              c.close();
            }, 3000);
            opts.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                c.error(Error("Cancelled"));
              },
              { once: true },
            );
          },
        }),
      );
    }
    if (dest.endsWith("/v1/chat/completions")) {
      const request = JSON.parse(opts.body);
      assert.equal(request.temperature, 0);
      const call = { name: "trace_probe", arguments: JSON.stringify({ value: 7 }) };
      if (request.tools[0]?.function.name === "read-file") {
        assert.equal(request.max_tokens, 512);
        assert.deepEqual(
          request.tools.map((t) => t.function.name),
          ["read-file", "str-replace"],
        );
        assert(!JSON.stringify(request).includes("model-lab"));
        const path = "example/settings.json";
        if (request.messages.at(-1).role === "tool") {
          assert.equal(request.messages.at(-1).tool_call_id, "probe");
          assert.deepEqual(JSON.parse(request.messages.at(-1).content), { pageSize: 12, theme: "dark" });
          call.name = "str-replace";
          call.arguments = JSON.stringify({ path, old_str: "12", new_str: sampleRuns === 1 ? "25" : "24" });
        } else {
          sampleRuns++;
          if (sampleRuns === 3) {
            await new Promise((_, reject) => {
              if (opts.signal.aborted) reject(Error("cancelled"));
              else opts.signal.addEventListener("abort", () => reject(Error("cancelled")), { once: true });
              setTimeout(() => reject(Error("test did not cancel")), 15000).unref();
            });
          }
          call.name = "read-file";
          call.arguments = JSON.stringify({ path });
        }
      }
      loaded = true;
      return new Response(
        "data: " +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "probe",
                      function: call,
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 34, completion_tokens: 16 },
          }) +
          "\n\ndata: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    throw Error("Unexpected runtime route");
  };
}
async function exercise() {
  const { chromium } = require("playwright");
  const { engineKey } = require("../dist/trace/routing");
  const live = process.env.TRACE_TEST_INSTALLED === "1";
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-models-"));
  const cwd = path.join(temp, "model-lab");
  fs.mkdirSync(cwd);
  const env = { ...process.env, HOME: temp, USERPROFILE: temp };
  const git = (...args) => execFileSync("git", args, { cwd, env });
  git("init", "-q");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "init",
  );
  const child = spawn(
    process.execPath,
    [
      ...(live ? [] : ["--require", __filename]),
      require.resolve("../dist/cli/index.js"),
      "trace",
      "--no-open",
      "--no-mcp",
      "--no-index",
      "--embedding-provider",
      "none",
      "-p",
      "ollama",
      "--llm-model",
      "primary",
      "--check",
      "node -v",
      ...(live ? ["--hub", "ollama"] : ["--manage-models"]),
    ],
    { cwd, env },
  );
  let browser;
  try {
    const url = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("Timeout starting Trace")), 40000);
      let out = "";
      child.stderr.on("data", (data) => process.stderr.write(data));
      child.on("exit", () => {
        clearTimeout(timeout);
        reject(Error("Trace stopped"));
      });
      child.stdout.on("data", (data) => {
        out += data;
        const match = out.match(/http:\/\/\S+#token=\S+/);
        if (match) {
          clearTimeout(timeout);
          resolve(match[0]);
        }
      });
    });
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1366, height: 800 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(20000);
    page.on("request", (req) => {
      if (req.postData()?.includes("PRIVATE_EVAL_LOG")) errors.push("Grader output left the browser");
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const shot = async (name) => {
      assert(
        await page
          .locator(".wb-modal")
          .evaluate(
            (n) =>
              n.scrollWidth <= n.clientWidth &&
              n.querySelector(".wb-form").scrollWidth <= n.querySelector(".wb-form").clientWidth,
          ),
      );
      if (process.env.STUDIO_SCREENSHOTS)
        await page.screenshot({ path: path.join(process.env.STUDIO_SCREENSHOTS, name + ".png") });
    };
    let roster;
    page.on("response", async (response) => {
      if (
        response.url().includes("/api/workspace") &&
        response.request().postDataJSON()?.action === "localModels" &&
        response.ok()
      )
        roster = (await response.json()).hub;
    });
    await page.goto(url);
    await button("Agent hub").click();
    await button("Local models").click();
    await page.getByText("Ollama connected", { exact: true }).waitFor();
    await page.getByLabel("Local model", { exact: true }).selectOption(model);
    if (!live) {
      await page.getByText("Ollama setup default · 4.7 GB", { exact: true }).waitFor();
      await button("Review download").click();
      await shot("model-review");
      await page.setViewportSize({ width: 320, height: 654 });
      await shot("model-review-phone");
      await page.setViewportSize({ width: 1366, height: 800 });
      await button("Confirm download").click();
      await page.getByText(/200 MB of/).waitFor();
      await shot("model-progress");
      await button("Cancel download").click();
      await page.getByText("Download cancelled", { exact: true }).waitFor();
      await button("Review download").click();
      await button("Confirm download").click();
      await page.keyboard.press("Escape");
      await button("Agent hub").click();
      await button("Local models").click();
    }
    await button("Test model").click();
    const passed = page.getByText("Tool check passed", { exact: true });
    await passed
      .or(page.locator(".model-room [role=alert]"))
      .first()
      .waitFor({ timeout: live ? 150000 : 20000 });
    if (!(await passed.isVisible()))
      throw Error(await page.locator(".model-room [role=alert]").first().textContent());
    await shot("local-model");
    if (!live) {
      await button("Try sample edit").click();
      await page.getByText("Sample edit stopped", { exact: true }).waitFor();
      assert.equal(await page.locator(".sample-result li[data-step=failed]").textContent(), "× Verify");
      await shot("sample-needs-review");
      await button("Try sample edit").click();
      await page.getByText("Sample edit passed", { exact: true }).waitFor();
      assert.equal(await page.locator(".sample-result li[data-step=passed]").count(), 3);
      assert.match(await page.locator(".sample-result").innerText(), /100 tokens/);
      assert(!fs.existsSync(path.join(cwd, "example")));
      await shot("sample-passed");
    }
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("local-model-mobile");
    assert.equal(roster.selected, "trace");
    if (!live) {
      const sending = page.waitForRequest(
        (req) => req.url().includes("/api/workspace") && req.postDataJSON()?.sample === true,
      );
      await button("Try sample edit").click();
      await sending;
      await button("Stop test").click();
      await button("Try sample edit").waitFor();
      await page.locator(".model-room [role=alert]").waitFor({ state: "hidden" });
      const drawer = page.locator(".model-grades");
      await drawer.locator("summary").click();
      const choose = (modelDigest) =>
        drawer.getByLabel("Task report").setInputFiles({
          name: "trial.json",
          mimeType: "application/json",
          buffer: Buffer.from(
            JSON.stringify({
              suite: "b".repeat(64),
              model,
              modelDigest,
              harness: "Example",
              results: [
                { id: "first", durationMs: 4800, ok: true },
                { id: "second", durationMs: 90000, ok: false, failure: "timeout", error: "PRIVATE_EVAL_LOG" },
              ],
            }),
          ),
        });
      await choose();
      await drawer.getByText(/Model digest missing/).waitFor();
      await choose("a".repeat(64));
      await drawer.getByText(/this exact model tag/).waitFor();
      await choose("e".repeat(64));
      await drawer.getByText("1 of 2 passed").waitFor();
      await drawer.getByText(/1 timed out/).waitFor();
      assert(!(await drawer.innerText()).includes("PRIVATE_EVAL_LOG"));
      await drawer.getByRole("status").scrollIntoViewIfNeeded();
      await shot("model-grades-mobile");
      await page.setViewportSize({ width: 1366, height: 840 });
      await drawer.getByRole("status").scrollIntoViewIfNeeded();
      await shot("model-grades");
      await choose("a".repeat(64));
      await drawer.getByText(/this exact model tag/).waitFor();
      assert.equal(await drawer.getByRole("status").count(), 0);
      await drawer.locator("summary").click();
      await page.setViewportSize({ width: 375, height: 812 });
      await button("Unload").click();
      await button("Release memory").click();
      await button("Unload").waitFor({ state: "hidden" });
    }
    await button("Use model").click();
    await page.setViewportSize({ width: 1366, height: 800 });
    await button("Select agent").filter({ hasText: model }).waitFor();
    await button("Agent hub").click();
    await page
      .locator(".desk-engine")
      .filter({ hasText: "primary" })
      .getByRole("button", { name: "Use" })
      .click();
    const reports = roster.engines
      .filter((e) => e.available && e.enabled)
      .flatMap((e) =>
        [1, 2, 3, 4, 5].map((i) => ({
          id: randomUUID(),
          agent: e.id,
          engineKey: engineKey(e),
          result: i === 1 && e.id !== "trace" ? "blocked" : "ready",
          tokens: 100,
          attempts: [],
          repairs: 0,
          estimated: 0,
          elapsedMs: e.id === "trace" ? 48000 : 12700,
          cost: e.id === "trace" ? 0.013 : 0,
          finished: Date.now() - i * 1000,
        })),
      );
    await page.route("**/api/workspace**", async (route) => {
      if (route.request().postDataJSON()?.action === "reports") return route.fulfill({ json: { reports } });
      await route.continue();
    });
    await button("Run task").click();
    await page.getByLabel("Goal and plan").fill("Add a regression test for the parser");
    const selector = page.locator('select[name="agent"]');
    await selector.selectOption("by:balanced");
    await page.getByLabel("Routing evidence").waitFor();
    const consent = page.getByRole("checkbox", { name: /Approve sharing for this task/ });
    await consent.waitFor();
    assert(await button("Start task").isDisabled());
    await shot("model-routing");
    await consent.check();
    assert(await button("Start task").isEnabled());
    await page.setViewportSize({ width: 375, height: 812 });
    await shot("model-routing-mobile");
    await button("Pin primary").click();
    assert.equal(await selector.inputValue(), "use:trace");
    await selector.selectOption("by:balanced");
    assert(!(await consent.isChecked()));
    assert.deepEqual(errors, []);
    console.log(
      (live ? "Installed Ollama" : "Fixture download, cancellation and retry") +
        " · probe, handoff, routing comparison, override and consent passed",
    );
  } finally {
    await browser?.close();
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill();
      await done;
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
if (require.main === module)
  exercise().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
else simulate();
