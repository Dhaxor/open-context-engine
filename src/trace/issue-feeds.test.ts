import { it, describe, expect, vi } from "vitest";
import { issueFeeds } from "./issue-feeds";
import { maxIssueBytes } from "./issue-intake";

const team = "00000000-0000-4000-8000-000000000001";
const stamp = "2026-09-01T12:10:00Z";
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
  author: { username: "do-not-send" },
};
const linear = {
  id: "item",
  identifier: "UX-4",
  title: "Fix navigation",
  description: "Preserve tabs",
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
    description: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "At startup" }] }],
    },
  },
};
const config = { gitlabIssues: "27", linearIssues: team, jiraIssues: team + "/DEV" };
const env = { OCE_LINEAR_ACCESS_TOKEN: "mock-linear-only", OCE_JIRA_ACCESS_TOKEN: "mock-jira-only" };
const signal = new AbortController().signal;

function example(payload: unknown = [git]) {
  let answer = payload;
  const request = vi.fn(async (_url: unknown, _options?: RequestInit) =>
    answer instanceof Response ? answer : Response.json(answer),
  );
  const feeds = issueFeeds(config, env, request)!;
  const ids = feeds.sources.map((s) => s.id);
  return {
    request,
    feeds,
    ids,
    read: (index = 0) => feeds.read(ids[index], signal),
    change: (val: unknown) => {
      answer = val;
    },
  };
}

