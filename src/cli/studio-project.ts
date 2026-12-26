/** Identical project, task and approval boundaries in Studio and Electron. */
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import * as pathMod from "node:path";
import { realpathSync } from "node:fs";
import { WorktreeManager } from "../trace/worktree";
import { SessionRegistry } from "../trace/registry";
import { WorkspaceTools } from "../trace/intelligence";
import { buildSession, type BuildSessionInput } from "./session";

export async function openStudioProject({ opts: projectOpts, diag, resolveConfig, fatal }:
  Omit<BuildSessionInput, "interactive" | "traced">) {
  const workspace = realpathSync(projectOpts.workspace);
  const projectId = createHash("sha256").update(workspace).digest("hex");
  const data = pathMod.join(homedir(), ".open-context", "studio", projectId);
  // Distinct clones can share both a directory name and a task title.
  const worktrees = new WorktreeManager({
    repoRoot: workspace,
    baseDir: pathMod.join(tmpdir(), "oce-worktrees", projectId.slice(0, 24)),
  });
  const parallel = projectOpts.parallel !== false && await worktrees.isRepo();
  const mainBranch = parallel ? (await worktrees.list()).find(w => w.main)?.branch : undefined;

  const built = await buildSession({
    opts: { ...projectOpts, branch: mainBranch },
    diag, interactive: true, traced: true,
    resolveConfig,
    fatal,
  });
  if (!built.trace) fatal("Trace session could not be built.");

  built.trace!.workspaceTools = new WorkspaceTools(built.ctx, built.sessionStore, data);

  // Parallel sessions need git worktrees for isolation: two agents editing one
  // checkout see each other's half-finished edits. Without a repository the
  // harness runs one session, which is the pre-existing behaviour.
  if (!parallel && projectOpts.parallel !== false) {
    diag.progress("Not a git repository — running a single session.\n");
  }

  const registry = new SessionRegistry({
    taskDir: pathMod.join(data, "tasks"),
    verification: { commands: projectOpts.check ?? [], policy: built.ctx.getPolicy() },
    ...(parallel ? { worktrees } : {}),
    build: async ({ workspace, title, branch, recover }) => {
      // A sibling session is the same stack rooted at its own worktree.
      const child = await buildSession({
        opts: { ...projectOpts, workspace, branch, storePath: undefined, resume: undefined, continue: !!recover },
        diag, interactive: true, traced: true,
        resolveConfig,
        fatal: (message) => { throw new Error(message); },
      });
      if (!child.trace) throw new Error(`Could not start a session for ${title}.`);
      child.trace.workspaceTools = new WorkspaceTools(child.ctx, child.sessionStore, data);
      return { session: child.trace, close: child.close };
    },
  });
  registry.adopt(built.sessionId, { session: built.trace!, close: built.close }, {
    title: mainBranch ?? "main",
    workspace: built.config.workspaceRoot,
    branch: mainBranch,
  });

  return { built, session: built.trace!, registry: parallel ? registry : undefined, close: () => registry.closeAll() };
}
