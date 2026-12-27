import { it, beforeEach, afterEach, expect, vi } from "vitest";
import Sqlite from "better-sqlite3";
import { LiveReviews } from "./live-review";
import { ReviewBook, excerpts, type ReviewAction, type LiveWrite } from "./review-book";
import { companionConfig } from "./companion";
import { SessionRegistry } from "./registry";

let db: Sqlite.Database, book: ReviewBook, live: LiveReviews;
const content = excerpts(
  "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+revised\n",
  ["a.ts"],
  () => true,
);
function access(change?: ReviewAction | LiveWrite) {
  return book.manage("/test", "revision", content, change);
}
const target = { id: "session", revision: "revision", registry: { reviewAccess: vi.fn(async () => access) } };
const t = { ...target, registry: target.registry as unknown as SessionRegistry };
beforeEach(() => {
  vi.useFakeTimers();
  db = new Sqlite(":memory:");
  book = new ReviewBook(db);
  live = new LiveReviews("http://127.0.0.1:9401");
  target.registry.reviewAccess.mockReset().mockResolvedValue(access);
});
afterEach(() => {
  live.close();
  db.close();
  vi.useRealTimers();
});
const invite = async () => {
  const initial = await live.manage(t, { op: "invite", selection: [1], source: access().source });
  if (initial?.state !== "inviting") throw Error("missing room");
  const { ticket, url } = initial;
  const token = new URLSearchParams(new URL(url).hash.slice(1)).get("invite");
  const [status, guest] = await live.guest("/join", "", { name: "Anya", invite: token });
  expect(status).toBe(200);
  const { key, code } = guest as { key: string; code: string };
  const host = (op: string, payload?: unknown) => live.manage(t, { op, ticket, code, payload });
  return { ticket, key, host, code, token };
};
async function start() {
  const pair = await invite();
  const board = await pair.host("approve");
  if (board?.state !== "active") throw Error("pairing failed");
  return { ...pair, version: board.version };
}
it("only accepts bare HTTPS origins or a dedicated loopback port", () => {
  expect(companionConfig("review", 9123).origin).toBe("http://127.0.0.1:9123");
  expect(companionConfig("review", 9123, "https://review.test/").origin).toBe("https://review.test");
  for (const value of [
    "https://review.test/path",
    "http://review.test",
    "https://a@review.test",
    "file:///private",
  ])
    expect(() => companionConfig("review", 9123, value)).toThrow(/--review-origin/);
  expect(() => companionConfig("review", 443)).toThrow(/--review-port/);
});
it("requires both channels, an exact ticket and an active matching checkout", async () => {
  const { host, ticket, key, token, code } = await invite();
  expect((await live.guest("/join", "", { name: "B", invite: token }))[0]).toBe(403);
  expect((await live.guest("/post", key, {}))[0]).toBe(409);
  expect((await live.guest("/state", token!, {}))[0]).toBe(401);
  expect((await live.guest("/resolve", key, {}))[0]).toBe(404);
  expect(JSON.stringify(await host("state"))).not.toContain(code);
  await expect(live.manage({ ...t, id: "other" }, { op: "approve", ticket, code })).rejects.toThrow(/ended/);
  await expect(live.manage(t, { op: "approve", ticket, code: "000000" })).rejects.toThrow(/code/);
  expect(JSON.stringify(await live.guest("/state", key, {}))).not.toContain("revised");
  expect(access().packets).toHaveLength(0);
  const ok = await host("approve");
  expect(ok).toHaveProperty("lines", [content.lines[1]]);
  await expect(host("approve")).rejects.toThrow();
  const guest = (await live.guest("/state", key, {}))[1];
  expect(Object.keys(guest as object).sort()).toEqual(["discussion", "lines", "state", "until", "version"]);
  expect((await live.guest("/leave", key, {}))[0]).toBe(200);
  await expect(host("state")).rejects.toThrow(/ended/);
});
it("keeps role attribution server-side and rejects stale replies, secrets and off-selection writes", async () => {
  const { key, host, version } = await start();
  expect(await live.guest("/state", key, { version })).toEqual([200, { state: "unchanged" }]);
  expect(await host("state", { version })).toEqual({ state: "unchanged" });
  const note = { version, index: 0, body: "Does this pass?" };
  for (const data of [
    { ...note, by: "host" },
    { ...note, index: 1 },
    { ...note, body: "secret = sample" },
    { ...note, body: "" },
    { ...note, body: "x".repeat(1001) },
  ]) {
    expect((await live.guest("/post", key, data))[0]).toBe(409);
  }
  const outcomes = await Promise.all([live.guest("/post", key, note), live.guest("/post", key, note)]);
  expect(outcomes.map((o) => o[0]).sort()).toEqual([200, 409]);
  const current = await host("state");
  if (current?.state !== "active") throw Error();
  expect(current.discussion.threads[0].messages.map((m) => m.by)).toEqual(["guest"]);
  await expect(host("post", note)).rejects.toThrow(/New comments/);
  const resolved = await host("resolve", { version: current.version, index: 0 });
  if (resolved?.state !== "active") throw Error();
  expect((await live.guest("/post", key, { ...note, version: resolved.version }))[0]).toBe(409);
  await host("stop");
  const archived = book.manage("/test", "other", content).archived[0];
  expect(archived.discussion?.threads[0].resolved).toBe(true);
  expect(JSON.stringify(archived)).not.toMatch(/old|revised|a\.ts/);
  expect(JSON.stringify(db.prepare("SELECT * FROM peer_reviews").all())).not.toMatch(/revised|accessCode/);
});
it("revocation wins over an in-flight message", async () => {
  const { key, host, version } = await start();
  let complete!: (value: typeof access) => void;
  target.registry.reviewAccess.mockImplementationOnce(
    () =>
      new Promise((r) => {
        complete = r;
      }),
  );
  const send = live.guest("/post", key, { version, index: 0, body: "late" });
  await host("stop");
  complete(access);
  expect((await send)[0]).toBe(401);
  expect(access().packets[0].discussion?.threads).toHaveLength(0);
});
it("does not disclose a local error and drops a stale projection", async () => {
  const { key } = await start();
  vi.advanceTimersByTime(2000);
  target.registry.reviewAccess.mockRejectedValueOnce(Error("/private/folder"));
  expect(await live.guest("/state", key, {})).toEqual([401, {}]);
  expect(await live.guest("/state", key, {})).toEqual([401, {}]);
});
it("refuses to start on stale or oversized selections", async () => {
  for (const selection of [[-1], [0, 0], [2], Array(201).fill(0)])
    await expect(live.manage(t, { op: "invite", source: access().source, selection })).rejects.toThrow();
  await expect(live.manage(t, { op: "invite", source: "stale", selection: [0] })).rejects.toThrow(/Refresh/);
});
it("expires both disconnected peers, pending invitations and active discussions", async () => {
  const a = await start();
  vi.advanceTimersByTime(12000);
  await a.host("state");
  vi.advanceTimersByTime(8000);
  expect((await live.guest("/state", a.key, {}))[0]).toBe(401);
  const b = await start();
  vi.advanceTimersByTime(12000);
  await live.guest("/state", b.key, {});
  vi.advanceTimersByTime(8000);
  await expect(b.host("state")).rejects.toThrow(/ended/);
  for (const max of [120000, 900000]) {
    const p = max === 120000 ? await invite() : await start();
    for (let i = 15000; i < max; i += 15000) {
      vi.advanceTimersByTime(15000);
      await p.host("state");
      expect((await live.guest("/state", p.key, {}))[0]).toBe(200);
    }
    vi.advanceTimersByTime(15000);
    expect((await live.guest("/state", p.key, {}))[0]).toBe(401);
  }
});
it("does not let a normal workspace request forge a confirmed live reviewer", async () => {
  await expect(
    SessionRegistry.prototype.peerReview.call({} as SessionRegistry, "s", "r", {
      op: "pair",
    } as unknown as ReviewAction),
  ).rejects.toThrow(/Unknown review/);
});

