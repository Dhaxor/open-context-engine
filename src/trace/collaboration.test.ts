import { describe, it, expect, vi, afterEach } from "vitest";
import { Collaboration } from "./collaboration";
import type { TraceSession } from "./session";
import type { SessionRegistry } from "./registry";

const origin = "https://trace.example";
const brief = "Preserve the offline cache on restart.";
const request = { op: "invite", brief };
function setup() {
  const room = new Collaboration(origin);
  const trace = {
    meta: () => ({ id: "main", turn: 2, title: "Never reveal" }),
    pendingApproval: () => ["secret token"],
    isRunning: () => true,
  } as unknown as TraceSession;
  const registry = {
    get: (id: string) => (id === "main" ? trace : undefined),
    tasks: {
      list: () => [
        {
          session: "main",
          attached: true,
          stage: "ready",
          checks: [{ passed: true, output: "Never reveal" }],
        },
      ],
    },
  } as unknown as SessionRegistry;
  const act = (change: any) => room.manage(registry, trace, change) as any;
  const start = act(request);
  const invite = new URL(start.url).hash.slice(6);
  const owner = (op: string, change: any = {}) => act({ op, ticket: start.ticket, ...change });
  const join = (name = "Robin") => room.guest("/pair/join", "", { invite, name }) as [number, any];
  const [code, gate] = join();
  expect(code).toBe(200);
  const guest = (op: string, payload: any = {}) =>
    room.guest("/pair/" + op, gate.key, payload) as [number, any];
  const admit = () => owner("approve", { code: gate.code });
  return { room, trace, registry, start, invite, owner, join, gate, guest, admit, act };
}
const proposal = { kind: "proposal", text: "Exercise the offline path twice.", version: 0 };
afterEach(() => vi.useRealTimers());
describe("session collaboration", () => {
  it("keeps a fresh brief private until the host verifies the guest's code", () => {
    const { room, owner, gate, guest, join, admit, invite, start } = setup();
    try {
      expect(gate).not.toHaveProperty("brief");
      expect(owner("state")).not.toHaveProperty("code");
      expect(join()[0]).toBe(403);
      expect(guest("post", proposal)[0]).toBe(403);
      expect(() => owner("approve", { code: "000000" })).toThrow(/codes differ/);
      expect(admit()).toMatchObject({ state: "active", brief, work: { stage: "ready", passed: 1 } });
      const view = guest("state")[1];
      expect(view).toMatchObject({ turn: 2, phase: "waiting", name: "Robin", version: 0, messages: [] });
      for (const value of [start.ticket, gate.code, gate.key, invite, "Never reveal", "secret token"])
        expect(JSON.stringify(view)).not.toContain(value);
    } finally {
      room.close();
    }
  });
  it("shares discussion and versioned drafts, never a tool or send action", () => {
    const { room, guest, owner, admit } = setup();
    try {
      admit();
      for (const op of ["send", "approve", "mark", "stop", "prompt", "exec", "files"])
        expect(guest(op)[0]).toBe(404);
      for (const input of [
        { ...proposal, text: "password=redacted" },
        { ...proposal, text: "a\nb" },
        { ...proposal, by: "host" },
        { ...proposal, kind: "approve" },
      ])
        expect(guest("post", input)[0]).toBe(409);
      expect(guest("post", proposal)[0]).toBe(200);
      expect(guest("post", proposal)[0]).toBe(409);
      expect(() => owner("mark", { version: 0, number: 1, decision: "drafted" })).toThrow(/changed/);
      owner("post", { payload: { version: 1, kind: "note", text: "I will review it." } });
      const result = owner("mark", { version: 2, number: 1, decision: "drafted" });
      expect(guest("state")[1].messages).toEqual(result.messages);
      expect(result.messages[0]).toMatchObject({ by: "guest", decision: "drafted" });
      expect(result.messages[1]).toMatchObject({ by: "host" });
      expect(() => owner("mark", { version: 3, number: 1, decision: "dismissed" })).toThrow();
      expect(guest("leave")[0]).toBe(200);
      expect(() => owner("state")).toThrow(/ended/);
    } finally {
      room.close();
    }
  });
  it("expires a room when a session stack changes, the guest leaves, the host goes away or time runs out", () => {
    vi.useFakeTimers();
    for (const kind of ["replace", "leave", "idle", "end", "lease"]) {
      const { room, registry, owner, guest, admit } = setup();
      admit();
      if (kind === "replace") registry.get = () => undefined;
      if (kind === "leave") guest("leave");
      if (kind === "idle") vi.advanceTimersByTime(90_001);
      if (kind === "end") owner("stop");
      if (kind === "lease") {
        for (let i = 0; i < 14; i++) {
          vi.advanceTimersByTime(60_000);
          owner("state");
          guest("state");
        }
        vi.advanceTimersByTime(60_000);
      }
      expect(guest("state")[0]).toBe(401);
      expect(vi.getTimerCount()).toBe(0);
      room.close();
    }
  });
  it("binds the invitation to one browser and caps bad code attempts and messages", () => {
    const { room, act, owner, guest } = setup();
    expect(() => act(request)).toThrow(/existing/);
    expect(() => act({ op: "state", ticket: "wrong" })).toThrow();
    for (let i = 0; i < 3; i++) expect(() => owner("approve", { code: "000000" })).toThrow();
    expect(guest("state")[0]).toBe(401);
    expect(() => act({ op: "invite", brief: "bearer placeholder" })).toThrow();
    room.close();
    const second = setup();
    second.admit();
    for (let i = 0; i < 50; i++) expect(second.guest("post", { ...proposal, version: i })[0]).toBe(200);
    expect(second.guest("post", { ...proposal, version: 50 })[0]).toBe(409);
    second.room.close();
  });
});
