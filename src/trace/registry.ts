/**
 * The session registry — several conversations under one server.
 *
 * Running agents in parallel is the feature T3 Code leads with and the third
 * item on that project's own list of what an agent UI should optimise for. The
 * hard part is not the UI; it is that two agents editing one checkout corrupt
 * each other. Each session therefore gets its own git worktree (see
 * worktree.ts), and this registry owns their lifecycle.
 *
 * Building a session is expensive — a whole index — so creation is serialised
 * per id and deduplicated: two clicks on "new session" produce one session.
 */

import { randomUUID } from "node:crypto";
import { reservePair, type CompareRequest } from "./solutions";
import { approveCriteria, type AcceptanceRequest } from "./acceptance";
import {requireEnvironment,type EnvironmentRecord} from "./environment";
import { eventSources } from "./engineering-sources";
import type { EngineeringAction } from "./engineering";
import type { IssueFeeds } from "./issue-feeds";
import { RoutineError, type Routine, type RoutineAction, type RoutineContext } from "./routines";
import { engineKey, sameModel } from "./routing";
import { FileFilter } from "../core/file-filter";
import {excerpts,type ReviewAction} from "./review-book";
import { WorktreeRecoveryError } from "./recovery-issue";
import { TaskWriter, fingerprint } from "./scheduler";
import { hunkAt } from "./hunks";
import { readImports } from "./transcript-book";
import { skillCatalog, readSkills, type SkillMarket } from "./skill-market";
import { readProfiles } from "./profile-book";
import type { ProfileRef, ProfileUse } from "./profile";
import { readRepairs } from "./repair-memory";
import { rollbackTask } from "./rollback";
import { GitHub } from "./github";
import {CiMonitor,assertCiFailure,type CiSnapshot,type CiLimits} from "./ci";
import { LocalGit } from "./local-git";
import { isKeyishPath } from "../core/utils";
import { catalog, checkLabel, readPlugins, type Marketplace, type PluginChange } from "./check-plugins";
import { checkCleanup } from "../agent/command-runner";
import { checkMode, probeChecks, requireChecks, runCheck } from "./verification";
import { runBatch } from "./parallel";
import { TaskQueue, type TaskHost } from "./tasks";
import { verifyChanges, type CheckConfig, type Verification } from "./verification";
import { TraceSession } from "./session";
import { checkpointChanges, describeChanges, replayChanges } from "./checkpoint-branch";
import { Worktree, WorktreeManager, branchNameFor } from "./worktree";

export type SessionStatus = "starting" | "ready" | "failed" | "closed";

export interface SessionEntry {
  id: string;
  title: string;
  status: SessionStatus;
  workspace: string;
  branch?: string;
  /** Absent until the session is ready. */
  session?: TraceSession;
  settingsKey?: string;
  error?: string;
  createdAt: string;
  /** Files changed in this session's worktree, refreshed on demand. */
  changedFiles?: string[];
  primary?: boolean;
  existingBranch?: boolean;
  ci?: boolean;
  git?: LocalGit;
  verification?: Verification;
  checking?: boolean;
}

/** What a client sees. The TraceSession itself never crosses the wire. */
export interface SessionSummary {
  primary?: boolean;
  activityAt?: string;
  id: string;
  title: string;
  status: SessionStatus;
  workspace: string;
  branch?: string;
  error?: string;
  createdAt: string;
  changedFiles: number;
  running: boolean;
  needsApproval?: boolean;
  attention?: ReturnType<TraceSession["attentionStamp"]>;
  turn: number;
  active: boolean;
}

export interface BuiltSessionHandle {
  session: TraceSession;
  settingsKey?: string;
  close: () => Promise<void>;
}

export interface SessionRegistryOptions {
  /** Build a session rooted at `workspace`. Supplied by the CLI wiring. */
  build: (spec: { id: string; workspace: string; branch?: string; title: string; recover?: boolean; scheduled?: {conversation: string | null} }) => Promise<BuiltSessionHandle>;
  /** Absent for a non-git workspace: then only the primary session exists. */
  worktrees?: WorktreeManager;
  /** Hard cap; each session holds an index open. Default 6. */
  maxSessions?: number;
  verification?: CheckConfig;
  environment?:EnvironmentRecord;
  validatePolicy?:()=>void;
  taskDir?: string;
  pluginCatalog?: string;
  workers?: number;
  dailyUSD?: number;
  reserveUSD?: number;
  reserveModels?: string;
  toolRates?: string;
  resumeScheduled?: boolean;
  prepare?: string;
  github?: GitHub;
  localGit?: boolean;
}

const DEFAULT_MAX = 6;

export class SessionRegistry {
  private queue: TaskQueue;
  private monitor?: CiMonitor;
  private writer?: TaskWriter;
  get tasks() {
    return this.queue;
  }
  private entries = new Map<string, SessionEntry>();
  private closers = new Map<string, () => Promise<void>>();
  private pending = new Map<string, Promise<SessionEntry>>();
  private listeners = new Set<() => void>();
  private activeId: string | null = null;
  private counter = 0;
  private landing = false;
  private manualChecks = new Map<AbortController, Promise<Verification>>();

  busy(session: TraceSession): boolean {
    return (
      this.landing ||
      [...this.entries.values()].some(
        (entry) => entry.session === session && (entry.checking || this.tasks.busy(entry.id)),
      )
    );
  }

  constructor(private opts: SessionRegistryOptions) {
    this.queue = new TaskQueue(opts.taskDir, opts.workers, opts.dailyUSD, undefined, opts.reserveUSD, opts.reserveModels, opts.toolRates);
  }

  // The task view may have been loaded before another process finished.
  // Reload after taking the lock, before acting on any saved queue entry.
  private claimQueue(recoverRoutines=false) {
    if (this.writer || !this.opts.taskDir) return;
    const writer = new TaskWriter(this.opts.taskDir);
    try {
      this.queue = new TaskQueue(
        this.opts.taskDir,
        this.opts.workers,
        this.opts.dailyUSD,
        writer,
        this.opts.reserveUSD,
        this.opts.reserveModels,
        this.opts.toolRates,
      );
      this.writer = writer;
      writer.routines.open({
        context:()=>this.routineContext(),
        unavailable:()=>{
          if(this.entries.size >= (this.opts.maxSessions ?? DEFAULT_MAX))
            return "Session limit reached. Close a session and resume the routine.";
          try {this.tasks.spending?.check();}
          catch {return "Project spending paused. Check daily charges and reservations before resuming.";}
          return undefined;
        },
        launch:(r,guard,finish)=>this.issueRoutine(r,guard,finish),
      },recoverRoutines);
      if(recoverRoutines)this.openEngineering(true);
    } catch (error) {
      writer.close();
      throw error;
    }
  }

  // Only called at process startup, after the server has bound its port.
  // No HTTP action can impersonate the restart path.
  async restoreSchedules() {
    if (!this.opts.resumeScheduled || !this.opts.worktrees || !this.opts.taskDir) return 0;
    this.claimQueue(true);
    let count = 0;
    for (const t of this.tasks.pendingSchedules()) {
      const saved = this.writer!.lookup(t);
      try {
        if (!saved || !this.opts.verification?.commands.length) throw Error("No matching schedule");
        await this.reconnect(t.id, saved);
        count++;
      } catch (error) {
        this.tasks.declineRecovery(
          t.id,
          "Could not restore this schedule. Check the worktree, model and launch settings before resuming.",
          error instanceof WorktreeRecoveryError ? error.issue : undefined,
        );
      }
    }
    return count;
  }

