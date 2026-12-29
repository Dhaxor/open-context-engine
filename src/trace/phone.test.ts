import { it, expect, beforeEach, afterEach, vi } from "vitest";
import { PhoneAccess, phoneConfig } from "./phone";
import type { TraceSession } from "./session";
import type { TraceEnvelope, TraceEvent, PendingApproval } from "./protocol";
import type { SessionRegistry } from "./registry";
const target = () => {
  const events = new Set<(e: TraceEnvelope) => void>();
  const pending = new Set<string>();
  const watch = new Set<() => void>();
  const doc = { text: "const age = 7;", editable: true, revision: "original" };
  const approve = vi.fn((id: string, _decision: string) => pending.delete(id));
  const trace = {
    workspaceTools: { document: () => doc, gitPathAllowed: (path: string) => path !== "blocked.ts" },
    meta: () => ({ id: "internal", turn: 2, title: "private-title", workspace: "private-folder" }),
    cursor: () => 83,
    getPhase: () => "thinking",
    subscribe: (f: (e: TraceEnvelope) => void, since: number) => {
      expect(since).toBe(83);
      events.add(f);
      return () => events.delete(f);
    },
    approve,
    pendingApproval: () => [...pending],
  } as unknown as TraceSession;
  let selected = true;
  const registry = {
    get: (id: string) => (selected && id === "entry" ? trace : undefined),
    onChange: (fn: () => void) => {
      watch.add(fn);
      return () => watch.delete(fn);
    },
  } as unknown as SessionRegistry;
  return {
    trace,
    registry,
    project: 0,
    session: "entry",
    events,
    watch,
    approve,
    pending,
    doc,
    replace() {
      selected = false;
      for (const f of watch) f();
    },
    emit(event: TraceEvent, agentId?: string) {
      if (event.type === "approval_request") pending.add(event.request.id);
      for (const fn of events) fn({ event, agentId, sessionId: "private-session", seq: 1, ts: "" });
    },
  };
};
let t: ReturnType<typeof target>, phone: PhoneAccess;
beforeEach(() => {
  vi.useFakeTimers();
  t = target();
  phone = new PhoneAccess("https://phone.example");
});
afterEach(() => {
  phone.close();
  vi.useRealTimers();
});
function invite() {
  const p = phone.manage(t, { op: "invite", session: "entry" });
  if (p.state !== "inviting") throw Error();
  return new URL(p.url).hash.slice(8);
}
function grant(edits = false, answers = false) {
  const joined = phone.join(invite(), "My phone")!;
  const p = phone.view();
  if (p.state !== "pending") throw Error();
  expect(joined.code).toEqual(p.code);
  const a = phone.manage(t, { op: "approve", ticket: p.ticket, edits, answers, minutes: 5 });
  if (a.state !== "active") throw Error();
  return { key: joined.key, ticket: a.ticket };
}
function edit(id = "request", path = "main.ts", values = {}): PendingApproval {
  return {
    id,
    kind: "edit",
    title: "edit " + path,
    risk: 0.2,
    preview: "never share preview",
    call: {
      id: "call",
      name: "str-replace",
      arguments: { path, old_str: "age = 7", new_str: "age = 8", ...values },
    },
  };
}
function request(r: PendingApproval) {
  t.emit({ type: "approval_request", request: r });
}
function snapshot(key: string) {
  const p = phone.read(key);
  if (p?.state !== "active") throw Error();
  return p;
}
it("lets a read-only device return after a long background interval, but never extends edit or response access", () => {
  const joined = phone.join(invite(), "Pocket")!;
  const pending = phone.view();
  if (pending.state !== "pending") throw Error();
  const change = {
    op: "approve" as const,
    ticket: pending.ticket,
    minutes: 5,
    monitor: true,
    edits: false,
    answers: false,
  };
  expect(() => phone.manage(t, { ...change, edits: true })).toThrow(/original session/);
  expect(() => phone.manage(t, { ...change, answers: true })).toThrow(/original session/);
  expect(() => phone.manage(t, { ...change, monitor: 1 as any })).toThrow();
  expect(phone.manage(t, change)).toMatchObject({ state: "active", monitor: true });
  vi.advanceTimersByTime(290000);
  request(edit());
  expect(phone.read(joined.key)).toMatchObject({
    state: "active",
    desktop: true,
    edits: false,
    answers: false,
    monitor: true,
  });
  expect(phone.decide(joined.key, "request", "allow")).toBe(false);
  vi.advanceTimersByTime(10000);
  expect(phone.read(joined.key)).toBeUndefined();
  expect(phone.state().state).toBe("off");
});
it("reports check counts for the paired task only, without leaking check output or stale verdicts", () => {
  const { key } = grant();
  const task = {
    session: "entry",
    stage: "ready",
    attached: true,
    awaitingCriteria: true,
    title: "private",
    checks: [
      { name: "private", passed: true, output: "sensitive" },
      { name: "private", passed: false, output: "sensitive" },
    ],
  };
  Object.defineProperty(t.registry, "tasks", {
    value: { list: () => [{ ...task, session: "other", stage: "blocked" }, task] },
  });
  expect(snapshot(key).work).toEqual({ stage: "ready", passed: 1, failed: 1, needsReview: true });
  expect(JSON.stringify(snapshot(key))).not.toMatch(/private|sensitive|entry|other/);
  task.stage = "repairing";
  expect(snapshot(key).work).toMatchObject({ passed: 0, failed: 0 });
  task.attached = false;
  expect(snapshot(key).work).toBeUndefined();
});

