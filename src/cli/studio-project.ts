/** Identical project, task and approval boundaries in Studio and Electron. */
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import * as pathMod from "node:path";
import { realpathSync } from "node:fs";
import { GitHub } from "../trace/github";
import { LocalTerminal } from "../trace/terminal";
import { sandboxRequested } from "../agent/sandbox";
import { AgentHub } from "../trace/hub";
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

  // Validate launch options before building an index.
  const localModels = new Set<string>();
  new AgentHub(projectOpts, "Trace",localModels);
  const built = await buildSession({
    opts: { ...projectOpts, branch: mainBranch },
    diag, interactive: true, traced: true,
    resolveConfig,
    fatal,
  });
  if (!built.trace) fatal("Trace session could not be built.");

  built.trace!.hub = new AgentHub(projectOpts,built.trace!.meta().model,localModels);
  built.trace!.workspaceTools = new WorkspaceTools(built.ctx, built.sessionStore, data);

  built.trace!.workspaceTools.languageServer = projectOpts.lsp;
  const policy = built.ctx.getPolicy()?.agent;
  const allowTerminal = projectOpts.terminal && !policy?.shell && policy?.edits?.enabled !== false && !sandboxRequested(undefined);
  if (allowTerminal) built.trace!.terminal = new LocalTerminal(workspace);
  else if (projectOpts.terminal) diag.warn("Terminal unavailable under current policy.");

  // Parallel sessions need git worktrees for isolation: two agents editing one
  // checkout see each other's half-finished edits. Without a repository the
  // harness runs one session, which is the pre-existing behaviour.
  if (!parallel && projectOpts.parallel !== false) {
    diag.progress("Not a git repository — running a single session.\n");
  }

  const registry = new SessionRegistry({
    workers: Number(projectOpts.workers ?? 1),
    prepare: projectOpts.prepare,
    github: projectOpts.github && !policy?.shell && policy?.edits?.enabled !== false ? new GitHub(projectOpts.github) : undefined,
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
      child.trace.hub = new AgentHub(projectOpts,child.trace.meta().model,localModels);
      child.trace.workspaceTools = new WorkspaceTools(child.ctx, child.sessionStore, data);
      child.trace.workspaceTools.languageServer = projectOpts.lsp;
      if (allowTerminal && !child.ctx.getPolicy()?.agent?.shell && child.ctx.getPolicy()?.agent?.edits?.enabled !== false)
        child.trace.terminal = new LocalTerminal(workspace);
      return { session: child.trace, close: async () => { child.trace?.terminal?.close(); await child.close(); } };
    },
  });
  registry.adopt(built.sessionId, { session: built.trace!, close: async()=>{built.trace?.terminal?.close(); await built.close();} }, {
    title: mainBranch ?? "main",
    workspace: built.config.workspaceRoot,
    branch: mainBranch,
  });

  return { built, session: built.trace!, registry: parallel ? registry : undefined, close: () => registry.closeAll() };
}
