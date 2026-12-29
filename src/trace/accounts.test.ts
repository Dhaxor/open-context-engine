import { describe, expect, it, vi, afterEach } from "vitest";
import { ProjectAccounts } from "./accounts";
import { AgentHub } from "./hub";
import { OpenAICaller } from "../agent/providers";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const available = {
  OPENAI_API_KEY: "unit-fixture",
  OPENAI_API_KEY_TRACE_STUDIO: "second-stand-in",
  OTHER_KEY: "never",
  GEMINI_API_KEY: "local-test-fixture",
};
describe("Project accounts", () => {
  it("keeps credential references on the host and binds opt-in to the reviewed model and project", async () => {
    const accounts = new ProjectAccounts(true, false, available);
    const first = new AgentHub({}, "trace", undefined, "ollama", accounts);
    const next = new AgentHub({}, "trace", undefined, "ollama", accounts);
    const outside = new AgentHub(
      {},
      "trace",
      undefined,
      "ollama",
      new ProjectAccounts(true, false, available),
    );
    const list = accounts.list();
    const item = list.choices.find((c) => c.id === "account:openai:studio")!;
    expect(item).toMatchObject({ available: true, connected: false });
    expect(JSON.stringify(list)).not.toMatch(/unit-fixture|second-stand-in|OTHER_KEY|local-test-fixture/);
    expect(list.choices.find((c) => c.provider === "google")?.source).toBe("GEMINI_API_KEY");
    const change = { id: item.id, model: item.model, confirm: true, action: "enable" };
    for (const invalid of [
      { confirm: false },
      { model: "another" },
      { id: "account:anywhere" },
      { token: "not-accepted" },
    ])
      expect(() => accounts.change({ ...change, ...invalid })).toThrow();
    accounts.change(change);
    expect(next.list().engines.find((e) => e.id === item.id)?.available).toBe(true);
    expect(outside.list().engines.find((e) => e.id === item.id)).toBeUndefined();
    first.select(item.id);
    const active = first.caller()!;
    const network = vi.spyOn(OpenAICaller.prototype, "call").mockResolvedValue({ text: "ok", toolCalls: [] });
    await active.call([], [], "prompt");
    expect(network).toHaveBeenCalledTimes(1);
    accounts.change({ ...change, action: "disconnect" });
    expect(() => first.caller()).toThrow();
    accounts.change(change);
    await expect(active.call([], [], "prompt")).rejects.toThrow(/disconnect/);
    expect(network).toHaveBeenCalledTimes(1);
  });
  it("retains preset discovery but withholds named profiles unless explicitly enabled", () => {
    for (const [allow, zero] of [
      [false, false],
      [true, true],
    ]) {
      const accounts = new ProjectAccounts(allow, zero, available);
      const { choices } = accounts.list();
      expect(choices.some((c) => c.available || c.source.includes("TRACE_STUDIO"))).toBe(false);
      const item = choices.find((c) => c.provider === "openai")!;
      expect(() =>
        accounts.change({ id: item.id, model: item.model, confirm: true, action: "enable" }),
      ).toThrow();
    }
  });
  it("permits loopback llama.cpp under $0 and disables a caller if its model disappears", async () => {
    const accounts = new ProjectAccounts(false, true, {});
    const mock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: "demo.gguf" }, { id: "hosted:cloud" }, { id: "bad name" }] }),
      )
      .mockResolvedValueOnce(Response.json({ data: [] }));
    vi.stubGlobal("fetch", mock);
    await expect(accounts.scanLocal("https://example.org")).rejects.toThrow(/local/);
    expect(mock).not.toHaveBeenCalled();
    const list = await accounts.scanLocal();
    expect(mock).toHaveBeenCalledWith(
      "http://127.0.0.1:8080/v1/models",
      expect.objectContaining({ redirect: "error" }),
    );
    const options = list.choices.filter((c) => c.available);
    expect(options).toHaveLength(1);
    const { id, model } = options[0];
    accounts.change({ id, model, confirm: true, action: "enable" });
    const hub = new AgentHub({ zeroCost: true }, "trace", undefined, "ollama", accounts);
    hub.select(id);
    expect(hub.price(100, 10)).toBe(0);
    const caller = hub.caller()!;
    await accounts.scanLocal();
    await expect(caller.call([], [], "hello")).rejects.toThrow(/disconnected/);
    expect(() => hub.select(id)).toThrow();
  });
});
