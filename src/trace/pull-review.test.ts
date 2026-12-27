import { expect, it, vi } from "vitest";
import { GitHub } from "./github";
import { reviewLines } from "./pull-review";

const patch = "@@ -12,2 +16,2 @@ function go\n same\n-before\n+after\n@@ -50 +90 @@\n-second\n+new";
function fixture() {
  const original = { filename: "app.ts", status: "modified", patch, additions: 2, deletions: 2 };
  const rows = [original];
  const data = {
    number: 9,
    title: "Preferences",
    head: { sha: "a".repeat(40), ref: "topic" },
    base: { sha: "b".repeat(40), ref: "main" },
    state: "open",
    draft: false,
    changed_files: 1,
  };
  const posted: any[] = [];
  const run = vi.fn(async (bin: string, args: string[], cwd: string, input?: string) => {
    expect([bin, cwd]).toEqual(["gh", "project"]);
    expect(args.slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
    if (args.includes("POST")) {
      expect(args.slice(3)).toEqual(["--method", "POST", "repos/team/app/pulls/9/reviews", "--input", "-"]);
      posted.push(JSON.parse(input!));
      return JSON.stringify({ id: 123, commit_id: data.head.sha });
    }
    if (args[3] === "repos/team/app/pulls/9") return JSON.stringify(data);
    if (args[3].startsWith("repos/team/app/pulls/9/files?")) return JSON.stringify(rows);
    throw Error("Unexpected request");
  });
  const github = new GitHub("team/app", run);
  const read = () => github.review("project", 9);
  const payload = async () => {
    const { ticket, head, base, number } = await read();
    return {
      ticket,
      head,
      base,
      number,
      event: "COMMENT",
      confirm: "team/app#9",
      body: "Look here",
      comments: [{ path: "app.ts", line: 17, side: "RIGHT", body: "Note" }],
    };
  };
  const send = (value: Record<string, unknown>) => github.sendReview("project", value);
  return { read, payload, send, posted, data, rows, run };
}
it("maps old and new coordinates across distant hunks and ignores context lines", () => {
  expect(
    reviewLines(patch)
      .filter((l) => l.side)
      .map((l) => [l.line, l.side]),
  ).toEqual([
    [13, "LEFT"],
    [17, "RIGHT"],
    [50, "LEFT"],
    [90, "RIGHT"],
  ]);
});
it("binds one submission to the reviewed PR and passes the body only on stdin", async () => {
  const { payload, send, posted, run } = fixture();
  const input = await payload();
  const results = await Promise.allSettled([send(input), send(input)]);
  expect(results.map((x) => x.status)).toEqual(["fulfilled", "rejected"]);
  expect(posted).toEqual([
    { commit_id: input.head, body: input.body, event: "COMMENT", comments: input.comments },
  ]);
  expect(JSON.stringify(run.mock.calls.map((c) => c[1]))).not.toContain("Look here");
});
it.each(["base", "head", "target", "state", "draft"])(
  "a changed %s blocks a pending review",
  async (field) => {
    const { payload, send, data, posted } = fixture();
    const input = await payload();
    if (field === "base" || field === "head") data[field].sha = "c".repeat(40);
    if (field === "target") data.base.ref = "another";
    if (field === "state") data.state = "closed";
    if (field === "draft") data.draft = true;
    await expect(send(input)).rejects.toThrow();
    expect(posted).toHaveLength(0);
  },
);
it("refuses wrong repositories, unreviewed lines, unexpected events and expired submissions", async () => {
  const { payload, send, posted } = fixture();
  const value = await payload();
  for (const change of [
    { confirm: "other/app#9" },
    { number: 10 },
    { event: "MERGE" },
    { comments: [{ ...value.comments[0], line: 14 }] },
    { comments: [{ ...value.comments[0], path: "a.ts" }] },
  ])
    await expect(send({ ...value, ...change })).rejects.toThrow();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60000);
  try {
    await expect(send(value)).rejects.toThrow(/expired/);
  } finally {
    now.mockRestore();
  }
  expect(posted).toHaveLength(0);
});
it("hides private files, blocks approval of incomplete diffs, and handles ambiguous post failures", async () => {
  const { payload, read, send, rows, posted, run } = fixture();
  rows[0].filename = ".env";
  const hidden = await read();
  expect(hidden.complete).toBe(false);
  expect(hidden.files[0].patch).toBeUndefined();
  rows[0].filename = "app.ts";
  rows[0].additions = 4;
  const input = await payload();
  await expect(send({ ...input, event: "APPROVE" })).rejects.toThrow(/complete/);
  rows[0].additions = 2;
  const visible = await read();
  expect(visible.complete).toBe(true);
  const fixtureRun = run.getMockImplementation()!;
  run.mockImplementation(async (...args) => {
    const result = await fixtureRun(...args);
    if (args[1].includes("POST")) throw Error("network drop");
    return result;
  });
  await expect(send({ ...input, ticket: visible.ticket, event: "REQUEST_CHANGES" })).rejects.toThrow(
    /Check GitHub/,
  );
  await expect(send({ ...input, ticket: visible.ticket })).rejects.toThrow(/already sent/);
  expect(posted).toHaveLength(1);
});
