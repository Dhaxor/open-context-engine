import * as path from "path";
import * as vscode from "vscode";
import type { ApprovalDecision, ApprovalMode } from "../../../src/agent/permissions";
import { ContextService } from "../services/ContextService";
import type { EditReviewService } from "../services/EditReviewService";
import type { TraceHost } from "./TraceHost";
import type { HostMessage, HostSheet, MemoryKind, SearchHit, Surface, WebviewMessage } from "./protocol";

const MODES: ApprovalMode[] = ["suggest", "auto-edit", "full-auto"];
const DECISIONS: ApprovalDecision[] = ["allow", "always", "deny"];

type Params = Record<string, unknown>;

/**
 * Connects one webview to the TraceHost.
 *
 * Owns exactly one subscription — the session this webview is looking at —
 * and answers its RPCs. A sidebar and an editor tab each get their own bridge,
 * so they can watch different sessions at once; neither can see the other.
 */
export class TraceBridge implements vscode.Disposable {
    /** The session this webview follows; null follows the registry's active one. */
    private viewing: string | null = null;
    /** The session actually subscribed to — `viewing` resolved. */
    private attachedId: string | null = null;
    private attachGeneration = 0;
    private unsubscribe: (() => void) | null = null;
    private disposables: vscode.Disposable[] = [];
    private stateTimer: ReturnType<typeof setTimeout> | null = null;
    private queries=new Map<number,AbortController>();
    private loaded = false;
    private pendingCompose: { text: string; send: boolean } | null = null;
    private pendingOpen: HostSheet | null = null;
    private markLoaded: () => void = () => {};
    /** Settles when the webview's script has run and said hello — proof the
     *  bundle loaded under the webview's CSP, not just that HTML was set. */
    readonly whenLoaded = new Promise<void>(resolve => { this.markLoaded = resolve; });

    constructor(
        private readonly host: TraceHost,
        private readonly review: EditReviewService,
        private readonly webview: vscode.Webview,
        private readonly surface: Surface,
    ) {
        this.disposables.push(
            webview.onDidReceiveMessage((m: WebviewMessage) => void this.onMessage(m)),
            host.onDidChangeSessions(() => this.post({ kind: "sessions", ...host.sessions() })),
            host.onDidChangeState(() => this.scheduleState()),
            // Subscribed while the setup gate was up, so there was nothing to
            // attach to; now there is.
            host.onDidStart(() => { if (this.loaded && !this.attachedId) void this.attach(0); }),
            host.onDidReset(({ from, to }) => {
                if (this.attachedId !== from) return;
                if (this.viewing !== null) this.viewing = to;
                this.post({ kind: "reset", sessionId: this.viewing });
                void this.attach(0);
            }),
        );
    }

    /** Put text in this webview's composer (and optionally send it). Held
     *  until the webview has loaded — a message posted earlier is lost. */
    compose(text: string, send = false): void {
        if (this.loaded) this.post({ kind: "compose", text, send });
        else this.pendingCompose = { text, send };
    }

    /** Open a sheet in this webview — held until it has loaded, like compose. */
    open(sheet: HostSheet): void {
        if (this.loaded) this.post({ kind: "open", ...sheet });
        else this.pendingOpen = sheet;
    }

    /** The session this webview shows: an explicit one, or the active one. */
    viewedSessionId(): string | null {
        return this.attachedId;
    }

    dispose(): void {
        this.unsubscribe?.();
        this.unsubscribe = null;
        for(const controller of this.queries.values())controller.abort();
        this.queries.clear();
        if (this.stateTimer) clearTimeout(this.stateTimer);
        for (const d of this.disposables) d.dispose();
        this.disposables = [];
    }

    // ─── plumbing ────────────────────────────────────────────────────────────

    private post(message: HostMessage): void {
        void this.webview.postMessage(message);
    }

    private scheduleState(): void {
        // Selection changes fire per keystroke; the webview needs the settled state.
        if (this.stateTimer) clearTimeout(this.stateTimer);
        this.stateTimer = setTimeout(() => { this.stateTimer = null; void this.pushState(); }, 80);
    }

    private async pushState(): Promise<void> {
        try { this.post({ kind: "state", state: await this.host.state() }); } catch {}
    }

