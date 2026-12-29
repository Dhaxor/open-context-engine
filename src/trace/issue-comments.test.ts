import { describe, it, expect, vi } from "vitest";
import { GitHub } from "./github";
import { IssueComments, type CommentReview, type CommentTarget } from "./issue-comments";
import { issueFeeds } from "./issue-feeds";

const team = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const stamp = "2026-09-01T12:10:00Z";
const signal = new AbortController().signal;
const text = "Fixed launch.\nVerified in the test workspace.";
const git = {
  id: 51,
  iid: 9,
  project_id: 27,
  state: "opened",
  confidential: false,
  issue_type: "issue",
  updated_at: stamp,
  title: "Fix launch",
  description: "Keep preferences",
};
const linear = {
  id,
  identifier: "UX-4",
  title: "Fix navigation",
  updatedAt: stamp,
  state: { type: "started" },
};
const jira = {
  id: "111",
  key: "DEV-2",
  fields: {
    summary: "Restore focus",
    project: { key: "DEV" },
    updated: stamp,
    status: { statusCategory: { key: "new" } },
  },
};
const env = {
  OCE_LINEAR_ACCESS_TOKEN: "local-fixture",
  OCE_JIRA_ACCESS_TOKEN: "local-fixture",
  OCE_GITLAB_ACCESS_TOKEN: "local-fixture",
};
const opts = { gitlabIssues: "27", linearIssues: team, jiraIssues: team + "/DEV" };
function fixture(which = 0) {
  let time = 0;
  let rows: unknown = [
    [git],
    { data: { team: { id: team, key: "UX", issues: { nodes: [linear] } } } },
    { issues: [jira] },
  ][which];
  let response: unknown =
    which === 1 ? { data: { commentCreate: { success: true, comment: { id } } } } : { id: 91 };
  const posts: { url: string; options: RequestInit }[] = [];
  const request = vi.fn(async (url: unknown, options: RequestInit = {}) => {
    if (!options.body || String(options.body).includes("query TraceIssues")) return Response.json(rows);
    posts.push({ url: String(url), options });
    return Response.json(response);
  });
  const feeds = issueFeeds(opts, env, request)!;
  const gate = new IssueComments(feeds.commentChannels(), () => time);
  const source = feeds.sources[which].id;
  const act = (input: unknown, s = signal) => gate.act(input, s);
  async function select() {
    const [row] = (await act({ op: "list", source })) as CommentTarget[];
    return { op: "review", source, ref: row.ref, version: row.version, text };
  }
  const review = async () => (await act(await select())) as CommentReview;
  const post = (r: CommentReview) => act({ op: "post", approved: true, ticket: r.ticket });
  return {
    gate,
    act,
    review,
    select,
    post,
    rows: (v: unknown) => (rows = v),
    reply: (v: unknown) => (response = v),
    posts,
    request,
    source,
    time: (v: number) => (time = v),
  };
}

