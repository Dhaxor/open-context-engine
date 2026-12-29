import type { TaskReport } from "./reports";
import type { SessionSummary } from "./registry";
import type { Task, Stage } from "./tasks";

export type InboxKind = "approval" | "blocked" | "paused" | "working" | "review" | "cancelled";
export interface InboxItem {
  project: number;
  session: string;
  task?: string;
  kind: InboxKind;
  title: string;
  branch?: string;
  agent?: string;
  detail: string;
  attached: boolean;
  time: number;
  failed: number;
  passed: number;
  revision?: string;
}

export const inboxGroups: Record<InboxKind, string> = {
  approval: "Needs approval",
  blocked: "Needs attention",
  paused: "Paused",
  working: "In progress",
  review: "Ready for review",
  cancelled: "Cancelled",
};

const stages: Record<Stage, InboxKind> = {
  blocked: "blocked",
  paused: "paused",
  ready: "review",
  queued: "working",
  repairing: "working",
  checking: "working",
  working: "working",
  cancelled: "cancelled",
};

// Keep the global roster cheap: no Git reads and no model text, tool output,
// full goals or worktree paths copied from another project's journal.
export function inboxItems(
  project: number,
  sessions: SessionSummary[],
  tasks: (Task & {
    attached: boolean;
    waiting?: string;
    awaitingCriteria?: boolean;
    conflict?: import("./worker-resolution").ConflictNotice;
  })[],
): InboxItem[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const claimed = new Set<string>();
  const rows: InboxItem[] = [];
  for (const task of tasks) {
    const s = task.attached ? byId.get(task.session) : undefined;
    if (s) claimed.add(s.id);
    const planReview = s && task.stage === "paused" && task.plan?.awaiting;
    const criteriaReview = s && task.stage === "paused" && task.awaitingCriteria;
    const kind =
      s?.needsApproval || planReview || criteriaReview || task.conflict ? "approval" : stages[task.stage];
    if (!Object.hasOwn(inboxGroups, kind)) continue;
    const checks = task.stage === "ready" || task.stage === "blocked" ? task.checks : undefined;
    rows.push({
      project,
      session: task.session,
      task: task.id,
      kind,
      title: task.title,
      branch: task.branch,
      agent: task.agent,
      detail: s?.needsApproval
        ? "Review pending tool request"
        : criteriaReview
          ? "Review acceptance criteria"
          : planReview
            ? "Review proposed task plan"
            : task.waiting || task.detail,
      attached: !!s,
      time: task.log.at(-1)?.time ?? 0,
      failed: checks?.filter((c) => !c.passed).length ?? 0,
      passed: checks?.filter((c) => c.passed).length ?? 0,
      revision: task.revision,
    });
  }
  for (const s of sessions) {
    if (
      claimed.has(s.id) ||
      (!s.running &&
        !s.needsApproval &&
        s.attention?.event !== "error" &&
        s.status !== "failed" &&
        s.status !== "starting")
    )
      continue;
    rows.push({
      project,
      session: s.id,
      kind: s.needsApproval
        ? "approval"
        : s.status === "failed" || (!s.running && s.attention?.event === "error")
          ? "blocked"
          : "working",
      title: s.title,
      branch: s.branch,
      attached: s.status === "ready",
      detail: s.needsApproval
        ? "Review pending tool request"
        : !s.running && s.attention?.event === "error"
          ? "The last turn reported an error"
          : s.status === "failed"
            ? "Session failed to start"
            : s.status === "starting"
              ? "Opening workspace"
              : "Running turn",
      time: Date.parse(s.createdAt) || 0,
      passed: 0,
      failed: 0,
    });
  }
  return rows;
}
export function orderInbox(rows: InboxItem[]) {
  const keys = Object.keys(inboxGroups);
  return rows.sort(
    (a, b) => keys.indexOf(a.kind) - keys.indexOf(b.kind) || b.time - a.time || a.project - b.project,
  );
}

export function runLabel(row: TaskReport) {
  return row.team ? "Plan · " + row.team.join(" + ") : row.agent;
}
export function agentStats(reports: TaskReport[]) {
  const groups = new Map<
    string,
    {
      agent: string;
      runs: number;
      ready: number;
      repairs: number;
      time: number;
      tokens: number;
      cost: number;
      priced: number;
      estimated: number;
    }
  >();
  for (const row of reports) {
    if (row.result !== "blocked" && row.result !== "ready") continue;
    const key = runLabel(row);
    const s = groups.get(key) ?? {
      agent: key,
      runs: 0,
      ready: 0,
      repairs: 0,
      time: 0,
      tokens: 0,
      cost: 0,
      priced: 0,
      estimated: 0,
    };
    s.runs++;
    s.ready += Number(row.result === "ready");
    s.repairs += row.repairs;
    s.time += row.elapsedMs;
    s.tokens += row.tokens;
    s.estimated += row.estimated;
    if (row.cost !== undefined) {
      s.priced++;
      s.cost += row.cost;
    }
    groups.set(key, s);
  }
  return [...groups.values()].sort((a, b) => b.runs - a.runs || a.agent.localeCompare(b.agent));
}
