import { test, expect, vi } from "vitest";
import { reviewHunks, WorkerReviews } from "./worker-review";
import { resolveHunks } from "./worker-resolution";

const ctx = { tree: "abc", file: "file.ts", left: "first", right: "second" };
const block = "<<<<<<< current\nA\n||||||| base\nB\n=======\nC\n>>>>>>> incoming\n";
const versions = ["A\n", "B\n", "C\n"];
const review = reviewHunks("header\n" + block + "middle\n" + block + "tail", 2, versions, ctx);

test("preserves unrelated changes around independently selected conflicts", () => {
  expect(resolveHunks(review, ["both", "base"])).toBe("header\nA\nC\nmiddle\nB\ntail");
  expect(resolveHunks(review, ["current", "incoming"])).toBe("header\nA\nmiddle\nC\ntail");
  const crlf = reviewHunks(
    block.replaceAll("\n", "\r\n"),
    1,
    versions.map((s) => s.trim() + "\r\n"),
    ctx,
  );
  expect(resolveHunks(crlf, ["both"])).toBe("A\r\nC\r\n");
  const eof = reviewHunks(block, 1, ["A", "B", "C"], ctx);
  expect(resolveHunks(eof, ["both"])).toBe("A\nC");
  expect(resolveHunks(eof, ["incoming"])).toBe("C");
  const del = reviewHunks(block.replace("\nC\n", "\n"), 1, ["A\n", "B\n", ""], ctx);
  expect(resolveHunks(del, ["incoming"])).toBe("");
});

test("refuses ambiguous or oversized hunks, markers and controls", () => {
  for (const text of [
    block + block,
    block.replace("base", "other"),
    block + "\u202e",
    block + "x".repeat(256 * 1024),
  ])
    expect(() => reviewHunks(text, 1, versions, ctx)).toThrow(/retained/);
  expect(() => reviewHunks(block, 1, [block, ...versions.slice(1)], ctx)).toThrow();
  expect(() => resolveHunks({ ...review, tail: "\n<<<<<<< left" }, ["base", "base"])).toThrow(/markers/);
});

test("only the live ticket accepts a complete set of choices, once", async () => {
  const q = new WorkerReviews(),
    ac = new AbortController();
  const answer = q.request("id", review, ac.signal);
  const { ticket, count } = q.notice("id")!;
  expect(count).toBe(2);
  expect(JSON.stringify(q.notice("id"))).not.toContain("file.ts");
  expect(() => q.inspect("other", ticket)).toThrow();
  expect(() => q.resolve("id", "old", ["both", "both"])).toThrow();
  expect(() => q.request("id", review, ac.signal)).toThrow();
  q.inspect("id", ticket).hunks[0].current = "altered";
  for (const list of [null, [], ["base"], ["current", "/etc"], ["both", "base", "current"]])
    expect(() => q.resolve("id", ticket, list)).toThrow();
  q.resolve("id", ticket, ["current", "incoming"]);
  expect(() => q.resolve("id", ticket, ["base", "base"])).toThrow();
  expect(await answer).toBe("header\nA\nmiddle\nC\ntail");
  expect(q.notice("id")).toBeUndefined();
});

test("cancellation and timeout release the task without accepting a decision", async () => {
  vi.useFakeTimers();
  try {
    const q = new WorkerReviews(),
      ac = new AbortController();
    const a = q.request("id", review, ac.signal);
    const first = q.notice("id")!.ticket;
    ac.abort();
    await expect(a).rejects.toThrow(/stopped/);
    const b = q.request("id", review, new AbortController().signal);
    expect(() => q.inspect("id", first)).toThrow();
    vi.advanceTimersByTime(900000);
    await expect(b).rejects.toThrow(/expired/);
    expect(q.notice("id")).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
