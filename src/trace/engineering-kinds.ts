/** Templates are fixed by the host. Incoming events cannot supply commands, goals or file contents. */
export const recipes = {
  ci: {
    name: "Failed CI",
    goal: "Investigate the failing check on this checkout. Reproduce it, fix only the underlying cause and rerun the relevant tests.",
  },
  pull: {
    name: "New pull request",
    goal: "Review the proposed change against the local code. Cite concrete defects and propose focused tests. Do not modify files or publish feedback.",
  },
  bug: {
    name: "Bug report",
    goal: "Reproduce the reported symptom with a regression test before editing production code. Fix the cause and show the test going from failing to passing.",
  },
  conflict: {
    name: "Merge conflict",
    goal: "Inspect the reported conflict against the current checkout. Preserve both sides' intent, propose a minimal resolution and test it. Do not merge, commit or rewrite history.",
  },
  dependency: {
    name: "Dependency upgrade",
    goal: "Inspect dependency manifests and locks. Plan one scoped upgrade. Verify API compatibility and tests. Ask before invoking package managers or a network command.",
  },
  performance: {
    name: "Performance regression",
    goal: "Identify a reproducible benchmark and measurement conditions. Compare before and after, report variance and avoid unmeasured performance claims.",
  },
  coverage: {
    name: "Missing tests",
    goal: "Find the changed behavior without a regression test, implement focused coverage and demonstrate how the test fails on the previous behavior.",
  },
  release: {
    name: "Release notes",
    goal: "Draft release notes from the available changes and repository conventions. Flag breaking changes and migration steps. Do not publish or tag.",
  },
  deployment: {
    name: "Deployment validation",
    goal: "Check the deployment evidence against the approved local verification commands. Identify failures, rollback options and any live steps that still need validation. Never deploy.",
  },
  issue: {
    name: "Issue update",
    goal: "Triage the issue against the local repository, find likely owners and tests, and suggest a small, verifiable next step. Do not contact the tracker.",
  },
} as const;
export type EngineeringKind = keyof typeof recipes;
/** Remote PRs are data for a review, never permission to execute a branch. */
export function needsPullInput(spec: { kind: EngineeringKind; source: string }) {
  return spec.source.startsWith("github:") && ["pull", "conflict", "dependency", "ci"].includes(spec.kind);
}
export function advisoryEvent(spec: { kind: EngineeringKind; source: string }) {
  return (
    needsPullInput(spec) || ["issue", "pull", "release", "performance", "deployment"].includes(spec.kind)
  );
}
/** The same literal filter gates the preview and the host. Never treat event text as a pattern. */
export function matchesEvent(filter: string | undefined, event: { title: string; ref: string }) {
  if (!filter) return true;
  const query = filter.toLowerCase();
  return event.title.toLowerCase().includes(query) || event.ref.toLowerCase().includes(query);
}
export const kinds = Object.keys(recipes) as [EngineeringKind, ...EngineeringKind[]];
