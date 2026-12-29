/** Identical project, task and approval boundaries in Studio and Electron. */
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import * as pathMod from "node:path";
import { realpathSync } from "node:fs";
import { GitHub } from "../trace/github";
import { LocalTerminal } from "../trace/terminal";
import { inheritPolicy, loadPolicy } from "../core/policy";
import { sandboxRequested } from "../agent/sandbox";
import { fingerprint } from "../trace/scheduler";
import { parseReserves, parseToolRates } from "../trace/spend";
import { localAddress, localServer, localTag, savedInference } from "../core/inference-policy";
import {ProjectAccounts} from "../trace/accounts";
import { automaticEndpoint, chooseFirstModel } from "./studio-start";
import { loadFileConfig } from "./config-file";
import { AgentHub } from "../trace/hub";
import { WorktreeManager } from "../trace/worktree";
import { loadEnvironment, requireEnvironment, environmentId } from "../trace/environment";
import { SessionRegistry } from "../trace/registry";
import { WorkspaceTools } from "../trace/intelligence";
import { buildSession, type BuildSessionInput } from "./session";

export async function openStudioProject({ opts: projectOpts, diag, resolveConfig, fatal }:
  Omit<BuildSessionInput, "interactive" | "traced">) {
  const inference = savedInference();
  if (projectOpts.zeroCost || inference) projectOpts = { ...projectOpts, zeroCost:true, hub:projectOpts.hub??"ollama",mcp:false };
  const workspace = realpathSync(projectOpts.workspace);
  const environment=projectOpts.environment!==undefined?loadEnvironment(pathMod.resolve(projectOpts.environment)):undefined;
  if(environment)requireEnvironment(workspace,environment);
  const approvedPolicy=projectOpts.requireOrgPolicy?loadPolicy(workspace):undefined;
  const validatePolicy=()=>{
    if(!approvedPolicy)return;
    const active=loadPolicy(workspace);
    if(!active.locked||active.warnings.length||fingerprint(active)!==fingerprint(approvedPolicy))
       throw Error("The required signed organization policy is missing, invalid or changed. Validate the lock and restart Studio.");
  };
  validatePolicy();
  const projectId = createHash("sha256").update(workspace).digest("hex");
  const data = pathMod.join(homedir(), ".open-context", "studio", projectId);
  // Distinct clones can share both a directory name and a task title.
  const worktrees = new WorktreeManager({
    repoRoot: workspace,
    // The journal cannot reconnect a scheduled checkout if the OS has
    // cleaned its temp directory. Existing trees still use Git's saved path.
    baseDir: projectOpts.resumeScheduled
      ? pathMod.join(homedir(), ".open-context", "worktrees", projectId.slice(0, 24))
      : pathMod.join(tmpdir(), "oce-worktrees", projectId.slice(0, 24)),
  });
  const parallel = projectOpts.parallel !== false && await worktrees.isRepo();
  const mainBranch = parallel ? (await worktrees.list()).find(w => w.main)?.branch : undefined;

  // Validate launch options before building an index.
  const dailyUSD = projectOpts.dailyUsd === undefined ? undefined : Number(projectOpts.dailyUsd);
  const reserveUSD = projectOpts.reserveUsd === undefined ? undefined : Number(projectOpts.reserveUsd);
  parseReserves(projectOpts.reserveModels, reserveUSD, dailyUSD);
  parseToolRates(projectOpts.toolRates);
  const localModels = new Set<string>();
  const endpoint = !inference && automaticEndpoint(projectOpts, loadFileConfig(workspace).config);
  const first = endpoint ? await chooseFirstModel(endpoint) : undefined;
  if (first && endpoint) {
    const hub=[...new Set([...(projectOpts.hub??"").split(",").filter(Boolean),"ollama"])].join(",");
    projectOpts={...projectOpts,provider:"ollama",hub,llmBaseUrl:endpoint,llmModel:first.status.model,firstModel:first.status};
    diag.progress(first.status.model ? "Selected installed local model "+first.status.model+".\n" :
      "Studio is ready for code search. Open Agent hub to choose a local model.\n");
  }
  const accounts=new ProjectAccounts(!!projectOpts.accounts,!!projectOpts.zeroCost,process.env,
    projectOpts.provider==="custom" || projectOpts.zeroCost ? projectOpts.llmBaseUrl : undefined);
  new AgentHub(projectOpts, "Trace",localModels);
  const primaryOpts = { ...projectOpts, branch: mainBranch };
  const built = await buildSession({
    opts: primaryOpts,
    diag, interactive: true, traced: true,
    resolveConfig,
    fatal,
  });
  if (!built.trace) fatal("Trace session could not be built.");

  const hubSettings=(run:typeof built,options:typeof projectOpts)=>{
    let nativeLocal=false;
    if (run.provider==="ollama") {
      try {
        nativeLocal=!!localAddress(options.llmBaseUrl??localServer)&&localTag(run.model);
      }catch{ /* A remote runtime has no automatic local label. */ }
    }
    return {...projectOpts,llmBaseUrl:options.llmBaseUrl,nativeLocal};
  };
  built.trace!.hub = new AgentHub(hubSettings(built,primaryOpts),built.trace!.meta().model,localModels,built.trace!.meta().provider,accounts);
  if(first)built.trace!.hub.syncLocal(first.models);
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

  // Use the same launch identity for primary and fresh worktrees. The
  // resolved provider, policy and tools must match before an unattended run.
  const settingsFor=(child:typeof built,childOpts:typeof projectOpts)=>fingerprint([
    child.provider, child.model, childOpts.llmBaseUrl,
    child.config.embedding.provider, child.config.embedding.model, child.config.embedding.baseUrl,
    child.ctx.getPolicy(), child.tools.map(tool=>tool.name).sort(), mainBranch,
    childOpts.hub, childOpts.acp, childOpts.route, childOpts.memory, childOpts.env,
    childOpts.audit, childOpts.rates, childOpts.mcp, childOpts.lsp, childOpts.terminal,
    ...(sandboxRequested() ? ["sandbox-required"] : []),
    ...(environment ? ["environment",environmentId(environment)] : []),
    ...(approvedPolicy ? ["require-org-policy"] : []),
    ...(childOpts.zeroCost ? ["zero-cost"] : []),
  ]);
  const registry = new SessionRegistry({
    environment,validatePolicy,
    localGit: !!projectOpts.git && built.trace!.workspaceTools.gitAllowed(),
    resumeScheduled: projectOpts.resumeScheduled === true,
    workers: Number(projectOpts.workers ?? 1),
    reserveUSD, dailyUSD, reserveModels: projectOpts.reserveModels, toolRates: projectOpts.toolRates,
    prepare: projectOpts.prepare,
    github: projectOpts.github && !policy?.shell && policy?.edits?.enabled !== false ? new GitHub(projectOpts.github) : undefined,
    taskDir: pathMod.join(data, "tasks"),
    pluginCatalog: projectOpts.pluginCatalog ? pathMod.resolve(projectOpts.pluginCatalog) : undefined,
    verification: { commands: projectOpts.check ?? [], policy: built.ctx.getPolicy() },
    ...(parallel ? { worktrees } : {}),
    build: async ({ workspace, title, branch, recover, scheduled }) => {
      // A sibling session is the same stack rooted at its own worktree.
      const childOpts = { ...projectOpts, workspace, branch, storePath: undefined,
        resume: scheduled?.conversation || undefined, continue: !!recover && !scheduled };
      const child = await buildSession({
        opts: childOpts,
        diag, interactive: true, traced: true,
        resolveConfig: opts => {
          const config = resolveConfig(opts);
          const childPolicy = config.policy || loadPolicy(config.workspaceRoot);
          return { ...config, policy: inheritPolicy(built.ctx.getPolicy(), childPolicy) };
        },
        fatal: (message) => { throw new Error(message); },
      });
      if (!child.trace) throw new Error(`Could not start a session for ${title}.`);
      child.trace.hub = new AgentHub(hubSettings(child,childOpts),child.trace.meta().model,localModels,child.trace.meta().provider,accounts);
      child.trace.workspaceTools = new WorkspaceTools(child.ctx, child.sessionStore, data);
      child.trace.workspaceTools.languageServer = projectOpts.lsp;
      if (allowTerminal && !child.ctx.getPolicy()?.agent?.shell && child.ctx.getPolicy()?.agent?.edits?.enabled !== false)
        child.trace.terminal = new LocalTerminal(workspace);
      const settingsKey = settingsFor(child,childOpts);
      return { session: child.trace, settingsKey, close: async () => { child.trace?.terminal?.close(); await child.close(); } };
    },
  });
  registry.adopt(built.sessionId, { session: built.trace!, settingsKey:settingsFor(built,primaryOpts), close: async()=>{built.trace?.terminal?.close(); await built.close();} }, {
    title: mainBranch ?? "main",
    workspace: built.config.workspaceRoot,
    branch: mainBranch,
  });

  return { built, session: built.trace!, registry: parallel ? registry : undefined, close: () => registry.closeAll() };
}
