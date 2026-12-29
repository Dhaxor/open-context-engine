import * as path from "path";
import { EditorStudio } from "./EditorStudio";
import * as vscode from "vscode";
import type { OpenContext } from "../../../src/core/context";
import { AuditLogger, defaultAuditDir } from "../../../src/core/audit";
import { policyRequiresAudit } from "../../../src/core/policy";
import { getLicense, isEntitled } from "../../../src/core/license";
import { SessionStore, type SavedSession, type SavedTrace } from "../../../src/agent/session-store";
import { SessionMemory, memoryTags, validateMemoryContent, type MemoryEntry } from "../../../src/agent/session-memory";
import { ModelRouter, defaultRoutingConfig } from "../../../src/agent/model-router";
import type { ApprovalMode } from "../../../src/agent/permissions";
import type { ContextAgent } from "../../../src/agent/agent";
import { detectSandbox, sandboxRequested } from "../../../src/agent/sandbox";
import { buildReviewQuery, parseUnifiedDiff } from "../../../src/agent/review";
import type { McpToolHub } from "../../../src/agent/mcp-client";
import type { ToolDefinition } from "../../../src/agent/types";
import { assembleAgentStack } from "../../../src/trace/stack";
import { SessionRegistry, type BuiltSessionHandle } from "../../../src/trace/registry";
import { WorktreeManager } from "../../../src/trace/worktree";
import type { TraceSession } from "../../../src/trace/session";
import { ContextService } from "../services/ContextService";
import { openIndex } from "../services/open-index";
import type { EditReviewService, EditScope } from "../services/EditReviewService";
import { VSCodeEditApplier } from "../services/VSCodeEditApplier";
import { configuredApprovalMode, memoryEnabled, readAgentSettings, saveApprovalMode, SetupError, shellSettings, type AgentSettings } from "./agent-settings";
import { migrateLegacyChats } from "./legacy-history";
import type { HistoryRow, HostState, McpStatusRow, MemoryKind, MemoryList, MemoryRow, SessionRow, SetupNeed } from "./protocol";

const MEMORY_KINDS: MemoryKind[] = ["preference", "codebase_insight", "fact", "conversation_summary"];

/** A conversation to continue: its messages, title, and (when it ran in a
 *  TraceSession) the timeline that brings its checkpoints back. */
interface Restore {
    session: string;
    title: string;
    trace?: SavedTrace;
    turns?: number;
}

function restoreOf(saved: SavedSession): Restore {
    return { session: saved.session, title: saved.title, turns: saved.turns, ...(saved.trace ? { trace: saved.trace } : {}) };
}

const ACTIVE_SESSION_KEY = "openContext.trace.activeSession";
/** The same cap `oce review` applies by default: past this, a review is a skim. */
const MAX_REVIEW_FILES = 20;

/** What a built session was made from — compared before every turn. */
interface BuildStamp {
    fingerprint: string;
    apiKey: string;
    webSearchKey: string | null;
    /** ContextService reopens its store on some settings changes; tools built
     *  against the old one would query a closed database. Primary only. */
    generation: number | null;
    root: string;
}

interface Built {
    session: TraceSession;
    /** Held so a rebuild can carry the conversation over (exportSession). */
    agent: ContextAgent;
    stamp: BuildStamp;
    /** The saved-session store this conversation persists to. */
    store: SessionStore;
    workspace: string;
    /** The index the session searches; the primary's belongs to ContextService. */
    ctx: OpenContext;
    primary: boolean;
    branch?: string;
    memory?: SessionMemory;
    /** Stops watching the session for attention events. */
    unwatch?: () => void;
    /** The MCP hub (by config digest) whose tools this stack holds; "" for none. */
    mcpKey: string;
}

type ExtraTools = { tools: ToolDefinition[]; alwaysAsk: string[] };

/** Something a session wants the user to see while they may be looking away. */
export interface Attention {
    sessionId: string;
    title: string;
    kind: "finished" | "failed" | "approval";
    detail: string;
    /** A parallel session in its own worktree, which can be reviewed and landed. */
    worktree: boolean;
}

/**
 * The agent, as the extension host runs it: one TraceSession per conversation,
 * built by the same `assembleAgentStack` the CLI uses, inside a SessionRegistry
 * so parallel sessions can each run in their own git worktree.
 *
 * Webviews never touch any of this directly — they subscribe through a
 * TraceBridge. Rebuilding a session (a model change, a new chat, a resumed
 * one) swaps it inside the registry and fires `onDidReset`, which each bridge
 * turns into "drop your view state and resubscribe".
 */
