import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { once } from "node:events";
import { connect } from "node:net";
import { startTraceServer, type TraceServer } from "./server";
import { SessionRegistry } from "./registry";
import type { TraceSession } from "./session";
import type { TraceEnvelope, TraceEvent } from "./protocol";
import { observeTrace, optionalScopes, type ObservationScope } from "./scoped-observer";

function fixture(id: string) {
  const watchers = new Set<(e: TraceEnvelope) => void>();
  let seq = 0;
  const session = {
    cursor: () => seq,
    interrupt() {},
    isRunning: () => false,
    getPhase: () => "idle",
    meta: () => ({ id, title: "private-title", workspace: "private-folder", turn: 1 }),
    subscribe(fn: (e: TraceEnvelope) => void, since?: number) {
      expect(since).toBe(seq);
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
  } as unknown as TraceSession;
  const registry = new SessionRegistry({
    build: async () => {
      throw Error("unused");
    },
  });
  registry.adopt(
    id,
    { session, close: async () => {} },
    { title: "private-branch", workspace: "private-folder", branch: "main" },
  );
  return {
    registry,
    session,
    watchers,
    emit(event: TraceEvent) {
      for (const fn of watchers)
        fn({ sessionId: id, agentId: "private-worker", ts: "private-time", seq: ++seq, event });
    },
  };
}
let server: TraceServer;
let a: ReturnType<typeof fixture>, b: typeof a;
beforeEach(async () => {
  a = fixture("a");
  b = fixture("b");
  server = await startTraceServer({ ...a, projects: [a, b] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
});
function request(change?: unknown, project = 0, auth = true) {
  return fetch("http://127.0.0.1:" + server.port + "/api/workspace?project=" + project, {
    method: "POST",
    headers: auth ? { Authorization: "Bearer " + server.token } : {},
    body: JSON.stringify({ action: "observer", change }),
  });
}
async function manage(change?: unknown, project = 0) {
  const res = await request(change, project);
  const body = await res.json();
  expect(res.status, body.error).toBe(200);
  return body;
}
const listen = { op: "listen", session: "a" };
async function pair(scopes: readonly ObservationScope[] = optionalScopes) {
  const opened = await manage(listen);
  const stream = observeTrace({
    port: opened.port,
    name: "Build monitor",
    scopes,
    signal: AbortSignal.timeout(5000),
  });
  const first = (await stream.next()).value;
  expect(first).toMatchObject({ type: "pending", code: expect.stringMatching(/^\d{6}$/) });
  const pending = await manage();
  expect(pending).toMatchObject({ state: "pending", session: "a", requested: scopes, code: first.code });
  expect(pending.ticket).not.toBe(opened.ticket);
  return {
    stream,
    pending,
    opened,
    grant: { op: "approve", ticket: pending.ticket, shared: scopes, minutes: 5 },
  };
}
describe("scoped local observations", () => {
  it("isolates projects, shares only the selected metrics and closes on revoke", async () => {
    const { stream, grant } = await pair();
    expect(await manage(undefined, 1)).toEqual({ state: "off" });
    expect((await request(grant, 1)).status).toBe(409);
    a.emit({ type: "usage", usage: { inputTokens: 88, outputTokens: 41 } });
    const active = await manage({ ...grant, shared: ["usage", "retrieval"] });
    expect(active.state).toBe("active");
    expect((await stream.next()).value).toEqual({
      type: "connected",
      expiresAt: active.expiresAt,
      scopes: ["usage", "retrieval"],
    });
    expect((await stream.next()).value).toEqual({ type: "status", phase: "idle", turn: 1 });
    b.emit({ type: "usage", usage: { inputTokens: 555, outputTokens: 1 } });
    a.emit({ type: "text", text: "private output" });
    a.emit({ type: "turn_start", turn: 1, prompt: "private request" });
    a.emit({ type: "tool_result", id: "private", name: "private", ok: true, result: "private", chars: 12 });
    a.emit({
      type: "checkpoint",
      checkpoint: { label: "private", turn: 1, filesTouched: 50, restorable: true } as any,
    });
    a.emit({ type: "usage", usage: { inputTokens: "private", outputTokens: 10 } as any });
    a.emit({ type: "usage", usage: { inputTokens: 77, outputTokens: 10, extra: "private" } as any });
    a.emit({
      type: "retrieval",
      trace: {
        query: "private",
        chunks: [{ path: "private" }],
        droppedChunks: 2,
        graphAdded: 3,
        durationMs: 1.5,
      } as any,
    });
    expect((await stream.next()).value).toEqual({ type: "status", phase: "idle", turn: 1 });
    expect((await stream.next()).value).toEqual({ type: "usage", inputTokens: 77, outputTokens: 10 });
    expect((await stream.next()).value).toEqual({
      type: "retrieval",
      hits: 1,
      dropped: 2,
      graphAdded: 3,
      ms: 1.5,
    });
    expect((await request(grant)).status).toBe(409);
    expect(await manage({ op: "stop", ticket: active.ticket })).toEqual({ state: "off" });
    expect(a.watchers.size).toBe(0);
    a.emit({ type: "usage", usage: { inputTokens: 55, outputTokens: 33 } });
    expect((await stream.next()).value).toEqual({ type: "closed", reason: "revoked" });
    expect((await stream.next()).done).toBe(true);
  });
  it("rejects stale or expanded grants, a reused port and requests without operator authentication", async () => {
    expect((await request(listen, 0, false)).status).toBe(401);
    expect((await request({ ...listen, session: "b" })).status).toBe(409);
    const { stream, grant, opened, pending } = await pair(["tools"]);
    await expect(observeTrace({ name: "other", port: opened.port }).next()).rejects.toThrow();
    for (const bad of [
      listen,
      { ...grant, shared: ["usage"] },
      { ...grant, shared: ["tools", "tools"] },
      { ...grant, ticket: opened.ticket },
      { ...grant, minutes: 61 },
    ]) {
      expect((await request(bad)).status).toBe(409);
    }
    await manage({ op: "stop", ticket: pending.ticket });
    expect((await stream.next()).value).toEqual({ type: "closed", reason: "declined" });
    expect((await request(grant)).status).toBe(409);
    expect(a.watchers.size).toBe(0);
  });
  it("sends checkpoint and tool summaries without labels, commands or content", async () => {
    const { stream, grant } = await pair(["checkpoints", "tools"]);
    await manage(grant);
    await stream.next();
    await stream.next();
    a.emit({
      type: "tool_result",
      id: "private",
      name: "private",
      ms: 5,
      ok: false,
      result: "private",
      chars: 555,
    });
    a.emit({
      type: "checkpoint",
      checkpoint: { label: "private", hash: "private", turn: 2, filesTouched: 3, restorable: false } as any,
    });
    expect((await stream.next()).value).toEqual({ type: "tools", ms: 5, ok: false });
    expect((await stream.next()).value).toEqual({
      type: "checkpoints",
      turn: 2,
      files: 3,
      restorable: false,
    });
    await stream.return(undefined);
    await vi.waitFor(() => expect(a.watchers.size).toBe(0));
  });
  it.each(["reset", "replace", "expiry", "shutdown"])("terminates a live grant on %s", async (way) => {
    const { stream, grant } = await pair([]);
    const active = await manage(grant);
    await stream.next();
    await stream.next();
    if (way === "reset") a.emit({ type: "cleared" });
    if (way === "replace")
      a.registry.replace("a", { id: "a", handle: { session: fixture("a").session, close: async () => {} } });
    if (way === "expiry") {
      vi.spyOn(Date, "now").mockReturnValue(active.expiresAt);
      a.emit({ type: "phase", phase: "thinking" });
    }
    if (way === "shutdown") await server.close();
    expect((await stream.next()).value).toEqual({
      type: "closed",
      reason: way === "expiry" ? "expired" : way === "shutdown" ? "shutdown" : "session-ended",
    });
    expect(a.watchers.size).toBe(0);
  });
  it("expires pending requests and refuses malformed or extra client commands", async () => {
    const announce = await manage(listen);
    for (const invalid of [
      "GET / HTTP/1.0\n",
      "a".repeat(513),
      JSON.stringify({ protocol: "trace.observe/1", name: "Other", scopes: ["prompt"] }) + "\n",
    ]) {
      const client = connect(announce.port, "127.0.0.1");
      const done = once(client, "close");
      client.write(invalid);
      await done;
      expect((await manage()).state).toBe("listening");
    }
    const stream = observeTrace({ name: "Test", port: announce.port });
    await stream.next();
    const pending = await manage();
    vi.spyOn(Date, "now").mockReturnValue(pending.expiresAt + 1);
    expect((await request({ op: "approve", ticket: pending.ticket, shared: [], minutes: 5 })).status).toBe(
      409,
    );
    expect((await stream.next()).value).toEqual({ type: "closed", reason: "expired" });
  });
  it("drops a partial connection on expiry and allows a fresh invite", async () => {
    const l = await manage(listen);
    const socket = connect(l.port, "127.0.0.1");
    await once(socket, "connect");
    const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    let reset: string | undefined;
    socket.on("error", (err: NodeJS.ErrnoException) => {
      reset = err.code;
    });
    socket.write("{");
    const clock = vi.spyOn(Date, "now").mockReturnValue(l.expiresAt + 1);
    expect(await manage()).toEqual({ state: "off" });
    clock.mockRestore();
    await ended;
    if (reset) expect(reset).toBe("ECONNRESET");
    const newer = await manage(listen);
    expect(newer.ticket).not.toBe(l.ticket);
    expect((await request({ op: "stop", ticket: l.ticket })).status).toBe(409);
    expect((await manage()).state).toBe("listening");
  });
  it("never processes input from a connected observer as a Studio action", async () => {
    const { port } = await manage(listen);
    const socket = connect(port, "127.0.0.1");
    socket.write(JSON.stringify({ protocol: "trace.observe/1", name: "Widget", scopes: [] }) + "\n");
    await once(socket, "data");
    const pending = await manage();
    await manage({ op: "approve", ticket: pending.ticket, minutes: 5, shared: [] });
    const closed = once(socket, "close");
    socket.resume();
    socket.write(JSON.stringify({ action: "prompt", message: "hello" }) + "\n");
    await closed;
    await vi.waitFor(() => expect(a.watchers.size).toBe(0));
    expect(await manage()).toEqual({ state: "off" });
  });
  it("aborts an idle stream without leaving the session subscribed", async () => {
    const { port } = await manage(listen);
    const ctrl = new AbortController();
    const stream = observeTrace({ port, name: "Demo", signal: ctrl.signal });
    await stream.next();
    const reading = stream.next();
    ctrl.abort();
    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(a.watchers.size).toBe(0));
  });
  it("disables pairing on a server without authentication", async () => {
    await server.close();
    server = await startTraceServer({ session: a.session, token: "" });
    expect((await request(listen)).status).toBe(403);
  });
});
