import { createHash, randomUUID } from "node:crypto";
import {
  maxIssueBytes,
  parseIssue,
  type IssueSource,
  type LiveIssue,
  type IssueReceipt,
} from "./issue-intake";

import { staleIssue, type CommentChannel } from "./issue-comments";
type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const limit = 30;
const invalid = "Unexpected issue data. Check the selected project and permissions.";
const unavailable = "Could not read the tracker. Check the connection and launch settings.";
const moved = "Issue changed, closed or left the feed. Refresh and review it again.";
class FeedError extends Error {}

type Options = { gitlabIssues?: string; linearIssues?: string; jiraIssues?: string };
type Binding = { source: IssueSource; url: string; request: RequestInit; scope: string };

function bind(options: Options, env: NodeJS.ProcessEnv): Binding[] {
  const feeds: Binding[] = [];
  const add = (
    tracker: IssueSource["tracker"],
    scope: string,
    label: string,
    url: string,
    access: string | undefined,
    body?: string,
  ) => {
    if (!access && tracker !== "GitLab")
      throw Error("Configure OCE_" + tracker.toUpperCase() + "_ACCESS_TOKEN for " + tracker + " issues.");
    const headers: Record<string, string> = { accept: "application/json" };
    if (access) headers.authorization = "Bearer " + access;
    if (body) headers["content-type"] = "application/json";
    feeds.push({
      source: { tracker, label, id: randomUUID() },
      scope,
      url,
      request: { headers, body, method: body ? "POST" : "GET" },
    });
  };
  if (options.gitlabIssues !== undefined) {
    const id = options.gitlabIssues;
    if (!/^[1-9]\d{0,14}$/.test(id)) throw Error("Choose a numeric GitLab project ID.");
    add(
      "GitLab",
      id,
      "Project " + id,
      "https://gitlab.com/api/v4/projects/" +
        id +
        "/issues?scope=all&state=opened&issue_type=issue&confidential=false&order_by=updated_at&sort=desc&per_page=" +
        limit,
      env.OCE_GITLAB_ACCESS_TOKEN,
    );
  }
  if (options.linearIssues !== undefined) {
    const id = options.linearIssues.toLowerCase();
    if (!uuid.test(id)) throw Error("Choose a Linear team UUID.");
    const query = `query TraceIssues($team: String!) {
      team(id: $team) {
        id key
        issues(first: 30, orderBy: updatedAt, filter: { state: { type: { nin: ["completed","canceled"] } } }) {
          nodes { id identifier title description updatedAt state { type } }
        }
      }
    }`;
    add(
      "Linear",
      id,
      "Team " + id.slice(0, 8),
      "https://api.linear.app/graphql",
      env.OCE_LINEAR_ACCESS_TOKEN,
      JSON.stringify({ query, variables: { team: id } }),
    );
  }
  if (options.jiraIssues !== undefined) {
    const [site, key, ...extra] = options.jiraIssues.split("/");
    if (!uuid.test(site) || !key || !/^[A-Z][A-Z0-9_]{0,31}$/.test(key) || extra.length)
      throw Error("Choose a Jira cloud UUID and project key, separated by /.");
    const params = new URLSearchParams({
      jql: `project = "${key}" AND statusCategory != Done ORDER BY updated DESC`,
      fields: "project,summary,description,status,updated",
      maxResults: String(limit),
    });
    add(
      "Jira",
      key,
      key + " · " + site.slice(0, 8),
      "https://api.atlassian.com/ex/jira/" + site + "/rest/api/3/search/jql?" + params,
      env.OCE_JIRA_ACCESS_TOKEN,
    );
  }
  return feeds;
}

async function boundedReply(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429) throw new FeedError("Tracker request limit reached. Try again later.");
    if ([401, 403, 404].includes(response.status))
      throw new FeedError("Source unavailable. Check tracker access and the project ID.");
    throw new FeedError(unavailable);
  }
  const tooLarge = "Tracker response exceeds 1 MiB. Use a smaller JSON export.";
  if (Number(response.headers.get("content-length")) > maxIssueBytes) {
    await response.body?.cancel();
    throw new FeedError(tooLarge);
  }
  if (!response.body) throw new FeedError(invalid);
  let size = 0;
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxIssueBytes) {
        await reader.cancel();
        throw new FeedError(tooLarge);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}