export class TraceHost implements vscode.Disposable {
    studio?: EditorStudio;
    private registry: SessionRegistry | null = null;
    private starting: Promise<SessionRegistry> | null = null;
    private builds = new Map<string, Built>();
    private setupNeed: SetupNeed | null = null;
    private parallel = false;
    private disposables: vscode.Disposable[] = [];
    private refreshing: Promise<void> | null = null;
    private refreshAgain = false;
    private readonly stackUpdates = new Map<string, Promise<void>>();
    /** One memory store per repository root, shared by every session in it. */
    private memoryStores = new Map<string, SessionMemory>();
    /** Connected MCP hubs by config digest. A hub stays open while any built
     *  stack holds its tools, so a settings change never cuts a running turn
     *  off mid-call; the next build picks up the new one. */
    private mcpHubs = new Map<string, Promise<McpToolHub | null>>();
    private mcpStatus: McpStatusRow[] = [];

    private readonly sessionsEmitter = new vscode.EventEmitter<void>();
    private readonly resetEmitter = new vscode.EventEmitter<{ from: string; to: string }>();
    private readonly stateEmitter = new vscode.EventEmitter<void>();
    readonly onDidChangeSessions = this.sessionsEmitter.event;
    readonly onDidReset = this.resetEmitter.event;
    readonly onDidChangeState = this.stateEmitter.event;
    private readonly startEmitter = new vscode.EventEmitter<void>();
    /** The primary session came up — after a setup gate cleared, say. */
    readonly onDidStart = this.startEmitter.event;
    private readonly attentionEmitter = new vscode.EventEmitter<Attention>();
    /** A turn finished or failed, or one is waiting on an approval. */
    readonly onDidNeedAttention = this.attentionEmitter.event;
    private readonly viewedEmitter = new vscode.EventEmitter<string>();
    /** A webview started showing this session. */
    readonly onDidViewSession = this.viewedEmitter.event;
    private rosterTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(private readonly review: EditReviewService, private readonly extCtx?: vscode.ExtensionContext) {
        // API keys live in SecretStorage, which no configuration event covers:
        // saving the missing key has to clear the setup gate by itself.
        if (extCtx?.secrets?.onDidChange) {
            this.disposables.push(extCtx.secrets.onDidChange(() => { this.stateEmitter.fire(); void this.refresh(); }));
        }
        this.disposables.push(
            ContextService.getInstance().onAddressChosen(() => { this.stateEmitter.fire(); void this.refresh(); }),
            // What the setup card asks for may have been done in another window.
            vscode.window.onDidChangeWindowState(({ focused }) => { if (focused && this.setupNeed) void this.refresh(); }),
            vscode.workspace.onDidChangeConfiguration(e => {
                if (!e.affectsConfiguration("openContext")) return;
                // The mode is live state, not part of a stack's fingerprint:
                // apply it to open sessions rather than waiting for a rebuild.
                if (e.affectsConfiguration("openContext.agent.approvalMode")) this.applyConfiguredMode();
                this.stateEmitter.fire();
                void this.refresh();
            }),
            vscode.window.onDidChangeActiveTextEditor(() => this.stateEmitter.fire()),
            vscode.window.onDidChangeTextEditorSelection(() => this.stateEmitter.fire()),
        );
    }

    // ─── access ──────────────────────────────────────────────────────────────

    /** The registry, starting the primary session on first use. Throws SetupError. */
    async ready(): Promise<SessionRegistry> {
        if (this.registry) return this.registry;
        if (!this.starting) {
            this.starting = this.start().then(
                registry => {
                    this.registry = registry;
                    this.setupNeed = null;
                    this.stateEmitter.fire();
                    this.startEmitter.fire();
                    return registry;
                },
                err => { this.starting = null; this.setupNeed = toSetupNeed(err); this.stateEmitter.fire(); throw err; },
            );
        }
        return this.starting;
    }

    /** A session by id, or the active one. Undefined until started. */
    session(id: string | null): TraceSession | undefined {
        if (!this.registry) return undefined;
        return id ? this.registry.get(id) : this.registry.active();
    }

    /** The session a prompt should run on, rebuilt first if its settings went stale. */
    async sessionForTurn(id: string | null): Promise<TraceSession> {
        const registry = await this.ready();
        const sessionId = id ?? registry.activeId_();
        if (!sessionId) throw new Error("No session.");
        // The agent's tools read the index as it is; a parallel session fills its own.
        const current=registry.get(sessionId);
        if(current && registry.busy(current))throw Error("Wait for the current task or checks.");
        if (this.builds.get(sessionId)?.primary) await ContextService.getInstance().searchable().catch(() => {});
        await this.rebuildIfStale(sessionId);
        const session = registry.get(sessionId);
        if (session && registry.busy(session)) throw Error("Wait for the current task or checks.");
        if (!session) throw new Error("That session is no longer open.");
        return session;
    }

    sessions(): { sessions: SessionRow[]; parallel: boolean } {
        return { sessions: (this.registry?.list() ?? []) as SessionRow[], parallel: this.parallel };
    }

    /** The checkout a path belongs to — the session workspace that holds it. */
    workspaceFor(fsPath: string): string | undefined {
        const id = this.sessionIdFor(fsPath);
        return id ? this.builds.get(id)?.workspace : undefined;
    }

