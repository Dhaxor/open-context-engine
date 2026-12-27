import { it, expect, vi, afterEach } from "vitest";
import { ContextAgent } from "./agent";
import { AnthropicCaller, GoogleCaller } from "./providers";
import { checkReferences, referenceTarget, referenceParts, type ReferenceFile } from "./references";
import { ReferenceGate } from "../trace/reference-gate";

const png: ReferenceFile = {
  mime: "image/png",
  name: "design.png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAFAgH/5PchWQAAAABJRU5ErkJggg==",
};
const pdf: ReferenceFile = {
  mime: "application/pdf",
  name: "design.pdf",
  data: btoa("%PDF-1.5\nfixture\n%%EOF"),
};
const md: ReferenceFile = { name: "design.md", mime: "text/plain", data: "reference-marker" };
const vision = referenceTarget("openai", "gpt-4.1", "https://example.test/api/");
const text = referenceTarget("ollama", "llama3.1", "http://localhost:11434/v1");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("guards input size, filename, content and accepted model capabilities", () => {
  expect(referenceTarget("custom", "gpt-4o", "https://example.test/private?secret=abc")).toEqual({
    provider: "custom",
    model: "gpt-4o",
    origin: "https://example.test",
    images: false,
    pdf: false,
  });
  expect(() => referenceTarget("google", "gemini-3-pro", "https://user@example.test")).toThrow();
  expect(checkReferences([md], text)).toEqual([md]);
  expect(checkReferences([md, png, pdf], vision)).toEqual([md, png, pdf]);
  expect(() => checkReferences([png], text)).toThrow(/Image/);
  expect(() => checkReferences([pdf], referenceTarget("ollama", "llava:7b", "http://localhost/"))).toThrow(
    /PDF/,
  );
  for (const input of [
    null,
    [],
    [null],
    [md, md],
    [md, png, pdf, md, png],
    [{ ...md, data: "😀".repeat(16385) }],
    [{ ...png, data: "not encoded" }],
    [{ ...pdf, data: png.data }],
    [{ ...md, data: "some\0file" }],
    [{ ...md, mime: "image/svg+xml" }],
    [{ ...md, name: "a.pdf" }],
    ...[".env.md", "secrets.json", "credentials.json", "../private.md", "bad\n.md", "x\u202etxt.md"].map(
      (name) => [{ ...md, name }],
    ),
  ])
    expect(() => checkReferences(input, vision)).toThrow();
  const big = { ...pdf, data: btoa("%PDF-1.5\n" + "a".repeat(1120000) + "%%EOF") };
  expect(() => checkReferences([big, { ...big, name: "extra.pdf" }], vision)).toThrow(/2 MiB/);
});
it("requires a single-use approval tied to a model, session and current conversation", () => {
  const gate = new ReferenceGate();
  let cursor = 3;
  let target = vision;
  const session = { cursor: () => cursor, referenceTarget: () => target };
  const prepare = () => ({ ticket: gate.review(session).ticket, files: [md], text: "Read this" });
  const ok = prepare();
  expect(() => gate.consume({ ...session }, ok)).toThrow();
  expect(gate.consume(session, ok)).toEqual({ text: "Read this", files: [md] });
  expect(() => gate.consume(session, ok)).toThrow();
  const stale = prepare();
  cursor++;
  expect(() => gate.consume(session, stale)).toThrow();
  const switched = prepare();
  target = text;
  expect(() => gate.consume(session, switched)).toThrow();
  for (const command of ["", " /mode", "!echo hello", "x".repeat(32001)])
    expect(() => gate.consume(session, { ...prepare(), text: command })).toThrow();
  const old = prepare();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300001);
  expect(() => gate.consume(session, old)).toThrow();
});
it("uses inline format for each adapter and leaves prior messages unchanged", async () => {
  const bodies: any[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    expect(init.redirect).toBe("error");
    return new Response("data: {}\n\n", { status: 200 });
  });
  const messages = [
    { role: "user" as const, content: "prior" },
    { role: "assistant" as const, content: "done" },
    { role: "user" as const, content: "inspect" },
  ];
  for (const adapter of [new AnthropicCaller("model", ""), new GoogleCaller("model", "")])
    await adapter.call(messages, [], "", undefined, undefined, [png, pdf, md]);
  expect(bodies[0].messages[0].content).toBe("prior");
  expect(bodies[0].messages[2].content).toEqual(
    expect.arrayContaining([
      { type: "image", source: { type: "base64", media_type: "image/png", data: png.data } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf.data } },
    ]),
  );
  expect(bodies[1].contents[2].parts).toEqual(
    expect.arrayContaining([
      { inlineData: { mimeType: png.mime, data: png.data } },
      { inlineData: { mimeType: pdf.mime, data: pdf.data } },
    ]),
  );
  expect(JSON.stringify(messages)).not.toContain("design");
  expect(referenceParts("openai", "read", [pdf])).toContainEqual({
    type: "file",
    file: { filename: pdf.name, file_data: "data:application/pdf;base64," + pdf.data },
  });
  expect(typeof referenceParts("openai", "read", [md])).toBe("string");
});
it("attaches only to the first inference, never the tool follow-up, audit, transcript or next user turn", async () => {
  const requests: string[] = [],
    audit: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: any) => {
    requests.push(init.body);
    const call = requests.length === 1;
    const delta = call
      ? {
          tool_calls: [
            { id: "one", index: 0, type: "function", function: { name: "look", arguments: "{}" } },
          ],
        }
      : { content: "done" };
    const event = { choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] };
    return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const agent = new ContextAgent({
    provider: "ollama",
    model: "llava:7b",
    tools: [{ name: "look", description: "test", parameters: {}, handler: async () => "OK" }],
    audit: { log: (...args: unknown[]) => audit.push(args) } as any,
  });
  await agent.run("compare", { references: [md, png] });
  await agent.run("what changed?");
  expect(requests).toHaveLength(3);
  expect(JSON.parse(requests[0]).messages.at(-1).content).toContainEqual({
    type: "image_url",
    image_url: { url: "data:image/png;base64," + png.data },
  });
  expect(requests[0]).toContain(md.data);
  for (const marker of [md.name, md.data, png.name, png.data]) {
    expect(JSON.stringify([requests.slice(1), audit, agent.getMessages()])).not.toContain(marker);
  }
});
it("fails before sending with a routed or delegated caller", async () => {
  const agent = new ContextAgent({ provider: "ollama", model: "llava", tools: [] });
  const fake = { call: vi.fn() };
  await expect(agent.run("look", { caller: fake, references: [md] })).rejects.toThrow(/native/);
  expect(fake.call).not.toHaveBeenCalled();
  const routed = new ContextAgent({ provider: "ollama", model: "llava", tools: [], router: {} as any });
  expect(() => routed.referenceTarget()).toThrow(/routing/);
});
it("does not retry an upload or report a provider error echo", async () => {
  const fetch = vi.fn(async () => new Response(md.data, { status: 500 }));
  vi.stubGlobal("fetch", fetch);
  const agent = new ContextAgent({ provider: "ollama", model: "llava", tools: [], maxRetries: 3 });
  await expect(agent.run("look", { references: [md] })).rejects.toThrow(
    /model request with references failed/,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(agent.getMessages())).not.toContain(md.data);
});
it("respects live local model capabilities over a familiar vision model name", async () => {
  const probe = vi.fn(async () => Response.json({ capabilities: ["completion"] }));
  vi.stubGlobal("fetch", probe);
  const agent = new ContextAgent({
    provider: "ollama",
    model: "llava",
    baseUrl: "http://127.0.0.1:11434",
    tools: [],
  });
  expect(agent.referenceTarget().images).toBe(true);
  await agent.inspectReferenceTarget();
  expect(agent.referenceTarget()).toMatchObject({ reported: true, images: false });
  await expect(agent.run("look", { references: [png] })).rejects.toThrow(/Image input/);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledWith(
    "http://127.0.0.1:11434/api/show",
    expect.objectContaining({ redirect: "error", body: '{"model":"llava"}' }),
  );
});
it("does not probe remote endpoints or redirect a capability query", async () => {
  const probe = vi.fn(async () => new Response("", { status: 404 }));
  vi.stubGlobal("fetch", probe);
  const remote = new ContextAgent({
    provider: "ollama",
    model: "custom-vision",
    baseUrl: "https://proxy.example.test",
    tools: [],
  });
  await remote.inspectReferenceTarget();
  expect(probe).not.toHaveBeenCalled();
  const local = new ContextAgent({
    provider: "ollama",
    model: "unknown",
    baseUrl: "http://localhost:11434",
    tools: [],
  });
  await local.inspectReferenceTarget();
  expect(local.referenceTarget().images).toBe(false);
  expect(probe).toHaveBeenCalledTimes(1);
});
