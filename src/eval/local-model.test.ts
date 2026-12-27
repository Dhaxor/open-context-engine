import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
const { identifyModel, trialOptions, waitForIdle } = require("../../eval/agent/local-model.cjs");

describe("controlled local model trials", () => {
  const endpoint = "http://127.0.0.1:8080/v1";
  afterEach(() => vi.unstubAllGlobals());
  it("defaults to a 90s single attempt and bounds both harnesses equally", () => {
    expect(trialOptions({})).toEqual({ timeoutMs: 90000, first: 0, repairs: 0 });
    expect(
      trialOptions({
        TRACE_BENCH_TIMEOUT_MS: "180000",
        TRACE_BENCH_REPAIRS: "2",
        TRACE_BENCH_FIRST: "opencode",
      }),
    ).toEqual({ timeoutMs: 180000, first: 1, repairs: 2 });
    for (const env of [
      { TRACE_BENCH_TIMEOUT_MS: "-7" },
      { TRACE_BENCH_TIMEOUT_MS: "600001" },
      { TRACE_BENCH_TIMEOUT_MS: "1e5" },
      { TRACE_BENCH_REPAIRS: "4" },
      { TRACE_BENCH_FIRST: "agent" },
    ])
      expect(() => trialOptions(env)).toThrow();
  });
  it("requires stable idle slots between attempts and refuses unusable servers", async () => {
    const states = [false, true, false, false];
    const probe = vi.fn(async () => Response.json([{ is_processing: states.shift() }]));
    vi.stubGlobal("fetch", probe);
    await expect(waitForIdle(endpoint)).resolves.toBeGreaterThan(500);
    expect(probe).toHaveBeenCalledTimes(4);
    await expect(waitForIdle(endpoint)).rejects.toThrow(/one slot/);
    vi.stubGlobal("fetch", async () => Response.json([{ is_processing: true }]));
    await expect(waitForIdle(endpoint, 30)).rejects.toThrow(/still busy/);
  });
  it("checks both Ollama inventory and remote metadata", async () => {
    const tag = { name: "small", digest: "f".repeat(64) };
    const show = { details: { format: "gguf" }, capabilities: ["tools"], remote_host: "" };
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.endsWith("/api/show") ? show : { models: [tag] }),
    );
    await expect(identifyModel(endpoint, "small")).resolves.toEqual({
      runtime: "ollama",
      digest: tag.digest,
    });
    show.remote_host = "remote";
    await expect(identifyModel(endpoint, "small")).rejects.toThrow(/local/);
    await expect(identifyModel(endpoint, "absent")).rejects.toThrow(/local/);
  });
  it("checks the served alias, GGUF file, tool support and content changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "trace-gguf-"));
    const file = join(root, "model.gguf");
    const props = {
      model_path: file,
      model_alias: "small",
      chat_template_caps: { supports_tools: true, supports_tool_calls: true },
    };
    const models = { data: [{ id: "small", owned_by: "llamacpp" }] };
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("/props") ? props : models));
    const read = () => identifyModel(endpoint, "small", file);
    try {
      writeFileSync(file, "GGUFfirst");
      const first = await read();
      expect(first.digest).toBe(createHash("sha256").update("GGUFfirst").digest("hex"));
      writeFileSync(file, "GGUFsecond");
      expect((await read()).digest).not.toBe(first.digest);
      props.model_path = join(root, "different.gguf");
      await expect(read()).rejects.toThrow(/dedicated/);
      props.model_path = file;
      await expect(identifyModel(endpoint, "other", file)).rejects.toThrow(/dedicated/);
      props.chat_template_caps.supports_tools = false;
      await expect(read()).rejects.toThrow(/dedicated/);
      props.chat_template_caps.supports_tools = true;
      writeFileSync(file, "invalid");
      await expect(read()).rejects.toThrow(/GGUF data/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