    workspaceOf(id: string | null): string | undefined {
        const sessionId = id ?? this.registry?.activeId_() ?? null;
        return sessionId ? this.builds.get(sessionId)?.workspace : undefined;
    }

    async state(): Promise<HostState> {
        const cfg = vscode.workspace.getConfiguration("openContext");
        const svc = ContextService.getInstance();
        const provider = cfg.get<string>("llm.provider", "openai");
        const active = this.registry?.activeId_();
        const meta = active ? this.registry?.get(active)?.meta() : undefined;
        const license = svc.getLicenseStatus() as { plan?: string; valid?: boolean };
        const shell = shellSettings();
        return {
            setup: this.setupNeed,
            provider: meta?.provider ?? provider,
            model: meta?.model ?? "",
            plan: license?.valid ? license.plan ?? "free" : "free",
            ...editorContext(svc.getIndexWorkspaceRoot()),
            parallel: this.parallel,
            shellEnabled: shell.enabled,
            shellSandbox: shellSandboxKind(shell, active ? this.builds.get(active)?.ctx : undefined),
            mcp: this.mcpStatus,
        };
    }

    // ─── the user's MCP servers ──────────────────────────────────────────────

    /** The tools of the configured MCP servers, connecting them on first use. */
    private async mcpTools(settings: AgentSettings): Promise<ExtraTools | undefined> {
        if (!settings.mcpKey) {
            if (this.mcpStatus.length) { this.mcpStatus = []; this.stateEmitter.fire(); }
            return undefined;
        }
        let pending = this.mcpHubs.get(settings.mcpKey);
        if (!pending) {
            pending = (async () => {
                const { McpToolHub } = await import("../../../src/agent/mcp-client");
                const workspaceRoot = this.primary()?.workspace || ContextService.getInstance().getIndexWorkspaceRoot() || process.cwd();
                const hub = await McpToolHub.connect(settings.mcpServers, {
                    workspaceRoot, clientName: "open-context-vscode", clientVersion: String(this.extCtx?.extension?.packageJSON?.version ?? "0.0.0"),
                });
                this.mcpStatus = hub.status();
                for (const s of hub.status()) {
                    if (s.state === "failed") warnOnce(`MCP server "${s.name}" didn't start: ${s.error ?? "unknown error"}. Its tools are not available to the agent.`);
                }
                this.stateEmitter.fire();
                return hub;
            })().catch(err => {
                warnOnce(`Couldn't load MCP support: ${String(err?.message ?? err)}`);
                return null;
            });
            this.mcpHubs.set(settings.mcpKey, pending);
        }
        const hub = await pending;
        return hub ? { tools: hub.tools(), alwaysAsk: hub.alwaysAsk() } : undefined;
    }

    /** Close hubs no built stack holds any more. */
    private releaseMcp(): void {
        const inUse = new Set([...this.builds.values()].map(b => b.mcpKey));
        for (const [key, pending] of this.mcpHubs) {
            if (inUse.has(key)) continue;
            this.mcpHubs.delete(key);
            void pending.then(hub => hub?.close()).catch(() => {});
        }
    }

    /** Something only the host knows changed (license, index root): re-push state. */
    notifyStateChanged(): void {
        this.stateEmitter.fire();
    }

    /** A webview is now showing this session — whatever it had to say is seen. */
    noteViewing(sessionId: string): void {
        this.viewedEmitter.fire(sessionId);
    }

    // ─── watching sessions ───────────────────────────────────────────────────

    /**
     * Follow a session's own events (not its sub-agents') for what the user
     * should hear about when they are not looking at it: a turn that ended, a
     * turn that failed, a tool call waiting on them. Subscribed from the
     * current cursor, so a resumed conversation's replay is not news.
     */
    private watch(id: string, built: Built): void {
        built.unwatch?.();
        let turn = { files: new Set<string>(), error: "", interrupted: false };
        built.unwatch = built.session.subscribe(env => {
            if (env.agentId) return;
            const e = env.event;
            switch (e.type) {
                case "turn_start":
                    turn = { files: new Set(), error: "", interrupted: false };
                    this.scheduleRoster();
                    return;
                case "edit": turn.files.add(e.edit.path); return;
                case "notice": if (e.level === "error") turn.error = e.message; return;
                case "phase":
                    // The roster's spinner reads isRunning(); it changed.
                    if (e.phase === "interrupted") turn.interrupted = true;
                    this.scheduleRoster();
                    return;
                case "approval_request":
                    this.attend(id, built, "approval", e.request.title);
                    return;
                case "checkpoint": {
                    if (!built.primary) void this.registry?.refreshChanges(id);
                    // The user pressed Stop; telling them it stopped is noise.
                    if (turn.interrupted) return;
                    const n = turn.files.size;
                    this.attend(id, built, turn.error ? "failed" : "finished",
                        turn.error || (n ? `${n} file${n === 1 ? "" : "s"} changed` : "no files changed"));
                    return;
                }
            }
        }, built.session.cursor());
    }

