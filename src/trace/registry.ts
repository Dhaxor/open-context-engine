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

import { verifyChanges, type CheckConfig, type Verification } from "./verification";
import { TraceSession } from "./session";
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
  error?: string;
  createdAt: string;
  /** Files changed in this session's worktree, refreshed on demand. */
  changedFiles?: string[];
  primary?: boolean;
  verification?: Verification;
  checking?: boolean;
}

/** What a client sees. The TraceSession itself never crosses the wire. */
export interface SessionSummary {
  id: string;
  title: string;
  status: SessionStatus;
  workspace: string;
  branch?: string;
  error?: string;
  createdAt: string;
  changedFiles: number;
  running: boolean;
  turn: number;
  active: boolean;
}

export interface BuiltSessionHandle {
  session: TraceSession;
  close: () => Promise<void>;
}

export interface SessionRegistryOptions {
  /** Build a session rooted at `workspace`. Supplied by the CLI wiring. */
  build: (spec: { id: string; workspace: string; branch?: string; title: string }) => Promise<BuiltSessionHandle>;
  /** Absent for a non-git workspace: then only the primary session exists. */
  worktrees?: WorktreeManager;
  /** Hard cap; each session holds an index open. Default 6. */
  maxSessions?: number;
  verification?: CheckConfig;
}

const DEFAULT_MAX = 6;

export class SessionRegistry {
  private entries = new Map<string, SessionEntry>();
  private closers = new Map<string, () => Promise<void>>();
  private pending = new Map<string, Promise<SessionEntry>>();
  private listeners = new Set<() => void>();
  private activeId: string | null = null;
  private counter = 0;
  private landing = false;

  busy(session: TraceSession): boolean {
    return this.landing || [...this.entries.values()].some(entry => entry.session === session && entry.checking);
  }

  constructor(private opts: SessionRegistryOptions) {}

