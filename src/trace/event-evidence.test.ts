import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { EngineeringBook, type EventSpec, type AdvisoryRun } from "./engineering";
import { advisoryEvent } from "./engineering-kinds";
import { eventSources } from "./engineering-sources";
import { GitHub } from "./github";

const base = "a".repeat(40),
  head = "b".repeat(40);
const spec: EventSpec = {
  source: "github:trace/example",
  kind: "pull",
  goal: "Check amount validation",
  policy: "review",
  budget: 20000,
  runs: 1,
  limit: 0,
  durable: false,
};
const context = {
  binding: "e".repeat(64),
  branch: "main",
  head: base,
  model: "test",
  checks: ["test"],
  plugins: [],
  mode: "suggest",
  localOnly: true,
  priced: true,
  resume: false,
};
const create = async () => {
  const record = {
    number: 7,
    title: "Payment",
    state: "open",
    head: { sha: head },
    base: { sha: base },
    changed_files: 1,
  };
  const change = {
    filename: "src/total.ts",
    status: "modified",
    patch: "@@ -1 +1 @@\n-return 0\n+return total",
    additions: 1,
    deletions: 1,
  };
  let failure = "FAILURE";
  const gh = new GitHub("trace/example", async (bin, args) => {
    expect(bin).toBe("gh");
    if (args[0] === "issue") return "[]";
    if (args[0] === "pr")
      return JSON.stringify([
        {
          number: 7,
          title: record.title,
          headRefOid: record.head.sha,
          statusCheckRollup: [{ name: "Test", conclusion: failure }],
          mergeable: "CONFLICTING",
        },
      ]);
    if (args[0] === "api") return JSON.stringify(args[3]?.includes("/files?") ? [change] : record);
    throw Error("No other operation allowed");
  });
  const db = new Database(":memory:");
  const book = new EngineeringBook(db);
  const reports: AdvisoryRun[] = [];
  const sources = () =>
    eventSources(
      gh,
      "",
      undefined,
      () => [],
      (p) => p !== "excluded.ts",
    );
  book.open(
    {
      context: async () => context,
      binding: () => context.binding,
      sources,
      available() {},
      launch: async (run, _, check, done, report) => {
        check();
        expect(run.spec.goal).not.toContain("return total");
        reports.push(report!);
        done(true);
      },
    },
    false,
  );
  const preview = await book.manage({ op: "preview", spec });
  await book.manage({ op: "confirm", ticket: preview.proposal!.ticket });
  const event = (await book.manage({ op: "poll" })).records[0];
  const inspect = async () =>
    (await book.manage({ op: "inspect", id: event.id, ticket: event.ticket })).review!;
  const approve = async (review?: string) =>
    book.manage({ op: "approve", id: event.id, ticket: event.ticket, review });
  return {
    reports,
    change,
    record,
    inspect,
    approve,
    book,
    sources,
    setFailure: (s: string) => (failure = s),
    close: () => {
      book.stop();
      db.close();
    },
  };
};
describe("Exact pull request evidence", () => {
  it("updates a renamed pending PR without accepting the earlier approval or repeating a run", async () => {
    const f = await create();
    try {
      const oldReview = await f.inspect();
      f.record.title = "Updated payment";
      const panel = await f.book.manage({ op: "poll" });
      expect(panel.records).toHaveLength(1);
      const { id, ticket, event } = panel.records[0];
      expect(event.title).toBe("Updated payment");
      await expect(f.approve(oldReview.ticket)).rejects.toThrow(/changed/);
      await expect(f.book.manage({ op: "approve", id, ticket, review: oldReview.ticket })).rejects.toThrow(
        /Inspect/,
      );
      const review = (await f.book.manage({ op: "inspect", id, ticket })).review!;
      await f.book.manage({ op: "approve", id, ticket, review: review.ticket });
      expect(f.reports[0].origin).toEqual({ source: "github:trace/example", ref: "#7", version: head });
      f.record.title = "Another title";
      const final = await f.book.manage({ op: "poll" });
      expect(final.records).toHaveLength(1);
      expect(final.records[0].stage).toBe("ready");
      expect(f.reports).toHaveLength(1);
    } finally {
      f.close();
    }
  });
  it("shares only a current patch, verifies checks and rejects concurrent approvals", async () => {
    const f = await create();
    try {
      expect(
        (await f.sources().find((s) => s.id === spec.source)!.read!(base, new AbortController().signal)).map(
          (e) => e.kind,
        ),
      ).toEqual(["pull", "conflict", "ci"]);
      await expect(f.approve()).rejects.toThrow(/Inspect/);
      const first = await f.inspect();
      expect(first.input).toContain("return total");
      expect(JSON.stringify(await f.book.manage())).not.toContain("return total");
      f.setFailure("SUCCESS");
      await expect(f.approve(first.ticket)).rejects.toThrow(/changed/);
      await expect(f.approve(first.ticket)).rejects.toThrow(/Inspect/);
      const fresh = await f.inspect();
      expect(fresh.input).toContain("SUCCESS");
      const approvals = await Promise.allSettled([f.approve(fresh.ticket), f.approve(fresh.ticket)]);
      expect(approvals.filter((a) => a.status === "fulfilled")).toHaveLength(1);
      expect(f.reports).toHaveLength(1);
      expect(f.reports[0].input).toBe(fresh.input);
      await f.reports[0].validate!();
      f.record.head.sha = "c".repeat(40);
      await expect(f.reports[0].validate!()).rejects.toThrow(/changed/);
    } finally {
      f.close();
    }
  });
  it("does not allow ignored files, private lines, incomplete patches or moving heads", async () => {
    const f = await create();
    try {
      for (const name of [".env", "excluded.ts", "../file.ts", "folder\\file.ts"]) {
        f.change.filename = name;
        await expect(f.inspect()).rejects.toThrow(/Inspect|restricted|incomplete/);
      }
      f.change.filename = "src/total.ts";
      f.change.patch = "@@ -1 +1 @@\n-return 0\n+const api_key = 'synthetic-value-never-sent'";
      await expect(f.inspect()).rejects.toThrow(/restricted/);
      f.change.patch = "";
      await expect(f.inspect()).rejects.toThrow(/partial|restricted/);
      f.record.head.sha = "d".repeat(40);
      await expect(f.inspect()).rejects.toThrow(/changed/);
      expect(f.reports).toHaveLength(0);
    } finally {
      f.close();
    }
  });
  it("routes checks and analysis separately from implementation work", () => {
    expect(advisoryEvent({ kind: "ci", source: spec.source })).toBe(true);
    expect(advisoryEvent({ kind: "ci", source: "local" })).toBe(false);
    expect(advisoryEvent({ kind: "deployment", source: "local" })).toBe(true);
    expect(advisoryEvent({ kind: "coverage", source: "reports" })).toBe(false);
  });
});