    private attend(id: string, built: Built, kind: Attention["kind"], detail: string): void {
        // The main checkout's title is the conversation's first prompt — too
        // long for a toast; a parallel session's is the task it was given.
        const title = built.primary ? "Agent" : built.session.meta().title || built.branch?.replace(/^trace\//, "") || "Parallel session";
        this.attentionEmitter.fire({ sessionId: id, title, kind, detail, worktree: !built.primary });
    }

    /** Phase changes arrive in bursts; the roster needs the settled picture. */
    private scheduleRoster(): void {
        if (this.rosterTimer) return;
        this.rosterTimer = setTimeout(() => { this.rosterTimer = null; this.sessionsEmitter.fire(); }, 120);
    }

    // ─── memory ──────────────────────────────────────────────────────────────

    /** What the agent remembers about this workspace, newest first. Works
     *  before any session starts — the store only needs the workspace root. */
    memories(): MemoryList {
        const enabled = memoryEnabled();
        const store = this.memoryStore();
        return { enabled, rows: store ? store.live().map(toMemoryRow) : [] };
    }

    /** Remember a note the user wrote. Same rules as the MCP memory_remember tool. */
    remember(content: string, kind: MemoryKind = "preference"): MemoryRow {
        const store = this.writableMemory();
        const text = content.trim();
        const invalid = validateMemoryContent(text);
        if (invalid) throw new Error(invalid);
        return toMemoryRow(store.add({ kind: memoryKind(kind), content: text, source: "user", tags: memoryTags(text) }));
    }

    /** Correct a memory: the edit supersedes it, so recall only sees the new text. */
    editMemory(id: string, patch: { content?: string; kind?: MemoryKind }): MemoryRow {
        return toMemoryRow(this.writableMemory().edit(id, {
            ...(patch.content !== undefined ? { content: patch.content } : {}),
            ...(patch.kind ? { kind: memoryKind(patch.kind) } : {}),
        }));
    }

    forgetMemory(id: string): boolean {
        return this.memoryStore()?.forget(id) ?? false;
    }

    /** Clear every remembered note. Null when there is no workspace to clear. */
    clearMemories(): number | null {
        const store = this.memoryStore();
        return store ? store.clearAll() : null;
    }

    /** The store for the repository the primary session runs in — parallel
     *  sessions are worktrees of the same repository, so they share it rather
     *  than each learning into a worktree that is deleted when it lands. */
    private memoryStore(): SessionMemory | undefined {
        const root = this.primary()?.workspace || ContextService.getInstance().getIndexWorkspaceRoot();
        return root ? this.memoryAt(root) : undefined;
    }

    private writableMemory(): SessionMemory {
        if (!memoryEnabled()) throw new Error("Memory is off. Turn on openContext.agent.memory.enabled to remember notes.");
        const store = this.memoryStore();
        if (!store) throw new Error("Open a folder to remember notes about it.");
        return store;
    }

    private memoryAt(root: string): SessionMemory {
        let store = this.memoryStores.get(root);
        if (!store) {
            store = new SessionMemory({ storePath: path.join(root, ".open-context") });
            this.memoryStores.set(root, store);
        }
        return store;
    }

    // ─── conversations ───────────────────────────────────────────────────────

    /** Saved conversations of the primary checkout, newest first. */
    history(): HistoryRow[] {
        const primary = this.primary();
        return primary ? primary.store.list() : [];
    }

    deleteHistory(id: string): boolean {
        const primary = this.primary();
        return primary ? primary.store.remove(id) : false;
    }

    /** A fresh conversation. In the primary checkout that is a new saved
     *  session; a parallel session keeps its worktree and starts over in it. */
    async newConversation(id: string | null): Promise<void> {
        const registry = await this.ready();
        const sessionId = id ?? registry.activeId_();
        const built = sessionId ? this.builds.get(sessionId) : undefined;
        if (!sessionId || !built) return;
        if (registry.busy(built.session)) throw Error("Wait for the current task or checks.");
        if (built.session.isRunning()) built.session.interrupt();
        // A rebuild, never an in-place reset: the TraceSession's buffer would
        // keep the old transcript, and every reconnect would replay it next
        // to the new conversation. The new id also keeps the old one saved.
        if (built.primary) this.review.clear();
        await this.updateStack(sessionId, () => this.rebuild(sessionId, { newId: built.store.newId() }));
    }

    /** Continue a saved conversation in the primary checkout. */
    async resume(savedId: string): Promise<void> {
        await this.ready();
        const primary = this.primary();
        if (!primary) throw new Error("No primary session.");
        if (primary.session.isRunning() || this.registry?.busy(primary.session)) throw new Error("Stop the running turn first.");
        const saved = primary.store.load(savedId);
        if (!saved) throw new Error("That conversation is no longer saved.");
        this.review.clear();
        const id = this.primaryId()!;
        await this.updateStack(id, () => this.rebuild(id, { newId: saved.id, restore: restoreOf(saved) }));
    }

    async setMode(id: string | null, mode: ApprovalMode): Promise<void> {
        // Every open session follows, so the mode the composer shows is the
        // mode any session you switch to is in.
        if([...this.builds.values()].some(b=>this.registry?.busy(b.session)))throw Error("Wait for the current task before changing permissions.");
        for (const built of this.builds.values()) built.session.setMode(mode);
        void id;
        await saveApprovalMode(mode);
    }

    /**
     * Have the agent review changes, as an ordinary turn of the session — so
     * the review streams with its retrievals visible, cites file:line, is
     * saved with the conversation, and can be followed up ("fix the first
     * one"). `edits`: what a turn changed. `workspace`: everything uncommitted
     * in the session's checkout (a parallel session's whole worktree).
     */
    async reviewChanges(id: string | null, source: { kind: "edits"; ids: string[] } | { kind: "workspace" }): Promise<{ files: number }> {
        const session = await this.sessionForTurn(id);
        if (session.isRunning()) throw new Error("A turn is already running — stop it first.");
        const built = this.builds.get(session.meta().id);
        if (!built) throw new Error("That session is no longer open.");

        let diff = "";
        let newFiles: string[] = [];
        let deletedFiles: string[] = [];
        if (source.kind === "edits") {
            ({ diff, deletedFiles } = this.review.combinedDiff(source.ids));
        } else {
            const git = new WorktreeManager({ repoRoot: built.workspace });
            if (!(await git.isRepo())) throw new Error("Reviewing uncommitted changes needs a git repository.");
            const changes = await git.review(built.workspace);
            diff = changes.diff;
            newFiles = changes.untracked;
        }
        const files = parseUnifiedDiff(diff).slice(0, MAX_REVIEW_FILES);
        const count = files.length + newFiles.length + deletedFiles.length;
        if (!count) throw new Error(source.kind === "edits" ? "Those changes were all undone — nothing to review." : "There are no uncommitted changes to review.");

        const what = source.kind === "edits" ? "this turn's changes" : "uncommitted changes";
        const label = `Review ${what} (${count} file${count === 1 ? "" : "s"})`;
        // Not awaited: the review streams back as the turn's events.
        void session.prompt(buildReviewQuery(files, { newFiles, deletedFiles }), { label }).catch(() => {});
        return { files: count };
    }

    /**
     * Run a composed prompt as a turn (a "Fix with agent" from a squiggle or a
     * failed command), in the session whose checkout holds `fsPath` — a
     * problem in a parallel session's worktree belongs to that session — or
     * the active one. Returns the session id, for the sidebar to switch to.
     */
    async promptFor(fsPath: string | null, text: string, label: string): Promise<string> {
        const registry = await this.ready();
        const id = (fsPath ? this.sessionIdFor(fsPath) : null) ?? registry.activeId_();
        const session = await this.sessionForTurn(id);
        if (session.isRunning()) throw new Error("The agent is already working on something in that session — stop it or wait for it to finish.");
        // Not awaited: the turn streams back as events.
        void session.prompt(text, { label }).catch(() => {});
        return session.meta().id;
    }

    /** The session whose workspace contains the path (the deepest, since
     *  worktrees can sit inside the main checkout). */
    private sessionIdFor(fsPath: string): string | null {
        let best: { id: string; depth: number } | null = null;
        for (const [id, built] of this.builds) {
            const rel = path.relative(built.workspace, fsPath);
            if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
            if (!best || built.workspace.length > best.depth) best = { id, depth: built.workspace.length };
        }
        return best?.id ?? null;
    }

    /** Bring open sessions to the configured mode (a settings.json edit). */
    private applyConfiguredMode(): void {
        const mode = configuredApprovalMode();
        for (const built of this.builds.values()) {
            if (!this.registry?.busy(built.session) && built.session.meta().mode !== mode) built.session.setMode(mode);
        }
    }

    // ─── building ────────────────────────────────────────────────────────────

    private async start(): Promise<SessionRegistry> {
        const svc = ContextService.getInstance();
        let ctx: OpenContext;
        try {
            ctx = await svc.getContext();
        } catch (err: any) {
            const message = String(err?.message ?? err);
            if (/workspace folder/i.test(message)) throw new SetupError({ kind: "no-workspace", message: "Open a folder to start the agent." });
            throw err;
        }
        const settings = await readAgentSettings();
        const root = ctx.getWorkspaceRoot();

        // Parallel sessions need git worktrees for isolation: two agents editing
        // one checkout see each other's half-finished edits.
        const worktrees = new WorktreeManager({ repoRoot: root });
        this.parallel = await worktrees.isRepo();
        const mainBranch = this.parallel ? (await worktrees.list()).find(w => w.main)?.branch : undefined;

        const storage=this.extCtx?.globalStorageUri?.fsPath;
        const trusted=()=>vscode.workspace.isTrusted && ContextService.getInstance().getIndexWorkspaceRoot()===root;
        this.studio=storage&&trusted()?new EditorStudio(root,storage,trusted):undefined;
        const registry = new SessionRegistry({
            ...this.studio?.config(ctx),
            ...(this.parallel ? { worktrees } : {}),
            build: spec => this.buildSibling(spec),
        });
        registry.onChange(() => this.sessionsEmitter.fire());

        // Pick up the conversation this window was last in.
        const store = SessionStore.forWorkspace(root);
        migrateLegacyChats(this.extCtx?.workspaceState, store);
        const lastId = this.extCtx?.workspaceState.get<string>(ACTIVE_SESSION_KEY);
        const saved = lastId ? store.load(lastId) : null;
        const id = saved?.id ?? store.newId();
        const extraTools = await this.mcpTools(settings);
        const built = this.buildStack({
            id, ctx, workspace: root, store, settings, primary: true, branch: mainBranch, extraTools,
            ...(saved ? { restore: restoreOf(saved) } : {}),
        });
        this.builds.set(id, built);
        this.watch(id, built);
        void this.extCtx?.workspaceState.update(ACTIVE_SESSION_KEY, id);
        // The primary's index belongs to ContextService; closing the session
        // must not close it.
        registry.adopt(id, { session: built.session, close: async () => {} }, {
            title: mainBranch ?? path.basename(root), workspace: root, branch: mainBranch,
        });
        return registry;
    }

    /** A parallel session: its own worktree, its own index of it. */
    private async buildSibling(
        spec: { id: string; workspace: string; branch?: string; title: string },
    ): Promise<BuiltSessionHandle> {
        if(!spec.workspace)throw Error("Open a Git checkout to start an isolated session.");
        const settings = await readAgentSettings();
        const svc = ContextService.getInstance();
        const { ctx } = await openIndex(await svc.getConfigForPath(spec.workspace));
        try {
            // The shared embedding cache makes this mostly cache hits: a fresh
            // worktree is the same files the main index already embedded.
            await ctx.incrementalIndex();
            const extraTools = await this.mcpTools(settings);
            const built = this.buildStack({
                id: spec.id, ctx, workspace: spec.workspace, store: SessionStore.forWorkspace(spec.workspace),
                settings, primary: false, branch: spec.branch, title: spec.title, extraTools,
            });
            this.builds.set(spec.id, built);
            this.watch(spec.id, built);
            return {
                session: built.session,
                close: async () => { this.forget(spec.id); ctx.close(); },
            };
        } catch (err) {
            ctx.close();
            throw err;
        }
    }

    private buildStack(input: {
        id: string;
        ctx: OpenContext;
        workspace: string;
        store: SessionStore;
        settings: AgentSettings;
        primary: boolean;
        branch?: string;
        title?: string;
        restore?: Restore;
        /** The user's MCP servers' tools (mcpTools). */
        extraTools?: ExtraTools;
    }): Built {
        const { ctx, settings, workspace } = input;
        const svc = ContextService.getInstance();
        // Audit: on when the user enabled it (and is entitled), or whenever the
        // workspace/org policy requires it — the policy is the authority.
        const auditRequired = policyRequiresAudit(ctx.getPolicy() ?? undefined);
        let auditOn = auditRequired;
        if (settings.audit && !auditRequired) {
            if (isEntitled(getLicense(), "audit-log")) auditOn = true;
            else warnOnce("openContext.agent.audit.enabled needs an Enterprise license — audit logging stays off. Run 'oce license' to check.");
        }
        let router: ModelRouter | undefined;
        if (settings.routing.enabled && (settings.provider === "openai" || settings.provider === "anthropic")) {
            router = new ModelRouter(defaultRoutingConfig(settings.provider, {
                apiKey: settings.apiKey,
                baseUrl: settings.baseUrl,
                standardModel: settings.model,
                fastModel: settings.routing.fastModel || undefined,
                reasoningModel: settings.routing.reasoningModel || undefined,
                maxTokens: settings.limits.maxTokens,
            }));
        }
        const scope: EditScope | undefined = input.primary ? undefined : {
            root: workspace,
            reindex: async (p, contents) => {
                if (contents === null) await ctx.removeFromIndex([p]);
                else await ctx.addFiles([{ path: p, contents }]);
            },
        };
        // Parallel sessions remember into the main checkout's store: their
        // worktree is the same repository, and it goes away when they land.
        const memoryRoot = input.primary ? workspace : this.primary()?.workspace ?? workspace;
        const memory = settings.memory ? this.memoryAt(memoryRoot) : undefined;
        // Keep the existing full-auto approval exception limited to Seatbelt.
        const sandbox = shellSandboxKind(settings.shell, ctx);
        if (sandbox === "unavailable") warnOnce("Agent shell commands are disabled. The required shell sandbox is unavailable on this host.");
        const stack = assembleAgentStack({
            ctx,
            workspaceRoot: workspace,
            provider: settings.provider,
            model: settings.model,
            apiKey: settings.apiKey,
            baseUrl: settings.baseUrl,
            router,
            memory,
            memorySource: "vscode-agent",
            audit: auditOn ? new AuditLogger({ dir: defaultAuditDir(workspace) }) : undefined,
            applier: new VSCodeEditApplier(workspace),
            mode: this.currentMode() ?? settings.mode,
            ...(settings.shell && sandbox !== "seatbelt" ? { alwaysAsk: ["run-command"] } : {}),
            includeEdits: settings.includeEdits,
            shell: sandbox === "unavailable" ? false : settings.shell,
            webSearch: settings.webSearch ? { enabled: true, apiKey: settings.webSearchKey } : false,
            retrieveOptions: () => svc.getIdeRetrieveOptionsForCurrentContext(),
            plan: true,
            delegate: true,
            env: true,
            traced: true,
            agent: { ...settings.limits, changeModelHint: "To use another, run \"Open Context Settings\" or set openContext.llm.model." },
            onEdit: edit => this.review.record(edit, scope),
            onPolicyBlock: (_cap, reason) => warnOnce(`Workspace policy: ${reason}.`),
            ...(input.extraTools ? { extraTools: input.extraTools } : {}),
            sessionStore: input.store,
            sessionId: input.id,
            ...(input.restore ? {
                restore: input.restore.session,
                ...(input.restore.trace ? { restoreTrace: input.restore.trace } : {}),
                ...(input.restore.turns !== undefined ? { restoreTurns: input.restore.turns } : {}),
            } : {}),
            meta: {
                ...(input.restore ? { title: input.restore.title } : input.title ? { title: input.title } : {}),
                ...(input.branch ? { branch: input.branch } : {}),
            },
        });
        this.studio?.attach(stack.trace!,ctx,input.store,settings);
        // The changes tray of a restored turn diffs and undoes through the
        // review service, which only knows edits it has seen. A rebuild of a
        // live session carries edits it already has; leave those as they are.
        for (const checkpoint of input.restore?.trace?.checkpoints ?? []) {
            for (const edit of checkpoint.edits) if (!this.review.get(edit.id)) this.review.record(edit, scope);
        }
        return {
            session: stack.trace!,
            agent: stack.agent,
            stamp: {
                fingerprint: settings.fingerprint,
                apiKey: settings.apiKey,
                webSearchKey: settings.webSearchKey ?? null,
                generation: input.primary ? svc.getContextGeneration() : null,
                root: workspace,
            },
            store: input.store,
            workspace,
            ctx,
            primary: input.primary,
            branch: input.branch,
            memory,
            mcpKey: input.extraTools ? settings.mcpKey : "",
        };
    }

    /**
     * Replace a session's stack, keeping its place in the registry. With no
     * `newId` the conversation carries over (a settings change); with one it
     * is a new or resumed conversation.
     */
    private async rebuild(id: string, opts: { newId?: string; restore?: Restore } = {}): Promise<void> {
        const registry = await this.ready();
        const old = this.builds.get(id);
        if (!old) return;
        const settings = await readAgentSettings();
        const svc = ContextService.getInstance();
        // The primary follows ContextService's store, which may have reopened.
        const ctx = old.primary ? await svc.getContext() : old.ctx;
        const workspace = old.primary ? ctx.getWorkspaceRoot() : old.workspace;
        const store = old.primary && workspace !== old.workspace ? SessionStore.forWorkspace(workspace) : old.store;
        const nextId = opts.newId ?? id;
        // A settings rebuild carries the whole conversation, checkpoints
        // included — it used to keep only the messages, so changing a setting
        // silently took Rewind away.
        const cursor = old.session.cursor();
        const carried: Restore | undefined = opts.newId === undefined
            ? { session: old.agent.exportSession(), title: old.session.meta().title || "", trace: old.session.exportTrace(), turns: old.session.turnCount() }
            : opts.restore;
        const extraTools = await this.mcpTools(settings);
        if (registry.busy(old.session) || registry.get(id) !== old.session ||
            (!opts.newId && (old.session.isRunning() || old.session.cursor() !== cursor))) {
            throw Error("Session changed during refresh.");
        }
        const built = this.buildStack({
            id: nextId, ctx, workspace, store, settings, primary: old.primary, branch: old.branch, extraTools,
            ...(carried && carried.session ? { restore: carried } : {}),
        });

        const close = old.primary ? async () => {} : async () => { this.forget(nextId); ctx.close(); };
        // Swap without forget(): its MCP release would run before the new
        // stack is registered and close the hub that stack was just given.
        old.unwatch?.();
        this.builds.delete(id);
        this.builds.set(nextId, built);
        this.watch(nextId, built);
        this.releaseMcp();
        registry.replace(id, { id: nextId, handle: { session: built.session, close } });
        if (old.primary) void this.extCtx?.workspaceState.update(ACTIVE_SESSION_KEY, nextId);
        this.resetEmitter.fire({ from: id, to: nextId });
        this.stateEmitter.fire();
    }

    // A configuration event and the first prompt after it can arrive together.
    // Re-read settings after the previous update, even if that update failed.
    private async updateStack(id: string, run: () => Promise<void>): Promise<void> {
        const previous = this.stackUpdates.get(id);
        const update = previous ? previous.then(run, run) : Promise.resolve().then(run);
        this.stackUpdates.set(id, update);
        try { await update; }
        finally { if (this.stackUpdates.get(id) === update) this.stackUpdates.delete(id); }
    }

    private rebuildIfStale(id: string): Promise<void> {
        return this.updateStack(id, () => this.checkStack(id));
    }

    private async checkStack(id: string): Promise<void> {
        const built = this.builds.get(id);
        if (!built || built.session.isRunning() || this.registry?.busy(built.session)) return;
        // Throws when a provider without a key was picked: going on would send
        // the turn to the provider the user just left.
        const settings = await readAgentSettings();
        const svc = ContextService.getInstance();
        const s = built.stamp;
        const stale = s.fingerprint !== settings.fingerprint
            || s.apiKey !== settings.apiKey
            || s.webSearchKey !== (settings.webSearchKey ?? null)
            || (built.primary && (s.generation !== svc.getContextGeneration() || s.root !== svc.getIndexWorkspaceRoot()));
        if (stale) await this.rebuild(id);
    }

    /** Settings changed: rebuild idle sessions now; a running one is rebuilt
     *  before its next turn (sessionForTurn checks). */
    private async refresh(): Promise<void> {
        // One setup is several changes. The last can come while the one before
        // is being looked at, and the setup card would go on without it.
        this.refreshAgain = true;
        if (this.refreshing) return this.refreshing;
        this.refreshing = (async () => {
            try {
                while (this.refreshAgain) {
                    this.refreshAgain = false;
                    if (this.registry) {
                        for (const id of [...this.builds.keys()]) await this.rebuildIfStale(id).catch(() => {});
                    } else if (this.setupNeed) {
                        // A key just saved may clear the setup gate.
                        await this.ready().catch(() => {});
                    }
                }
            } finally {
                this.refreshing = null;
            }
        })();
        return this.refreshing;
    }

    /** Drop a build and stop watching it. */
    private forget(id: string): void {
        this.builds.get(id)?.unwatch?.();
        this.builds.delete(id);
        this.releaseMcp();
    }

    private primary(): Built | undefined {
        for (const built of this.builds.values()) if (built.primary) return built;
        return undefined;
    }

    private primaryId(): string | undefined {
        for (const [id, built] of this.builds) if (built.primary) return id;
        return undefined;
    }

    private currentMode(): ApprovalMode | undefined {
        for (const built of this.builds.values()) return built.session.meta().mode;
        return undefined;
    }

    async dispose(): Promise<void> {
        this.studio=undefined;
        for (const d of this.disposables) d.dispose();
        this.disposables = [];
        for (const built of this.builds.values()) {
            built.unwatch?.();
            if (built.session.isRunning()) built.session.interrupt();
        }
        if (this.rosterTimer) clearTimeout(this.rosterTimer);
        await this.registry?.closeAll().catch(() => {});
        const hubs = [...this.mcpHubs.values()];
        this.mcpHubs.clear();
        await Promise.all(hubs.map(p => p.then(h => h?.close()).catch(() => {})));
        this.sessionsEmitter.dispose();
        this.resetEmitter.dispose();
        this.stateEmitter.dispose();
        this.startEmitter.dispose();
        this.attentionEmitter.dispose();
        this.viewedEmitter.dispose();
    }
}

function shellSandboxKind(shell: ReturnType<typeof shellSettings> | false, ctx?: OpenContext): HostState["shellSandbox"] {
    if (!shell || !shell.enabled) return "off";
    if (!sandboxRequested(shell) && !ctx?.getPolicy()?.agent?.shell?.sandbox) return "none";
    const kind = detectSandbox();
    return kind === "none" ? "unavailable" : kind;
}

function memoryKind(kind: string): MemoryKind {
    return (MEMORY_KINDS as string[]).includes(kind) ? (kind as MemoryKind) : "preference";
}

function toMemoryRow(e: MemoryEntry): MemoryRow {
    return { id: e.id, kind: memoryKind(e.kind), content: e.content, source: e.source, createdAt: new Date(e.createdAt).toISOString() };
}

function toSetupNeed(err: unknown): SetupNeed {
    if (err instanceof SetupError) return err.need;
    return { kind: "error", message: String((err as any)?.message ?? err) };
}

function editorContext(root: string): { activeFile: string; hasSelection: boolean } {
    const ed = vscode.window.activeTextEditor;
    if (!ed) return { activeFile: "", hasSelection: false };
    const fsPath = ed.document.uri.fsPath;
    const rel = root ? path.relative(root, fsPath).replace(/\\/g, "/") : "";
    const inside = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
    return { activeFile: inside ? rel : "", hasSelection: !ed.selection.isEmpty };
}

const warned = new Set<string>();
/** Each distinct policy/licensing warning once per window, not per turn. */
function warnOnce(message: string): void {
    if (warned.has(message)) return;
    warned.add(message);
    void vscode.window.showWarningMessage(message);
}