    private async onMessage(msg: WebviewMessage): Promise<void> {
        switch (msg.kind) {
            case "ready":
                this.loaded = true;
                this.markLoaded();
                await this.pushState();
                this.post({ kind: "sessions", ...this.host.sessions() });
                if (this.pendingCompose) {
                    this.post({ kind: "compose", ...this.pendingCompose });
                    this.pendingCompose = null;
                }
                if (this.pendingOpen) {
                    this.post({ kind: "open", ...this.pendingOpen });
                    this.pendingOpen = null;
                }
                return;
            case "subscribe":
                this.viewing = msg.sessionId;
                await this.attach(msg.since);
                return;
            case "cancel-query": this.queries.get(msg.id)?.abort(); return;
            case "rpc": {
                try {
                    if(["shell","mention","compact","rewind","context"].includes(msg.method)){
                        const current=await this.viewed();
                        if((await this.host.ready()).busy?.(current))throw Error("Wait for the current task or checks.");
                    }
                    const value = await this.call(msg.method, msg.params ?? {},msg.id);
                    this.post({ kind: "rpc-result", id: msg.id, ok: true, value: value ?? null });
                } catch (err: any) {
                    this.post({ kind: "rpc-result", id: msg.id, ok: false, error: String(err?.message ?? err) });
                }
                return;
            }
        }
    }

    private async attach(since: number): Promise<void> {
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.attachedId = null;
        // Attaches overlap: the first one starts the host, and the host's
        // start event triggers another while this one is still waiting. Only
        // the newest may subscribe — two live subscriptions would leak the old
        // session's events into the next one after a switch.
        const generation = ++this.attachGeneration;
        try {
            await this.host.ready();
        } catch {
            if (generation !== this.attachGeneration) return;
            // The setup gate (no key, no folder) arrives with the state push.
            this.post({ kind: "connection", connected: false });
            await this.pushState();
            return;
        }
        if (generation !== this.attachGeneration) return;
        const session = this.host.session(this.viewing);
        if (!session) {
            this.post({ kind: "connection", connected: false });
            return;
        }
        this.post({ kind: "sessions", ...this.host.sessions() });
        this.attachedId = session.meta().id;
        this.host.noteViewing?.(this.attachedId);
        this.unsubscribe = session.subscribe(envelope => this.post({ kind: "trace", envelope }), since > 0 ? since : undefined, true);
        this.post({ kind: "connection", connected: true });
        await this.pushState();
    }

    private async viewed() {
        await this.host.ready();
        const session = this.host.session(this.viewing);
        if (!session) throw new Error("That session is no longer open.");
        return session;
    }

    // ─── rpc ─────────────────────────────────────────────────────────────────

