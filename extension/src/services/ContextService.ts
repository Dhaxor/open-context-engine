import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { OpenContext } from "../../../src/core/context";
import { isInTheWay } from "../../../src/core/index-run";
import { readStoreIdentity, type StoreIdentity } from "../../../src/core/sqlite-store";
import { FileFilter, FilterStats } from "../../../src/core/file-filter";
import { FileWatcher } from "../../../src/core/file-watcher";
import { isLoopback } from "../../../src/agent/presets";
import { canonicalUrl } from "../../../src/cli/base-url";
import { classifyNativeBindingError, diagnosisOneLiner } from "../../../src/core/native-binding-error";
import { OpenContextConfig, EmbeddingConfig, IndexingResult, SearchResult, FreshnessReport } from "../../../src/core/types";
import { RetrievalDebugReport, RetrieveOptions } from "../../../src/core/retriever";
import { getLicense, verifyLicenseToken, saveLicenseToken, clearLicense, isEntitled } from "../../../src/core/license";
import { localServer, savedInference } from "../../../src/core/inference-policy";
import { DEFAULT_MODEL_FOR_PROVIDER } from "../../../src/core/types";
import { embeddingConfigFor, explicitSetting, resolveEmbeddingModel, userSetting } from "../shared/model-settings";
import { describeKeywordSearch, explainEmbeddingError, explainKeywordSearch, takesEmbeddingKey, type KeptIndex, type KeywordReason } from "../shared/embedding-messages";
import { checkLocalEmbeddings, checkOllama, openIndex, opensAsItIs, opensUnchanged, storeDirOf } from "./open-index";

export interface LicenseStatusView { valid: boolean; plan: string; reason: string; inGrace: boolean; daysLeft?: number; org?: string; seats?: number; exp?: number; }

/** The store an index run was writing to was closed under it (a settings
 *  change or key save reopened it). Callers reschedule rather than report. */
export class IndexRunInterruptedError extends Error {
    constructor() {
        super("Indexing was interrupted: the index was reopened with new settings.");
        this.name = "IndexRunInterruptedError";
    }
}

const INDEX_WORKSPACE_ROOT_KEY = "openContext.indexWorkspaceRoot";
const LLM_SELECTION_KEY = "openContext.llmSelection";
const LAST_OPENED_KEY = "openContext.lastOpenedIndex";
/** What only this provider's keys look like. A plain "sk-..." is anyone's:
 *  gateways such as LiteLLM hand them out too. */
const KEY_SHAPES: [RegExp, string][] = [
    [/^sk-ant-/, "anthropic"], [/^sk-or-/, "custom"], [/^sk-(?:proj|svcacct|admin)-|^sk-.*T3BlbkFJ/, "openai"], [/^AIza/, "google"], [/^pa-/, "voyage"],
];

export interface ContextStatus {
    indexedFiles: number;
    totalChunks: number;
    embeddingProvider: string;
    embeddingModel: string;
    lastSynced: string;
    workspaceRoot: string;
    /** "keyword-only" when search runs on BM25 alone: the embedding provider
     *  can't be used yet (keywordReason), or sqlite-vec couldn't load. */
    searchMode: "hybrid" | "keyword-only";
    degradedReason?: string;
    /** "keyword_only" when keyword search was chosen or fallen back to;
     *  anything else is a platform failure. */
    degradedKind?: string;
    /** Set when the chosen embedding provider is missing something the user can fix. */
    keywordReason?: KeywordReason;
    /** The semantic index left alone while search uses a keyword one. */
    keptIndex?: KeptIndex;
}

export interface IndexHealthReport {
    generatedAt: string;
    workspaceRoot: string;
    selectedWorkspaceRoot?: string;
    vscodeWorkspaceRoot?: string;
    contextReady: boolean;
    initializationError?: string;
    lastIndexError?: string;
    embedding: { provider: string; model: string; apiKeyRequired: boolean; apiKeyPresent: boolean; dimension: number; batchSize: number };
    index: { storeDir: string; dbPath: string; storeExists: boolean; dbExists: boolean; dbSizeBytes?: number; indexedFiles?: number; totalChunks?: number; potentiallyStale?: boolean };
    fileScan?: FilterStats;
    freshness?: FreshnessReport;
    activeFile?: { path?: string; indexed: boolean; reason?: string };
    notes: string[];
}

function embeddingEnvKey(provider: string): string | undefined {
    return provider === "voyage" ? process.env.VOYAGE_API_KEY : provider === "openai" ? process.env.OPENAI_API_KEY : undefined;
}

export class ContextService implements vscode.Disposable {
    private static _instance: ContextService;
    private _context: OpenContext | null = null;
    private _multiContexts = new Map<string, OpenContext>();
    private _watcher: FileWatcher | null = null;
    private _extContext: vscode.ExtensionContext | null = null;
    private _onReindex = new vscode.EventEmitter<IndexingResult>();
    private _lastIndexError: string | undefined;
    readonly onReindex = this._onReindex.event;
    /** Fires after the embedding key is saved or cleared, from any path: the
     *  command, the settings panel, or the chat's key form. `rebuild`: the
     *  reopened store should be (re)indexed (see needsRebuild). */
    private _onEmbeddingKeyChanged = new vscode.EventEmitter<{ hasKey: boolean; rebuild: boolean }>();
    readonly onEmbeddingKeyChanged = this._onEmbeddingKeyChanged.event;
    /** Fires after a search had to build the keyword index first (searchable). */
    private _onKeywordIndexBuilt = new vscode.EventEmitter<void>();
    readonly onKeywordIndexBuilt = this._onKeywordIndexBuilt.event;
    /** `rebuilt`: another process has built the index of this folder, or is
     *  building it, and the user has not asked to replace it. */
    private _onDidOpenIndex = new vscode.EventEmitter<{ rebuilt: boolean }>();
    readonly onDidOpenIndex = this._onDidOpenIndex.event;
    private _onAddressChosen = new vscode.EventEmitter<void>();
    readonly onAddressChosen = this._onAddressChosen.event;
    /** Bumped whenever the open contexts are closed. Anything that captured an
     *  OpenContext (the chat agent's tools) compares it to know it is stale. */
    private _generation = 0;

    private constructor() {}

    public static getInstance(): ContextService {
        if (!ContextService._instance) ContextService._instance = new ContextService();
        return ContextService._instance;
    }

