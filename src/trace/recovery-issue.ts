/** Safe to display in the queue. No raw Git output or environment paths. */
export const recoveryIssues = {
  missing: "The saved worktree is unavailable. Restore the original checkout at its saved location.",
  moved: "Git lists this branch at another location. Return the original worktree to its saved path.",
  branch: "The worktree is on a different branch. Restore the saved branch before reattaching.",
  registration: "The directory does not match this repository’s linked worktree. Check the original Git registration.",
  changed: "The scheduled revision changed. Reattach the worktree to review the current changes.",
} as const;

export type RecoveryIssue = keyof typeof recoveryIssues;
export function isRecoveryIssue(value: unknown): value is RecoveryIssue {
  return typeof value === "string" && Object.hasOwn(recoveryIssues, value);
}

export class WorktreeRecoveryError extends Error {
  constructor(readonly issue: RecoveryIssue) {
    super(recoveryIssues[issue]);
  }
}