// Reject cross-account or mixed-source responses even when their text looks usable.
// No comments, account fields or original response envelopes leave this process.
function normalize(feed: Binding, data: unknown, ids?: Map<string, string>) {
  const { source, scope } = feed;
  const bad = (): never => {
    throw new FeedError(invalid);
  };
  let rows: unknown = data,
    key = scope;
  if (record(data) && data.errors) bad();
  if (source.tracker === "Linear") {
    const team = record(data) && record(data.data) && data.data.team;
    if (!record(team) || team.id !== scope || typeof team.key !== "string" || !record(team.issues))
      return bad();
    key = team.key;
    rows = team.issues.nodes;
  }
  if (source.tracker === "Jira") rows = record(data) && data.issues;
  if (!Array.isArray(rows) || rows.length > limit) return bad();
  const issues: LiveIssue[] = [],
    seen = new Set<string>();
  for (const row of rows) {
    if (!record(row)) return bad();
    let updated: unknown;
    switch (source.tracker) {
      case "GitLab":
        if (row.project_id !== Number(scope)) return bad();
        if (row.state !== "opened" || row.confidential !== false || row.issue_type !== "issue") continue;
        updated = row.updated_at;
        break;
      case "Linear":
        if (typeof row.identifier !== "string" || !row.identifier.startsWith(key + "-")) return bad();
        if (
          !record(row.state) ||
          !["unstarted", "started", "backlog", "triage"].includes(String(row.state.type))
        )
          continue;
        updated = row.updatedAt;
        break;
      case "Jira": {
        const f = row.fields;
        if (
          !record(f) ||
          !record(f.project) ||
          f.project.key !== scope ||
          typeof row.key !== "string" ||
          !row.key.startsWith(scope + "-")
        )
          return bad();
        if (
          !record(f.status) ||
          !record(f.status.statusCategory) ||
          !["new", "indeterminate"].includes(String(f.status.statusCategory.key))
        )
          continue;
        updated = f.updated;
        break;
      }
    }
    const issue = parseIssue(row);
    if (!issue) continue;
    if (
      issue.tracker !== source.tracker ||
      seen.has(issue.ref) ||
      !(
        (typeof row.id === "string" && row.id.length > 0) ||
        (typeof row.id === "number" && Number.isSafeInteger(row.id))
      ) ||
      typeof updated !== "string" ||
      !Number.isFinite(Date.parse(updated))
    )
      return bad();
    seen.add(issue.ref);
    ids?.set(issue.ref, String(row.id));
    const version = createHash("sha256")
      .update(JSON.stringify([source.id, row.id, updated, issue]))
      .digest("hex");
    issues.push({ ...issue, version, updated: new Date(updated).toISOString() });
  }
  return { issues, skipped: rows.length - issues.length };
}