// One outstanding invitation per room. Confirming a new browser never
// upgrades an existing one-to-one review or resets the original clock.
async function group() {
  const initial = await live.manage(t, {
    op: "invite",
    selection: [1],
    source: access().source,
    group: true,
  });
  if (initial?.state !== "inviting") throw Error();
  const host = (op: string, payload?: unknown) => live.manage(t, { op, ticket: initial.ticket, payload });
  const state = async () => {
    const s = await host("state");
    if (s?.state !== "active") throw Error();
    return s;
  };
  const add = async () => {
    const s = await host("add");
    if (s?.state !== "active" || s.invitation?.state !== "inviting") throw Error();
    return s.invitation;
  };
  const join = async (inv: { url: string; id: string }, name: string) => {
    const params = new URLSearchParams(new URL(inv.url).hash.slice(1));
    expect(params.get("group")).toBe("1");
    const invite = params.get("invite");
    expect((await live.guest("/join", "", { invite, name }))[0]).toBe(403);
    const [status, result] = await live.guest("/join", "", { invite, name, group: true });
    expect(status).toBe(200);
    const pending = result as { key: string; code: string };
    expect(Object.keys(result as object).sort()).toEqual([
      "code",
      "group",
      "id",
      "key",
      "name",
      "state",
      "until",
    ]);
    const approve = (request = inv.id) =>
      live.manage(t, { op: "approve", ticket: initial.ticket, request, code: pending.code });
    return { key: pending.key, approve };
  };
  const a = await join(initial, "Anya");
  await a.approve();
  return { host, state, add, join, a: a.key };
}
it("requires consent before group sharing and never upgrades a private room", async () => {
  const { host } = await start();
  await expect(host("add")).rejects.toThrow();
  await expect(
    SessionRegistry.prototype.peerReview.call({} as SessionRegistry, "s", "r", {
      op: "admit",
    } as unknown as ReviewAction),
  ).rejects.toThrow(/Unknown review/);
});
it("isolates outstanding invitations, pins identities across departure and persists the shared thread", async () => {
  const { a, host, state, add, join } = await group();
  const first = await state();
  const inv = await add();
  await expect(add()).rejects.toThrow();
  const invite = new URLSearchParams(new URL(inv.url).hash.slice(1)).get("invite");
  for (const name of ["ANyA", "Ａｎｙａ", "author", "Author", "secret = nope", "hi\u202e"]) {
    expect((await live.guest("/join", "", { invite, name, group: true }))[0]).toBe(403);
  }
  const second = await join(inv, "Bo");
  await expect(second.approve("stale")).rejects.toThrow(/code/);
  const waiting = await state();
  expect(waiting.invitation).toMatchObject({ state: "pending", name: "Bo", code: "" });
  const before = (await live.guest("/state", a, {}))[1];
  expect(JSON.stringify(before)).not.toMatch(/invitation|invite=|Bo|ticket|code/);
  expect((await live.guest("/post", second.key, { version: first.version, index: 0, body: "no" }))[0]).toBe(
    409,
  );
  await second.approve();
  const paired = await state();
  expect(paired.online).toEqual([0, 1]);
  expect(paired.discussion.reviewers).toEqual(["Anya", "Bo"]);
  const msg = { index: 0, body: "First", version: first.version };
  expect((await live.guest("/post", a, msg))[0]).toBe(409);
  msg.version = paired.version;
  expect((await live.guest("/post", a, { ...msg, slot: 1 }))[0]).toBe(409);
  const send = (key: string, body: string) => live.guest("/post", key, { ...msg, body });
  const clash = await Promise.all([send(a, "A"), send(second.key, "B")]);
  expect(clash.map((r) => r[0]).sort()).toEqual([200, 409]);
  const writer = clash[0][0] === 200 ? 0 : 1;
  msg.version = (await state()).version;
  expect((await send(writer ? a : second.key, "Retry"))[0]).toBe(200);
  const latest = await state();
  await host("post", { ...msg, body: "Thanks", version: latest.version });
  expect((await live.guest("/resolve", second.key, {}))[0]).toBe(404);
  const beforeRemoval = await state();
  await host("remove", { slot: 1 });
  expect((await live.guest("/state", second.key, {}))[0]).toBe(401);
  const [ok, present] = await live.guest("/state", a, { version: beforeRemoval.version, presence: "0,1" });
  expect(ok).toBe(200);
  expect(present).toMatchObject({ online: [0], self: 0 });
  const third = await join(await add(), "Ci");
  await third.approve();
  expect((await state()).online).toEqual([0, 2]);
  await host("stop");
  const saved = book.manage("/test", "new", content).archived[0].discussion!;
  expect(saved.reviewers).toEqual(["Anya", "Bo", "Ci"]);
  expect(saved.threads[0].messages.map((m) => [m.by, m.slot])).toEqual([
    ["guest", writer],
    ["guest", 1 - writer],
    ["host", undefined],
  ]);
  expect(JSON.stringify(saved)).not.toMatch(/revised|a\.ts|invite=|ticket|key/);
});
it("keeps the first deadline, stops after four approvals and expires guests independently", async () => {
  const { state, add, join, a } = await group();
  const { until } = await state();
  vi.advanceTimersByTime(12000);
  const b = await join(await add(), "Bo");
  await b.approve();
  vi.advanceTimersByTime(8000);
  expect((await live.guest("/state", a, {}))[0]).toBe(401);
  expect((await state()).online).toEqual([1]);
  expect((await live.guest("/state", b.key, {}))[0]).toBe(200);
  const c = await join(await add(), "Ci");
  await c.approve();
  await live.guest("/leave", b.key, {});
  const d = await join(await add(), "Drew");
  await d.approve();
  expect((await state()).online).toEqual([2, 3]);
  expect((await state()).until).toBe(until);
  await expect(add()).rejects.toThrow(/new group/);
});
it("allows cancellation during approval and revocation during a write without closing other reviewers", async () => {
  const { a, state, host, add, join } = await group();
  const stall = () => {
    let complete!: (v: typeof access) => void;
    target.registry.reviewAccess.mockImplementationOnce(
      () =>
        new Promise((r) => {
          complete = r;
        }),
    );
    return () => complete(access);
  };
  const inv = await add();
  const b = await join(inv, "Bo");
  const proceed = stall();
  const approving = b.approve();
  await host("cancel", { id: inv.id });
  proceed();
  await expect(approving).rejects.toThrow(/cancelled/);
  expect((await live.guest("/state", b.key, {}))[0]).toBe(401);
  const c = await join(await add(), "Ci");
  await c.approve();
  const { version } = await state();
  const release = stall();
  const send = live.guest("/post", c.key, { version, index: 0, body: "late" });
  await host("remove", { slot: 1 });
  release();
  expect((await send)[0]).toBe(401);
  expect((await state()).discussion.threads).toEqual([]);
  expect((await live.guest("/post", a, { version, index: 0, body: "still here" }))[0]).toBe(200);
});
it("revokes idle invitations without removing active guests and closes everyone on a checkout change", async () => {
  const { a, state, add, join } = await group();
  const b = await join(await add(), "Bo");
  await b.approve();
  const c = await join(await add(), "Ci");
  vi.advanceTimersByTime(10000);
  await state();
  for (const k of [a, b.key]) await live.guest("/state", k, {});
  vi.advanceTimersByTime(10000);
  expect((await state()).invitation).toBeUndefined();
  expect((await live.guest("/state", c.key, {}))[0]).toBe(401);
  expect((await state()).online).toEqual([0, 1]);
  vi.advanceTimersByTime(2000);
  target.registry.reviewAccess.mockRejectedValueOnce(Error("private checkout changed"));
  for (const k of [a, b.key]) expect(await live.guest("/state", k, {})).toEqual([401, {}]);
});