describe("read-only issue feeds", () => {
  it("does nothing until explicitly enabled, scoped and connected", () => {
    expect(issueFeeds({}, {})).toBeUndefined();
    for (const opts of [
      { gitlabIssues: "1?scope=all" },
      { gitlabIssues: "0" },
      { linearIssues: "../team" },
      { jiraIssues: team + "/APP OR true" },
      { jiraIssues: "bad/APP" },
      { jiraIssues: team + "/APP/more" },
    ])
      expect(() => issueFeeds(opts, env)).toThrow();
    expect(() => issueFeeds({ linearIssues: team }, {})).toThrow(/OCE_LINEAR/);
    expect(() => issueFeeds({ jiraIssues: team + "/APP" }, {})).toThrow(/OCE_JIRA/);
    const { request, feeds } = example();
    expect(request).not.toHaveBeenCalled();
    expect(JSON.stringify(feeds)).not.toContain("mock-");
  });
  it("uses fixed read endpoints, separates providers and drops attribution and sensitive fields", async () => {
    const { request, read, change } = example([
      { ...git, description: "owner@example.test" },
      { ...git, iid: 10, confidential: true },
    ]);
    const a = await read();
    expect(a.skipped).toBe(1);
    expect(a.issues[0]).toMatchObject({ tracker: "GitLab", ref: "27#9", excluded: true });
    expect(JSON.stringify(a)).not.toMatch(/do-not-send|owner@/);
    change({
      data: {
        team: {
          id: team,
          key: "UX",
          issues: { nodes: [linear, { ...linear, identifier: "UX-6", state: { type: "completed" } }] },
        },
      },
    });
    expect(await read(1)).toMatchObject({ skipped: 1, issues: [{ tracker: "Linear", ref: "UX-4" }] });
    change({ issues: [jira] });
    expect(await read(2)).toMatchObject({
      issues: [{ tracker: "Jira", ref: "DEV-2", description: "At startup" }],
    });
    const [gl, lin, j] = request.mock.calls;
    expect(gl[0]).toContain("https://gitlab.com/api/v4/projects/27/issues?");
    expect(gl[1]?.headers).not.toHaveProperty("authorization");
    expect(lin[0]).toBe("https://api.linear.app/graphql");
    expect(lin[1]?.headers).toHaveProperty("authorization", "Bearer mock-linear-only");
    expect(lin[1]?.method).toBe("POST");
    expect(JSON.parse(String(lin[1]?.body))).toMatchObject({ variables: { team } });
    expect(lin[1]?.body).not.toMatch(/mutation|subscription|mock-/);
    expect(j[1]?.headers).toHaveProperty("authorization", "Bearer mock-jira-only");
    expect(new URL(String(j[0])).searchParams.get("jql")).toContain('project = "DEV" ');
    expect(j[0]).toContain("https://api.atlassian.com/ex/jira/" + team + "/rest/api/3/search/jql?");
    for (const [, opts] of request.mock.calls)
      expect(opts).toMatchObject({ redirect: "error", cache: "no-store" });
    expect([gl[1]?.method, j[1]?.method]).toEqual(["GET", "GET"]);
  });
  it("rejects another project, team, tracker, duplicate or partial response", async () => {
    const { read, change } = example();
    for (const wrong of [
      [{ ...git, project_id: 28 }],
      [{ ...git, identifier: "X-3" }],
      [git, git],
      Array(31).fill(git),
      { errors: [{ message: "private" }] },
    ]) {
      change(wrong);
      await expect(read()).rejects.toThrow(/Unexpected/);
    }
    change({ data: { team: { id: "wrong", key: "UX", issues: { nodes: [linear] } } } });
    await expect(read(1)).rejects.toThrow(/Unexpected/);
    change({ issues: [{ ...jira, fields: { ...jira.fields, project: { key: "OPS" } } }] });
    await expect(read(2)).rejects.toThrow(/Unexpected/);
  });
  it.each([
    { updated_at: "2026-10-01T11:00:00Z" },
    { id: 99 },
    { title: "New title" },
    { description: "Changed" },
    { state: "closed" },
    { confidential: true },
  ])("requires review on a new revision %o", async (patch) => {
    const { read, change, feeds, ids } = example();
    const [{ ref, version }] = (await read()).issues;
    const proof = [{ ref, version, source: ids[0] }];
    expect(await feeds.verify(proof, signal)).toEqual({ current: true });
    change([{ ...git, ...patch }]);
    await expect(feeds.verify(proof, signal)).rejects.toThrow(/changed/);
    change([]);
    await expect(feeds.verify(proof, signal)).rejects.toThrow(/changed/);
  });
  it("groups checks per source and rejects references from another session before requesting", async () => {
    const { read, feeds, request, ids } = example([git, { ...git, id: 52, iid: 10 }]);
    const proofs = (await read()).issues.map(({ ref, version }) => ({ ref, version, source: ids[0] }));
    await feeds.verify(proofs, signal);
    expect(request).toHaveBeenCalledTimes(2);
    const other = example();
    await expect(other.feeds.verify(proofs, signal)).rejects.toThrow();
    expect(other.request).not.toHaveBeenCalled();
    await expect(other.feeds.read("https://elsewhere.invalid", signal)).rejects.toThrow();
    await expect(feeds.verify(Array(7).fill(proofs[0]), signal)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("limits streamed bytes and hides provider errors", async () => {
    const { read, change, request } = example();
    change(new Response("x".repeat(maxIssueBytes + 1)));
    await expect(read()).rejects.toThrow(/1 MiB/);
    change(new Response("private", { status: 429 }));
    await expect(read()).rejects.toThrow(/limit/);
    change(new Response("private", { status: 403 }));
    await expect(read()).rejects.toThrow(/Source unavailable/);
    change(new Response("private"));
    await expect(read()).rejects.toThrow(/Could not read/);
    request.mockRejectedValueOnce(Error("private"));
    await expect(read()).rejects.toThrow(/Could not read/);
    change([]);
    expect(await read()).toEqual({ issues: [], skipped: 0 });
  });
  it("cancels work on disconnect, prevents concurrent refresh and permits retry", async () => {
    const { feeds, request, read, ids } = example();
    const ctrl = new AbortController();
    request.mockImplementationOnce(
      (_url, opts) =>
        new Promise((_, reject) => opts!.signal!.addEventListener("abort", () => reject(Error("cancel")))),
    );
    const pending = feeds.read(ids[0], ctrl.signal);
    await expect(read()).rejects.toThrow(/refreshing/);
    ctrl.abort();
    await expect(pending).rejects.toThrow(/Could not read/);
    expect((await read()).issues).toHaveLength(1);
  });
});
