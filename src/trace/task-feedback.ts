import type { ContextSummary } from "./task-context";
import type { ContextEntry } from "./protocol";

export type Adaptation = {
  retained: number;
  added: number;
  removed: number;
  changed: number;
  suppressed: number;
  read: number;
};

export interface TaskFeedback {
  pinned: string[];
  observed: string[];
  suppressed: Set<string>;
  read: Set<string>;
  failures: string[];
}

/** Keep only paths. Never turn tool output, remembered text or error messages into instructions. */
export function liveEvidence(
  entries: Iterable<ContextEntry>,
  turn: number,
  liveReads: Set<string>,
): TaskFeedback {
  const suppressed = new Set<string>(),
    read = new Set<string>();
  const paths = [...entries].filter((e) => e.bucket === "files" || e.bucket === "retrieval");
  for (const e of paths) if (e.evicted) suppressed.add(e.label);
  // Removing one passage suppresses automatic inclusion of this file until restored.
  const current = paths.reverse().filter((e) => !suppressed.has(e.label));
  for (const e of current) if (e.bucket === "files" && (e.pinned || liveReads.has(e.id))) read.add(e.label);
  const take = (selected: typeof current) => [...new Set(selected.map((e) => e.label))].slice(0, 6);
  return {
    suppressed,
    read,
    failures: [],
    pinned: take(current.filter((e) => e.pinned)),
    observed: take(
      current.filter((e) => e.turn >= turn - 1 && !e.pinned && (e.bucket === "files" || liveReads.has(e.id))),
    ),
  };
}

// Only exact project-relative paths mentioned in a diagnostic may influence
// ordering. The compiler still applies policy, path and revision checks.
export function diagnosticPaths(output: string) {
  const paths = new Set<string>();
  for (const token of output.slice(0, 32000).split(/[\s"'\x60:[\]()<>,;]+/)) {
    const path = token.replaceAll("\\", "/").replace(/^\.\//, "");
    if (
      path.length > 240 ||
      path.startsWith("/") ||
      path.split("/").some((part) => !part || part === ".." || part.startsWith("."))
    )
      continue;
    if (/^[\w./-]+\.[a-z\d]{1,8}$/i.test(path)) paths.add(path);
    if (paths.size >= 24) break;
  }
  return [...paths];
}

export function updatedFocus(base: string[], control: TaskFeedback, paths: ReadonlySet<string>) {
  const unique = (items: string[]) =>
    [...new Set(items)].filter((p) => paths.has(p) && !control.suppressed.has(p));
  const current = unique(base);
  // Keep the main goal, then mix in new leads. A long log cannot crowd out the goal.
  return unique([
    ...current.slice(0, 1),
    ...unique(control.pinned).slice(0, 1),
    ...unique(control.failures).slice(0, 2),
    ...unique(control.observed).slice(0, 1),
    ...current,
    ...control.pinned,
    ...control.observed,
  ]).slice(0, 5);
}

export function updateSummary(
  previous: ContextSummary | undefined,
  summary: ContextSummary,
  feedback: TaskFeedback,
): Adaptation {
  const paths = (s?: ContextSummary) =>
    new Map(s?.sources.filter((e) => !!e.path).map((e) => [e.path!, e.revision]));
  const before = paths(previous),
    now = paths(summary);
  let retained = 0,
    changed = 0,
    read = 0;
  for (const [path, revision] of now) {
    if (feedback.read.has(path)) read++;
    if (!before.has(path)) continue;
    retained++;
    if (before.get(path) !== revision) changed++;
  }
  return {
    retained,
    changed,
    read,
    removed: before.size - retained,
    added: now.size - retained,
    suppressed: feedback.suppressed.size,
  };
}
