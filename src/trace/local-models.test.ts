import { afterEach, expect, it, vi } from "vitest";
import {
  catalogue,
  fit,
  isLocalTag,
  localSnapshot,
  modelInfo,
  ModelTransfer,
  unloadLocal,
} from "./local-models";
import { localInference } from "../core/inference-policy";
import { findPreset } from "../agent/presets";
import { AgentHub } from "./hub";
import { engineKey } from "./routing";
import { startTraceServer } from "./server";

const name = catalogue[0].name;
const entry = {
  name,
  digest: "a".repeat(64),
  size: 512000000,
  details: { parameter_size: "0.6B", quantization_level: "Q4_K_M" },
};
const tags = (...models: unknown[]) => Response.json({ models });
afterEach(() => vi.restoreAllMocks());

it("offers the exact Ollama setup model and keeps memory suggestions ordered by size", () => {
  const { model } = localInference();
  expect(model).toBe(findPreset("ollama")?.model);
  expect(catalogue.find((entry) => entry.name === model)?.size).toBe(4_700_000_000);
  expect(catalogue.every((entry, i) => !i || entry.size > catalogue[i - 1].size)).toBe(true);
});

it("keeps setup offline until enabled, and explains low-memory hosts without inventing capacity", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("offline"));
  expect((await localSnapshot(false, false)).online).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
  expect((await localSnapshot(true, false)).online).toBe(false);
  expect(fit(0, 8e9).fits).toBe(false);
  expect(fit(4e9, 7e9)).toEqual({ required: 7e9, fits: true });
  expect(fit(4e9, 6.9e9).fits).toBe(false);
});
it("filters hosted models, path-like and oversized names and omits raw templates", async () => {
  for (const id of ["../a", "registry.tld:99/x", "x:cloud", "org/y:8b-cloud", "x".repeat(161), "a\nb"])
    expect(isLocalTag(id)).toBe(false);
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(tags(entry, { name: "custom", remote_host: "host" }, { name: "y:cloud" }))
    .mockResolvedValueOnce(tags({ ...entry, size: 600000000, size_vram: 2048 }))
    .mockResolvedValueOnce(
      Response.json({
        details: {},
        capabilities: ["tools", "completion", "vision"],
        model_info: { "a.context_length": 8192 },
        template: "PRIVATE",
      }),
    );
  const snap = await localSnapshot(true, true);
  expect(snap.models).toHaveLength(1);
  expect(snap.models[0]).toMatchObject({ name, loaded: 600000000, vram: 2048, quant: "Q4_K_M" });
  expect(await modelInfo(name)).toEqual({ tools: true, chat: true, vision: true, context: 8192 });
  for (const [url, opts] of mock.mock.calls) {
    expect(String(url)).toMatch(/^http:\/\/127\.0\.0\.1:11434\/api\//);
    expect(opts?.redirect).toBe("error");
  }
});
it("retires removed tags across sessions and resets statistics on a digest change", () => {
  const shared = new Set<string>();
  const first = new AgentHub({ hub: "ollama" }, "test", shared);
  const other = new AgentHub({ hub: "ollama" }, "test", shared);
  first.syncLocal([entry]);
  other.select("ollama:" + name);
  const key = engineKey(other.current);
  other.record(other.selected, 50, 7, 2);
  expect(other.current.calls).toBe(1);
  first.syncLocal([{ ...entry, digest: "b".repeat(64) }]);
  expect(engineKey(other.current)).not.toBe(key);
  expect(other.current.calls).toBe(0);
  first.syncLocal([]);
  expect(other.current.available).toBe(false);
  expect(() => other.caller()).toThrow(/unavailable/);
  expect(() => other.select("ollama:" + name)).toThrow();
  expect(other.selected).toBe("ollama:" + name);
  expect(first.selected).toBe("trace");
});
it("prevents a renamed remote alias or a replaced local tag receiving a prompt", async () => {
  const hub = new AgentHub({ hub: "ollama" }, "test");
  hub.syncLocal([entry]);
  hub.select("ollama:" + name);
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ remote_host: "remote", details: {} }))
    .mockResolvedValueOnce(tags(entry))
    .mockResolvedValueOnce(Response.json({ details: {}, capabilities: ["tools", "completion"] }))
    .mockResolvedValueOnce(tags({ ...entry, digest: "b".repeat(64) }));
  const caller = hub.caller()!;
  await expect(caller.call([], [], "private context")).rejects.toThrow(/local/);
  await expect(caller.call([], [], "private context")).rejects.toThrow(/changed/);
  expect(JSON.stringify(fetcher.mock.calls)).not.toContain("private context");
  expect(() => new AgentHub({ agent: "ollama:x:cloud" }, "test")).toThrow(/local/);
});
it("parses fragmented progress records once per layer and verifies installation before reporting success", async () => {
  const job = new ModelTransfer();
  const encoder = new TextEncoder();
  let feed!: ReadableStreamDefaultController;
  const stream = new ReadableStream({
    start(c) {
      feed = c;
    },
  });
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(tags())
    .mockResolvedValueOnce(new Response(stream))
    .mockResolvedValueOnce(tags(entry));
  expect(() => job.start("other")).toThrow(/catalogue/);
  const start = job.start(name)!;
  expect(() => job.start(name)).toThrow(/Wait/);
  expect(() => job.cancel("wrong")).toThrow();
  feed.enqueue(encoder.encode('{"total":40,"completed":5,"digest":"a"}\n{"total":4'));
  feed.enqueue(encoder.encode('0,"completed":20,"digest":"a"}\n{"total":60,"completed":5,"digest":"b"}\n'));
  await vi.waitFor(() => expect(job.status()).toMatchObject({ received: 25, total: 100, state: "running" }));
  feed.enqueue(encoder.encode('{"status":"success"}'));
  feed.close();
  await vi.waitFor(() => expect(job.status()).toMatchObject({ state: "complete", id: start.id }));
  expect(JSON.parse(String(mock.mock.calls[1][1]?.body))).toEqual({ model: name, stream: true });
});
it("stops active transfers, rejects truncated or unconfirmed success, leaves existing tags alone", async () => {
  const transfer = new ModelTransfer();
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(tags(entry))
    .mockResolvedValueOnce(tags())
    .mockResolvedValueOnce(Response.json({ status: "pulling" }))
    .mockResolvedValueOnce(tags())
    .mockResolvedValueOnce(Response.json({ status: "success" }))
    .mockResolvedValueOnce(tags())
    .mockResolvedValueOnce(tags())
    .mockImplementationOnce(
      (_url, opts) =>
        new Promise((_r, reject) => opts?.signal?.addEventListener("abort", () => reject(Error()))),
    );
  transfer.start(name);
  await vi.waitFor(() => expect(transfer.status()?.phase).toBe("Already installed"));
  expect(mock).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 2; i++) {
    transfer.start(name);
    await vi.waitFor(() => expect(transfer.status()?.state).toBe("failed"));
  }
  const run = transfer.start(name);
  await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(8));
  transfer.cancel(run!.id);
  await vi.waitFor(() => expect(transfer.status()?.state).toBe("cancelled"));
  transfer.close();
  expect(() => transfer.start(name)).toThrow();
});
it("prices each Ollama tag before the provider fallback, including explicit zero rates", () => {
  const hub = new AgentHub({ hub: "ollama", rates: "ollama=1=3,ollama:" + name + "=0=0" }, "test");
  hub.syncLocal([entry]);
  expect(hub.price(1e6, 1e6, "ollama:" + name)).toBe(0);
  expect(hub.price(1e6, 1e6, "ollama:other")).toBe(4);
  hub.record("ollama:" + name, 100, 1000, 1000);
  expect(hub.list().engines.at(-1)).toMatchObject({ cost: 0, priced: true });
});
it("releases only the reviewed loaded version, with an empty generation and no delete", async () => {
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(tags(entry))
    .mockResolvedValueOnce(tags(entry))
    .mockResolvedValueOnce(Response.json({ details: {} }))
    .mockResolvedValueOnce(Response.json({ done: true }));
  await expect(unloadLocal(name, "f".repeat(64))).rejects.toThrow(/changed/);
  expect(mock).toHaveBeenCalledTimes(1);
  await unloadLocal(name, entry.digest);
  expect(String(mock.mock.calls.at(-1)?.[0])).toMatch(/api\/generate$/);
  expect(JSON.parse(String(mock.mock.calls.at(-1)?.[1]?.body))).toEqual({
    model: name,
    keep_alive: 0,
    stream: false,
  });
});
it("checks tool shape and arguments without executing the synthetic tool or changing sessions", async () => {
  const hub = new AgentHub({ hub: "ollama" }, "native");
  const call = vi
    .fn()
    .mockResolvedValueOnce({ toolCalls: [], text: "OK" })
    .mockResolvedValueOnce({ toolCalls: [{ name: "trace_probe", arguments: { value: 1 } }] })
    .mockResolvedValueOnce({
      toolCalls: [{ name: "trace_probe", arguments: { value: 7 } }],
      usage: { inputTokens: 2, outputTokens: 4 },
    });
  vi.spyOn(hub, "caller").mockReturnValue({ call });
  const run = () => hub.probeLocal(name, new AbortController().signal);
  await expect(run()).rejects.toThrow(/expected tool/);
  await expect(run()).rejects.toThrow(/expected tool/);
  await expect(run()).resolves.toMatchObject({ tokens: 6 });
  expect(hub.selected).toBe("trace");
});

