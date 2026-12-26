import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { launch } from "../core/program";
import { isKeyishPath } from "../core/utils";
import type { WorktreeManager } from "./worktree";

type Run = (bin: string, args: string[], cwd: string) => Promise<string>;
const runTool: Run = async (bin, args, cwd) => {
  const p = launch(bin, args);
  try {
    const { stdout } = await promisify(execFile)(p.file, p.args, {
      ...p.options,
      cwd,
      timeout: 45000,
      maxBuffer: 2_000_000,
      windowsHide: true,
      env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout.trim();
  } catch {
    throw Error(bin + " failed. Check authentication, connectivity and branch permissions in a terminal.");
  }
};

export class GitHub {
  constructor(
    readonly repo: string,
    private run: Run = runTool,
  ) {
    if (!/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/.test(repo)) throw Error("Invalid GitHub repository.");
  }
  private async gh(cwd: string, ...args: string[]) {
    return this.run("gh", [...args, "--repo", this.repo], cwd);
  }
  async list(cwd: string) {
    const [issues, prs] = await Promise.all([
      this.gh(cwd, "issue", "list", "--limit", "20", "--json", "number,title"),
      this.gh(
        cwd,
        "pr",
        "list",
        "--limit",
        "20",
        "--json",
        "number,title,headRefName,headRefOid,reviewDecision,statusCheckRollup",
      ),
    ]);
    return {
      issues: JSON.parse(issues),
      pulls: JSON.parse(prs).map((p: any) => ({
        number: p.number,
        title: p.title,
        branch: p.headRefName,
        revision: p.headRefOid,
        decision: p.reviewDecision,
        checks: (p.statusCheckRollup ?? []).map((c: any) => ({
          name: c.name || c.context,
          status: c.conclusion || c.state || c.status,
        })),
      })),
    };
  }
  async feedback(cwd: string, number: number) {
    if (!Number.isSafeInteger(number) || number <= 0) throw Error("Invalid PR number.");
    const data = JSON.parse(
      await this.gh(cwd, "pr", "view", String(number), "--json", "reviews,comments,statusCheckRollup"),
    );
    const failed = (data.statusCheckRollup ?? []).filter((c: any) =>
      ["FAILURE", "ERROR", "TIMED_OUT"].includes(c.conclusion || c.state),
    );
    return {
      failed: failed.map((c: any) => String(c.name || c.context)),
      notes: [...data.reviews, ...data.comments]
        .filter((c) => c.body)
        .slice(-6)
        .map((c) => String(c.body).slice(0, 1200)),
    };
  }
  async draft(manager: WorktreeManager, cwd: string, revision: string, branch: string, title: string) {
    const diff = await manager.inspectChanges(cwd, false);
    const base = await manager.currentBranch();
    if (
      !base ||
      !diff.canLand ||
      diff.revision !== revision ||
      !diff.files.length ||
      diff.files.some(isKeyishPath) ||
      !/^trace\/[\w./-]+$/.test(branch)
    )
      throw Error("Refresh the branch, remove sensitive files and verify the patch again.");
    const [, tree, parent] = revision.split(":");
    // A single immutable commit. Neither a dirty Git index nor unrelated
    // intermediate commits are in the pushed tree. Never force-push.
    const commit = await this.run("git", ["commit-tree", tree, "-p", parent, "-m", title], cwd);
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw Error("Could not create a snapshot commit.");
    const head = branch + "-" + tree.slice(0, 10);
    // Use the same account as gh pr create. Scope the helper to this one
    // GitHub push, without saving configuration or reading any credentials.
    await this.run(
      "git",
      [
        "-c", "credential.https://github.com.helper=",
        "-c", "credential.https://github.com.helper=!gh auth git-credential",
        "push", "https://github.com/" + this.repo + ".git", commit + ":refs/heads/" + head,
      ],
      cwd,
    );
    try {
      const url = await this.gh(
        cwd,
        "pr",
        "create",
        "--draft",
        "--head",
        head,
        "--base",
        base,
        "--title",
        title,
        "--body",
        "Verified in Trace. Snapshot: " + tree + ". Review required.",
      );
      if (!url.startsWith("https://github.com/" + this.repo + "/pull/")) throw Error();
      return { url };
    } catch {
      throw Error("Pushed " + head + ". Draft creation failed. Check GitHub before retrying.");
    }
  }
}