  private async reconnect(id: string, scheduled?: { conversation: string | null }) {
    const t = this.tasks.get(id);
    const worktrees = this.opts.worktrees;
    if (
      !t ||
      !worktrees ||
      this.entries.has(t.session) ||
      this.entries.size >= (this.opts.maxSessions ?? DEFAULT_MAX)
    )
      throw Error("Cannot recover this session.");
    const listed = await worktrees.list();
    const checkout = listed.find(w => !w.main && w.path === t.workspace);
    if (!checkout) {
      throw new WorktreeRecoveryError(listed.some(w => w.branch === t.branch) ? "moved" : "missing");
    }
    if (checkout.branch !== t.branch) throw new WorktreeRecoveryError("branch");
    if (
      [...this.entries.values()].some((e) => e.workspace === checkout.path) ||
      this.entries.has(t.session)
    )
      throw Error("Original worktree unavailable or already open.");
    const entry: SessionEntry = {
      id: t.session,
      ci:!!t.ci,
      title: t.title,
      workspace: checkout.path,
      branch: checkout.branch,
      createdAt: new Date().toISOString(),
      status: "starting",
    };
    this.entries.set(entry.id, entry);
    let built: BuiltSessionHandle | undefined;
    try {
      await worktrees.assertLinked(checkout.path, t.branch);
      if (scheduled && (await worktrees.snapshot(checkout.path)).revision !== t.scheduledRevision)
        throw new WorktreeRecoveryError("changed");
      const stillPending = () => this.tasks.get(id) === t && t.stage === "paused" && this.entries.get(entry.id) === entry;
      if (!stillPending()) throw Error("This task is no longer waiting for recovery.");
      built = await this.opts.build({ ...entry, recover: true, scheduled });
      if (!stillPending()) throw Error("This task is no longer waiting for recovery.");
      entry.session = built.session;
      entry.settingsKey = built.settingsKey;
      entry.status = "ready";
      if (scheduled) {
        if (t.agent && t.agent !== (entry.session.hub?.selected ?? "trace")) entry.session.handoff(t.agent);
        if (t.reviewer && !entry.session.hub?.caller(t.reviewer)) throw Error("Reviewer unavailable.");
        this.tasks.restoreSchedule(t.id, this.worker(entry));
      } else {
        this.tasks.declineRecovery(t.id, "Reattached. Review before resuming.");
        const host = this.worker(entry);
        entry.checking = true;
        try {
          await this.tasks.reattachRestore(t, host, async () => {
            await host.checkBranch!();
            return (await worktrees.snapshot(entry.workspace)).revision;
          });
          this.tasks.attach(t, host);
        } finally {
          entry.checking = false;
        }
      }
      this.closers.set(entry.id, built.close);
    } catch (error) {
      if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id);
      await built?.close().catch(() => {});
      throw error;
    }
  }

  private checkPolicy(entry: SessionEntry) {
    return entry.session?.workspaceTools?.checkPolicy?.() ?? this.opts.verification?.policy;
  }

  private worker(entry: SessionEntry): TaskHost {
    return {
      session: entry.session!,
      commands: this.opts.verification?.commands,
      preflight: async signal => {
        // Probe commands also need a verified working directory.
        await this.opts.worktrees!.assertLinked(entry.workspace, entry.branch!);
        signal.throwIfAborted();
        this.opts.validatePolicy?.();
        if(this.opts.environment)requireEnvironment(entry.workspace,this.opts.environment);
        return probeChecks(entry.workspace, this.checkPolicy(entry), signal);
      },
      parallel: this.opts.worktrees ? batch=>runBatch({
        parent:entry.session!,cwd:entry.workspace,settings:entry.settingsKey,
        trees:this.opts.worktrees!,build:this.opts.build
      },batch) : undefined,
      targetBranch: [...this.entries.values()].find((e) => e.primary)?.branch,
      recoveryContext: () =>
        entry.session!.recoveryContext(
          fingerprint([
            entry.settingsKey,
            this.opts.verification?.commands,
            this.opts.verification?.policy,
            this.opts.prepare,
            this.opts.dailyUSD,
            ...(this.opts.reserveUSD === undefined ? [] : [this.opts.reserveUSD]),
            ...(this.opts.reserveModels === undefined ? [] : [this.opts.reserveModels]),
            ...(this.opts.toolRates === undefined ? [] : [{toolRates:this.opts.toolRates}]),
          ]),
        ),
      checkBranch: async () => {
        const checkouts = await this.opts.worktrees!.list();
        const active = checkouts.some(
          (w) => !w.main && w.branch === entry.branch && w.path === entry.workspace,
        );
        const target = [...this.entries.values()].find((e) => e.primary);
        if (!active || (target && !checkouts.some((w) => w.main && w.branch === target.branch)))
          throw Error("Task branch changed. Review before resuming.");
        await this.opts.worktrees!.assertLinked(entry.workspace, entry.branch!);
      },
      prepare: this.opts.prepare
        ? async (signal) => {
            const result = await runCheck(
              entry.workspace,
              this.opts.prepare!,
              this.checkPolicy(entry),
              signal,
            );
            if (!result.passed)
              throw Error("Setup failed. Check the trusted preparation command in this checkout.");
          }
        : undefined,
      replayTest:async (criterion, revision,signal)=>{
        const tools=entry.session?.workspaceTools;
        const command=this.opts.verification?.commands[criterion.check];
        if(!command||!tools?.gitPathAllowed(criterion.path)||!this.opts.worktrees)
          throw Error("Regression test is outside the allowed task scope.");
        const policy=this.checkPolicy(entry);
        this.opts.validatePolicy?.();
        requireChecks(policy);
        await this.opts.worktrees.assertLinked(entry.workspace,entry.branch!);
        return this.opts.worktrees.withRegressionTest(entry.workspace,revision,criterion.path,signal,async dir=>{
          this.opts.validatePolicy?.();
          if(this.opts.environment)requireEnvironment(dir,this.opts.environment);
          await probeChecks(dir,policy,signal);
          if(this.opts.prepare && !(await runCheck(dir,this.opts.prepare,policy,signal)).passed)
            throw Error("Could not prepare the original checkout for test replay.");
        },async(dir,blob)=>{
          this.opts.validatePolicy?.();
          const test=await runCheck(dir,command,policy,signal);
          if(test.exitCode===undefined||test.exitCode===null)
            throw Error("Test replay did not finish. A blocked or interrupted check cannot prove a failure.");
          return {file:criterion.path,blob,exit:test.exitCode,duration:test.duration,
            matched:!test.passed&&test.exitCode>0&&test.output.includes(criterion.symptom)&&!test.output.includes(criterion.witness)};
        });
      },
      assess: async (agent, goal, revision, signal, meter) => {
        const snapshot = await this.opts.worktrees!.inspectChanges(entry.workspace, false);
        if (snapshot.revision !== revision || snapshot.files.some(isKeyishPath))
          throw Error("Review the changed files locally.");
        if (snapshot.diff.length > 80000)
          throw Error("Split this change before requesting independent review.");
        const hub = entry.session?.hub;
        if (!hub || hub.selected === agent) throw Error("Choose a different reviewer.");
        return hub.consult(
          agent,
          "Find concrete regressions and unmet requirements. Cite paths and tests. Your review is advisory.\nGoal: " +
            goal +
            "\nPatch:\n" +
            snapshot.diff,
          signal,
          meter,
        );
      },
      review: async () => this.opts.worktrees!.inspectChanges(entry.workspace, !!entry.ci),
      existingEdits: (original, candidate) => this.opts.worktrees!.existingEdits(entry.workspace, original, candidate),
      verify: async (revision, signal) => {
        const result = await this.verify(entry.id, revision, true, signal);
        if ("error" in result) throw Error(result.error);
        return result;
      },
    };
  }

  invalidate(session: TraceSession) {
    for (const entry of this.entries.values())
      if (entry.session === session) {
        entry.verification = undefined;
        this.tasks.invalidate(entry.id);
      }
  }
  private async rollback(id: string, revision?: string, ticket?: string) {
    const task = this.tasks.get(id);
    const entry = task && this.entries.get(task.session);
    const session = entry?.session;
    const point = task && this.tasks.restorePoint(task);
    const worktrees = this.opts.worktrees;
    if (
      !task ||
      !entry ||
      entry.primary ||
      entry.existingBranch ||
      !session ||
      !worktrees ||
      !point ||
      !revision ||
      task.revision !== revision ||
      point.ticket !== ticket ||
      session.isRunning() ||
      this.busy(session) ||
      entry.branch !== task.branch ||
      entry.workspace !== task.workspace
    )
      throw Error("Open the idle, verified task in its original checkout.");
    entry.checking = true;
    try {
      const host = this.worker(entry);
      const files = await rollbackTask({
        cwd: entry.workspace,
        original: point.original,
        verified: revision,
        digest: point.digest,
        current: async () => {
          await host.checkBranch!();
          return (await worktrees.snapshot(entry.workspace)).revision;
        },
        beforeWrite: () => {
          if (this.tasks.get(id) !== task || this.tasks.restorePoint(task) !== point || session.isRunning())
            throw Error("Task changed during rollback.");
          // Remove eligibility before the first write, even on an interrupted rollback.
          this.writer?.repairs.revoke(task.id);
          this.invalidate(session);
        },
      });
      this.tasks.finishRollback(task);
      await session.taskRestored(files);
    } finally {
      entry.checking = false;
    }
  }

  async previewTree(session: TraceSession, forLaunch = false) {
    const entry = [...this.entries.values()].find((e) => e.session === session);
    const wt = this.opts.worktrees;
    if (!entry || !wt || entry.status !== "ready" || this.busy(session) || session.isRunning())
      throw Error("Choose an idle Git checkout before capturing.");
    entry.checking = true;
    try {
      if (forLaunch) {
        if (!entry.primary) await this.worker(entry).checkBranch!();
        else if (!entry.branch || (await wt.currentBranch()) !== entry.branch)
          throw Error("The selected branch changed. Reopen Trace on the branch you want to preview.");
      }
      const { tree, revision } = await wt.snapshot(entry.workspace, entry.primary);
      return { tree, revision, cwd: entry.workspace, branch: entry.branch };
    } finally {
      entry.checking = false;
    }
  }

  async revertHunk(id: string, revision: string, index: number) {
    const entry = this.entries.get(id);
    const session = entry?.session;
    if (
      !entry ||
      entry.primary ||
      !session?.workspaceTools ||
      !this.opts.worktrees ||
      session.isRunning() ||
      this.busy(session)
    )
      throw Error("Open an idle, isolated branch.");
    entry.checking = true;
    try {
      const patch = await this.opts.worktrees.inspectChanges(entry.workspace, false);
      if (patch.revision !== revision) throw Error("Branch changed. Refresh review.");
      const hunk = hunkAt(patch.diff, index);
      if (!patch.files.includes(hunk.file)) throw Error("Missing patch path.");
      const current = session.workspaceTools.document(hunk.file);
      const text = hunk.reverse(current.text);
      entry.verification = undefined;
      await session.workspaceTools.save(hunk.file, current.revision, text);
      this.tasks.invalidate(id);
      return { ok: true };
    } finally {
      entry.checking = false;
    }
  }

  async sourceControl(session: TraceSession, action: string, fields: Record<string, unknown>) {
    const entry = [...this.entries.values()].find((e) => e.session === session);
    const worktrees = this.opts.worktrees;
    if (
      !this.opts.localGit ||
      !worktrees ||
      !session.workspaceTools?.gitAllowed() ||
      !entry?.branch ||
      entry.id !== fields.id
    )
      throw Error("Open the original session with --git in a trusted workspace.");
    if (this.busy(session) || session.isRunning() || entry.status !== "ready")
      throw Error("Wait for the current task.");
    entry.checking = true;
    try {
      const git = (entry.git ??= new LocalGit(entry.workspace, entry.branch, session.workspaceTools));
      if (action === "status") {
        const state = await git.status();
        for (const branch of state.branches) {
          branch.session = [...this.entries.values()].find(
            (e) => e.branch === branch.name && e.status === "ready",
          )?.id;
        }
        return state;
      }
      if (action === "branch") {
        const state = await git.status();
        const selected = state.branches.find((b) => b.name === fields.branch && b.head === fields.head);
        if (
          !selected ||
          selected.occupied ||
          state.revision !== fields.revision ||
          fields.confirm !== selected.name
        )
          throw Error("Branch unavailable or changed. Refresh source control.");
        if (this.entries.size >= (this.opts.maxSessions ?? DEFAULT_MAX))
          throw Error("Close another session first.");
        const id = "s" + ++this.counter + "-" + Date.now().toString(36);
        const opened = await this.startSession(id, selected.name, selected);
        if (opened.status !== "ready") throw Error(opened.error ?? "Branch did not open.");
        return { id };
      }
      const result = await git.perform(action, fields);
      if (action !== "patch") this.invalidate(session);
      return result;
    } finally {
      entry.checking = false;
    }
  }

  private async dispatchCI(pin:CiSnapshot, limits:CiLimits, guard:()=>void) {
    const main=[...this.entries.values()].find(e=>e.primary);
    const wt=this.opts.worktrees, github=this.opts.github;
    if(!main || !wt || !github || !this.opts.localGit || !this.opts.taskDir || !this.opts.verification?.commands.length)
      throw Error("Enable GitHub, local Git and trusted checks before repairing.");
    const validate=async()=>{
      const primary=(await wt.list()).find(w=>w.main);
      if(this.landing || !primary || main.branch!==pin.target || primary.branch!==pin.target || primary.head!==pin.base)
        throw Error("Open the matching base branch at the reviewed commit before repairing.");
      assertCiFailure(pin,await github.ci(main.workspace,pin.number));
    };
    guard();
    this.claimQueue();
    if(this.entries.size >= (this.opts.maxSessions??DEFAULT_MAX))throw Error("Close a session before starting a CI repair.");
    if(!await wt.hasCommit(pin.head)){
      await validate();
      guard();
      await github.fetchCommit(main.workspace,pin.head);
    }
    await validate();
    guard();
    const id=`s${++this.counter}-${Date.now().toString(36)}`;
    const entry=await this.startSession(id,"CI repair #"+pin.number+" · "+pin.head.slice(0,8),undefined,{pin,guard});
    try {
      guard();
      const session=entry.session;
      if(!session || !entry.branch || entry.status!=="ready")throw Error("CI checkout failed. Inspect the session before retrying.");
      if(session.meta().mode==="full-auto") throw Error("Use suggest or auto-edit for CI repairs.");
      const host=this.worker(entry);
      host.checkCI=async()=>{
        await validate();
        await host.checkBranch!();
        const active=(await wt.list()).find(w=>w.path===entry.workspace && w.branch===entry.branch);
        if(!active || active.head!==pin.head || entry.session!==session)throw Error("PR checkout moved. Repair stopped.");
      };
      await host.checkCI();
      const snapshot=await host.review();
      guard();
      if(snapshot.files.length || session.turnCount()!==0)throw Error("Use a clean checkout and a fresh conversation for CI repair.");
      this.tasks.enqueue(host,{
        ci:{repo:github.repo,number:pin.number,head:pin.head,base:pin.base},
        session:id,branch:entry.branch,workspace:entry.workspace,title:entry.title,
        goal:"Repair the locally reproduced check failure for pull request #"+pin.number+" at "+pin.head+". Preserve the requested behavior. Do not disable tests, edit CI configuration, commit, push or publish.",
        agent:session.hub?.selected??"trace",budget:limits.budget,limit:limits.limit
      });
      return id;
    } finally {entry.checking=false;}
  }

  async delivery(s: TraceSession, action: string, fields: Record<string, unknown>) {
    const github = this.opts.github;
    const entry = [...this.entries.values()].find((e) => e.session === s);
    if (!github || !entry || !this.opts.worktrees) throw Error("Enable GitHub at launch for this workspace.");
    if(action.startsWith("ci-")){
      const main=[...this.entries.values()].find(e=>e.primary);
      if(!main)throw Error("Open the primary checkout first.");
      const monitor=this.monitor??=new CiMonitor(num=>github.ci(main.workspace,num),(pin,limits,guard)=>this.dispatchCI(pin,limits,guard));
      if(action==="ci-preview"){
        const preview=await monitor.preview(Number(fields.number),String(fields.head),{
          commands:this.opts.verification?.commands??[],prepare:this.opts.prepare,
          unavailable:!this.opts.localGit || !this.opts.taskDir?"Launch Trace with --git to enable local repair.":undefined
        });
        return preview;
      }
      if(action==="ci-arm"){
        const limits=fields.repair===true ? {limit:Number(fields.limit),budget:Number(fields.budget)}:undefined;
        if(limits && fields.confirm!==github.repo)throw Error("Confirm the repository before arming a repair.");
        monitor.arm(String(fields.ticket),limits,String(fields.confirmedHead));
      } else if(action==="ci-stop")monitor.stop(String(fields.watch));
      else if(action==="ci-poll")await monitor.pollNow(String(fields.watch));
      else if(action!=="ci-list")throw Error("Invalid CI control.");
      return monitor.list().map(w => w.session && !this.entries.has(w.session)
        ? { ...w, session: undefined, detail: "Repair session closed" } : w);
    }
    if (action === "list") return github.list(entry.workspace);
    if (action === "feedback") return github.feedback(entry.workspace, Number(fields.number));
    if (action === "review") return github.review(entry.workspace, Number(fields.number));
    if (action === "sendReview") {
      if (this.busy(s) || s.isRunning()) throw Error("Wait for the active operation before sending.");
      return github.sendReview(entry.workspace, fields);
    }
    if (
      action !== "draft" ||
      entry.ci ||
      entry.primary ||
      !entry.branch ||
      !entry.verification?.passed ||
      fields.confirm !== github.repo ||
      entry.verification.revision !== fields.revision ||
      s.isRunning() ||
      this.busy(s)
    )
      throw Error("Verify this isolated branch and confirm the repository before publishing.");
    entry.checking = true;
    try {
      return await github.draft(
        this.opts.worktrees,
        entry.workspace,
        entry.verification.revision,
        entry.branch,
        entry.title,
      );
    } finally {
      entry.checking = false;
    }
  }

  private routineContext():RoutineContext {
    const main=[...this.entries.values()].find(e=>e.primary);
    const session=main?.session;
    const hub=session?.hub;
    if(!main?.branch || !main.settingsKey || !session || !hub || !this.opts.worktrees)
      throw Error("Open a local Git branch with parallel sessions enabled.");
    const checks=this.opts.verification?.commands;
    if(!checks?.length)throw Error("Launch Trace with at least one trusted --check command.");
    const meta=session.meta();
    if(meta.mode==="full-auto")throw Error("Use suggest or auto-edit to keep shell approvals enabled.");
    if(hub.selected!=="trace")throw Error("Select the native Trace agent in the primary session.");
    const {prepare,dailyUSD,reserveUSD,reserveModels}=this.opts;
    const binding=fingerprint([main.branch,main.settingsKey,meta.mode,engineKey(hub.current),
      checks,prepare,dailyUSD,reserveUSD,reserveModels,this.pluginSet().revision,
      ...(this.opts.toolRates === undefined ? [] : [{toolRates:this.opts.toolRates}])]);
    return {branch:main.branch,model:meta.provider+" · "+meta.model,mode:meta.mode,checks,prepare,
      plugins:this.pluginLabels(),dailyUSD,priced:hub.priced("trace"),resume:!!this.opts.resumeScheduled,binding};
  }

  routines(change?:RoutineAction){
    if(!this.opts.taskDir||!this.opts.worktrees)throw Error("Routines require a Git project with parallel sessions.");
    this.claimQueue();
    return this.writer!.routines.manage(change);
  }

  githubComments(){
    const main=[...this.entries.values()].find(e=>e.primary);
    return main ? this.opts.github?.commentChannel(main.workspace) : undefined;
  }
  private eventFeeds?: IssueFeeds;
  connectEventFeeds(feeds: IssueFeeds | undefined) {
    this.eventFeeds = feeds;
  }
  private openEngineering(recover: boolean) {
    const primary = () => [...this.entries.values()].find(e=>e.primary);
    const context = () => {
      const ctx=this.routineContext();
      const localOnly=!!primary()?.session?.hub?.zeroCost;
      return {...ctx,localOnly,binding:fingerprint([ctx.binding,localOnly,primary()?.workspace])};
    };
    this.writer!.engineering.open({
      sources:()=>eventSources(this.opts.github,primary()?.workspace??"",this.eventFeeds,()=>this.tasks.history.list().reports,file=>primary()?.session?.workspaceTools?.gitPathAllowed(file)??false),
      context:async()=>{
        const base=(await this.opts.worktrees!.list()).find(t=>t.main);
        const ctx=context();
        if(!base?.head||ctx.branch!==base.branch)throw Error("Open the primary branch at the reviewed revision.");
        return {...ctx,head:base.head};
      },
      binding:()=>context().binding,
      available:()=>{
        if(this.landing||primary()?.checking||this.entries.size>=(this.opts.maxSessions??DEFAULT_MAX))
          throw Error("Wait for the current operation or close an idle session.");
        this.tasks.spending?.check();
      },
      launch:(run,head,guard,finish,report)=>this.issueRoutine(run,guard,finish,head,report),
    },recover);
  }
  engineering(change?:EngineeringAction){
    if(!this.opts.taskDir||!this.opts.worktrees)throw Error("Event rules require a Git project with parallel sessions.");
    this.claimQueue();
    this.openEngineering(false);
    return this.writer!.engineering.manage(change);
  }
  private async issueRoutine(r:Routine,guard:()=>void,finish:(passed:boolean)=>void,requiredHead?:string,report?:import("./engineering").AdvisoryRun){
    const trees=this.opts.worktrees!;
    const main=[...this.entries.values()].find(e=>e.primary)!;
    const target=(await trees.list()).find(w=>w.main);
    if(!target?.head || (requiredHead && target.head!==requiredHead) || target.branch!==r.branch || await trees.currentBranch()!==r.branch)
      throw new RoutineError("The target branch changed. Restore the reviewed branch before continuing.");
    const head=target.head;
    const check=()=>{
      guard();
      if(this.landing||main.checking)throw new RoutineError("Target busy. Review the branch before continuing.");
      if(this.entries.size>=(this.opts.maxSessions??DEFAULT_MAX)&&!this.entries.has(r.session!))
        throw new RoutineError("Session limit reached. Close a session before scheduling another run.");
    };
    check();
    this.tasks.spending?.check();
    const title=r.spec.name+" · "+r.used+"/"+r.spec.runs;
    const entry=await this.startSession(r.session!,title,undefined,{pin:{head},guard:check,routine:true});
    try{
      const session=entry.session;
      if(!session || !entry.branch || entry.status!=="ready")
        throw new RoutineError("Fresh worktree setup failed. Inspect the session before continuing.");
      const host=this.worker(entry);
      const validate=async()=>{
        await host.checkBranch!();
        const snapshot=await host.review();
        const [current,,base]=snapshot.revision.split(":");
        check();
        if(current!==head||base!==head||snapshot.files.length||snapshot.behind||
          entry.session!==session||entry.settingsKey!==main.settingsKey||session.turnCount()!==0||
          session.meta().mode!==main.session?.meta().mode||session.hub?.selected!=="trace"||
          engineKey(session.hub.current)!==engineKey(main.session!.hub!.current))
          throw new RoutineError("The branch, agent or launch settings changed. Review this worktree.");
      };
      await validate();
      host.routine={beforeStart:validate,finish,report};
      const {budget,limit,maxUSD,goal}=r.spec;
      this.tasks.enqueue(host,{session:entry.id,workspace:entry.workspace,branch:entry.branch,title,
        agent:"trace",budget,limit,maxUSD,goal,routine:{id:r.id,number:r.used,total:r.spec.runs,base:head}});
    }finally{entry.checking=false}
  }

  private pluginSet() {
    return this.writer?.plugins.list() ?? readPlugins(this.opts.taskDir);
  }

  private pluginLabels() {
    return this.pluginSet().installed.filter(p => p.enabled).map(p => checkLabel(p.manifest));
  }

  plugins(change?: PluginChange): Marketplace {
    if (!this.opts.taskDir) throw Error("Project plugins unavailable.");
    if (change !== undefined) {
      this.claimQueue();
      if (this.landing || this.tasks.executing || [...this.entries.values()].some(e => e.checking) ||
          this.tasks.list().some(t => t.stage === "queued" || t.durable))
        throw Error("Finish or cancel active and scheduled work before changing checks.");
      this.writer!.plugins.change(change, this.opts.pluginCatalog);
      // A previously green revision was checked under different rules.
      for (const entry of this.entries.values()) entry.verification = undefined;
    }
    return { ...this.pluginSet(), ...catalog(this.opts.pluginCatalog) };
  }

  skills(change?: unknown): SkillMarket {
    const dir = this.opts.taskDir;
    if (!dir) throw Error("Project skills unavailable.");
    if (change !== undefined) {
      this.claimQueue();
      this.writer!.skills.change(change, this.opts.pluginCatalog);
    }
    return { ...(this.writer?.skills.list() ?? readSkills(dir)), ...skillCatalog(this.opts.pluginCatalog) };
  }

  profiles(session: TraceSession, change?: { op: string; body?: unknown; bindings?: unknown; ref?: ProfileRef }) {
    if (!this.opts.taskDir || !session.hub) throw Error("Project profiles unavailable.");
    if (change === undefined) return this.writer?.profiles.list() ?? readProfiles(this.opts.taskDir);
    if (this.landing || !change || !["save","remove"].includes(change.op)) throw Error("Invalid profile change.");
    this.claimQueue();
    if (change.ref && this.tasks.list().some(t => t.profile?.id === change.ref!.id && !["ready","cancelled"].includes(t.stage)))
      throw Error("Finish or cancel tasks using this profile first.");
    const book = this.writer!.profiles;
    if (change.op === "remove") {
      if (!change.ref) throw Error("Choose a profile to remove.");
      book.remove(change.ref);
      return;
    }
    return book.save(change.body,change.bindings,session.hub.list().engines,this.tasks.capacity,change.ref);
  }

  repairMemory(change?: { id: string; version: string; action: "approve" | "pause" | "forget" }) {
    if (change) {
      if (!this.opts.taskDir || this.landing || this.tasks.executing)
        throw Error("Wait until tasks are idle to change repair memory.");
      this.claimQueue();
      this.writer!.repairs.decide(change.id, change.version, change.action);
    }
    return this.writer?.repairs.list() ?? readRepairs(this.opts.taskDir);
  }
  reports(session?: TraceSession) {
    const { toolRates, history, spending } = this.tasks;
    const unpricedTools = session?.externalTaskTools?.().filter(name => !toolRates.some(rate => rate.key === name));
    return { ...history.list(), spending: spending?.status(), toolRates, unpricedTools, plugins: this.pluginLabels() };
  }
  taskInfo() {
    const mode = checkMode(this.opts.verification?.policy);
    return {
      localGit: !!this.opts.localGit,
      resumeScheduled: !!this.opts.resumeScheduled,
      github: this.opts.github?.repo,
      workers: this.tasks.capacity,
      checkMode: mode,
      checkCleanup: mode === "host" && (this.opts.prepare || this.opts.verification?.commands.length) ? checkCleanup() : undefined,
      prepare: this.opts.prepare,
      tasks: this.tasks.list(),
      commands: this.opts.verification?.commands ?? [],
    };
  }

  private comparing = false;

  // Open both worktrees on one commit. Neither worker can begin until both
  // sessions, commands, model identities, and initial holds have been checked.
  private async compare(input?: CompareRequest) {
    const trees = this.opts.worktrees;
    const commands = this.opts.verification?.commands;
    const primary = [...this.entries.values()].find(e => e.primary);
    const hub = primary?.session?.hub;
    if (!primary?.branch || !trees || !commands?.length || !hub || this.tasks.capacity < 2)
      throw Error("Comparisons require a Git branch, approved checks and at least two workers.");
    if (this.comparing || this.entries.size + 2 > (this.opts.maxSessions ?? DEFAULT_MAX))
      throw Error("Make room for two new solution sessions.");
    if (!input || input.approved !== true || typeof input.goal !== "string" || !input.goal.trim() ||
        input.goal.length > 12000 || !Array.isArray(input.agents) || input.agents.length !== 2 ||
        input.agents[0] === input.agents[1] || !input.agents.every(a=>typeof a === "string" && a.length > 0) ||
        fingerprint(input.commands ?? null) !== fingerprint(commands) ||
        !Number.isSafeInteger(input.limit) || input.limit < 0 || input.limit > 5 ||
        !Number.isSafeInteger(input.budget) || input.budget < 2000 || input.budget > 1000000)
      throw Error("Review two distinct agents, a goal, checks and combined budget.");
    const { agents, goal, limit, budget, maxUSD, reviewer } = input;
    if (reviewer !== undefined && (typeof reviewer !== "string" || agents.includes(reviewer) || !hub.caller(reviewer)))
      throw Error("Choose an independent reviewer for both solutions.");
    const criteria = input.acceptance === undefined ? undefined : approveCriteria(input.acceptance, commands);
    const identity = (id:string, current:typeof hub) => {
      const row = current.list().engines.find(e => e.id === id && e.available && e.enabled);
      if (!row || !current.priced(id)) throw Error("Enable both agents and set --rates before comparing.");
      return engineKey(row);
    };
    const models = agents.map(a => identity(a, hub));
    const available=hub.list().engines;
    const alternatives=agents.map(id=>available.find(e=>e.id===id)!);
    const judge=reviewer && available.find(e=>e.id===reviewer);
    if(sameModel(alternatives[0],alternatives[1]) || (judge && alternatives.some(e=>sameModel(e,judge))))
      throw Error("Choose distinct models for both solutions and the reviewer.");
    const spending = this.tasks.spending;
    const reviewCost = () => {
      if (reviewer) identity(reviewer,hub);
      if (hub.zeroCost && maxUSD!==0) throw Error("Use a combined zero limit in local-only mode.");
      reservePair(maxUSD, agents.map(id => hub.zeroCost ? 0 : spending?.amountFor(hub.billingKey(id))), spending?.status());
    };
    reviewCost();
    const entries:SessionEntry[]=[];
    const pairId = randomUUID();
    const guard = () => {
      if (this.landing || primary.checking || this.entries.get(primary.id) !== primary || primary.session?.isRunning() ||
          fingerprint(input.commands) !== fingerprint(this.opts.verification?.commands))
        throw Error("Primary session or checks changed during comparison setup.");
    };
    this.comparing = true;
    try {
      guard();
      const target = (await trees.list()).find(w=>w.main);
      if (!target?.head || target.branch !== primary.branch) throw Error("Open the project branch before comparing.");
      const head = target.head;
      for (const side of ["A","B"] as const) {
        guard();
        const entry = await this.startSession("s"+(++this.counter)+"-"+Date.now().toString(36),
          "Solution "+side+" · "+goal.slice(0,56), undefined, {pin:{head},guard,routine:true});
        entries.push(entry);
        if (!entry.session || !entry.branch || entry.session.meta().mode === "full-auto" || !entry.session.hub)
          throw Error("Could not open an isolated solution. Check the session and shell approval mode.");
        const index = entries.length-1;
        if (identity(agents[index], entry.session.hub) !== models[index] ||
            (reviewer && identity(reviewer,entry.session.hub) !== identity(reviewer,hub)))
          throw Error("The selected model changed during setup.");
      }
      for (const entry of entries) {
        const snapshot = await trees.inspectChanges(entry.workspace, false);
        if (snapshot.files.length || snapshot.behind || snapshot.revision.split(":")[0] !== head ||
            snapshot.revision.split(":")[2] !== head) throw Error("Comparison requires two clean checkouts of the same base.");
        await this.worker(entry).checkBranch!();
      }
      guard();
      reviewCost();
      try {
        entries.forEach((entry,i) => {
          this.tasks.enqueue(this.worker(entry), {
            session:entry.id, workspace:entry.workspace, title:entry.title, branch:entry.branch!, goal, limit,
            budget: Math.floor(budget/2), maxUSD:hub.zeroCost?undefined:maxUSD/2, reviewer, agent:agents[i],
            acceptance:criteria && structuredClone(criteria), includeSource:input.includeSource===true?true:undefined,
            pair:{id:pairId,side:i===0?"A":"B",head,checksId:fingerprint(commands),local:hub.zeroCost?true:undefined}
          });
        });
      } catch (error) {
        // Enqueue wakes workers in a microtask. Roll back synchronously.
        for (const entry of entries) this.tasks.forget(entry.id);
        throw error;
      }
    } finally {
      this.comparing = false;
      for (const entry of entries) entry.checking=false;
      this.changed();
    }
  }

  async task(
    action: string,
    id: string,
    params: {
      goal?: string;
      limit?: number;
      budget?: number;
      after?: string;
      requires?: string[];
      maxUSD?: number;
      reviewer?: string;
      agent?: string;
      scheduledAt?: number;
      durable?: boolean;
      repeat?: import("./tasks").Task["repeat"];
      planning?: import("./task-plan").Planning;
      planTicket?: string;
      acceptance?: AcceptanceRequest;
      comparison?: CompareRequest;
      includeSource?: boolean;
      criteriaRevision?: string;
      decisions?: unknown;
      rollbackRevision?: string;
      rollbackTicket?: string;
      profile?: ProfileRef;
      conflictTicket?: string;
      choices?: unknown;
    },
  ) {
    if (!this.opts.taskDir || !this.opts.worktrees || !this.opts.verification)
      throw Error("Tasks are unavailable.");
    if (this.landing) throw Error("Wait for landing.");
    this.claimQueue();
    if (action === "compare") {
      await this.compare(params.comparison);
    } else if (action === "start") {
      if (params.durable && (!this.opts.resumeScheduled || !params.scheduledAt))
        throw Error("Enable --resume-scheduled and choose a start time.");
      const entry = this.entries.get(id);
      if (!entry?.session || entry.primary || entry.ci || entry.existingBranch || !entry.branch || entry.checking)
        throw Error("Start a new parallel session for tasks.");
      if (!this.opts.verification.commands.length)
        throw Error("Start Trace with at least one --check command.");
      if (entry.session.meta().mode === "full-auto")
        throw Error("Use suggest or auto-edit to keep shell approval enabled.");
      if (
        params.requires &&
        (!Array.isArray(params.requires) ||
          params.requires.length > 32 ||
          params.requires.some((p) => typeof p !== "string"))
      )
        throw Error("Invalid prerequisites.");
      const hub = entry.session.hub;
      let profile: ProfileUse | undefined;
      if (params.profile !== undefined) {
        const {id,version,body}=this.writer!.profiles.load(params.profile);
        profile={id,version,name:body.name,skills:body.skills.map(s=>s.name)};
      }
      const agent = params.agent || hub?.selected || "trace";
      const roster=params.reviewer ? hub?.list?.().engines : undefined;
      const judge=roster?.find(e=>e.id===params.reviewer);
      if (params.reviewer && (params.reviewer === agent || !hub?.caller(params.reviewer) ||
          (judge && roster?.some(e=>[agent,params.planning?.docs,params.planning?.tests].includes(e.id)&&sameModel(e,judge)))))
        throw Error("Choose another enabled agent as reviewer.");
      if (!hub && agent !== "trace") throw Error("Agent unavailable.");
      requireChecks(this.checkPolicy(entry));
      const host = this.worker(entry);
      let scheduledRevision: string | undefined;
      if (params.scheduledAt !== undefined) {
        if (
          !Number.isSafeInteger(params.scheduledAt) ||
          params.scheduledAt <= Date.now() ||
          params.scheduledAt > 8.64e15
        )
          throw Error("Select a future time for this checkout.");
        if (this.busy(entry.session) || entry.session.isRunning())
          throw Error("Open an idle branch before scheduling.");
        entry.checking = true;
        try {
          await host.checkBranch!();
          const snapshot = await host.review();
          if (snapshot.behind) throw Error("Update the branch before scheduling.");
          scheduledRevision = snapshot.revision;
        } finally {
          entry.checking = false;
        }
      }
      this.tasks.enqueue(host, {
        session: id,
        title: entry.title,
        workspace: entry.workspace,
        scheduledAt: params.scheduledAt,
        scheduledRevision,
        durable: params.durable === true,
        repeat: params.repeat,
        profile,
        planning: params.planning,
        includeSource:params.includeSource===true?true:undefined,
        acceptance: params.acceptance === undefined ? undefined : approveCriteria(params.acceptance, this.opts.verification.commands),
        branch: entry.branch,
        goal: String(params.goal ?? ""),
        limit: params.limit ?? 2,
        budget: params.budget ?? 50000,
        after: params.after,
        requires: params.requires,
        agent,
        maxUSD: params.maxUSD,
        reviewer: params.reviewer,
      });
      entry.verification = undefined;
    } else if (action === "criteria") {
      const task = this.tasks.get(id);
      const entry = task && this.entries.get(task.session);
      const revision = params.criteriaRevision;
      if (!revision || !entry?.session || entry.checking || entry.session.isRunning())
        throw Error("Review an idle task with passing checks.");
      entry.checking = true;
      try {
        await this.tasks.decide(id, revision, params.decisions, () =>
          entry.verification?.revision === revision && entry.verification.passed &&
          !entry.verification.stale && !entry.session?.isRunning() && !this.landing);
      } finally { entry.checking = false; }
    } else if (action === "resolve-conflict") {
      const task=this.tasks.get(id);
      const session = task && this.entries.get(task.session)?.session;
      if (!task || task.stage !== "working" || !session || session.meta().mode === "full-auto")
        throw Error("This task is no longer awaiting a conflict review.");
      this.tasks.conflicts.resolve(id,params.conflictTicket,params.choices);
    } else if (action === "rollback") {
      await this.rollback(id, params.rollbackRevision, params.rollbackTicket);
    } else if (action === "recover") {
      try {
        await this.reconnect(id);
      } catch (error) {
        if (error instanceof WorktreeRecoveryError)
          this.tasks.declineRecovery(id, error.message, error.issue);
        throw error;
      }
    } else {
      const task = this.tasks.get(id);
      const stopping = (action === "pause" || action === "cancel") && this.tasks.running(id);
      if (!stopping && task && this.entries.get(task.session)?.checking) throw Error("Wait for the current operation.");
      if (
        ["resume", "approve-plan", "replan"].includes(action) &&
        (!task ||
          !this.opts.verification.commands.length ||
          this.entries.get(task.session)?.session?.meta().mode === "full-auto" ||
          this.entries.get(task.session)?.checking)
      )
        throw Error("Check the task settings and shell approval mode.");
      this.tasks.control(id, action, String(params.goal ?? ""), params.planTicket);
    }
    return this.taskInfo();
  }

  /** Adopt the session the server already started, as the primary entry. */
  adopt(
    id: string,
    handle: BuiltSessionHandle,
    spec: { title: string; workspace: string; branch?: string },
  ): SessionEntry {
    const entry: SessionEntry = {
      id,
      primary: true,
      title: spec.title,
      status: "ready",
      workspace: spec.workspace,
      branch: spec.branch,
      session: handle.session,
      settingsKey: handle.settingsKey,
      createdAt: new Date().toISOString(),
    };
    this.entries.set(id, entry);
    this.closers.set(id, handle.close);
    if (!this.activeId) this.activeId = id;
    this.changed();
    return entry;
  }

  /**
   * Swap the session behind an entry: a stack rebuilt for a settings change,
   * or a fresh conversation in the same checkout. The entry keeps its place in
   * the list, its workspace, and its branch; its id may change, because a new
   * conversation is a new saved session.
   *
   * The old handle is NOT closed — whether its index outlives it (it usually
   * does: the same checkout, the same store) is the caller's call.
   */
  replace(id: string, next: { id: string; handle: BuiltSessionHandle; title?: string }): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.status !== "ready") return false;
    const updated: SessionEntry = {
      ...entry,
      id: next.id,
      session: next.handle.session,
      ...(next.title !== undefined ? { title: next.title } : {}),
    };
    // Rebuilt rather than re-keyed in place: a Map keeps insertion order, and
    // the switcher's order should not jump because one session restarted.
    const rebuilt = new Map<string, SessionEntry>();
    for (const [key, value] of this.entries) {
      if (key === id) rebuilt.set(next.id, updated);
      else rebuilt.set(key, value);
    }
    this.entries = rebuilt;
    this.closers.delete(id);
    this.closers.set(next.id, next.handle.close);
    if (this.activeId === id) this.activeId = next.id;
    this.changed();
    return true;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {}
    }
  }

  get(id: string): TraceSession | undefined {
    return this.entries.get(id)?.session;
  }

  active(): TraceSession | undefined {
    return this.activeId ? this.get(this.activeId) : undefined;
  }

  activeId_(): string | null {
    return this.activeId;
  }

  setActive(id: string): boolean {
    if (!this.entries.has(id)) return false;
    this.activeId = id;
    this.changed();
    return true;
  }

  list(): SessionSummary[] {
    return [...this.entries.values()].map((e) => ({
      id: e.id,
      title: e.title,
      status: e.status,
      workspace: e.workspace,
      branch: e.branch,
      ...(e.primary?{primary:true}:{}),
      ...(e.existingBranch ? { existingBranch: true } : {}),
      error: e.error,
      createdAt: e.createdAt,
      changedFiles: e.changedFiles?.length ?? 0,
      activityAt: e.session?.activityAt?.(),
      running: e.session?.isRunning() ?? false,
      ...(e.session?.getPhase?.() === "awaiting-approval" ? { needsApproval: true } : {}),
      attention: e.session?.attentionStamp?.(),
      turn: e.session?.meta().turn ?? 0,
      active: e.id === this.activeId,
    }));
  }

  /**
   * Start a session in its own worktree.
   *
   * The entry appears immediately as "starting" so the UI can show it before
   * the index finishes — a button that does nothing visible for thirty seconds
   * reads as broken.
   */
  async create(title: string): Promise<SessionEntry> {
    if (this.entries.size >= (this.opts.maxSessions ?? DEFAULT_MAX)) {
      throw new Error(`At most ${this.opts.maxSessions ?? DEFAULT_MAX} sessions at once — close one first.`);
    }
    const id = `s${++this.counter}-${Date.now().toString(36)}`;
    const existing = this.pending.get(id);
    if (existing) return existing;

    const promise = this.startSession(id, title);
    this.pending.set(id, promise);
    try {
      return await promise;
    } finally {
      this.pending.delete(id);
    }
  }

  /** The new branch always starts on the exact Git commit the user reviewed.
   * Only copy recorded, reviewed agent edits into the isolated checkout. */
  async checkpointAction(source: TraceSession, action: "diff"|"preview"|"branch", to: string, from?: string, revision?: string, withEdits = false) {
    const entry = [...this.entries.values()].find((item) => item.session === source);
    const tools = source.workspaceTools;
    const trees = this.opts.worktrees;
    if (!entry || !tools || this.busy(source) || source.isRunning() || source.editing)
      throw Error("Select an idle session.");
    const records = source.exportTrace().checkpoints;
    const canInclude = (file: string) => tools.gitPathAllowed(file);
    if (action === "diff")
      return describeChanges(checkpointChanges(records,to,canInclude,from),to,from);
    if (!trees || !tools.gitAllowed() || !entry.branch || entry.ci)
      throw Error("Branching requires an editable local Git checkout.");
    const cursor = source.cursor();
    const guard = () => {
      if (source.cursor() !== cursor || this.busy(source) || source.isRunning() || source.editing ||
          this.entries.get(entry.id)?.session !== source) throw Error("The session changed. Review the checkpoint again.");
    };
    const base = async () => (await trees.list()).find(t=>t.branch===entry.branch && (entry.primary ? t.main : t.path===entry.workspace))?.head;
    const head = await base();
    if (!head) throw Error("Restore this checkout to its original branch.");
    const messages = source.messagesThrough(to);
    const changes = withEdits ? checkpointChanges(records,to,canInclude) : [];
    const preview = describeChanges(changes,to);
    const stamp = fingerprint([entry.id,head,to,withEdits,changes,messages]);
    guard();
    if (action === "preview") return {...preview, head, turn:records.find(r=>r.hash===to)!.turn, revision:stamp};
    if (action !== "branch" || stamp!==revision) throw Error("This branch preview has expired.");
    const target = await this.startSession("s"+(++this.counter)+"-"+Date.now().toString(36), "From "+to.slice(0,8),undefined,{pin:{head},guard,routine:true});
    try {
      const session=target.session;
      if(!session || !target.branch || target.status!=="ready") throw Error(target.error || "Could not create an isolated worktree.");
      await trees.assertLinked(target.workspace,target.branch);
      const permitted = () => session.workspaceTools?.gitAllowed() &&
        changes.every(f => session.workspaceTools!.gitPathAllowed(f.path));
      if (!permitted()) throw Error("The checkout policy changed. Review the checkpoint again.");
      const eols=await trees.checkoutCRLF(target.workspace,head,
        changes.filter(f=>f.before?.includes("\n") && !f.before.includes("\r")).map(f=>f.path));
      const roots=await trees.list();
      const checkout=roots.find(w=>w.path===target.workspace && w.branch===target.branch);
      if(checkout?.head!==head || (await base())!==head || session.turnCount() || !permitted()) throw Error("The checkout or its policy changed. Review again.");
      guard();
      replayChanges(target.workspace, changes, eols);
      await session.seedBranch(messages,changes.map(f=>f.path),to);
      return {id:target.id,branch:target.branch,files:changes.length};
    } catch(error) {
      target.status="failed";
      target.error=error instanceof Error ? error.message : "Branch creation failed.";
      throw error;
    } finally {
      target.checking=false;
      this.changed();
    }
  }

  private async startSession(
    id: string,
    title: string,
    existing?: { name: string; head: string },
    ci?: {pin:Pick<CiSnapshot,"head">;guard:()=>void;routine?:boolean}
  ): Promise<SessionEntry> {
    const branches = this.opts.worktrees ? (await this.opts.worktrees.list()).map((w) => w.branch ?? "") : [];
    ci?.guard();
    if(ci && this.entries.size >= (this.opts.maxSessions??DEFAULT_MAX))throw Error("Session limit reached.");
    const branch = ci?.routine ? "trace/"+id : existing?.name ?? (this.opts.worktrees ? branchNameFor(title, branches) : undefined);

    const entry: SessionEntry = {
      id,
      title,
      status: "starting",
      workspace: "",
      branch,
      existingBranch: !!existing,
      ci:!!ci && !ci.routine,
      checking:!!ci,
      createdAt: new Date().toISOString(),
    };
    this.entries.set(id, entry);
    this.changed();

    let worktree: Worktree | undefined;
    try {
      if (this.opts.worktrees && existing) {
        worktree = await this.opts.worktrees.openBranch(existing.name, existing.head);
      } else if (this.opts.worktrees && branch) {
        const result = ci ? await this.opts.worktrees.create(branch,ci.pin.head) : await this.opts.worktrees.create(branch);
        if (!result.ok) throw new Error(result.error ?? "could not create a worktree");
        worktree = result.worktree;
      }
      entry.workspace = worktree?.path ?? "";
      if(ci){
        ci.guard();
        if(worktree?.head!==ci.pin.head)throw Error("The pinned checkout changed during setup.");
      }
      const handle = await this.opts.build({ id, workspace: entry.workspace, branch, title });
      entry.session = handle.session;
      entry.settingsKey = handle.settingsKey;
      entry.status = "ready";
      this.closers.set(id, handle.close);
    } catch (err: any) {
      entry.status = "failed";
      entry.error = String(err?.message ?? err);
      // Leave a failed worktree behind rather than force-removing it: it may
      // hold the very state that explains the failure.
    }
    this.changed();
    return entry;
  }

  /**
   * Close a session and release its index. Its worktree is removed only when
   * nothing is uncommitted there — a session's edits outliving its tab is the
   * safe default.
   */
  async close(
    id: string,
    opts: { discardChanges?: boolean } = {},
  ): Promise<{ ok: boolean; keptWorktree?: string; error?: string }> {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, error: "No such session." };
    if (entry.primary && this.opts.taskDir) return { ok: false, error: "The project session stays open." };
    if (entry.session?.isRunning() || this.tasks.busy(id) || entry.checking || this.landing)
      return { ok: false, error: "Wait for verification to finish." };
    if (this.entries.size === 1) return { ok: false, error: "Cannot close the last session." };

    try {
      await this.closers.get(id)?.();
    } catch {}
    this.closers.delete(id);

    let keptWorktree: string | undefined;
    if (this.opts.worktrees && !entry.primary && entry.workspace && entry.branch) {
      const changed = await this.opts.worktrees.changedFiles(entry.workspace);
      if (changed.length && !opts.discardChanges) {
        keptWorktree = entry.workspace;
      } else {
        const removed = await this.opts.worktrees.remove(entry.workspace, {
          force: !!opts.discardChanges,
          deleteBranch: entry.existingBranch ? undefined : entry.branch,
        });
        if (!removed.ok) keptWorktree = entry.workspace;
      }
    }

    entry.status = "closed";
    this.tasks.forget(id);
    this.entries.delete(id);
    if (this.activeId === id) this.activeId = this.entries.keys().next().value ?? null;
    this.changed();
    return { ok: true, ...(keptWorktree ? { keptWorktree } : {}) };
  }

  get canImportHistory() { return !!this.opts.taskDir; }

  importedHistory(input: unknown) {
    if (!this.opts.taskDir) throw Error("Project history is unavailable.");
    const op=(input as {op?:unknown})?.op;
    if (!this.writer && (op==="open" || op==="list")) return readImports(this.opts.taskDir,input);
    this.claimQueue();
    return this.writer!.imports.manage(input);
  }

  async peerReview(id:string,revision:string,change?:ReviewAction) {
    if (change && !["inspect","accept","export","toggle","resolve","forget"].includes(change.op))
      throw Error("Unknown review action.");
    return (await this.reviewAccess(id,revision))(change);
  }

  /** Recheck the checkout before each operation. Use the returned capability
   * synchronously so revocation and the journal update cannot interleave. */
  async reviewAccess(id:string,revision:string) {
    const entry=this.entries.get(id);
    const session=entry?.session;
    const tools=session?.workspaceTools;
    const trees=this.opts.worktrees;
    if(!entry?.workspace || !session || !tools?.gitAllowed() || !trees || !this.opts.taskDir)
      throw Error("Peer review needs an available local Git checkout and project policy permission.");
    const filter=new FileFilter();
    await filter.loadIgnorePatterns(entry.workspace);
    const snapshot=await trees.inspectChanges(entry.workspace,!!entry.primary||!!entry.ci);
    if(snapshot.revision!==revision || this.entries.get(id)!==entry || entry.session!==session ||
      entry.checking || this.landing || session.isRunning() || this.tasks.busy(entry.id))
      throw Error("Checkout changed or busy. Refresh the review before continuing.");
    const projection=excerpts(snapshot.diff,snapshot.files,file=>tools.gitPathAllowed(file)&&filter.shouldIncludePath(file).include);
    this.claimQueue();
    return (change?:ReviewAction | import("./review-book").LiveWrite) => this.writer!.reviews.manage(entry.workspace!,revision,projection,change);
  }

  /** What a session changed, for review before landing it. */
  async review(
    id: string,
  ): Promise<
    | (import("./worktree").SessionDiff & {
        commands?: string[];
        verification?: Verification;
        impact?: import("./intelligence").ChangeImpact;
      })
    | { error: string }
  > {
    const entry = this.entries.get(id);
    if (!entry) return { error: "No such session." };
    if (!this.opts.worktrees || !entry.workspace) {
      return { error: "This session has no worktree of its own, so there is nothing to compare." };
    }
    if (!this.opts.verification) return this.opts.worktrees.review(entry.workspace);
    try {
      const review = await this.opts.worktrees.inspectChanges(entry.workspace, !!entry.primary || !!entry.ci);
      let impact;
      try {
        impact = entry.session?.workspaceTools?.changes(review.files);
      } catch {
        /* An unavailable index must not prevent inspecting the diff. */
      }
      return {
        ...review,
        ...(entry.existingBranch ? { canLand: false } : {}),
        ...(impact ? { impact } : {}),
        commands: [...this.opts.verification.commands, ...this.pluginLabels()],
        verification: entry.verification?.revision === review.revision ? entry.verification : undefined,
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : "Review failed." };
    }
  }

  async stopManualChecks() {
    const active = [...this.manualChecks.entries()];
    for (const [controller] of active) controller.abort(Error("Studio is closing."));
    await Promise.allSettled(active.map(([, request]) => request));
  }

  async verify(id: string, revision: string, worker = false, signal?: AbortSignal) {
    const entry = this.entries.get(id);
    if (!entry || !this.opts.verification || !this.opts.worktrees) return { error: "Checks unavailable." };
    if (
      (!worker && this.tasks.busy(id)) ||
      this.landing ||
      entry.checking ||
      entry.status !== "ready" ||
      entry.session?.isRunning()
    )
      return { error: "Wait for the current task to finish." };
    entry.checking = true;
    entry.verification = undefined;
    const manual = worker ? undefined : new AbortController();
    const stop = manual?.signal ?? signal;
    try {
      // Keep the project lease through review and landing. Other servers cannot replace these checks.
      this.claimQueue();
      const request = verifyChanges(
        this.opts.worktrees,
        entry.workspace,
        !!entry.primary || !!entry.ci,
        revision,
        { ...this.opts.verification, policy: this.checkPolicy(entry) },
        this.pluginSet().installed,
        file => entry.session?.workspaceTools?.gitPathAllowed(file) ?? false,
        stop,
      );
      if (manual) this.manualChecks.set(manual, request);
      const result = await request;
      stop?.throwIfAborted();
      entry.verification = result;
      return result;
    } catch (err) {
      return { error: err instanceof Error ? err.message : "Checks failed." };
    } finally {
      if (manual) this.manualChecks.delete(manual);
      entry.checking = false;
    }
  }

  /**
   * Merge a session's branch into `target` and close it.
   *
   * Landing implies the work is done, so the session is closed afterwards and
   * its worktree removed — leaving it open next to a merged branch invites
   * committing to a branch that is already history.
   */
  async land(
    id: string,
    opts: { target?: string; message?: string; revision?: string } = {},
  ): Promise<{ ok: boolean; error?: string; branch?: string }> {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, error: "No such session." };
    if (!this.opts.worktrees || !entry.branch || !entry.workspace) {
      return { ok: false, error: "This session has no branch to land." };
    }
    if (entry.ci)return {ok:false,error:"Review the local repair and update the original PR separately."};
    if (entry.existingBranch)
      return { ok: false, error: "Use your existing branch’s normal merge workflow." };
    if (this.tasks.busy(id)) return { ok: false, error: "Wait for the task to finish." };
    if (!this.tasks.criteriaReady(id, opts.revision))
      return { ok: false, error: "Review acceptance criteria on this revision before landing." };
    if (
      this.opts.verification &&
      (entry.primary ||
        entry.checking ||
        entry.session?.isRunning() ||
        !entry.verification?.passed ||
        entry.verification.revision !== opts.revision)
    ) {
      return { ok: false, error: "Run checks on the current changes before landing." };
    }
    if (
      this.landing ||
      this.tasks.executing ||
      [...this.entries.values()].some((e) => e.checking || (e.primary && e.session?.isRunning()))
    ) {
      return { ok: false, error: "The workspace is busy. Wait for the current operation to finish." };
    }
    this.landing = true;
    try {
      const target = opts.target ?? (await this.opts.worktrees.currentBranch());
      if (!target) return { ok: false, error: "Could not determine a branch to merge into." };
      if (target === entry.branch) return { ok: false, error: "A session cannot be merged into itself." };

      const result = await this.opts.worktrees.land({
        ...(this.opts.verification ? { revision: opts.revision } : {}),
        worktreePath: entry.workspace,
        branch: entry.branch,
        target,
        message: opts.message ?? `Trace session: ${entry.title}`,
      });
      if (!result.ok) {
        // A hook may have changed the index or committed before Git returned.
        entry.verification = undefined;
        return { ok: false, error: result.error };
      }
    } finally {
      this.landing = false;
    }

    // A user can save a file during a merge. Never force-remove that edit.
    await this.close(id);
    return { ok: true, branch: entry.branch };
  }

  /** Refresh each session's changed-file count, for the switcher — or just
   *  one session's, when its turn has ended and nothing else moved. */
  async refreshChanges(onlyId?: string): Promise<void> {
    if (!this.opts.worktrees) return;
    for (const entry of this.entries.values()) {
      if (!entry.workspace || (onlyId && entry.id !== onlyId)) continue;
      try {
        entry.changedFiles = await this.opts.worktrees.changedFiles(entry.workspace);
      } catch {}
    }
    this.changed();
  }

  async closeAll(): Promise<void> {
    this.writer?.engineering.stop();
    await this.writer?.routines.stop();
    await this.monitor?.close();
    await Promise.all([this.tasks.shutdown(), this.stopManualChecks()]);
    for (const [id, close] of this.closers) {
      try {
        await close();
      } catch {}
      this.entries.delete(id);
    }
    this.closers.clear();
    this.writer?.close();
    this.writer = undefined;
    this.activeId = null;
    this.changed();
  }
}