it("does not turn renderer approvals, concurrent prompts or late decisions into native downloads", async () => {
  const transfer = new ModelTransfer();
  const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("no registry"));
  let resolve!: (approved: boolean) => void;
  const confirm = vi.fn(
    () =>
      new Promise<boolean>((done) => {
        resolve = done;
      }),
  );
  await expect(transfer.review("unlisted", undefined, confirm)).rejects.toThrow(/catalogue/);
  await expect(transfer.review(name, "https://example.test", confirm)).rejects.toThrow();
  expect(confirm).not.toHaveBeenCalled();
  const first = transfer.review(name, "http://127.0.0.1:8123", confirm);
  expect(confirm).toHaveBeenCalledWith({ name, size: catalogue[0].size, origin: "http://127.0.0.1:8123" });
  await expect(transfer.review(name, undefined, confirm)).rejects.toThrow(/Wait/);
  expect(() => transfer.start(name)).toThrow(/Wait/);
  resolve(false);
  expect(await first).toBeNull();
  const second = transfer.review(name, "http://127.0.0.1:8123", confirm);
  transfer.close();
  resolve(true);
  await expect(second).rejects.toThrow(/Wait/);
  expect(transfer.status()).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});

it("requires the trusted review callback even with a renderer approval and a management flag", async () => {
  const hub = new AgentHub({ hub: "ollama" }, "native");
  const session = { hub, workspaceTools: {}, interrupt() {} } as any;
  const review = vi.fn(async () => false);
  const api = await startTraceServer({ session, manageModels: true, reviewModelDownload: review });
  try {
    const post = (control: string, model = name) =>
      fetch("http://127.0.0.1:" + api.port + "/api/workspace", {
        method: "POST",
        headers: { Authorization: "Bearer " + api.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "modelTransfer",
          name: model,
          control,
          approved: true,
          size: 1,
          origin: "https://example.test",
        }),
      });
    expect((await post("start")).ok).toBe(false);
    expect((await post("review", "not-listed")).ok).toBe(false);
    expect(review).not.toHaveBeenCalled();
    const denied = await post("review");
    expect(denied.ok).toBe(true);
    expect(await denied.json()).toBeNull();
    expect(review).toHaveBeenCalledWith({ name, size: catalogue[0].size, origin: hub.ollama });
    expect(await (await post("status")).json()).toBeNull();
  } finally {
    await api.close();
  }
});

it("gates downloads by launch option, authenticated loopback and an explicit model review", async () => {
  for (const options of [
    { manageModels: false },
    { manageModels: true, token: "" },
    { manageModels: true },
  ]) {
    const hub = new AgentHub({ hub: "ollama" }, "native");
    const session = { hub, workspaceTools: {}, interrupt() {} } as any;
    const api = await startTraceServer({ session, ...options });
    try {
      const post = async (body: object) =>
        fetch("http://127.0.0.1:" + api.port + "/api/workspace", {
          method: "POST",
          headers: { Authorization: "Bearer " + api.token, "Content-Type": "application/json" },
          body: JSON.stringify({ action: "modelTransfer", ...body }),
        });
      const allowed = options.manageModels && !!api.token;
      expect((await post({ control: "status" })).ok).toBe(allowed);
      expect((await post({ control: "start", name })).ok).toBe(false);
      expect((await post({ control: "start", name: "custom", approved: true })).ok).toBe(false);
    } finally {
      await api.close();
    }
  }
});
