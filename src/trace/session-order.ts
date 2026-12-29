import type { Task } from "./tasks";
type Item = {
  id: string;
  active: boolean;
  status: string;
  running: boolean;
  needsApproval?: boolean;
  createdAt?: string;
  activityAt?: string;
};
type Job = Pick<Task, "session" | "stage" | "log" | "plan"> & {
  attached?: boolean;
  awaitingCriteria?: boolean;
};
export function groupSessions<T extends Item>(sessions: T[], jobs: Job[]) {
  const byId = new Map(jobs.filter((t) => t.attached !== false).map((t) => [t.session, t]));
  const entries = sessions.map((s, index) => {
    const job = byId.get(s.id);
    const attention = s.needsApproval
      ? "Needs approval"
      : job?.awaitingCriteria
        ? "Review criteria"
        : job?.plan?.awaiting
          ? "Review plan"
          : job?.stage === "blocked"
            ? "Blocked"
            : s.status === "failed"
              ? "Session failed"
              : "";
    const working =
      s.running ||
      s.status === "starting" ||
      !!(job && ["working", "checking", "repairing", "queued"].includes(job.stage));
    const live = !!attention || s.active || working;
    const time = Math.max(Date.parse(s.activityAt ?? s.createdAt ?? "") || 0, job?.log?.at(-1)?.time ?? 0);
    return { s, job, index, attention, live, working, time };
  });
  const rank = (row: (typeof entries)[number]) => (row.attention ? 0 : row.s.active ? 1 : 2);
  return {
    active: entries.filter((e) => e.live).sort((a, b) => rank(a) - rank(b) || a.index - b.index),
    recent: entries.filter((e) => !e.live).sort((a, b) => b.time - a.time || b.index - a.index),
  };
}
