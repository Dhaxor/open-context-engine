import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StudioAccessError, TraceClient } from "./client";
class Stream extends EventTarget {
  static instances: Stream[] = [];
  url: URL;
  closed = false;
  constructor(path: string) {
    super();
    this.url = new URL(path, "http://localhost");
    Stream.instances.push(this);
  }
  send(seq: number, id: string, routeSession?: string) {
    this.dispatchEvent(
      new MessageEvent("trace", {
        data: JSON.stringify({ seq, sessionId: id, event: { type: "session", meta: { id } }, routeSession }),
      }),
    );
  }
  close() {
    this.closed = true;
  }
}
const calls: URL[] = [];
beforeEach(() => {
  Stream.instances = [];
  calls.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (path: string) => {
    calls.push(new URL(path, "http://localhost"));
    return Response.json({ files: ["a"] });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("treats an invalid or missing launch fragment as absent", () => {
  expect(TraceClient.tokenFromLocation({ hash: "#notoken=ignored" })).toBe("");
  expect(TraceClient.tokenFromLocation({ hash: "#token=%zz" })).toBe("");
  expect(TraceClient.tokenFromLocation({ hash: "#token=example%20value" })).toBe("example value");
});
it("distinguishes lost authorization from a transient registry outage", async () => {
  const client = new TraceClient("", { onEvent: vi.fn(), onConnectionChange: vi.fn() });
  for (const status of [401, 403, 503]) {
    vi.stubGlobal("fetch", async () => new Response(null, { status }));
    if (status === 503) await expect(client.sessions()).rejects.not.toBeInstanceOf(StudioAccessError);
    else await expect(client.sessions()).rejects.toBeInstanceOf(StudioAccessError);
  }
});
const setup = () => {
  const onEvent = vi.fn(),
    onScope = vi.fn();
  const client = new TraceClient("", { onEvent, onScope, onConnectionChange: vi.fn() });
  client.connect();
  return { client, onScope, onEvent, source: Stream.instances[0] };
};
it("pins the registry address even when the saved conversation has a different ID", async () => {
  const { source, client, onScope } = setup();
  const pending = client.workspace("agents");
  expect(calls).toHaveLength(0);
  source.send(0, "saved-7", "tree-1");
  await pending;
  source.send(61, "saved-7");
  expect(onScope).toHaveBeenCalledExactlyOnceWith("tree-1");
  await client.prompt("Follow up");
  await client.files("a");
  await client.workspace("save", { file: "a" });
  await client.sessions();
  expect(calls.map((u) => u.searchParams.get("session"))).toEqual([
    "tree-1",
    "tree-1",
    "tree-1",
    "tree-1",
    null,
  ]);
  source.dispatchEvent(new Event("error"));
  vi.advanceTimersByTime(501);
  const next = Stream.instances.at(-1)!;
  expect(next.url.searchParams.get("session")).toBe("tree-1");
  expect(next.url.searchParams.get("since")).toBe("61");
  expect(next.url.searchParams.get("view")).toBe("studio");
  client.stop();
});
it("cannot send a request waiting on the greeting to a different project or worktree", async () => {
  const { source, client, onEvent } = setup();
  const pending = client.prompt("Old project");
  client.switchProject(1);
  source.send(0, "old");
  expect(onEvent).not.toHaveBeenCalled();
  await expect(pending).rejects.toThrow(/connected session/);
  const files = client.files("search");
  client.switchTo("target");
  expect(await files).toEqual([]);
  Stream.instances.at(-1)!.send(0, "other-log", "target");
  await client.prompt("New project");
  expect(calls.map((u) => u.search)).toEqual(["?project=1&session=target"]);
  const old = Stream.instances.at(-1)!;
  client.switchTo(null);
  old.send(49, "other-log");
  Stream.instances.at(-1)!.send(0, "primary");
  expect(client.getCursor()).toBe(0);
  expect(client.getSessionId()).toBe("primary");
  client.stop();
});
it("fails closed on a missing greeting and clears pending listeners on shutdown", async () => {
  const { client } = setup();
  const pending = client.prompt("unconfirmed");
  vi.advanceTimersByTime(8050);
  await expect(pending).rejects.toThrow(/connected session/);
  const read = client.files("lookup");
  client.stop();
  expect(await read).toEqual([]);
  expect(calls).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});