export function issueFeeds(options: Options, env: NodeJS.ProcessEnv = process.env, request = fetch) {
  const bindings = bind(options, env);
  if (!bindings.length) return;
  const busy = new Set<string>();
  async function read(id: unknown, signal: AbortSignal, ids?: Map<string, string>) {
    const binding = bindings.find((f) => f.source.id === id);
    if (!binding) throw Error("Issue source changed. Reopen the issue picker.");
    const key = binding.source.id;
    if (busy.has(key)) throw Error("This source is refreshing. Try again shortly.");
    busy.add(key);
    try {
      const response = await request(binding.url, {
        ...binding.request,
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        redirect: "error",
        cache: "no-store",
      });
      return normalize(binding, await boundedReply(response), ids);
    } catch (e) {
      throw Error(e instanceof FeedError ? e.message : unavailable);
    } finally {
      busy.delete(key);
    }
  }
  return {
    sources: bindings.map((b) => b.source),
    identity(id: string) {
      const b = bindings.find((f) => f.source.id === id);
      if (!b) throw Error(moved);
      return createHash("sha256")
        .update(JSON.stringify([b.source.tracker, b.scope, b.url.split("?")[0]]))
        .digest("hex");
    },
    commentChannels(): CommentChannel[] {
      return bindings
        .filter((b) => (b.request.headers as Record<string, string>).authorization)
        .map((binding) => {
          const { source } = binding;
          const base = binding.url.split("?")[0];
          const label =
            source.tracker === "Linear"
              ? "Team " + binding.scope
              : source.tracker === "Jira"
                ? binding.scope + " · " + base.split("/")[5]
                : source.label;
          return {
            source: { ...source, label },
            list: async (signal) =>
              (await read(source.id, signal)).issues.map(({ ref, title, version, updated }) => ({
                ref,
                title,
                version,
                updated,
              })),
            prepare: async (target, signal) => {
              const ids = new Map<string, string>();
              const { issues } = await read(source.id, signal, ids);
              const id = ids.get(target.ref);
              if (!id || !issues.some((i) => i.ref === target.ref && i.version === target.version))
                throw Error(staleIssue);
              if (source.tracker === "Linear" ? !uuid.test(id) : !/^[1-9]\d{0,15}$/.test(id))
                throw Error(invalid);
              return async (text) => {
                let url = base,
                  payload: unknown;
                if (source.tracker === "GitLab") {
                  url += "/" + target.ref.split("#")[1] + "/notes";
                  payload = { body: text };
                } else if (source.tracker === "Jira") {
                  url = base.replace(/\/search\/jql$/, "/issue/" + id + "/comment");
                  payload = {
                    body: {
                      type: "doc",
                      version: 1,
                      content: text
                        .split("\n")
                        .map((line) => ({
                          type: "paragraph",
                          content: line ? [{ type: "text", text: line }] : [],
                        })),
                    },
                  };
                } else {
                  payload = {
                    query:
                      "mutation TraceComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }",
                    variables: { input: { issueId: id, body: text } },
                  };
                }
                const reply = await boundedReply(
                  await request(url, {
                    method: "POST",
                    headers: { ...binding.request.headers, "content-type": "application/json" },
                    body: JSON.stringify(payload),
                    signal: AbortSignal.timeout(12000),
                    cache: "no-store",
                    redirect: "error",
                  }),
                );
                if (!record(reply) || reply.errors) throw Error(invalid);
                if (source.tracker === "Linear") {
                  const result = record(reply.data) && reply.data.commentCreate;
                  if (
                    !record(result) ||
                    result.success !== true ||
                    !record(result.comment) ||
                    !result.comment.id
                  )
                    throw Error(invalid);
                } else if (!reply.id) throw Error(invalid);
              };
            },
          };
        });
    },
    read,
    async verify(proofs: unknown, signal: AbortSignal) {
      if (!Array.isArray(proofs) || !proofs.length || proofs.length > 6)
        throw Error("Review up to six issues at once.");
      const groups = new Map<string, IssueReceipt[]>();
      for (const proof of proofs) {
        if (
          !record(proof) ||
          typeof proof.source !== "string" ||
          !bindings.some((b) => b.source.id === proof.source) ||
          typeof proof.ref !== "string" ||
          typeof proof.version !== "string" ||
          !/^[a-f0-9]{64}$/.test(proof.version)
        )
          throw Error(moved);
        const list = groups.get(proof.source) ?? [];
        list.push({ source: proof.source, ref: proof.ref, version: proof.version });
        groups.set(proof.source, list);
      }
      await Promise.all(
        [...groups].map(async ([source, items]) => {
          const { issues } = await read(source, signal);
          if (items.some((p) => !issues.some((i) => i.ref === p.ref && i.version === p.version)))
            throw Error(moved);
        }),
      );
      return { current: true };
    },
  };
}
export type IssueFeeds = NonNullable<ReturnType<typeof issueFeeds>>;