it("requires a separate, unprivileged port and restricts remote origins to bare HTTPS", () => {
  expect(phoneConfig("8877")).toEqual({ port: 8877, origin: "http://127.0.0.1:8877" });
  expect(phoneConfig(8888, "https://my.example:3456/").origin).toBe("https://my.example:3456");
  for (const origin of [
    "http://my.example",
    "data:,a",
    "https://a.example/page",
    "https://a.example#fragment",
    "https://name@a.example",
    "https://a.example?field",
  ])
    expect(() => phoneConfig(8888, origin)).toThrow();
  for (const port of [0, -1, "1e4", 1023, 65536, undefined]) expect(() => phoneConfig(port)).toThrow();
});
it("cannot consume the invitation twice or approve from a sibling session", () => {
  const secret = invite();
  expect(phone.join(secret, "\n")).toBeUndefined();
  const joined = phone.join(secret, "Phone")!;
  expect(phone.join(secret, "Other")).toBeUndefined();
  expect(phone.read(secret)).toBeUndefined();
  expect(phone.read(joined.key)).toEqual({ state: "pending", until: joined.until, code: joined.code });
  const p = phone.view();
  if (p.state !== "pending") throw Error();
  const action = { op: "approve" as const, ticket: p.ticket, answers: true, edits: true, minutes: 15 };
  expect(() => phone.manage(target(), action)).toThrow();
  expect(() => phone.manage({ ...t, project: 1 }, action)).toThrow();
  expect(() => phone.manage(t, { ...action, minutes: 777 })).toThrow();
  phone.manage(t, action);
  expect(() => phone.manage(t, action)).toThrow();
  expect(() => phone.manage(t, { op: "stop", ticket: p.ticket })).toThrow();
  expect(phone.read("wrong")).toBeUndefined();
  expect(phone.leave("wrong")).toBe(false);
  expect(phone.leave(joined.key)).toBe(true);
});
it("keeps default access to status and counts, excluding prompts, tool data and approvals", () => {
  const { key } = grant();
  t.emit({ type: "turn_start", turn: 2, prompt: "private prompt" });
  t.emit({ type: "text", text: "private answer" });
  t.emit({ type: "tool_result", id: "hidden", name: "secret", ok: true, result: "contents", chars: 8 });
  request(edit());
  const row = snapshot(key);
  expect(row.desktop).toBe(true);
  expect(row.tools).toBe(1);
  expect(JSON.stringify(row)).not.toMatch(/private|contents|age =|main.ts|secret|preview/);
  expect(phone.decide(key, "request", "allow")).toBe(false);
  expect(t.approve).not.toHaveBeenCalled();
});
it("shares a final answer only after consent and filters sensitive output", () => {
  const { key } = grant(false, true);
  const end = () => t.emit({ type: "turn_end", turn: 2, stats: {} as never });
  // Joining partway through an answer could skip its sensitive prefix.
  t.emit({ type: "text", text: "in progress" });
  end();
  expect(snapshot(key).answer).toBeUndefined();
  t.emit({ type: "turn_start", turn: 2, prompt: "first" });
  t.emit({ type: "text", text: "hidden child" }, "other");
  t.emit({ type: "text", text: "Done" });
  expect(snapshot(key).answer).toBeUndefined();
  end();
  expect(snapshot(key).answer).toBe("Done");
  t.emit({ type: "turn_start", turn: 3, prompt: "next" });
  t.emit({ type: "text", text: "private@example.invalid" });
  end();
  expect(snapshot(key).answer).toContain("held");
});
it("accepts only a live one-time decision for a specific matching request", () => {
  const { key } = grant(true);
  request(edit());
  const { ticket } = snapshot(key).edit!;
  expect(phone.decide("wrong", ticket, "allow")).toBe(false);
  expect(phone.decide(key, ticket, "always")).toBe(false);
  expect(phone.decide(key, ticket, "allow")).toBe(true);
  expect(phone.decide(key, ticket, "allow")).toBe(false);
  request(edit("second"));
  expect(phone.decide(key, ticket, "deny")).toBe(false);
  expect(phone.decide(key, snapshot(key).edit!.ticket, "deny")).toBe(true);
  expect(t.approve.mock.calls).toEqual([
    ["request", "allow"],
    ["second", "deny"],
  ]);
});
it("requires the desktop for stale files, decisions and switched payloads", () => {
  const { key } = grant(true);
  request(edit());
  const original = snapshot(key).edit!;
  t.doc.revision = "changed";
  expect(phone.decide(key, original.ticket, "allow")).toBe(false);
  expect(snapshot(key).desktop).toBe(true);
  const r = edit("next");
  request(r);
  const next = snapshot(key).edit!;
  r.call.arguments.new_str = "different";
  expect(phone.decide(key, next.ticket, "allow")).toBe(false);
  request(edit("answered"));
  const last = snapshot(key).edit!;
  t.pending.clear();
  expect(phone.decide(key, last.ticket, "allow")).toBe(false);
  expect(t.approve).not.toHaveBeenCalled();
});
it("never exposes shell, delete, batch, credential, unindexed, long or ambiguous changes", () => {
  const { key } = grant(true);
  for (const candidate of [
    { ...edit(), kind: "shell" as const },
    { ...edit(), kind: "remove" as const },
    { ...edit(), onceOnly: true },
    edit("id", ".env"),
    edit("id", "blocked.ts"),
    edit("id", "x", { replace_all: true }),
    edit("id", "x", { new_str: "password=hidden" }),
    edit("id", "x", { new_str: "   " }),
    edit("id", "x", { new_str: "a ".repeat(3100) }),
    edit("id", "x", { old_str: "missing" }),
    edit("id", "x", { old_str: " " }),
    { ...edit(), title: "Worker · edit main.ts" },
  ]) {
    request(candidate);
    expect(snapshot(key).edit).toBeUndefined();
  }
  t.doc.editable = false;
  request(edit());
  expect(snapshot(key).edit).toBeUndefined();
});
it("releases state on reset, replacement, explicit revocation and closing", () => {
  for (const cause of ["reset", "revoke", "replace"]) {
    t = target();
    const { key, ticket } = grant(true);
    request(edit());
    const proof = snapshot(key).edit!.ticket;
    if (cause === "replace") t.replace();
    else if (cause === "reset") t.emit({ type: "cleared" });
    else phone.manage(t, { op: "stop", ticket });
    expect(phone.read(key)).toBeUndefined();
    expect(phone.decide(key, proof, "allow")).toBe(false);
    expect(t.watch.size + t.events.size).toBe(0);
  }
  phone.close();
  expect(() => invite()).toThrow();
});
it("expires invitations, disconnected clients, old approvals and absolute leases independently", () => {
  const invite1 = invite();
  vi.advanceTimersByTime(90001);
  expect(phone.join(invite1, "p")).toBeUndefined();
  const { key } = grant(true);
  vi.advanceTimersByTime(25001);
  expect(phone.read(key)).toBeUndefined();
  const b = grant(true);
  request(edit());
  const proof = snapshot(b.key).edit!.ticket;
  for (let i = 0; i < 4; i++) {
    vi.advanceTimersByTime(16000);
    phone.read(b.key);
  }
  expect(phone.decide(b.key, proof, "allow")).toBe(false);
  for (let i = 0; i < 15; i++) {
    vi.advanceTimersByTime(16000);
    phone.read(b.key);
  }
  expect(phone.read(b.key)).toBeUndefined();
});
