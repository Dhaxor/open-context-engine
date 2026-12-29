import * as React from "react";
import { Check, CircleDot, CirclePause, GitBranch, Plus, X } from "lucide-react";
import { groupSessions } from "../session-order";
import type { SessionSummary } from "./components";
import { Icon, type Job } from "./workbench";
export function SessionList({
  sessions,
  jobs,
  select,
  create,
  close,
}: {
  sessions: SessionSummary[];
  jobs: Job[];
  select: (id: string) => void;
  create?: () => void;
  close: (id: string) => void;
}) {
  const { active, recent } = React.useMemo(() => groupSessions(sessions, jobs), [sessions, jobs]);
  const [expanded, expand] = React.useState(false);
  const line = ({ s, job, working, index, attention }: (typeof active)[number]) => {
    const ready = job?.stage === "ready";
    const status =
      attention ||
      (s.running
        ? "Working"
        : (job?.stage ??
          (s.branch && s.branch !== s.title ? s.branch : index === 0 ? "Primary checkout" : s.status)));
    const Mark = attention ? CirclePause : working ? CircleDot : ready ? Check : GitBranch;
    return (
      <div
        key={s.id}
        className="wb-session"
        data-selected={s.active}
        data-state={attention ? "attention" : working ? "working" : ready ? "ready" : ""}
      >
        <button
          disabled={s.status !== "ready"}
          title={s.error || s.title}
          aria-current={s.active ? "page" : undefined}
          onClick={() => select(s.id)}
        >
          <Mark />
          <span>
            {s.title || s.branch || "Workspace"}
            <small data-approval={!!attention}>
              {status}
              {s.changedFiles > 0 && " · " + s.changedFiles + " changed"}
            </small>
          </span>
        </button>
        {index > 0 && (
          <Icon label={"Close " + s.title} disabled={working} onClick={() => close(s.id)}>
            <X />
          </Icon>
        )}
      </div>
    );
  };
  return (
    <>
      <div className="wb-label">
        {active.length ? "Active" : "Sessions"}{" "}
        {create && (
          <Icon label="New parallel session" onClick={create}>
            <Plus />
          </Icon>
        )}
      </div>
      {active.map(line)}
      {!!recent.length && (
        <>
          <div className="wb-label">Recent</div>
          {recent.slice(0, expanded ? recent.length : 4).map(line)}
          {recent.length > 4 && (
            <button aria-expanded={expanded} onClick={() => expand(!expanded)}>
              {expanded ? "Show fewer sessions" : "Show " + (recent.length - 4) + " more sessions"}
            </button>
          )}
        </>
      )}
    </>
  );
}