    private async call(method: string, p: Params, requestId:number): Promise<unknown> {
        const str = (key: string) => String(p[key] ?? "");
        switch (method) {
            // The TraceTransport surface — what Studio and the sidebar share.
            case "sessions": {
                const registry=await this.host.ready().catch(()=>null);
                const base=this.host.sessions();
                if(this.surface!=="studio"||!registry||!this.host.studio)return base;
                return {...base,...await this.host.studio.roster(registry)};
            }
            case "workspace":
            case "task":
            case "chooseCheck":
            case "verifySession":
            case "revertHunk": {
                const registry=await this.host.ready();
                const studio=this.host.studio;
                if(!studio || (this.surface!=="studio" && method!=="verifySession"))
                    throw Error("Open Studio in a trusted VS Code workspace.");
                studio.assertAccess();
                if(method==="chooseCheck")return studio.chooseCheck(p.command);
                if(method==="verifySession"){
                    studio.assertSaved(registry);
                    const result=await registry.verify(str("id"),str("revision"));
                    if("error" in result)throw Error(result.error);
                    return result;
                }
                if(method==="revertHunk"){
                    studio.assertSaved(registry);
                    return registry.revertHunk(str("id"),str("revision"),Number(p.index));
                }
                if(method==="task"){
                    const control=str("control");
                    if (!["cancel","pause"].includes(control)) studio.assertSaved(registry);
                    // A settings change may have invalidated a freshly opened worktree.
                    if(control==="start")await this.host.sessionForTurn(str("id"));
                    return registry.task(control,str("id"),p);
                }
                const viewed=await this.viewed();
                if(p.session!==undefined&&p.session!==viewed.meta().id) throw Error("The selected session changed.");
                if(p.action==="resume"){
                    if(!registry.list()[0]||registry.list()[0].id!==viewed.meta().id)throw Error("Resume history from the main checkout.");
                    await this.host.resume(str("id"));return {ok:true};
                }
                const controller=new AbortController();
                this.queries.set(requestId,controller);
                try{return await studio.workspace(registry,viewed,p,controller.signal);}
                finally{this.queries.delete(requestId);}
            }
            case "createSession": {
                const registry = await this.host.ready();
                const entry = await registry.create(str("title") || "Untitled session");
                if (entry.status === "failed") throw new Error(entry.error ?? "The session could not start.");
                return { id: entry.id, branch: entry.branch, title: entry.title, status: entry.status };
            }
            case "reviewSession": {
                const result = await (await this.host.ready()).review(str("id"));
                if ("error" in result) throw new Error(result.error);
                return result;
            }
            case "landSession": {
                const registry=await this.host.ready();
                this.host.studio?.assertSaved(registry);
                const result=await registry.land(str("id"),{revision:str("revision")});
                if (!result.ok) throw new Error(result.error ?? "Could not land the session.");
                return result;
            }
            case "closeSession": {
                const result = await (await this.host.ready()).close(str("id"), { discardChanges: !!p.discardChanges });
                if (!result.ok) throw new Error(result.error ?? "Could not close the session.");
                if (result.keptWorktree) void vscode.window.showInformationMessage(`Kept the session's uncommitted changes in ${result.keptWorktree}.`);
                return result;
            }
            case "files": return (await this.viewed()).files(str("query"));
            case "prompt": {
                const session = await this.host.sessionForTurn(this.viewing);
                if (session.isRunning()) throw new Error("A turn is already running — stop it first.");
                // Not awaited: the turn streams back as events. prompt() turns
                // its own failures into notices on the stream.
                void session.prompt(str("text")).catch(() => {});
                return { ok: true };
            }
            case "shell": {
                const session = await this.viewed();
                void session.runShell(str("command")).catch(() => {});
                return { ok: true };
            }
            case "mention": return (await this.viewed()).mention((p.paths as string[] | undefined) ?? []);
            case "interrupt": return { interrupted: (await this.viewed()).interrupt() };
            case "approve": {
                const decision = str("decision") as ApprovalDecision;
                if (!DECISIONS.includes(decision)) throw new Error(`Unknown decision: ${decision}`);
                return { ok: (await this.viewed()).approve(str("id"), decision) };
            }
            case "setMode": {
                const mode = str("mode") as ApprovalMode;
                if (!MODES.includes(mode)) throw new Error(`Unknown approval mode: ${mode}`);
                await this.host.setMode(this.viewing, mode);
                return { mode };
            }
            case "reviewChanges": {
                const ids = p.ids as string[] | undefined;
                return this.host.reviewChanges(this.viewing, Array.isArray(ids) ? { kind: "edits", ids: ids.map(String) } : { kind: "workspace" });
            }
            case "compact": await (await this.viewed()).compact(); return { ok: true };
            case "reset": await this.host.newConversation(this.viewing); return { ok: true };
            case "rewind": await (await this.viewed()).rewind(str("hash")); return { ok: true };
            case "context": {
                const session = await this.viewed();
                const action = str("action");
                const id = str("entryId");
                if (action === "pin") return { ok: session.pin(id) };
                if (action === "unpin") return { ok: session.unpin(id) };
                if (action === "evict") return { ok: session.evict(id) };
                if (action === "restore") return { ok: session.restore(id) };
                throw new Error(`Unknown context action: ${action}`);
            }

            // The editor around the agent.
            case "openFile": {
                const file=str("path");
                if(this.surface==="studio"&&this.host.studio){
                    this.host.studio.assertAccess();
                    const session=await this.viewed();
                    const relative=path.isAbsolute(file)?path.relative(session.meta().workspace,file):file;
                    const anchor=p.anchor as {revision?:string;column?:number}|undefined;
                    const document=session.workspaceTools!.document(relative.split(path.sep).join("/"));
                    if(anchor&&anchor.revision!==document.revision)throw Error("Evidence changed. Refresh before opening.");
                    return this.openFile(relative,Number(p.line??0),anchor?.column,session.meta().workspace,!!anchor);
                }
                return this.openFile(file, Number(p.line ?? 0));
            }
            case "openEdit": return this.review.openDiff(str("id"));
            case "openChanges": return this.review.openChanges((p.ids as string[] | undefined) ?? [], str("title") || "Agent changes");
            case "undoEdit": await this.review.undo(str("id")); return { status: this.review.get(str("id"))?.status ?? "applied" };
            case "redoEdit": await this.review.redo(str("id")); return { status: this.review.get(str("id"))?.status ?? "applied" };
            case "editStatus": return Object.fromEntries(((p.ids as string[] | undefined) ?? []).map(id => [id, this.review.get(id)?.status ?? null]));
            case "confirm": {
                const ok = str("confirmLabel") || "Continue";
                return (await vscode.window.showWarningMessage(str("message"), { modal: true }, ok)) === ok;
            }
            case "ask": return (await vscode.window.showInputBox({ prompt: str("message"), placeHolder: str("placeholder") })) ?? null;
            case "pickFile": {
                const session = await this.viewed();
                const picked = await vscode.window.showQuickPick(session.files("", 5000), { title: "Add a file to the conversation", placeHolder: "Search indexed files" });
                return picked ?? null;
            }
            case "copy": await vscode.env.clipboard.writeText(str("text")); return { ok: true };
            case "history": return this.host.history();
            case "resume": await this.host.resume(str("id")); return { ok: true };
            case "deleteHistory": return { ok: this.host.deleteHistory(str("id")) };
            case "search": return this.search(str("query"));
            case "command": return this.runCommand(str("name"));

            // What the agent remembers about this workspace.
            case "memories": return this.host.memories();
            case "remember": return this.host.remember(str("content"), (str("kind") || "preference") as MemoryKind);
            case "editMemory": return this.host.editMemory(str("id"), {
                ...(typeof p.content === "string" ? { content: p.content } : {}),
                ...(typeof p.kind === "string" ? { kind: p.kind as MemoryKind } : {}),
            });
            case "forgetMemory": return { ok: this.host.forgetMemory(str("id")) };
            case "clearMemories": return { cleared: this.host.clearMemories() ?? 0 };
            default:
                throw new Error(`Unknown method: ${method}`);
        }
    }