    public bindExtensionContext(ctx: vscode.ExtensionContext): void {
        if (ctx === this._extContext) return;
        this._extContext = ctx;
        void this.noteKeyOwners();
        ctx.subscriptions?.push(vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration("openContext.llm") || e.affectsConfiguration("openContext.embedding")) void this.noteKeyOwners();
        }));
    }

    /** What VS Code keeps for this folder, out of reach of the folder's own files. */
    public get workspaceState(): vscode.Memento | undefined {
        return this._extContext?.workspaceState;
    }

    public getIndexWorkspaceRoot(): string {
        return this.resolveWorkspaceRoot();
    }

    public async setIndexWorkspaceRoot(dirPath: string): Promise<void> {
        const resolved = this.resolveFsPath(dirPath);
        if (!resolved || !this.pathExists(resolved)) throw new Error(`Workspace path does not exist: ${dirPath}`);
        await this._extContext?.globalState.update(INDEX_WORKSPACE_ROOT_KEY, resolved);
        await this.dispose();
    }

    public async clearIndexWorkspaceRoot(): Promise<void> {
        await this._extContext?.globalState.update(INDEX_WORKSPACE_ROOT_KEY, undefined);
        await this.dispose();
        // Another root: its index history is not this one's.
        this._indexIntent = false;
        this._indexIncomplete = false;
        this._lastIndexedFiles = undefined;
    }

    public async getContext(): Promise<OpenContext> {
        if (this._context) return this._context;
        // One open at a time: callers racing here (the watcher starting while an
        // index command runs) would each create a store, and all but the last
        // would stay open, untracked, until the window closes.
        if (!this._opening) {
            const generation = this._generation;
            const opening = (async () => {
                const { config, keywordReason } = await this.resolveConfig(this.requireWorkspaceRoot());
                const theirs = this.isOthersIndex(config.embedding, config.workspaceRoot);
                const keep = theirs && !this._mayReplace;
                // On Windows a live SQLite handle prevents unlink. A writer
                // can change the schema in place, so the old reader no longer
                // has a complete index. Search beside it until the run ends.
                const waiting = this._movedOver && isInTheWay(readStoreIdentity(storeDirOf(config))?.run);
                const { ctx, kept } = await openIndex(config, keep, waiting);
                // Beside it for no reason of ours: another process is building it.
                const reason = keywordReason ?? (isBeside(ctx) ? { kind: "rebuilt" as const } : undefined);
                const others = !!reason && (theirs || isBeside(ctx));
                // Disposed while opening: built from stale settings. It may have
                // cleared the index for them all the same, so that is noted.
                const stale = generation !== this._generation;
                if (!stale || !others) this.noteOpened(config, others);
                if (stale) {
                    ctx.close();
                    return null;
                }
                this._waitingBeside = waiting;
                this._context = ctx;
                this._keywordReason = reason;
                this._keptIndex = kept && { ...kept, ...settingsToChange(kept) };
                this._onDidOpenIndex.fire({ rebuilt: keep });
                const movedOver = this._movedOver;
                this._movedOver = false;
                if (vscode.workspace.getConfiguration("openContext").get<boolean>("autoIndex", true)) {
                    void this.startWatching().catch(err => console.error("[openContext] watcher failed:", err));
                    // What was saved while the other process built this one is not in it.
                    if (movedOver && !isBeside(ctx) && (this._indexIntent || this.indexesOnStartup())) {
                        void this.indexWorkspace().then(result => this._onReindex.fire(result), () => {});
                    }
                }
                return ctx;
            })();
            this._opening = opening;
            // Cleared on success and failure alike, so a failed open is retried.
            // Registered before any caller awaits, so it runs first.
            opening.finally(() => {
                if (this._opening === opening) this._opening = null;
                if (generation === this._generation) this._mayReplace = false;
            }).catch(() => {});
        }
        const ctx = await this._opening;
        return ctx ?? this.getContext(); // disposed mid-open: open a current one
    }

    private _opening: Promise<OpenContext | null> | null = null;
    /** Why the open store runs on keywords, and the semantic index it left alone. */
    private _keywordReason: KeywordReason | undefined;
    private _keptIndex: KeptIndex | undefined;

    // Whether this workspace should have an index, and whether it is complete.
    // Row counts alone can't tell: a first index still running, a rebuild that
    // failed, and an index never asked for all show zero rows.
    /** An index existed, was built, attempted, or found (kept) this session. */
    private _indexIntent = false;
    /** The last full run failed or was cut off, or went to a keyword index
     *  while the semantic one fell behind. */
    private _indexIncomplete = false;
    /** Files the store held after the last completed run, or when it was last
     *  closed holding some (a workspace with none stays 0). */
    private _lastIndexedFiles: number | undefined;

    /**
     * Whether a reopened store should be (re)built: only when this workspace
     * is meant to have an index — never for one that is indexed by hand and
     * never was — and it is missing or incomplete.
     */
    public needsRebuild(indexedFiles: number): boolean {
        if (!this._indexIntent) return false;
        return this._indexIncomplete || (indexedFiles === 0 && this._lastIndexedFiles !== 0);
    }

    /** Generation of the store the latest full index run started on. */
    private _runGeneration = -1;

    /** Whether a full index run has started on the store open now: an
     *  interrupted run needn't schedule another. */
    public indexRunSinceReopen(): boolean {
        return this._runGeneration === this._generation;
    }

    /** Runs a full index against the open store (opening it first; `onOpened`
     *  then runs) and records whether it completed against that store. */
    private async trackIndexRun<T extends IndexingResult>(run: (ctx: OpenContext) => Promise<T>, onOpened?: () => void): Promise<T> {
        this.closeIfReplaced(true);
        this._indexIntent = true;
        this._indexIncomplete = true;
        const ctx = await this.getContext();
        this._runGeneration = this._generation;
        onOpened?.();
        let result: T;
        try {
            result = await run(ctx);
        } catch (err) {
            // Closed or replaced under the run: what it threw is that, not a failure.
            if (!(err instanceof vscode.CancellationError) && (this._context !== ctx || this.closeIfReplaced(true))) throw new IndexRunInterruptedError();
            throw err;
        }
        // Neither always makes the run throw: writes to such a store can fail
        // like embed failures and the run returns. Its result describes a store
        // that is gone, so it didn't complete.
        if (this._context !== ctx || this.closeIfReplaced(true)) throw new IndexRunInterruptedError();
        this._indexIncomplete = false;
        this._lastIndexedFiles = ctx.getStatus().indexedFiles;
        // Partial failures aren't thrown — record them so the health panel shows why.
        this._lastIndexError = result.failed?.length ? result.failedReason : undefined;
        return result;
    }

    /** `asked`: the user asked for the run. An index that an older version made
     *  lacks some code, and with embeddings every file has to be embedded again
     *  to get it. That costs time or money, so no other run does it. */
    public async indexWorkspace(onProgress?: (stage: string, current: number, total: number) => void, token?: vscode.CancellationToken, asked = false): Promise<IndexingResult> {
        try {
            return await this.trackIndexRun((ctx) => {
                const report = (stage: string, current: number, total: number) => {
                    if (token?.isCancellationRequested) throw new vscode.CancellationError();
                    onProgress?.(stage, current, total);
                };
                return asked && ctx.getChunkCount() && !ctx.getStore().areChunksCurrent() ? ctx.indexWorkspace(report) : ctx.incrementalIndex(report);
            });
        } catch (err: any) {
            this.recordIndexError(err);
            throw err;
        }
    }

    /** An interrupted run is rescheduled, not failed: it mustn't overwrite what
     *  the run on the reopened store (possibly already done) recorded. */
    private recordIndexError(err: any): void {
        if (err instanceof IndexRunInterruptedError) return;
        this._lastIndexError = err?.message ?? String(err);
    }

    /** `onReopened` runs once the new root's store is open — the op's own
     *  reopen, which callers must not mistake for an interruption. */
    public async indexDirectory(dirPath: string, onProgress?: (stage: string, current: number, total: number) => void, token?: vscode.CancellationToken, onReopened?: () => void): Promise<IndexingResult> {
        try {
            await this.setIndexWorkspaceRoot(dirPath);
            this._mayReplace = true;
            // A new root starts with no index history of its own.
            this._indexIntent = false;
            this._indexIncomplete = false;
            this._lastIndexedFiles = undefined;
            return await this.trackIndexRun((ctx) =>
                ctx.indexWorkspace((stage, current, total) => {
                    if (token?.isCancellationRequested) throw new vscode.CancellationError();
                    onProgress?.(stage, current, total);
                }),
            onReopened);
        } catch (err: any) {
            this.recordIndexError(err);
            throw err;
        }
    }

    public async startWatching(): Promise<void> {
        if (this._watcher) return;
        // Concurrent callers for the same context share one start rather than
        // creating two watchers; a start begun before a dispose is not reused.
        if (!this._startingWatch || this._startingWatchGeneration !== this._generation) {
            this._startingWatchGeneration = this._generation;
            const starting: Promise<void> = this.createWatcher().finally(() => {
                if (this._startingWatch === starting) this._startingWatch = null;
            });
            this._startingWatch = starting;
        }
        return this._startingWatch;
    }

    private _startingWatch: Promise<void> | null = null;
    private _startingWatchGeneration = -1;

    private async createWatcher(): Promise<void> {
        const generation = this._generation;
        await this.getContext();
        const config = await this.getWorkspaceConfig();
        // Disposed while starting: that context is closed, and whoever disposed
        // restarts watching on the new one.
        if (generation !== this._generation) return;
        // Not the context open now: when another process rebuilds the index,
        // the watcher goes on, with nothing it has seen lost.
        const write = <T>(change: (ctx: OpenContext) => Promise<T>) => this.write(ctx => {
            if (this._watcher !== watcher) throw new Error("This watcher was stopped.");
            return change(ctx);
        });
        const index: Pick<OpenContext, "addFiles" | "removeFromIndex"> = {
            addFiles: (files, again) => write(ctx => ctx.addFiles(files, again)),
            removeFromIndex: paths => write(ctx => ctx.removeFromIndex(paths)),
        };
        const watcher: FileWatcher = new FileWatcher(index as OpenContext, config);
        this._watcher = watcher;
        await watcher.start({
            onReindex: (result) => {
                // Keep the health panel honest in watch mode: a degraded
                // provider mid-session shows as warn; a clean reindex clears it.
                this._lastIndexError = result.failed?.length ? result.failedReason : undefined;
                this._onReindex.fire(result);
            },
            onError: (err) => console.error("[FileWatcher]", err),
        });
        // Stopped or replaced while it was starting (a stop that lands before
        // chokidar exists is a no-op): don't leave it running.
        if (this._watcher !== watcher) await watcher.stop().catch(() => {});
    }

    /** Makes a change to the open index. When another process has rebuilt that
     *  one, it refuses the change or is a file that is deleted by now, so the
     *  change is made to the new one. */
    public async write<T>(change: (ctx: OpenContext) => Promise<T>, again = true): Promise<T> {
        this.closeIfReplaced();
        const ctx = await this.getContext();
        const replaced = () => again && this._context === ctx && this.closeIfReplaced();
        try {
            const result = await change(ctx);
            if (!replaced()) return result;
        } catch (err) {
            if (!replaced()) throw err;
        }
        return this.write(change, false);
    }

    public async stopWatching(): Promise<void> {
        await this._watcher?.stop();
        this._watcher = null;
    }

    public async getStatus(): Promise<ContextStatus> {
        this.closeIfReplaced();
        const ctx = await this.getContext();
        const inner = ctx.getStatus();
        let reason = this._keywordReason, kept = this._keptIndex;
        const builder = reason?.kind === "rebuilt" ? readStoreIdentity(storeDirOf({ workspaceRoot: ctx.getWorkspaceRoot() }))?.run : undefined;
        if (reason?.kind === "rebuilt" && builder && !ctx.getStore().isOwnRun(builder)) {
            reason = { ...reason, building: true };
            kept = undefined; // not what it will be
        }
        return {
            indexedFiles: inner.indexedFiles,
            totalChunks: inner.totalChunks,
            embeddingProvider: inner.provider,
            embeddingModel: inner.model,
            lastSynced: inner.lastSynced,
            workspaceRoot: ctx.getWorkspaceRoot(),
            searchMode: inner.searchMode,
            ...(inner.degradedReason ? { degradedReason: inner.degradedReason } : {}),
            ...(inner.degradedKind ? { degradedKind: inner.degradedKind } : {}),
            // The core only knows that keyword search was asked for; say why.
            ...(reason ? { degradedReason: describeKeywordSearch(reason, kept), keywordReason: reason } : {}),
            ...(kept ? { keptIndex: kept } : {}),
        };
    }

    /** An index or search failure, in terms of what the user can do about it. */
    public explainError(err: unknown): string {
        const cfg = vscode.workspace.getConfiguration("openContext");
        const provider = cfg.get<string>("embedding.provider", "voyage");
        const message = err instanceof Error ? err.message : String(err ?? "");
        return explainEmbeddingError(message, provider, resolveEmbeddingModel(cfg, provider));
    }

    /**
     * The open index, ready to search. A keyword index standing in for a
     * semantic one is filled first when it never was: with indexOnStartup off
     * nothing else fills it, every search would find nothing, and nobody would
     * say why. It is free and stays on this machine. One that a full run went
     * over is left alone, however few files it has. One beside the folder's own
     * index can be from long ago, and nothing kept it up to date since, so there
     * only a run since it was opened counts.
     */
    public async searchable(): Promise<OpenContext> {
        this.closeIfReplaced();
        const ctx = await this.getContext();
        const beside = isBeside(ctx);
        if (!this._keywordReason && !beside) return ctx;
        const { ran, reason } = ctx.getIndexHealth();
        if (ran && reason === undefined) return ctx;
        // A run that is still going has something to search as soon as there are files.
        // Without one, a few files the watcher added don't count: only a full run records the branch.
        if (!beside && ctx.getStatus().indexedFiles > 0
            && (this.indexRunSinceReopen() || ctx.getStore().getMetaValue("git_branch") !== null)) return ctx;
        this._filling ??= (async () => {
            const asked = this._indexIntent;
            try {
                await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Building the keyword index..." }, () => this.indexWorkspace());
                this._onKeywordIndexBuilt.fire();
            } catch (err) {
                if (!(err instanceof IndexRunInterruptedError)) throw err;
            } finally {
                this._indexIntent = asked; // nobody asked for this run
                this._filling = null;
            }
        })();
        await this._filling;
        return this.searchable();
    }

    private _filling: Promise<void> | null = null;

    /** The index to search, or an error that says what to do when there is
     *  nothing in it yet: "no results" would read as "no such code". */
    private async filledIndex(): Promise<OpenContext> {
        const ctx = await this.searchable();
        const { state, ran, reason } = ctx.getIndexHealth();
        if (ctx.getChunkCount() || (ran && !reason)) return ctx;
        if (state === "indexing") throw new Error("The index is still being built. Try again shortly.");
        throw new Error(reason ? `The index is empty because indexing failed: ${reason}` : 'This folder is not indexed yet. Run "Open Context: Index Workspace" first.');
    }

    public async search(query: string): Promise<string> {
        const ctx = await this.filledIndex();
        return ctx.search(query, undefined, this.getIdeRetrieveOptions(ctx.getWorkspaceRoot()));
    }

    public async searchRaw(query: string, topK?: number): Promise<SearchResult[]> {
        const ctx = await this.filledIndex();
        return ctx.searchRaw(query, topK, this.getIdeRetrieveOptions(ctx.getWorkspaceRoot()));
    }

    public async searchDebug(query: string, topK?: number): Promise<RetrievalDebugReport> {
        const ctx = await this.filledIndex();
        return ctx.searchDebug(query, topK, this.getIdeRetrieveOptions(ctx.getWorkspaceRoot()));
    }

    public async getIdeRetrieveOptionsForCurrentContext(): Promise<RetrieveOptions> {
        const ctx = await this.getContext();
        return this.getIdeRetrieveOptions(ctx.getWorkspaceRoot());
    }

    /** Team feature: search across multiple repo roots, merging results tagged by repo. */
    public async multiRepoSearch(query: string, repoPaths: string[], topK = 20): Promise<(SearchResult & { repo: string })[]> {
        if (!isEntitled(getLicense(), "multi-repo")) {
            throw new Error("Multi-repo search requires a Team license. Activate one from the Account panel.");
        }
        const mainRoot = this.resolveWorkspaceRoot();
        const seen = new Set<string>();
        const out: (SearchResult & { repo: string })[] = [];
        for (const raw of repoPaths) {
            const root = this.resolveFsPath(raw) || raw;
            if (!root || seen.has(root) || !this.pathExists(root)) continue;
            seen.add(root);
            let ctx: OpenContext;
            if (root === mainRoot) {
                ctx = await this.searchable();
            } else {
                ctx = this._multiContexts.get(root) ?? (await openIndex(await this.getConfigForPath(root), true)).ctx;
                if (!this._multiContexts.has(root)) { this._multiContexts.set(root, ctx); await ctx.incrementalIndex(); }
            }
            const name = path.basename(root);
            const res = await ctx.searchRaw(query, topK, this.getIdeRetrieveOptions(ctx.getWorkspaceRoot()));
            for (const r of res) out.push({ ...r, repo: name });
        }
        out.sort((a, b) => b.score - a.score);
        return out.slice(0, topK);
    }

    public async setLLMSelection(provider: string, model: string): Promise<void> {
        const cfg = vscode.workspace.getConfiguration("openContext");
        // Remember which provider this model was picked for, so switching only
        // llm.provider later (e.g. in settings.json) doesn't send it there.
        await this._extContext?.globalState.update(LLM_SELECTION_KEY, { provider, model });
        await cfg.update("llm.provider", provider, vscode.ConfigurationTarget.Global);
        await cfg.update("llm.model", model, vscode.ConfigurationTarget.Global);
    }

    /** The provider/model pair last saved from the model & keys form, if any. */
    public getLLMSelection(): { provider: string; model: string } | undefined {
        return this._extContext?.globalState.get<{ provider: string; model: string }>(LLM_SELECTION_KEY);
    }

    public async getLLMBaseUrl(): Promise<string> {
        return userSetting(vscode.workspace.getConfiguration("openContext"), "llm.baseUrl") ?? "";
    }

    public async setLLMBaseUrl(url: string): Promise<void> {
        await vscode.workspace.getConfiguration("openContext").update("llm.baseUrl", url, vscode.ConfigurationTarget.Global);
    }

    /** The user's answer to whether `provider` uses the address in
     *  openContext.llm.baseUrl, or undefined before there is one. For Ollama at
     *  its own address, whether a key from before each provider had one goes too. */
    public usesAddress(provider: string, url: string): boolean | undefined {
        return this._extContext?.globalState.get<boolean>(addressAnswer(provider, url));
    }

    public async setUsesAddress(provider: string, url: string, uses: boolean): Promise<void> {
        await this._extContext?.globalState.update(addressAnswer(provider, url), uses);
        this._onAddressChosen.fire();
    }

    // --- Whose key is it ---
    // Each provider has a key of its own. Up to 0.9 there was one for all of
    // them, in SecretStorage or in the settings, and it went to whichever was
    // selected. Such a key is given to one provider when it is first seen, and
    // to no other after that.

    /** Settles that for the keys stored now, before the selection can change. */
    public async noteKeyOwners(): Promise<void> {
        await Promise.all([this.sharedKey("llm", ""), this.sharedKey("embedding", "")]);
    }

    /** The provider the user selected, or "" if that one takes no key, and
     *  whether the key may be a gateway's, which can look like anything. Not the
     *  folder's: the first one opened would decide whose key it is in all the
     *  others. */
    private selectedProvider(kind: "llm" | "embedding"): { selected: string; gateway: boolean } {
        const cfg = vscode.workspace.getConfiguration("openContext");
        const selected = userSetting(cfg, `${kind}.provider`);
        if (kind === "embedding") return { selected: !selected ? "voyage" : takesEmbeddingKey(selected) ? selected : "", gateway: false };
        // Ollama takes none, though one elsewhere may be behind a gateway that
        // does. A key that looks like a hosted provider's is still that one's.
        if (selected === "ollama") return { selected: this.ollamaElsewhere() ? selected : "", gateway: false };
        return { selected: selected ?? "openai", gateway: selected === "custom" || !!userSetting(cfg, "llm.baseUrl") };
    }

    /** Whether the user's Ollama is at an address of theirs, and not on this
     *  machine. `ifUsed`: as if they had said yes to that address. */
    private ollamaElsewhere(ifUsed = false): boolean {
        const url = canonicalUrl(userSetting(vscode.workspace.getConfiguration("openContext"), "llm.baseUrl"));
        return !!url && !isLoopback(url) && (ifUsed || this.usesAddress("ollama", url) !== false);
    }

    /** Whose key this is, for good. "": nobody can tell, so no provider gets it. */
    private async keyOwner(name: string, value: string, kind: "llm" | "embedding", { selected, gateway }: { selected: string; gateway: boolean }): Promise<string> {
        const stateKey = `openContext.providerOf.${name}`;
        const known = () => {
            const owner = this._extContext?.globalState.get<{ digest: string; provider: string }>(stateKey);
            return owner?.digest === digestOf(value) ? owner.provider : undefined;
        };
        if (known() !== undefined) return known()!;
        // One with a key of its own did not use this one.
        const used = !(await this.ownKey(kind, selected));
        if (known() !== undefined) return known()!; // settled meanwhile
        const shape = KEY_SHAPES.find(([start, provider]) => start.test(value) && (kind === "llm" ? provider !== "voyage" : takesEmbeddingKey(provider)))?.[1];
        const provider = used && gateway ? selected : shape ?? (used ? selected : "");
        void this._extContext?.globalState.update(stateKey, { digest: digestOf(value), provider });
        return provider;
    }

    /** The one key from before each provider had its own, if it is `provider`'s. */
    private async sharedKey(kind: "llm" | "embedding", provider: string, ifUsed = false): Promise<string | undefined> {
        if (provider === "ollama" && !this.ollamaElsewhere(ifUsed)) return undefined;
        const selected = this.selectedProvider(kind); // first: it can change while the secret is read
        const name = `openContext.${kind}.apiKey`;
        const secret = await this._extContext?.secrets.get(name);
        if (secret && await this.keyOwner(name, secret, kind, selected) === provider) return secret;
        const setting = userSetting(vscode.workspace.getConfiguration("openContext"), `${kind}.apiKey`);
        return setting && await this.keyOwner(`${name} setting`, setting, kind, selected) === provider ? setting : undefined;
    }

    private async getKey(kind: "llm" | "embedding", provider: string): Promise<string | undefined> {
        return (await this.ownKey(kind, provider)) || this.sharedKey(kind, provider);
    }

    private async ownKey(kind: "llm" | "embedding", provider: string): Promise<string | undefined> {
        return this._extContext?.secrets.get(`openContext.${kind}.apiKey.${provider}`);
    }

    private async setKey(kind: "llm" | "embedding", provider: string, value: string): Promise<void> {
        const secrets = this._extContext!.secrets;
        const selected = this.selectedProvider(kind);
        const name = `openContext.${kind}.apiKey`;
        if (value) await secrets.store(`${name}.${provider}`, value);
        else await secrets.delete(`${name}.${provider}`);
        // The shared one would be back as soon as this one is cleared.
        const shared = await secrets.get(name);
        if (shared && await this.keyOwner(name, shared, kind, selected) === provider) await secrets.delete(name);
    }

    private embeddingProvider(): string {
        return vscode.workspace.getConfiguration("openContext").get<string>("embedding.provider", "voyage");
    }

    public async hasEmbeddingApiKey(): Promise<boolean> {
        return (await this.getEmbeddingApiKey()) != null;
    }

    /** The key of the embedding provider selected now. */
    public async getEmbeddingApiKey(): Promise<string | undefined> {
        return this.getKey("embedding", this.embeddingProvider());
    }

    public async getLLMApiKey(provider: string): Promise<string | undefined> {
        return this.getKey("llm", provider);
    }

    /** Saves the key of the embedding provider selected now. Returns whether
     *  the index will be rebuilt for it. */
    public async setEmbeddingApiKey(value: string): Promise<boolean> {
        if (!this._extContext) return false;
        await this.setKey("embedding", this.embeddingProvider(), value);
        // Files there now are to be there afterwards, also in a folder that was
        // empty at the last run and that is indexed only when asked.
        const indexed = this.peekIndexedFiles();
        if (value && indexed) { this._indexIntent = true; this._lastIndexedFiles = indexed; }
        // The key decides between keyword-only and semantic search, so an open
        // context is stale either way — from the command or the settings panel.
        // Saving a key asks for semantic search, whoever built the index last.
        if (value) this._mayReplace = true;
        await this.dispose();
        // The store reopens empty in the new mode (or behind, if it was kept);
        // the watcher only picks up files as they change.
        let rebuild = false, semantic = false;
        try {
            const status = await this.getStatus();
            rebuild = Boolean(value) && this.needsRebuild(status.indexedFiles);
            semantic = !status.keywordReason;
        } catch { /* the index run will report it */ }
        this._onEmbeddingKeyChanged.fire({ hasKey: Boolean(value), rebuild });
        return rebuild && semantic;
    }

    /** Files in the open store's index, or undefined when no store is open.
     *  Never opens one: opening with changed settings can itself rebuild it. */
    public peekIndexedFiles(): number | undefined {
        return this._context?.getStatus().indexedFiles;
    }

    public getContextGeneration(): number {
        return this._generation;
    }

    public async setLLMApiKey(value: string, provider: string): Promise<void> {
        if (this._extContext) await this.setKey("llm", provider, value);
    }

    public async hasLLMApiKey(provider: string): Promise<boolean> {
        return (await this.getLLMApiKey(provider)) != null;
    }

    /** Which key goes along once the user says yes to an address for Ollama:
     *  Ollama's own, or an old one from before each provider had one, which
     *  nobody has said is meant for it. What they said before does not matter,
     *  because this is for asking them again. */
    public async keyForOllamasAddress(): Promise<"own" | "old" | undefined> {
        if (await this.ownKey("llm", "ollama")) return "own";
        return (await this.sharedKey("llm", "ollama", true)) ? "old" : undefined;
    }

    public async getWebSearchApiKey(): Promise<string | undefined> {
        if (!this._extContext) return undefined;
        const secret = await this._extContext.secrets.get("openContext.webSearch.apiKey");
        if (secret) return secret;
        return process.env.TAVILY_API_KEY || undefined;
    }

    public async setWebSearchApiKey(value: string): Promise<void> {
        if (!this._extContext) return;
        if (value) await this._extContext.secrets.store("openContext.webSearch.apiKey", value);
        else await this._extContext.secrets.delete("openContext.webSearch.apiKey");
    }

    public async hasWebSearchApiKey(): Promise<boolean> {
        return (await this.getWebSearchApiKey()) != null;
    }

    // --- Licensing (offline; backed by core/license) ---
    public getLicenseStatus(): LicenseStatusView {
        const s = getLicense();
        return { valid: s.valid, plan: s.plan, reason: s.reason, inGrace: s.inGrace, daysLeft: s.daysLeft, org: s.payload?.org, seats: s.payload?.seats, exp: s.payload?.exp };
    }

    public activateLicense(key: string): { ok: boolean; status: LicenseStatusView; error?: string } {
        const v = verifyLicenseToken(key);
        if (!v.valid) {
            const error = v.reason === "expired" ? "This license has expired."
                : v.reason === "bad-signature" ? "Invalid signature — check the key is complete."
                : "Malformed license key.";
            return { ok: false, status: this.getLicenseStatus(), error };
        }
        saveLicenseToken(key);
        return { ok: true, status: this.getLicenseStatus() };
    }

    public deactivateLicense(): void {
        clearLicense();
    }

    public async getIndexHealthReport(): Promise<IndexHealthReport> {
        const workspaceRoot = this.resolveWorkspaceRoot();
        const config = workspaceRoot ? await this.getConfigForPath(workspaceRoot) : null;
        const selectedWorkspaceRoot = this._extContext?.globalState.get<string>(INDEX_WORKSPACE_ROOT_KEY);
        const vscodeWorkspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const provider = config?.embedding.provider ?? "voyage";
        let storeDir = config?.storePath || (workspaceRoot ? path.join(workspaceRoot, ".open-context") : "");
        const notes: string[] = [];
        const embeddingKeyPresent = provider === "ollama" || provider === "local" || Boolean(await this.getEmbeddingApiKey() || embeddingEnvKey(provider));
        let contextReady = false, initializationError: string | undefined, indexedFiles: number | undefined, totalChunks: number | undefined, freshness: FreshnessReport | undefined, activeFile: IndexHealthReport["activeFile"];
        try {
            if (workspaceRoot) {
                const ctx = await this.getContext();
                const status = await this.getStatus();
                contextReady = true; indexedFiles = status.indexedFiles; totalChunks = status.totalChunks;
                storeDir = ctx.getStorePath();
                if (status.keywordReason) {
                    notes.push(explainKeywordSearch(status.keywordReason, status.keptIndex));
                } else if (status.searchMode === "keyword-only") {
                    notes.push(status.degradedKind === "keyword_only"
                        ? `${status.degradedReason}.`
                        : `sqlite-vec unavailable on this platform — keyword-only (BM25) search; semantic ranking disabled. ${status.degradedReason ?? ""}`.trim());
                }
                freshness = await ctx.checkFreshness();
                activeFile = await this.getActiveFileHealth(ctx.getWorkspaceRoot(), await ctx.listFiles());
            }
        } catch (err: any) { initializationError = err?.message ?? String(err); }
        let fileScan: FilterStats | undefined;
        try { if (workspaceRoot && config) fileScan = await new FileFilter(config.maxFileSize).collectStats(workspaceRoot); }
        catch (err: any) { notes.push(`File scan failed: ${err?.message ?? String(err)}`); }
        const dbPath = storeDir ? path.join(storeDir, "context.db") : "";
        const dbStat = statMaybe(dbPath);
        if (!workspaceRoot) notes.push("No index workspace is selected and no VS Code workspace folder is open.");
        if (selectedWorkspaceRoot && vscodeWorkspaceRoot && selectedWorkspaceRoot !== vscodeWorkspaceRoot) notes.push("Index workspace differs from the first VS Code workspace folder.");
        if (initializationError) {
            const diag = classifyNativeBindingError(initializationError);
            if (diag.recognized) notes.push(diagnosisOneLiner(diag));
        }
        if (this._lastIndexError) notes.push("The last indexing attempt failed; see Last index error.");
        const potentiallyStale = freshness?.stale ?? (fileScan && indexedFiles !== undefined ? fileScan.includedFiles !== indexedFiles : undefined);
        if (potentiallyStale) notes.push("Indexed file count differs from current includable file count; index may be stale.");
        if (activeFile && !activeFile.indexed) notes.push(activeFile.reason ?? "Active editor file is not indexed.");
        return {
            generatedAt: new Date().toISOString(), workspaceRoot, selectedWorkspaceRoot, vscodeWorkspaceRoot, contextReady, initializationError, lastIndexError: this._lastIndexError,
            embedding: { provider, model: config?.embedding.model ?? "", apiKeyRequired: provider !== "ollama" && provider !== "local", apiKeyPresent: embeddingKeyPresent, dimension: config?.embedding.dimension ?? 0, batchSize: config?.embedding.batchSize ?? 0 },
            index: { storeDir, dbPath, storeExists: this.pathExists(storeDir), dbExists: this.pathExists(dbPath), dbSizeBytes: dbStat?.size, indexedFiles, totalChunks, potentiallyStale },
            fileScan, freshness, activeFile, notes,
        };
    }

    public async dispose(): Promise<void> {
        // First, so anything mid-open or mid-start sees it and backs off.
        this._generation++;
        // The store about to close held an index: if the reopen drops it, it
        // is to be rebuilt (needsRebuild). The count covers what the watcher
        // added since the last full run (a folder empty at startup and filled
        // later is not an empty workspace).
        // Not so for a keyword index in a window that indexes only when asked:
        // it stays until then, whatever setting is changed.
        const indexed = this.peekIndexedFiles() ?? 0;
        if (indexed > 0 && !(this._keywordReason && !this.indexesOnStartup())) { this._indexIntent = true; this._lastIndexedFiles = indexed; }
        // The kept semantic index missed whatever changed while the keyword one
        // was in use, and it may be the one that opens next.
        if (this._keptIndex) { this._indexIncomplete = true; if (this.indexesOnStartup()) this._indexIntent = true; }
        await this.stopWatching();
        this.closeContext();
        for (const c of this._multiContexts.values()) { try { c.close(); } catch {} }
        this._multiContexts.clear();
    }

    private closeContext(): void {
        this._keywordReason = undefined;
        this._keptIndex = undefined;
        this._context?.close();
        this._context = null;
    }

    // --- An index that another process rebuilt ---
    // `oce index` in a terminal can put another index in the place of the one
    // this window uses. The window goes on with that one, once it is finished.
    // If it is for other settings, clearing it would undo what was just asked
    // for, may have to be paid for again, and the two processes could go on like
    // that. So only the user replaces it: with an index run, a new embedding key
    // or other embedding settings. All else, such as a search, a saved file or
    // the run at startup, leaves it alone and uses keywords beside it. So does
    // what the user asked for while the other process is still at work.

    /** The user has asked for an index with this window's settings, and the next
     *  one to be opened may replace what is there. */
    private _mayReplace = false;
    /** The open index was closed for one that another process has finished. */
    private _movedOver = false;
    private _waitingBeside = false;

    /** The index in the folder as this window last found or made it, and the
     *  embedding settings of then. `others`: it is not for these. VS Code keeps
     *  this for the folder, because a reload must not clear such an index
     *  either. */
    private get lastOpened(): LastOpened | undefined {
        return this.workspaceState?.get<LastOpened>(LAST_OPENED_KEY);
    }
    private set lastOpened(value: LastOpened | undefined) {
        void this.workspaceState?.update(LAST_OPENED_KEY, value);
    }

    private noteOpened({ workspaceRoot, embedding }: OpenContextConfig, others: boolean): void {
        const { provider, model } = embedding;
        this.lastOpened = { root: workspaceRoot, provider, model, modelSetting: this.modelSetting(), builtAs: builtAs(readStoreIdentity(storeDirOf({ workspaceRoot }))), others };
    }

    /** Whether the index in the folder is one that only the user replaces. */
    private isOthersIndex(embedding: EmbeddingConfig, workspaceRoot: string): boolean {
        const last = this.lastOpened;
        const index = readStoreIdentity(storeDirOf({ workspaceRoot }));
        if (!index) return false;
        if (last?.root !== workspaceRoot) return isInTheWay(index.run);
        if (!last.others && !this.isNew(index)) return false; // this window's own
        const { provider, model } = embedding;
        if (provider === last.provider && model === last.model) return true;
        // Other settings ask for another index, unless one of the two is now what
        // built this one: the other may be the user's next step. A model of
        // another provider is only in the setting until that one is chosen.
        const set = this.modelSetting();
        return (provider !== last.provider && provider === index.provider)
            || (model !== last.model && model === index.model)
            || (!!set && set !== last.modelSetting && embeddingConfigFor(provider, set).model === index.model);
    }

    private modelSetting(): string | undefined {
        return explicitSetting(vscode.workspace.getConfiguration("openContext"), "embedding.model");
    }

    private isNew(index: StoreIdentity): boolean {
        return !!this.lastOpened?.builtAs && builtAs(index) !== this.lastOpened.builtAs;
    }

    /** Closes the open index if another process has rebuilt it, or the one it
     *  stands beside, so that getContext opens the new one. The watcher goes on.
     *  Until the new one is finished, the open one has more answers. But an index
     *  run can't go on in a file that is gone (`forRun`). */
    private closeIfReplaced(forRun = false): boolean {
        const ctx = this._context;
        if (!ctx) return false;
        try {
            const store = ctx.getStore();
            // One that can't be read yet is only just being made: look again next time.
            const next = store.wasReplaced() ? readStoreIdentity(ctx.getStorePath()) : null;
            const replaced = next && (forRun || !ctx.getChunkCount() || (next.populated && !store.isReplacementUnfinished()));
            const main = isBeside(ctx) ? readStoreIdentity(storeDirOf({ workspaceRoot: ctx.getWorkspaceRoot() })) : null;
            if (!replaced && !(main?.populated && !main.run && (this._waitingBeside || this.isNew(main)))) return false;
        } catch {
            return false; // a broken store is for the next search to report
        }
        if (this.lastOpened) this.lastOpened = { ...this.lastOpened, others: true };
        this._movedOver = !forRun;
        this._generation++;
        this.closeContext();
        return true;
    }

    /** Whether another process is building the index of the folder while the one
     *  open here still has answers. A run would move to the unfinished one. */
    public waitsForAnother(): boolean {
        const ctx = this._context;
        try {
            if (!ctx) return false;
            if (isBeside(ctx)) return !!readStoreIdentity(storeDirOf({ workspaceRoot: ctx.getWorkspaceRoot() }))?.run;
            const store = ctx.getStore();
            return store.wasReplaced() && (store.isReplacementUnfinished() ||
                isInTheWay(readStoreIdentity(ctx.getStorePath())?.run));
        } catch {
            return false; // a broken store is for the run to report
        }
    }

    public async getWorkspaceConfig(): Promise<OpenContextConfig> {
        return this.getConfigForPath(this.requireWorkspaceRoot());
    }

    private requireWorkspaceRoot(): string {
        const workspaceRoot = this.resolveWorkspaceRoot();
        if (!workspaceRoot) throw new Error("No workspace folder found. Please open a folder first.");
        return workspaceRoot;
    }

    /** The index config this window would use for `workspaceRoot` — also how a
     *  parallel agent session indexes its own worktree. Open it with openIndex. */
    public async getConfigForPath(workspaceRoot: string): Promise<OpenContextConfig> {
        return (await this.resolveConfig(workspaceRoot)).config;
    }

    /** One check per open store: the watcher and the panels ask again, and the
     *  check loads the model. A reopened store checks anew. */
    private _providerCheck: { key: string; reason: Promise<KeywordReason | undefined> } | undefined;

    /** Why search runs on keywords, if it does. */
    private async findKeywordReason(embedding: EmbeddingConfig, workspaceRoot: string): Promise<KeywordReason | undefined> {
        const missing = await this.findMissing(embedding, workspaceRoot);
        if (missing) return missing;
        if (!this._mayReplace && this.isOthersIndex(embedding, workspaceRoot) && !(await opensUnchanged({ workspaceRoot, embedding }))) return { kind: "rebuilt" };
        return this.keepsKeywordIndex(workspaceRoot) ? { kind: "not-built" } : undefined;
    }

    /** Opening a keyword index for semantic search clears it. A window that
     *  indexes only when asked would be left with nothing to search, so it goes
     *  on with the keyword index until an index run is asked for. */
    private keepsKeywordIndex(workspaceRoot: string): boolean {
        if (this._indexIntent || this.indexesOnStartup() || workspaceRoot !== this.resolveWorkspaceRoot()) return false;
        const index = readStoreIdentity(storeDirOf({ workspaceRoot }));
        return !!index?.populated && !index.hasVectors;
    }

    private indexesOnStartup(): boolean {
        return vscode.workspace.getConfiguration("openContext").get<boolean>("indexOnStartup", true);
    }

    /** Why the chosen provider can't embed anything yet, if it can't. */
    private async findMissing(embedding: EmbeddingConfig, workspaceRoot: string): Promise<KeywordReason | undefined> {
        const { provider, model, apiKey } = embedding;
        if (provider === "local" || provider === "ollama") {
            // An index Ollama built answers from its words while Ollama is off.
            if (provider === "ollama" && await opensAsItIs({ workspaceRoot }, embedding)) return undefined;
            const key = `${this._generation}:${provider}:${model}`;
            if (this._providerCheck?.key !== key) this._providerCheck = { key, reason: provider === "local" ? checkLocalEmbeddings(embedding) : checkOllama(embedding) };
            return this._providerCheck.reason;
        }
        if (provider !== "voyage" && provider !== "openai") return undefined;
        return apiKey || embeddingEnvKey(provider) ? undefined : { kind: "no-key", provider };
    }

    /** Before an index run: closes the open index if the run belongs to another
     *  one, and returns false if it does not. That is the one another process has
     *  built, or a semantic one in place of a keyword one: Ollama has been started
     *  since, a key was saved in another window, or only the run was missing.
     *  `asked`: the user asked for the run, so an index left alone can go. */
    public async closeForSemanticRun(asked = true): Promise<boolean> {
        if (asked) this._mayReplace = true;
        if (!this._context || this.closeIfReplaced(true)) return true;
        const kind = this._keywordReason?.kind;
        if (kind && !kind.startsWith("local")) {
            this._providerCheck = undefined;
            this._indexIntent = true;
            const open = this._context;
            const { keywordReason } = await this.resolveConfig(this.requireWorkspaceRoot());
            if (!keywordReason) {
                await this.dispose();
                return true;
            }
            // It can be another one by now: Ollama answers, but does not have the model.
            if (this._context === open) this._keywordReason = keywordReason;
        }
        this._mayReplace = false;
        return false;
    }

    private embeddingSettings(): EmbeddingConfig {
        const cfg = vscode.workspace.getConfiguration("openContext");
        const provider = this.embeddingProvider();
        // Not cfg.get: package.json's default ("voyage-code-3") would follow the
        // user into any other provider they pick.
        return embeddingConfigFor(provider, resolveEmbeddingModel(cfg, provider));
    }

    private async resolveConfig(workspaceRoot: string): Promise<{ config: OpenContextConfig; keywordReason?: KeywordReason }> {
        const cfg = vscode.workspace.getConfiguration("openContext");
        const local=savedInference();
        const embedding: EmbeddingConfig = local ? {
            ...embeddingConfigFor(local.embedding, DEFAULT_MODEL_FOR_PROVIDER[local.embedding]),
            offline:true, ...(local.embedding==="ollama"?{baseUrl:localServer}:{}),
        } : { ...this.embeddingSettings(), apiKey: await this.getEmbeddingApiKey() };
        // A provider that can't embed would fail every index and search. Use
        // keyword search (BM25) instead, as the CLI does; "fallback" never wipes
        // an index that was built with vectors.
        const keywordReason = local ? undefined : await this.findKeywordReason(embedding, workspaceRoot);

        const config: OpenContextConfig = {
            workspaceRoot,
            ...(keywordReason || local?.embedding==="none" ? { keywordOnly: "fallback" as const } : {}),
            embedding,
            embedCache: cfg.get<boolean>("embedding.cache.enabled", true),
            search: {
                topK: cfg.get<number>("search.topK", 20),
                minScore: cfg.get<number>("search.minScore", 0.15),
            },
            chunkSize: cfg.get<number>("chunkSize", 80),
            chunkOverlap: cfg.get<number>("chunkOverlap", 15),
        };
        return { config, ...(keywordReason ? { keywordReason } : {}) };
    }

    private resolveWorkspaceRoot(): string {
        const selected = this._extContext?.globalState.get<string>(INDEX_WORKSPACE_ROOT_KEY);
        const selectedPath = this.resolveFsPath(selected ?? "");
        if (selectedPath && this.pathExists(selectedPath)) return selectedPath;

        const wsFolder = vscode.workspace.workspaceFolders?.[0];
        if (!wsFolder) return "";
        const fsPath = this.resolveFsPath(wsFolder.uri.fsPath);
        if (fsPath && this.pathExists(fsPath)) return fsPath;
        try {
            const uriPath = decodeURIComponent(wsFolder.uri.path);
            const resolvedUriPath = this.resolveFsPath(uriPath);
            if (resolvedUriPath && this.pathExists(resolvedUriPath)) return resolvedUriPath;
        } catch {}
        return fsPath ?? "";
    }

    private resolveFsPath(p: string): string | null {
        if (!p) return null;
        const converted = this.uncToLinux(p);
        return converted || p;
    }

    private getIdeRetrieveOptions(workspaceRoot: string): RetrieveOptions {
        const toRel = (fsPath: string | undefined): string | undefined => {
            if (!fsPath) return undefined;
            const rel = path.relative(workspaceRoot, this.resolveFsPath(fsPath) ?? fsPath).replace(/\\/g, "/");
            if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
            return rel;
        };
        const active = vscode.window.activeTextEditor;
        const activePath = toRel(active?.document.uri.fsPath);
        const openPaths = vscode.window.visibleTextEditors
            .map(e => toRel(e.document.uri.fsPath))
            .filter((p): p is string => Boolean(p));
        const selectedText = active && !active.selection.isEmpty ? active.document.getText(active.selection) : "";
        return {
            activePath,
            openPaths: [...new Set(openPaths)],
            contextText: selectedText.slice(0, 4000),
        };
    }

    private async getActiveFileHealth(workspaceRoot: string, indexedPaths: string[]): Promise<IndexHealthReport["activeFile"]> {
        const active = vscode.window.activeTextEditor?.document.uri.fsPath;
        if (!active) return { indexed: false, reason: "No active editor file." };
        const rel = path.relative(workspaceRoot, this.resolveFsPath(active) ?? active).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return { path: rel, indexed: false, reason: "Active editor file is outside the indexed workspace." };
        return { path: rel, indexed: indexedPaths.includes(rel), reason: indexedPaths.includes(rel) ? undefined : "Active editor file is not indexed." };
    }

    private pathExists(p: string): boolean {
        try { fs.accessSync(p); return true; } catch { return false; }
    }

    private uncToLinux(p: string): string | null {
        if (!p.startsWith("\\\\wsl") && !p.startsWith("//wsl")) return null;
        const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
        const skipCount = parts[0] === "wsl$" ? 2 : parts[0] === "wsl" ? 2 : 0;
        return "/" + parts.slice(skipCount).join("/");
    }
}

