import { it, expect, describe } from "vitest";
import Database from "better-sqlite3";
import { EngineeringBook, type EventSpec, type EngineeringEvent, type EventSource } from "./engineering";
import { eventSources } from "./engineering-sources";
import type { TaskReport } from "./reports";
import type { Routine } from "./routines";
import { kinds } from "./engineering-kinds";

const head = "a".repeat(40);
const event: EngineeringEvent = {
  kind: "bug",
  id: "APP-12",
  ref: "APP-12",
  title: "Bug in the totals",
  head,
};
const ctx = {
  binding: "c".repeat(64),
  model: "Local",
  mode: "auto-edit",
  checks: ["npm test"],
  branch: "main",
  plugins: [],
  priced: true,
  resume: true,
  localOnly: true,
  head,
};
const spec: EventSpec = {
  source: "local",
  kind: "bug",
  goal: "Include boundary cases",
  policy: "review",
  runs: 2,
  budget: 20000,
  limit: 1,
  durable: true,
};
function create() {
  const db = new Database(":memory:");
  const calls: Routine[] = [];
  let book = new EngineeringBook(db);
  const c = { ...ctx };
  const events = [event];
  let blocked = false;
  let finish: (ok: boolean) => void = () => {};
  const host = {
    context: async () => ({ ...c }),
    binding: () => c.binding,
    sources: (): EventSource[] => [
      { id: "local", label: "Local", kinds },
      { id: "remote", label: "Remote", kinds: ["bug"], read: async () => events },
    ],
    available: () => {
      if (blocked) throw Error("spending paused");
    },
    launch: async (r: Routine, pin: string, guard: () => void, done: (ok: boolean) => void) => {
      guard();
      expect(pin).toBe(head);
      calls.push(r);
      finish = done;
    },
  };
  book.open(host, false);
  const prepare = async (s: EventSpec = spec) => (await book.manage({ op: "preview", spec: s })).proposal!;
  const arm = async (s: EventSpec = spec) => {
    const p = await prepare(s);
    return book.manage({ op: "confirm", ticket: p.ticket });
  };
  const deliver = (e: EngineeringEvent = event) => book.manage({ op: "deliver", event: e });
  return {
    get book() {
      return book;
    },
    prepare,
    arm,
    calls,
    c,
    events,
    deliver,
    block: (value: boolean) => (blocked = value),
    finish: (ok: boolean) => finish(ok),
    restart: (recover: boolean) => {
      book.stop();
      book = new EngineeringBook(db);
      book.open(host, recover);
    },
    close: () => {
      book.stop();
      db.close();
    },
  };
}
describe("Event-driven engineering", () => {
  it("binds previews to revision, settings, source and a one-time ticket", async () => {
    const f = create();
    try {
      const p = await f.prepare();
      f.c.head = "d".repeat(40);
      await expect(f.book.manage({ op: "confirm", ticket: p.ticket })).rejects.toThrow(/changed/);
      f.c.head = head;
      await expect(f.book.manage({ op: "confirm", ticket: p.ticket })).rejects.toThrow(/changed/);
      await f.arm();
      await expect(f.arm()).rejects.toThrow(/existing/);
      await expect(f.deliver({ ...event, title: "token: value" })).rejects.toThrow(/sensitive/);
      await expect(f.deliver({ ...event, head: "d".repeat(40) })).rejects.toThrow(/changed/);
      await expect(f.deliver({ ...event, command: "unapproved" } as EngineeringEvent)).rejects.toThrow(
        /scoped/,
      );
      expect(f.calls).toHaveLength(0);
    } finally {
      f.close();
    }
  });
  it("filters before recording, counting or dispatching, including after a restart", async () => {
    const f = create();
    try {
      await expect(f.prepare({ ...spec, match: "token: value" })).rejects.toThrow();
      await expect(f.prepare({ ...spec, match: "  " })).rejects.toThrow();
      await f.arm({ ...spec, policy: "automatic", match: " app- " });
      expect((await f.deliver({ ...event, ref: "OTHER-1" })).records).toHaveLength(0);
      expect(f.calls).toEqual([]);
      f.restart(true);
      await f.deliver();
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0].spec.goal).not.toContain("app-");
    } finally {
      f.close();
    }
  });
  it("matches a literal substring in connected titles with no regex expansion", async () => {
    const f = create();
    try {
      await f.arm({ ...spec, source: "remote", match: "T.T" });
      await f.book.poll();
      expect((await f.book.manage()).records).toHaveLength(0);
      f.events[0] = { ...event, title: "Bug in t.t" };
      await f.book.poll();
      expect((await f.book.manage()).records).toHaveLength(1);
    } finally {
      f.close();
    }
  });
  it("requires explicit review and rechecks remote versions", async () => {
    const f = create();
    try {
      await expect(f.prepare({ ...spec, source: "remote", policy: "automatic" })).rejects.toThrow(/local/);
      await f.arm({ ...spec, source: "remote" });
      await f.book.poll();
      await f.book.poll();
      const rows = (await f.book.manage()).records;
      expect(rows).toHaveLength(1);
      expect(f.calls).toHaveLength(0);
      const req = { op: "approve" as const, id: rows[0].id, ticket: rows[0].ticket };
      f.events[0] = { ...event, title: "Different title" };
      await expect(f.book.manage(req)).rejects.toThrow(/closed/);
      f.events[0] = event;
      const results = await Promise.allSettled([f.book.manage(req), f.book.manage(req)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0].spec.goal).toContain("Bug in the totals");
      f.finish(true);
      expect((await f.book.manage()).records[0].stage).toBe("ready");
    } finally {
      f.close();
    }
  });
  it("pins automatic runs, excludes event text, enforces budgets, deduplicates deliveries across restart", async () => {
    const f = create();
    try {
      f.c.localOnly = false;
      await expect(f.prepare({ ...spec, policy: "automatic" })).rejects.toThrow(/spending/);
      f.c.priced = false;
      await expect(f.prepare({ ...spec, maxUSD: 1, policy: "automatic" })).rejects.toThrow(/pricing/);
      f.c.priced = true;
      await f.arm({ ...spec, maxUSD: 1, policy: "automatic" });
      await Promise.all([f.deliver(), f.deliver()]);
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0].spec.goal).not.toContain(event.title);
      f.restart(true);
      const panel = await f.deliver();
      expect(panel.records[0].stage).toBe("blocked");
      expect(f.calls).toHaveLength(1);
      await f.deliver({ ...event, id: "another" });
      f.finish(false);
      await f.deliver({ ...event, id: "third" });
      expect(f.calls).toHaveLength(2);
      f.restart(false);
      expect((await f.book.manage()).rules[0].active).toBe(false);
    } finally {
      f.close();
    }
  });
  it("preserves the run allowance when the queue rejects a start and discards expired actions", async () => {
    const f = create();
    try {
      await f.arm();
      const e = (await f.deliver()).records[0];
      f.block(true);
      await expect(f.book.manage({ op: "approve", id: e.id, ticket: e.ticket })).rejects.toThrow(/spending/);
      f.block(false);
      const rule = (await f.book.manage()).rules[0];
      expect(rule.used).toBe(0);
      const paused = await f.book.manage({ op: "pause", id: rule.id, ticket: rule.ticket });
      await expect(f.book.manage({ op: "approve", id: e.id, ticket: e.ticket })).rejects.toThrow(/changed/);
      expect(
        (await f.book.manage({ op: "remove", id: rule.id, ticket: paused.rules[0].ticket })).records,
      ).toEqual([]);
    } finally {
      f.close();
    }
  });
  it("detects slow checks against a median on the scoped branch, alongside CI failures", async () => {
    const reports = [1501, 960, 1000, 1000].map(
      (duration, i) =>
        ({
          id: "report-" + i,
          finished: 10 - i,
          attempts: [
            {
              files: 1,
              revision: head + ":base",
              suite: "e".repeat(64),
              passed: i !== 0,
              checks: [
                { name: "git", duration: 1, passed: i !== 0 },
                { name: "npm", duration, passed: true },
                { name: "npm", duration: 7000, passed: true },
              ],
            },
          ],
        }) as TaskReport,
    );
    const feed = eventSources(undefined, "", undefined, () => reports).find((s) => s.id === "reports")!;
    const controller = new AbortController();
    const ev = await feed.read!(head, controller.signal);
    expect(ev.map((e) => e.kind)).toEqual(["ci", "performance"]);
    expect(ev[1].title).toContain("1000 ms across 3 runs");
    expect(await feed.read!("d".repeat(40), controller.signal)).toEqual([]);
    for (const change of [
      { revision: "d".repeat(40) + ":base" },
      { suite: undefined },
      { suite: "a".repeat(64) },
    ]) {
      Object.assign(reports[1].attempts[0], { revision: head + ":base", suite: "e".repeat(64) }, change);
      expect((await feed.read!(head, controller.signal)).map((e) => e.kind)).toEqual(["ci"]);
    }
  });
});
