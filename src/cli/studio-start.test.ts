import { afterEach, describe, expect, it, vi } from "vitest";
import { automaticEndpoint, chooseFirstModel, offlineOptions } from "./studio-start";
import { AgentHub } from "../trace/hub";
import { localServer } from "../core/inference-policy";
const env = { OLLAMA_BASE_URL: "http://localhost:11441" };
describe("local Studio first run", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("probes only a loopback runtime without changing explicit choices", () => {
    expect(automaticEndpoint({}, {}, env)).toBe("http://127.0.0.1:11441");
    expect(automaticEndpoint({}, {}, { OLLAMA_BASE_URL: "https://other.invalid" })).toBe(localServer);
    expect(automaticEndpoint({}, { llm: { provider: "openai" } }, env)).toBeUndefined();
    expect(automaticEndpoint({}, {}, { OPENAI_API_KEY: "fixture" })).toBeUndefined();
    for (const opt of [
      { headless: true },
      { agent: "acp" },
      { llmModel: "explicit" },
      { provider: "ollama" },
      { route: true },
      { apiKey: "example" },
      { llmBaseUrl: "http://localhost:8080/v1" },
      { host: "0.0.0.0" },
    ])
      expect(automaticEndpoint(opt, {}, env)).toBeUndefined();
    expect(automaticEndpoint({ zeroCost: true }, {}, env)).toBe(localServer);
  });
  it("checks chat, memory and tools without sending the project", async () => {
    const paths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        expect(init.redirect).toBe("error");
        expect(new Headers(init.headers).has("Authorization")).toBe(false);
        if (url.endsWith("/tags"))
          return Response.json({
            models: [
              { name: "cloud:1", size: 5e8 },
              { name: "proxy", size: 2e9, remote_model: "large" },
              { name: "too-big", size: 9e9 },
              { name: "coder:docs", size: 1.7e9 },
              { name: "code:local", size: 1e9 },
              { name: "unrelated", size: 1.8e9 },
            ],
          });
        const body = JSON.parse(String(init.body));
        expect(Object.keys(body)).toEqual(["model"]);
        paths.push(body.model);
        return Response.json({
          capabilities: body.model === "coder:docs" ? ["completion"] : ["tools", "completion", "vision"],
          details: {},
        });
      }),
    );
    const start = await chooseFirstModel(localServer, 5e9);
    expect(start.status).toMatchObject({ state: "ready", installed: 4, model: "code:local", vision: true });
    expect(paths).toEqual(["coder:docs", "code:local"]);
    expect((await chooseFirstModel(localServer, 1e9)).status).toEqual({
      state: "memory",
      installed: 4,
      memory: { free: 1e9, smallestEstimate: 3.25e9 },
    });
    expect(paths).toEqual(["coder:docs", "code:local"]);
  });
  it("does not guess how much RAM an unmeasured model will need", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ models: [{ name: "unknown" }, { name: "bad", size: -7 }] }),
    );
    vi.stubGlobal("fetch", fetch);
    const first = await chooseFirstModel(localServer, 8e9);
    expect(first.status).toEqual({ state: "memory", installed: 2, memory: { free: 8e9 } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("keeps the originally selected digest after rescanning installed models", async () => {
    const current = { name: "local", size: 513e6, digest: "a".repeat(64) };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/tags")
          ? Response.json({ models: [current] })
          : Response.json({ details: {}, capabilities: ["completion", "tools"] }),
      ),
    );
    const first = await chooseFirstModel(localServer, 5e9);
    const hub = new AgentHub(
      { firstModel: first.status, hub: "ollama", llmBaseUrl: localServer },
      "local",
      new Set(),
      "ollama",
    );
    await hub.checkFirst("trace", AbortSignal.timeout(2200));
    current.digest = "c".repeat(64);
    hub.syncLocal([current]);
    await expect(hub.checkFirst("trace", AbortSignal.timeout(2200))).rejects.toThrow(/changed/);
  });
  it("distinguishes unavailable, empty and incompatible local runtimes", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new Error())
        .mockResolvedValueOnce(Response.json({ models: [] }))
        .mockResolvedValueOnce(Response.json({ models: [{ name: "plain", size: 200 }] }))
        .mockResolvedValueOnce(Response.json({ capabilities: [], details: {} })),
    );
    for (const state of ["offline", "missing", "incompatible"])
      expect((await chooseFirstModel(localServer, 6e9)).status.state).toBe(state);
  });
  it("offline mode requires isolated checks and excludes network integrations", () => {
    const safe = { offline: true };
    offlineOptions(safe);
    expect(safe).toMatchObject({ zeroCost: true, mcp: false, sandboxShell: true });
    for (const option of [
      { github: "o/r" },
      { issueComments: true },
      { terminal: true },
      { host: "0.0.0.0" },
      { lsp: "xyz" },
      { hub: "codex" },
      { inspectApp: "http://localhost:3000" },
      { manageModels: true },
      { phonePort: "1234" },
      { acp: "trusted" },
    ])
      expect(() => offlineOptions({ ...safe, ...option })).toThrow(/Offline mode/);
  });
});