interface LastOpened { root: string; provider: string; model: string; modelSetting?: string; builtAs?: string; others: boolean }

/** What tells one index from another: not whether it has files in it yet. */
function builtAs(index: StoreIdentity | null): string | undefined {
    return index?.hasVectors ? `${index.provider}:${index.model}:${index.dimension}` : index?.keywordOnly;
}

/** Whether this is the keyword index beside the folder's own, which was left alone (see openIndex). */
function isBeside(ctx: OpenContext): boolean {
    return ctx.getStorePath() !== storeDirOf({ workspaceRoot: ctx.getWorkspaceRoot() });
}

/** Which embedding settings differ from the ones that open a kept index. */
function settingsToChange({ opensWith }: KeptIndex): Pick<KeptIndex, "change"> {
    if (!opensWith) return {};
    const cfg = vscode.workspace.getConfiguration("openContext");
    const change = {
        ...(cfg.get<string>("embedding.provider", "voyage") !== opensWith.provider ? { provider: opensWith.provider } : {}),
        ...(resolveEmbeddingModel(cfg, opensWith.provider) !== opensWith.model ? { model: opensWith.model } : {}),
    };
    return Object.keys(change).length ? { change } : {};
}

function addressAnswer(provider: string, url: string): string {
    return `openContext.addressFor.${provider}.${digestOf(canonicalUrl(url) ?? url)}`;
}

/** Enough to tell whether a value changed, without keeping a second copy of a key. */
function digestOf(value: string): string {
    return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function statMaybe(p: string): fs.Stats | undefined {
    try { return p ? fs.statSync(p) : undefined; } catch { return undefined; }
}