describe("issue comments", () => {
  it("does not grant write channels for anonymous access or unbound trackers", () => {
    expect(() => new IssueComments([])).toThrow(/tracker/);
    const a = issueFeeds({ gitlabIssues: "27" }, {})!;
    expect(a.commentChannels()).toEqual([]);
    const b = issueFeeds({ gitlabIssues: "27" }, {})!;
    expect(a.identity(a.sources[0].id)).toEqual(b.identity(b.sources[0].id));
    const one = issueFeeds({ jiraIssues: team + "/DEV" }, env)!;
    const two = issueFeeds({ jiraIssues: id + "/DEV" }, env)!;
    expect(one.identity(one.sources[0].id)).not.toBe(two.identity(two.sources[0].id));
  });
  it.each(["GitLab", "Linear", "Jira"])(
    "posts exactly the reviewed bytes to %s after rechecking",
    async (name) => {
      const x = fixture(["GitLab", "Linear", "Jira"].indexOf(name));
      const r = await x.review();
      expect(JSON.stringify(r)).not.toMatch(/local-fixture|Keep preferences/);
      expect(r.source.tracker).toBe(name);
      expect(r.text).toBe(text);
      expect(x.posts).toHaveLength(0);
      for (const change of [
        { approved: false },
        { approved: true, text: "substitution" },
        { approved: true, source: "elsewhere" },
      ]) {
        await expect(x.act({ op: "post", ticket: r.ticket, ...change })).rejects.toThrow();
      }
      const attempts = await Promise.allSettled([x.post(r), x.post(r)]);
      expect(attempts.filter((p) => p.status === "fulfilled")).toHaveLength(1);
      expect(x.posts).toHaveLength(1);
      const { url, options } = x.posts[0];
      expect(options).toMatchObject({ redirect: "error", method: "POST", cache: "no-store" });
      const body = JSON.parse(String(options.body));
      if (name === "GitLab") {
        expect(url).toBe("https://gitlab.com/api/v4/projects/27/issues/9/notes");
        expect(body).toEqual({ body: text });
      }
      if (name === "Jira") {
        expect(r.source.label).toContain(team);
        expect(url).toBe("https://api.atlassian.com/ex/jira/" + team + "/rest/api/3/issue/111/comment");
        expect(body.body.content.map((row: any) => row.content[0].text).join("\n")).toBe(text);
      }
      if (name === "Linear") {
        expect(url).toBe("https://api.linear.app/graphql");
        expect(body.variables.input).toEqual({ issueId: id, body: text });
      }
      await expect(x.review()).rejects.toThrow(/submitted/);
    },
  );
  it("rejects unapproved, private, ambiguous or command-bearing updates before a read", async () => {
    const x = fixture();
    for (const body of [
      "",
      " /close",
      "done\n/assign",
      "@somebody",
      "[click](https://localhost/)",
      "a\u202e",
      "authorization: example",
      "a".repeat(2200),
      "a\n    /close",
      "![](x)",
    ]) {
      await expect(
        x.act({ op: "review", source: x.source, ref: "27#9", text: body, version: "a".repeat(64) }),
      ).rejects.toThrow();
    }
    expect(x.request).not.toHaveBeenCalled();
  });
  it("fails closed on changed, confidential or unavailable records, expired reviews and cancelled sends", async () => {
    for (const data of [
      [],
      [{ ...git, id: 52 }],
      [{ ...git, title: "New title" }],
      [{ ...git, confidential: true }],
      { errors: ["no"] },
    ]) {
      const x = fixture(),
        r = await x.review();
      x.rows(data);
      await expect(x.post(r)).rejects.toThrow();
      expect(x.posts).toHaveLength(0);
    }
    const x = fixture(),
      r = await x.review();
    x.time(120000);
    await expect(x.post(r)).rejects.toThrow(/expired/);
    const other = await x.review();
    await expect(
      x.act({ op: "post", ticket: other.ticket, approved: true }, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(x.posts).toHaveLength(0);
  });
  it("never automatically retries an ambiguous post, including an HTTP 200 GraphQL error", async () => {
    const x = fixture(1),
      r = await x.review(),
      other = await x.review();
    x.reply({ errors: ["untrusted"] });
    await expect(x.post(r)).rejects.toThrow(/confirmed/);
    await expect(x.post(other)).rejects.toThrow(/duplicate/);
    expect(x.posts).toHaveLength(1);
  });
  it("binds GitHub comments to open issues in the selected repository and passes text on stdin", async () => {
    const row = {
      number: 3,
      id: 41,
      title: "Refresh",
      html_url: "https://github.com/trace/example/issues/3",
      state: "open",
      locked: false,
      updated_at: stamp,
    };
    let current: any = row;
    const run = vi.fn(async (_bin: string, args: string[], _cwd: string, input?: string) => {
      if (input) return JSON.stringify({ id: 8 });
      return JSON.stringify(
        args[3].includes("?")
          ? [
              row,
              { ...row, locked: true },
              { ...row, pull_request: {} },
              { ...row, html_url: "https://github.com/other/example/issues/3" },
            ]
          : current,
      );
    });
    const channel = new GitHub("trace/example", run).commentChannel("/fixture");
    const gate = new IssueComments([channel]),
      source = channel.source.id;
    const list = (await gate.act({ op: "list", source }, signal)) as CommentTarget[];
    expect(list).toHaveLength(1);
    const review = () =>
      gate.act(
        { op: "review", source, ref: list[0].ref, version: list[0].version, text },
        signal,
      ) as Promise<CommentReview>;
    const post = async () =>
      gate.act({ op: "post", ticket: (await review()).ticket, approved: true }, signal);
    current = { ...row, pull_request: {} };
    await expect(post()).rejects.toThrow(/changed/);
    current = row;
    await expect(post()).resolves.toMatchObject({ posted: true });
    expect(run.mock.calls.filter((c) => c[3])).toEqual([
      [
        "gh",
        [
          "api",
          "--hostname",
          "github.com",
          "repos/trace/example/issues/3/comments",
          "--method",
          "POST",
          "--input",
          "-",
        ],
        "/fixture",
        JSON.stringify({ body: text }),
      ],
    ]);
  });
});