  /** Adopt the session the server already started, as the primary entry. */
  adopt(id: string, handle: BuiltSessionHandle, spec: { title: string; workspace: string; branch?: string }): SessionEntry {
    const entry: SessionEntry = {
      id, primary: true, title: spec.title, status: "ready",
      workspace: spec.workspace, branch: spec.branch,
      session: handle.session, createdAt: new Date().toISOString(),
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
    for (const fn of this.listeners) { try { fn(); } catch {} }
  }

  get(id: string): TraceSession | undefined {
    return this.entries.get(id)?.session;
  }

  active(): TraceSession | undefined {
    return this.activeId ? this.get(this.activeId) : undefined;
  }

  activeId_(): string | null { return this.activeId; }

  setActive(id: string): boolean {
    if (!this.entries.has(id)) return false;
    this.activeId = id;
    this.changed();
    return true;
  }

  list(): SessionSummary[] {
    return [...this.entries.values()].map(e => ({
      id: e.id,
      title: e.title,
      status: e.status,
      workspace: e.workspace,
      branch: e.branch,
      error: e.error,
      createdAt: e.createdAt,
      changedFiles: e.changedFiles?.length ?? 0,
      running: e.session?.isRunning() ?? false,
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

  private async startSession(id: string, title: string): Promise<SessionEntry> {
    const branches = this.opts.worktrees ? (await this.opts.worktrees.list()).map(w => w.branch ?? "") : [];
    const branch = this.opts.worktrees ? branchNameFor(title, branches) : undefined;

    const entry: SessionEntry = {
      id, title, status: "starting",
      workspace: "", branch,
      createdAt: new Date().toISOString(),
    };
    this.entries.set(id, entry);
    this.changed();

    let worktree: Worktree | undefined;
    try {
      if (this.opts.worktrees && branch) {
        const result = await this.opts.worktrees.create(branch);
        if (!result.ok) throw new Error(result.error ?? "could not create a worktree");
        worktree = result.worktree;
      }
      entry.workspace = worktree?.path ?? "";
      const handle = await this.opts.build({ id, workspace: entry.workspace, branch, title });
      entry.session = handle.session;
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
  async close(id: string, opts: { discardChanges?: boolean } = {}): Promise<{ ok: boolean; keptWorktree?: string; error?: string }> {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, error: "No such session." };
    if (entry.checking || this.landing) return { ok: false, error: "Wait for verification to finish." };
    if (this.entries.size === 1) return { ok: false, error: "Cannot close the last session." };

    try { await this.closers.get(id)?.(); } catch {}
    this.closers.delete(id);

    let keptWorktree: string | undefined;
    if (this.opts.worktrees && !entry.primary && entry.workspace && entry.branch) {
      const changed = await this.opts.worktrees.changedFiles(entry.workspace);
      if (changed.length && !opts.discardChanges) {
        keptWorktree = entry.workspace;
      } else {
        const removed = await this.opts.worktrees.remove(entry.workspace, { force: !!opts.discardChanges, deleteBranch: entry.branch });
        if (!removed.ok) keptWorktree = entry.workspace;
      }
    }

    entry.status = "closed";
    this.entries.delete(id);
    if (this.activeId === id) this.activeId = this.entries.keys().next().value ?? null;
    this.changed();
    return { ok: true, ...(keptWorktree ? { keptWorktree } : {}) };
  }

  /** What a session changed, for review before landing it. */
  async review(id: string): Promise<(import("./worktree").SessionDiff & { commands?: string[]; verification?: Verification }) | { error: string }> {
    const entry = this.entries.get(id);
    if (!entry) return { error: "No such session." };
    if (!this.opts.worktrees || !entry.workspace) {
      return { error: "This session has no worktree of its own, so there is nothing to compare." };
    }
    if (!this.opts.verification) return this.opts.worktrees.review(entry.workspace);
    try {
      const review = await this.opts.worktrees.inspectChanges(entry.workspace, !!entry.primary);
      return { ...review, commands: this.opts.verification.commands,
        verification: entry.verification?.revision === review.revision ? entry.verification : undefined };
    } catch (err) { return { error: err instanceof Error ? err.message : "Review failed." }; }
  }

  async verify(id: string, revision: string) {
    const entry = this.entries.get(id);
    if (!entry || !this.opts.verification || !this.opts.worktrees) return { error: "Checks unavailable." };
    if (this.landing || entry.checking || entry.status !== "ready" || entry.session?.isRunning()) return { error: "Wait for the current task to finish." };
    entry.checking = true;
    entry.verification = undefined;
    try {
      const result = await verifyChanges(this.opts.worktrees, entry.workspace, !!entry.primary, revision, this.opts.verification);
      entry.verification = result;
      return result;
    } catch (err) { return { error: err instanceof Error ? err.message : "Checks failed." }; }
    finally { entry.checking = false; }
  }

  /**
   * Merge a session's branch into `target` and close it.
   *
   * Landing implies the work is done, so the session is closed afterwards and
   * its worktree removed — leaving it open next to a merged branch invites
   * committing to a branch that is already history.
   */
  async land(id: string, opts: { target?: string; message?: string; revision?: string } = {}): Promise<{ ok: boolean; error?: string; branch?: string }> {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, error: "No such session." };
    if (!this.opts.worktrees || !entry.branch || !entry.workspace) {
      return { ok: false, error: "This session has no branch to land." };
    }
    if (this.opts.verification && (entry.primary || entry.checking || entry.session?.isRunning() ||
        !entry.verification?.passed || entry.verification.revision !== opts.revision)) {
      return { ok: false, error: "Run checks on the current changes before landing." };
    }
    if (this.landing || [...this.entries.values()].some(e => e.checking || (e.primary && e.session?.isRunning()))) {
      return { ok: false, error: "The workspace is busy. Wait for the current operation to finish." };
    }
    this.landing = true;
    try {
      const target = opts.target ?? await this.opts.worktrees.currentBranch();
      if (!target) return { ok: false, error: "Could not determine a branch to merge into." };
      if (target === entry.branch) return { ok: false, error: "A session cannot be merged into itself." };

      const result = await this.opts.worktrees.land({
        ...(this.opts.verification ? { revision: opts.revision } : {}),
        worktreePath: entry.workspace,
        branch: entry.branch,
        target,
        message: opts.message ?? `Trace session: ${entry.title}`,
      });
      if (!result.ok) return { ok: false, error: result.error };
    } finally { this.landing = false; }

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
    for (const [id, close] of this.closers) {
      try { await close(); } catch {}
      this.entries.delete(id);
    }
    this.closers.clear();
    this.activeId = null;
    this.changed();
  }
}