    private async openFile(relPath: string, line: number, column=1, workspace?:string, evidence=false): Promise<void> {
        if (!relPath) return;
        const root = workspace ?? this.host.workspaceOf(this.viewing) ?? ContextService.getInstance().getIndexWorkspaceRoot();
        const uri = vscode.Uri.file(path.isAbsolute(relPath) ? relPath : path.resolve(root, relPath));
        const doc = await vscode.workspace.openTextDocument(uri);
        if(evidence&&doc.isDirty)throw Error("This file has unsaved changes. Save it and refresh the evidence.");
        const editor = await vscode.window.showTextDocument(doc, { preview: true, viewColumn: this.surface === "studio" ? vscode.ViewColumn.Beside : undefined });
        if (line > 0) {
            const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0,column-1));
            editor.selection = new vscode.Selection(pos, pos);
            editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
        }
    }

    private async search(query: string): Promise<SearchHit[]> {
        const results = await ContextService.getInstance().searchRaw(query);
        return results.map(r => ({
            path: r.chunk.path, startLine: r.chunk.startLine, endLine: r.chunk.endLine, score: r.score, contents: r.chunk.contents,
        }));
    }

    /** The few extension commands a webview may trigger — an allowlist, not a passthrough. */
    private async runCommand(name: string): Promise<void> {
        const allowed: Record<string, [string, ...unknown[]]> = {
            settings: ["openContext.openSettings"],
            index: ["openContext.indexWorkspace"],
            studio: ["openContext.openTrace"],
            llmKey: ["openContext.setLLMApiKey"],
            address: ["openContext.chooseLLMAddress"],
            health: ["openContext.showIndexHealth"],
            folder: ["vscode.openFolder"],
            memorySetting: ["workbench.action.openSettings", "openContext.agent.memory"],
            memoryFile: ["openContext.openMemoryFile"],
        };
        const entry = allowed[name];
        if (!entry) throw new Error(`Unknown command: ${name}`);
        await vscode.commands.executeCommand(...entry);
    }
}
