import { inspectPull } from "./event-evidence";
import { createHash } from "node:crypto";
import type { IssueFeeds } from "./issue-feeds";
import type { GitHub } from "./github";
import type { EventSource, EngineeringEvent } from "./engineering";
import { kinds } from "./engineering-kinds";
import type { TaskReport } from "./reports";
const version = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 32);
export function eventSources(
  github: GitHub | undefined,
  cwd: string,
  issues: IssueFeeds | undefined,
  history: () => TaskReport[],
  allowed: (file: string) => boolean = () => false,
) {
  const sources: EventSource[] = [
    { id: "local", label: "Local event API", kinds },
    {
      id: "reports",
      label: "Project check history",
      kinds: ["ci", "performance", "coverage"],
      read: async (head) => {
        const recent = history().filter(
          (r) => !r.rolledBackAt && !r.reportOnly && !r.inspectionOnly && r.attempts.length,
        );
        const out: EngineeringEvent[] = [];
        for (const r of recent.slice(0, 12)) {
          const last = r.attempts.at(-1)!;
          if (!last.revision.startsWith(head + ":")) continue;
          const add = (kind: EngineeringEvent["kind"], title: string) =>
            out.push({ id: r.id, version: version(last), head, ref: r.id, title, kind });
          if (!last.passed) add("ci", "Check suite failed in a recent local task.");
          if (last.files && last.checks.length <= 1)
            add("coverage", "A recent task changed files without a non-Git check.");
          // Legacy reports only have executable names. Comparing those can mix
          // two checks from one run, different commands, or unrelated commits.
          if (!last.suite) continue;
          const peers = recent
            .filter((t) => t.finished < r.finished)
            .map((t) => t.attempts.at(-1)!)
            .filter((a) => a.suite === last.suite && a.revision.startsWith(head + ":"));
          for (const [index, check] of last.checks.entries()) {
            if (!index || !check.passed || check.duration <= 500) continue;
            const durations = peers
              .map((a) => a.checks[index])
              .filter((c) => c?.passed && c.name === check.name)
              .slice(0, 8)
              .map((c) => c.duration)
              .sort((a, b) => a - b);
            if (durations.length < 3) continue;
            const mid = Math.floor(durations.length / 2);
            const median = (durations[mid] + durations[Math.floor((durations.length - 1) / 2)]) / 2;
            if (median > 0 && check.duration > median * 1.5) {
              add(
                "performance",
                "Check " +
                  index +
                  " ran in " +
                  check.duration +
                  " ms. Recent median " +
                  median +
                  " ms across " +
                  durations.length +
                  " runs. Confirm on a stable runner.",
              );
              break;
            }
          }
        }
        return out;
      },
    },
  ];
  if (github)
    sources.push({
      id: "github:" + github.repo,
      label: "GitHub · " + github.repo,
      kinds: ["issue", "bug", "pull", "ci", "dependency", "conflict"],
      inspect: (ev) => inspectPull(github, cwd, ev, allowed),
      read: async (head) => {
        const data = await github.list(cwd),
          events: EngineeringEvent[] = [];
        for (const i of data.issues)
          events.push({
            id: "issue-" + i.number,
            version: version(i.title),
            head,
            ref: "#" + i.number,
            kind: /\b(bug|regression|broken)\b/i.test(i.title) ? "bug" : "issue",
            title: i.title,
          });
        for (const p of data.pulls) {
          const row = {
            id: "pr-" + p.number,
            head,
            ref: "#" + p.number,
            version: p.revision,
            title: p.title,
          };
          events.push({ ...row, kind: "pull" });
          if (p.mergeable === "CONFLICTING") events.push({ ...row, kind: "conflict" });
          if (/^(?:bump |chore\(deps\))/i.test(p.title)) events.push({ ...row, kind: "dependency" });
          if (p.checks.some((c: { status: string }) => /^(?:failure|failed|timed_out)$/i.test(c.status)))
            events.push({ ...row, kind: "ci" });
        }
        return events;
      },
    });
  for (const feed of issues?.sources ?? []) {
    sources.push({
      id: "tracker:" + issues!.identity(feed.id),
      label: feed.tracker + " · " + feed.label,
      kinds: ["issue", "bug"],
      read: async (head, signal) => {
        const data = await issues!.read(feed.id, signal);
        return data.issues
          .filter((i) => !i.excluded)
          .map((i) => ({
            id: i.ref,
            ref: i.ref,
            head,
            version: version([i.title, i.updated]),
            title: i.title,
            kind: /\b(bug|regression|broken)\b/i.test(i.title) ? "bug" : "issue",
          }));
      },
    });
  }
  return sources;
}
