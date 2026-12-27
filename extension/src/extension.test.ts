import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import { temporaryWorkspace } from "../test/temp-workspace";
import * as path from "path";
import * as vscode from "vscode";

// The bundled binding needs a newer Linux than some developers have; the core
// that these tests search with brings its own.
vi.mock("./services/NativeBindingSelector", () => ({ ensureNativeBinding: () => ({ ok: true, detail: "loaded", abi: "0" }) }));

import { activate } from "./extension";
import { ContextService } from "./services/ContextService";
import { EditReviewService } from "./services/EditReviewService";
import { OpenContext } from "../../src/core/context";
import { SqliteStore, readStoreIdentity } from "../../src/core/sqlite-store";
import type { OpenContextConfig } from "../../src/core/types";

/** What activate() connects: the pieces have tests of their own. */
const run = (command: string, ...args: unknown[]) => vscode.commands._handlers.get(command)(...args);
const messages = () => (vscode.window as any)._messages.map((m: any) => m.message).join("\n");
let context: any;

beforeEach(async () => {
    const nothing = () => ({ dispose() {} });
    Object.assign(vscode.window, {
        createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        createTreeView: nothing, registerWebviewViewProvider: nothing,
        showInputBox: vi.fn(async () => undefined), showErrorMessage: vscode.window.showWarningMessage,
    });
    vscode.window._messages.length = 0;
    vscode.workspace._configListeners.length = 0;
    vscode.languages.registerCodeActionsProvider = nothing;
    vscode.commands.registerCommand = (name: string, fn: any) => { vscode.commands._handlers.set(name, fn); return nothing(); };
    const root = temporaryWorkspace("activate");
    fs.writeFileSync(path.join(root, "a.ts"), "export function alpha() { return 1; }\n");
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    vscode.workspace._config = new Map<string, any>([["indexOnStartup", false], ["autoIndex", false], ["embedding.provider", "voyage"]]);
    vi.stubEnv("VOYAGE_API_KEY", "");
    await ContextService.getInstance().clearIndexWorkspaceRoot();
    const memory = () => { const kept = new Map<string, any>(); return { get: (k: string) => kept.get(k), update: async (k: string, v: any) => { kept.set(k, v); }, keys: () => [...kept.keys()] }; };
    const secrets = new Map<string, string>();
    context = {
        subscriptions: [], extensionUri: vscode.Uri.file(root), globalState: memory(), workspaceState: memory(), globalStorageUri: vscode.Uri.file(path.join(root, "storage")),
        secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } },
    };
    await activate(context);
});

// Also dispose the activations outside the re-indexing suite. In particular,
// ContextService.dispose() returns a promise that closes the SQLite handles.
afterEach(async () => {
    for (const part of context.subscriptions.splice(0)) await part.dispose();
    vi.unstubAllEnvs();
});

it("says why search uses keywords after the first search had to build the index", async () => {
    expect((await ContextService.getInstance().searchRaw("alpha")).map(r => r.chunk.path)).toEqual(["a.ts"]);
    await vi.waitFor(() => expect(messages()).toContain("search is using keywords. For semantic search, set a Voyage API key"));
});

it("looks for semantic search again when an index run is asked for", async () => {
    const look = vi.spyOn(ContextService.getInstance(), "closeForSemanticRun");
    await run("openContext.indexWorkspace");
    expect(look).toHaveBeenCalled();
    expect(messages()).toContain("1 files");
});

it("does not ask for a key that the embedding provider cannot use", async () => {
    vscode.workspace._config.set("embedding.provider", "ollama");
    await run("openContext.setEmbeddingApiKey");
    expect(vscode.window.showInputBox).not.toHaveBeenCalled();
    expect(messages()).toContain("ollama needs no API key");
});

it("does not ask for an index run when the key was all that a finished index needed", async () => {
    const store = new SqliteStore(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, ".open-context"), 1024, { embeddingModel: "voyage:voyage-code-3" });
    await store.initialize();
    store.add({ id: "a", path: "a.ts", startLine: 1, endLine: 1, contents: "export function alpha() { return 1; }", vector: Array(1024).fill(0.1) });
    store.close();
    vi.mocked(vscode.window.showInputBox).mockResolvedValue("made-up");
    await run("openContext.setEmbeddingApiKey");
    expect(messages()).toContain("Voyage key saved. Search is semantic now.");
});

it("says why search uses keywords when it finds such an index and builds nothing itself", async () => {
    const svc = ContextService.getInstance();
    await svc.searchRaw("alpha");
    await vi.waitFor(() => expect(messages()).toContain("search is using keywords"));
    vscode.window._messages.length = 0;
    vi.stubEnv("VOYAGE_API_KEY", "a key that is there the next time");
    await svc.dispose();
    await svc.searchRaw("alpha");
    await vi.waitFor(() => expect(messages()).toContain("not built yet"));
    // Once: the next change of a setting opens it again.
    vscode.window._messages.length = 0;
    await svc.dispose();
    await svc.searchRaw("alpha");
    await new Promise(r => setTimeout(r, 50));
    expect(messages()).toBe("");
});

describe("an index that another process rebuilds while it is open here", { timeout: 120_000 }, () => {
    let svc = ContextService.getInstance();
    const root = () => vscode.workspace.workspaceFolders[0].uri.fsPath as string;
    const storeDir = () => path.join(root(), ".open-context");
    const add = (name: string, word: string) => fs.writeFileSync(path.join(root(), name), `export function ${word}() { return 2; }\n`);
    const found = async (query: string) => (await svc.searchRaw(query)).map(r => r.chunk.path);
    const ollama = { provider: "ollama", model: "nomic-embed-text", dimension: 768 } as const;
    const anotherModel = { embedding: { ...ollama, model: "another-model" } };
    const besideDir = () => path.join(storeDir(), "keyword");
    const choose = async (settings: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(settings)) vscode.workspace._config.set(k, v);
        await svc.dispose(); // as the listener for changed settings does
    };
    /** The window is closed and opened again. What VS Code keeps for the folder is all that is left. */
    async function reload(): Promise<void> {
        await svc.dispose();
        (ContextService as any)._instance = undefined;
        svc = ContextService.getInstance();
        await activate(context);
    }
    let server: http.Server;
    const runs = vi.spyOn(ContextService.prototype, "indexWorkspace");

    /** `oce index` in a terminal: the same core, with a connection of its own. */
    async function indexElsewhere(config: Partial<OpenContextConfig>): Promise<void> {
        const other = await OpenContext.create({ workspaceRoot: root(), embedding: ollama, ...config });
        await other.incrementalIndex();
        other.close();
    }
    /** Replace a live database. Windows locks its path, so use the same
     * SQLite backup transaction as oce index rather than unlinking it. */
    async function replaceKeywordIndex(): Promise<void> {
        if (process.platform !== "win32") {
            fs.rmSync(storeDir(), { recursive: true });
            await indexElsewhere({ keywordOnly: "fallback" });
            return;
        }
        const temp = temporaryWorkspace("replacement");
        const replacement = await OpenContext.create({ workspaceRoot: root(), storePath: temp, embedding: ollama, keywordOnly: "fallback" });
        try {
            await replacement.incrementalIndex();
            await replacement.getStore().backupTo(path.join(storeDir(), "context.db"));
        } finally {
            replacement.close();
            fs.rmSync(temp, { recursive: true, force: true });
        }
    }
    /** `oce index` still at work: it has read every file and stored the first. */
    async function startElsewhere(config: Partial<OpenContextConfig>): Promise<() => Promise<void>> {
        const other = await OpenContext.create({ workspaceRoot: root(), embedding: ollama, ...config });
        const files = fs.readdirSync(root()).filter(f => f.endsWith(".ts")).sort().map(f => ({ path: f, contents: fs.readFileSync(path.join(root(), f), "utf8") }));
        await other.addFiles(files.slice(0, 1));
        other.getStore().startRun();
        return async () => { await other.addFiles(files.slice(1)); other.close(); };
    }
    /** Skips the seconds that opening an index waits for another process. */
    async function withoutWaiting<T>(op: () => Promise<T>): Promise<T> {
        vi.useFakeTimers({ toFake: ["Date"] });
        const clock = setInterval(() => vi.setSystemTime(Date.now() + 2000), 20);
        try { return await op(); } finally { clearInterval(clock); vi.useRealTimers(); }
    }
    /** The index in the folder, read past the window. */
    const identity = () => readStoreIdentity(storeDir());
    async function filesIn(dir = storeDir()): Promise<string[]> {
        const store = new SqliteStore(dir, 768, { readOnly: true });
        await store.initialize();
        try { return store.getIndexedPaths().sort(); } finally { store.close(); }
    }

    beforeEach(async () => {
        // Stands in for Ollama.
        server = http.createServer((req, res) => {
            let body = "";
            req.on("data", d => { body += d; }).on("end", () => {
                const input: string[] = JSON.parse(body).input;
                res.end(JSON.stringify({ embeddings: input.map(text => Array.from({ length: 768 }, (_, i) => 1 + (text.charCodeAt(i % text.length) % 13))) }));
            });
        });
        // A busy machine can leave a connection idle for longer than the usual five seconds.
        server.keepAliveTimeout = 600_000;
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        vi.stubEnv("OLLAMA_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        vscode.workspace._config.set("embedding.cache.enabled", false);
    });
    afterEach(async () => {
        await svc.dispose();
        // A run that this has stopped plans another one, which would start in the next test.
        await Promise.allSettled(runs.mock.results.map(r => r.value));
        runs.mockClear();
        await new Promise(r => { server.close(r); server.closeAllConnections(); });
    });

    it("searches the new one when it was made for the same settings", async () => {
        expect(await found("alpha")).toEqual(["a.ts"]);
        add("b.ts", "beta");
        await replaceKeywordIndex();
        expect(await found("beta")).toEqual(["b.ts"]);
    });

    it("leaves a semantic one alone in a window without a key, and searches keywords beside it", async () => {
        expect(await found("alpha")).toEqual(["a.ts"]);
        // Only just made, with nothing in it: opening it here used to clear it.
        const other = new SqliteStore(storeDir(), 768, { embeddingModel: "ollama:nomic-embed-text" });
        await other.initialize();
        expect(await found("alpha")).toEqual(["a.ts"]);
        expect(identity()).toMatchObject({ populated: false, hasVectors: true, model: "nomic-embed-text" });
        other.close();
        await indexElsewhere({});
        const before = identity();
        expect(before).toMatchObject({ populated: true, hasVectors: true });
        await run("openContext.indexWorkspace");
        expect(await found("alpha")).toEqual(["a.ts"]);
        expect(identity()).toEqual(before);
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "no-key" }, keptIndex: { builtWith: "ollama:nomic-embed-text" } });
        expect(messages()).not.toContain("failed");
    });

    it("goes on with a keyword one in a window set to semantic search, until the user asks for a run", async () => {
        vscode.workspace._config.set("embedding.provider", "ollama");
        await run("openContext.indexWorkspace");
        expect(identity()).toMatchObject({ hasVectors: true });
        await indexElsewhere({ keywordOnly: "explicit" });
        const before = identity();
        expect(before).toMatchObject({ hasVectors: false });
        vscode.window._messages.length = 0;
        expect(await found("alpha")).toEqual(["a.ts"]);
        await vi.waitFor(() => expect(messages()).toContain("The index of this folder was built with other settings, for example by oce index"));
        // Neither a run by the extension itself nor another setting undoes it.
        await run("openContext.indexWorkspace", "scheduled");
        await svc.dispose();
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "rebuilt" } });
        expect(identity()).toEqual(before);
        await run("openContext.indexWorkspace");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", indexedFiles: 1 });
        expect(identity()).toMatchObject({ hasVectors: true, model: "nomic-embed-text" });
    });

    it("forgets about it when other embedding settings are chosen", async () => {
        vscode.workspace._config.set("embedding.provider", "ollama");
        await run("openContext.indexWorkspace");
        await indexElsewhere({ keywordOnly: "explicit" });
        await found("alpha");
        vscode.workspace._config.set("embedding.provider", "voyage");
        await svc.dispose();
        await svc.getStatus();
        vscode.workspace._config.set("embedding.provider", "ollama");
        await svc.dispose();
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid" });
    });

    it("puts what the watcher sees into the new one", async () => {
        expect(await found("alpha")).toEqual(["a.ts"]);
        await svc.startWatching();
        await replaceKeywordIndex();
        add("b.ts", "beta");
        await vi.waitFor(async () => expect(await filesIn()).toEqual(["a.ts", "b.ts"]), { timeout: 40_000, interval: 200 });
        // Now for settings this window can't use: into the keyword index beside it.
        await indexElsewhere({});
        const before = identity();
        add("c.ts", "gamma");
        await vi.waitFor(async () => expect(await filesIn(besideDir())).toContain("c.ts"), { timeout: 40_000, interval: 200 });
        expect(identity()).toEqual(before);
        expect(await filesIn()).toEqual(["a.ts", "b.ts"]);
        expect(await found("gamma")).toEqual(["c.ts"]);
        expect((await found("alpha"))[0]).toBe("a.ts");
    });

    it.each([
        ["another process rebuilds the index", () => indexElsewhere(anotherModel)],
        ["a provider without a key is chosen", () => choose({ "embedding.provider": "voyage" })],
    ])("brings a keyword index from an earlier time up to date when %s", async (_, then) => {
        await indexElsewhere({});
        expect(await found("alpha")).toEqual(["a.ts"]);
        expect(await filesIn(besideDir())).toEqual(["a.ts"]);
        await choose({ "embedding.provider": "ollama" });
        fs.rmSync(path.join(root(), "a.ts"));
        add("b.ts", "beta");
        await run("openContext.indexWorkspace");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid" });

        await then();
        expect(await found("alpha")).toEqual([]);
        expect(await found("beta")).toEqual(["b.ts"]);
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", indexedFiles: 1, keptIndex: {} });
        // Once is enough: the watcher keeps it up to date from here.
        const again = vi.spyOn(await svc.getContext(), "incrementalIndex");
        await found("beta");
        expect(again).not.toHaveBeenCalled();
    });

    it("goes back to the main one when that is rebuilt for this window's settings", async () => {
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        await indexElsewhere(anotherModel);
        await found("alpha");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keptIndex: { builtWith: "ollama:another-model" } });
        const generation = svc.getContextGeneration();
        await found("alpha");
        expect(svc.getContextGeneration()).toBe(generation);

        await indexElsewhere({ embedding: { ...ollama, model: "a-third-model" } });
        await found("alpha");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keptIndex: { builtWith: "ollama:a-third-model" } });

        // Only just made, with nothing in it: the keywords go on answering.
        const other = new SqliteStore(storeDir(), 768, { embeddingModel: "ollama:nomic-embed-text" });
        await other.initialize();
        other.close();
        expect(await found("alpha")).toEqual(["a.ts"]);
        await indexElsewhere({});
        await found("alpha");
        const status = await svc.getStatus();
        expect(status).toMatchObject({ searchMode: "hybrid", indexedFiles: 1 });
        expect(status).not.toHaveProperty("keptIndex");
    });

    it.each([
        ["at startup", true, "after a search"], ["when asked", false, "after a search"],
        ["at startup", true, "at once"], ["when asked", false, "at once"],
    ])("leaves one for other settings alone in a window that indexes %s (%s) and is reloaded %s", async (_, indexOnStartup, when) => {
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        await indexElsewhere(anotherModel);
        const before = identity();
        if (when === "after a search") await found("alpha");
        vscode.workspace._config.set("indexOnStartup", indexOnStartup);
        await reload();
        expect(await found("alpha")).toEqual(["a.ts"]);
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "rebuilt" } });
        expect(identity()).toEqual(before);
        expect(before).toMatchObject({ populated: true, model: "another-model" });
        await run("openContext.indexWorkspace");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", indexedFiles: 1 });
        expect(identity()).toMatchObject({ populated: true, model: "nomic-embed-text" });
    });

    it("follows another embedding model that is chosen before the window has seen it", async () => {
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        await indexElsewhere(anotherModel);
        // Any other setting leaves it alone.
        await choose({ chunkSize: 60 });
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "rebuilt" } });
        await run("openContext.indexWorkspace");
        await indexElsewhere(anotherModel);
        await choose({ "embedding.model": "the-users-choice" });
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", embeddingModel: "the-users-choice" });
    });

    it("is replaced at once when the user asks for a run before the window has seen it", async () => {
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        await indexElsewhere(anotherModel);
        await run("openContext.indexWorkspace");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", indexedFiles: 1 });
        expect(identity()).toMatchObject({ populated: true, model: "nomic-embed-text" });
    });

    it("is replaced when the user selects the same folder to index", async () => {
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        await indexElsewhere(anotherModel);
        await found("alpha");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "rebuilt" } });
        vscode.window.showOpenDialog = async () => [vscode.Uri.file(root())];
        await run("openContext.selectIndexWorkspace");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", indexedFiles: 1 });
        expect(identity()).toMatchObject({ populated: true, model: "nomic-embed-text" });
    });

    it("stays when the user asked for a run before it was built", async () => {
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        // The index is open and is the one for these settings, so this run opens none.
        const generation = svc.getContextGeneration();
        await run("openContext.indexWorkspace");
        expect(svc.getContextGeneration()).toBe(generation);
        await indexElsewhere(anotherModel);
        const before = identity();
        expect(before).toMatchObject({ populated: true, model: "another-model" });
        expect(await found("alpha")).toEqual(["a.ts"]);
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "rebuilt" } });
        expect(identity()).toEqual(before);
    });

    it("stays when a run is asked for while the other process is at work, and the watcher goes on", async () => {
        await choose({ "embedding.provider": "ollama", autoIndex: true });
        await run("openContext.indexWorkspace");
        const original = (await svc.getContext()).getStore();
        const finish = await startElsewhere(anotherModel);
        const oldReaderAvailable = original.isReplacementUnfinished();
        expect(await found("alpha")).toEqual(["a.ts"]);
        // With in-place replacement the old model is gone. Only the
        // independent keyword index can answer before the writer finishes.
        expect(await svc.getStatus()).toMatchObject({ searchMode: oldReaderAvailable ? "hybrid" : "keyword-only" });
        vscode.window._messages.length = 0;
        await withoutWaiting(() => run("openContext.indexWorkspace"));
        expect(messages()).toMatch(/1 files.*another process, such as oce index, is building the index of this folder\. .*run "Open Context: Index Workspace" when that has finished/);
        expect(await found("alpha")).toEqual(["a.ts"]);
        await finish();
        const before = identity();
        expect(before).toMatchObject({ populated: true, model: "another-model" });
        expect(await found("alpha")).toEqual(["a.ts"]);
        expect(identity()).toEqual(before);
        await vi.waitFor(() => expect((svc as any)._watcher).not.toBeNull());
        await run("openContext.indexWorkspace");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", indexedFiles: 1 });
        await vi.waitFor(() => expect((svc as any)._watcher).not.toBeNull());
    });

    it.each(["another model is chosen", "the window is opened"])("stays when %s while the other process is at work", async (when) => {
        vscode.workspace._config.set("embedding.provider", "ollama");
        if (when !== "the window is opened") await run("openContext.indexWorkspace");
        const finish = await startElsewhere(anotherModel);
        vscode.window._messages.length = 0;
        await withoutWaiting(async () => {
            if (when !== "the window is opened") {
                vscode.workspace._config.set("embedding.model", "the-users-choice");
                vscode.workspace._fireConfig("openContext.embedding.model");
            } else {
                vscode.workspace._config.set("indexOnStartup", true);
                await reload();
            }
            await vi.waitFor(() => expect(messages()).toMatch(/is building the index of this folder\. .*when that has finished/), { timeout: 60_000 });
        });
        await finish();
        const before = identity();
        expect(before).toMatchObject({ populated: true, model: "another-model" });
        expect(await found("alpha")).toEqual(["a.ts"]);
        await svc.dispose();
        expect(await found("alpha")).toEqual(["a.ts"]);
        expect(identity()).toEqual(before);
    });

    it("stays when the window is opened for the first time just before the other process finishes", async () => {
        const finish = await startElsewhere(anotherModel);
        vscode.workspace._config.set("embedding.provider", "ollama");
        const create = OpenContext.create.bind(OpenContext);
        const opened: (string | undefined)[] = [];
        const spy = vi.spyOn(OpenContext, "create").mockImplementation(async (config) => {
            if (!opened.length) await finish();
            opened.push(config.storePath);
            return create(config);
        });
        try { expect(await found("alpha")).toEqual(["a.ts"]); } finally { spy.mockRestore(); }
        expect(opened).toEqual([besideDir()]);
        expect(identity()).toMatchObject({ populated: true, model: "another-model" });
    });

    it.each([
        ["beside the main one", anotherModel], ["in its place", { keywordOnly: "explicit" as const }],
    ])("goes on with the keyword index %s until the main one is finished, and then adds what was saved meanwhile", async (_, config) => {
        add("b.ts", "beta");
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        await indexElsewhere(config);
        expect(await found("beta")).toEqual(["b.ts"]);
        const finish = await startElsewhere({});
        expect(identity()).toMatchObject({ populated: true, model: "nomic-embed-text" });
        expect(await found("beta")).toEqual(["b.ts"]);
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", indexedFiles: 2 });
        add("c.ts", "gamma");
        await finish();
        vscode.workspace._config.set("autoIndex", true);
        await found("beta");
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid" });
        await vi.waitFor(async () => expect(await filesIn()).toEqual(["a.ts", "b.ts", "c.ts"]));
    });

    it("stays on the keyword index beside an unfinished one when a run comes that nobody asked for", async () => {
        add("b.ts", "beta");
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        await indexElsewhere(anotherModel);
        expect(await found("beta")).toEqual(["b.ts"]);
        const finish = await startElsewhere({});
        await run("openContext.indexWorkspace", "scheduled");
        expect(await found("beta")).toEqual(["b.ts"]);
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", indexedFiles: 2 });
        await finish();
        // Nothing has been searched since. The status must not offer the model of the index that is gone.
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", indexedFiles: 2 });
    });

    it.each([["beside the main one", anotherModel], ["in its place", { keywordOnly: "explicit" as const }]])("builds the main one itself when the other process stops before it has stored anything, with a keyword index %s", async (_, config) => {
        add("b.ts", "beta");
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        await indexElsewhere(config);
        expect(await found("beta")).toEqual(["b.ts"]);
        const other = await OpenContext.create({ workspaceRoot: root(), embedding: ollama });
        other.getStore().startRun();
        await run("openContext.indexWorkspace", "scheduled");
        expect(await found("beta")).toEqual(["b.ts"]);
        other.close();
        await vi.waitFor(async () => expect(identity()).toMatchObject({ populated: true, model: "nomic-embed-text" }), { timeout: 30_000, interval: 100 });
        await vi.waitFor(async () => expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", indexedFiles: 2 }), { timeout: 30_000, interval: 100 });
    });

    it.each([
        ["the model first", "a key", ["embedding.model", "embedding.provider"]], ["the provider first", "a key", ["embedding.provider", "embedding.model"]],
        ["the provider first", "no key", ["embedding.provider", "embedding.model"]],
    ])("can be searched after choosing its settings one by one, %s, in a window with %s", async (_, key, steps) => {
        vi.stubEnv("VOYAGE_API_KEY", key === "a key" ? "made-up" : "");
        await indexElsewhere(anotherModel);
        const before = identity();
        // This window has had an index of its own, or none.
        const { provider, model, builtAs } = { provider: "voyage", model: "voyage-code-3", builtAs: key === "a key" ? "voyage:voyage-code-3:1024" : "ollama:another-model:768" };
        await context.workspaceState.update("openContext.lastOpenedIndex", { root: root(), provider, model, builtAs, others: false });
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keptIndex: { change: { provider: "ollama", model: "another-model" } } });
        const settings: Record<string, string> = { "embedding.provider": "ollama", "embedding.model": "another-model" };
        await choose({ [steps[0]]: settings[steps[0]] });
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keptIndex: { builtWith: "ollama:another-model" } });
        expect(identity()).toEqual(before);
        await choose({ [steps[1]]: settings[steps[1]] });
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", indexedFiles: 1, embeddingModel: "another-model" });
        expect(identity()).toEqual(before);
    });

    it("can be searched after choosing the model first in a window whose own model is not in the list", async () => {
        vi.stubEnv("VOYAGE_API_KEY", "made-up");
        await indexElsewhere({});
        const before = identity();
        const model = "voyage-3-large";
        vscode.workspace._config.set("embedding.model", model);
        await context.workspaceState.update("openContext.lastOpenedIndex", { root: root(), provider: "voyage", model, modelSetting: model, builtAs: `voyage:${model}:1024`, others: false });
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keptIndex: { change: { provider: "ollama", model: "nomic-embed-text" } } });
        await choose({ "embedding.model": "nomic-embed-text" });
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only" });
        expect(identity()).toEqual(before);
        await choose({ "embedding.provider": "ollama" });
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", indexedFiles: 1 });
        expect(identity()).toEqual(before);
    });

    it("is not said to be still at work when only this window indexes", async () => {
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        vscode.workspace._config.set("autoIndex", true).set("indexOnStartup", true);
        for (let i = 0; i < 40; i++) add(`f${i}.ts`, `word${i}`);
        await indexElsewhere({ keywordOnly: "explicit" });
        await found("alpha");
        await vi.waitFor(() => expect(messages()).toContain("The index of this folder was built with other settings"));
        expect(messages()).not.toContain("is building the index");
    });

    it("stays when a key turns up that nobody saved in this window", async () => {
        await indexElsewhere({});
        const before = identity();
        expect(await svc.getStatus()).toMatchObject({ keywordReason: { kind: "no-key" } });
        vi.stubEnv("VOYAGE_API_KEY", "made-up");
        await reload();
        expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "rebuilt" } });
        expect(identity()).toEqual(before);
    });

    it("does not take one for another's that it made itself while the settings went back and forth", async () => {
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        await choose({ "embedding.model": "another-model" });
        const opening = svc.getContext();
        await choose({ "embedding.model": "nomic-embed-text" });
        await opening;
        expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", embeddingModel: "nomic-embed-text" });
    });

    it("gets what undoing and redoing an edit changes into the new one", async () => {
        const [before, after] = ["beta", "gamma"].map(name => `export function ${name}() { return 2; }\n`);
        const review = new EditReviewService(async () => root());
        review.record({ id: "edit", kind: "str-replace", path: "b.ts", oldContents: before, newContents: after, diff: "" } as any);
        expect(await found("alpha")).toEqual(["a.ts"]);
        for (const [change, name] of [["undo", "beta"], ["redo", "gamma"]] as const) {
            await replaceKeywordIndex();
            await review[change]("edit");
            expect(await filesIn()).toEqual(["a.ts", "b.ts"]);
            expect(await found(name)).toEqual(["b.ts"]);
        }
        review.dispose();
    });

    it("gets the code that an older version left out when the user asks for a run", async () => {
        fs.writeFileSync(path.join(root(), "a.ts"), `export function alpha() {\n${"  work();\n".repeat(30)}}\n\nexport const TIMEOUT_SECONDS = 30;\n`);
        await choose({ "embedding.provider": "ollama" });
        await run("openContext.indexWorkspace");
        const hasIt = async () => (await svc.searchRaw("TIMEOUT_SECONDS")).some(r => r.chunk.contents.includes("TIMEOUT_SECONDS"));
        expect(await hasIt()).toBe(true);
        ((await svc.getContext()).getStore() as any).db.exec("DELETE FROM chunks WHERE contents LIKE '%TIMEOUT_SECONDS%'; DELETE FROM meta WHERE key = 'chunk_version'");
        await svc.dispose();
        await run("openContext.indexWorkspace", "scheduled");
        expect(await hasIt()).toBe(false);
        await run("openContext.indexWorkspace");
        expect(await hasIt()).toBe(true);
    });

    it("re-indexes and removes a single file in the new one", async () => {
        expect(await found("alpha")).toEqual(["a.ts"]);
        await replaceKeywordIndex();
        const file = path.join(root(), "b.ts");
        vscode.workspace._files.set(file, "export function beta() { return 2; }\n");
        await run("openContext.reindexFile", vscode.Uri.file(file));
        expect(await filesIn()).toEqual(["a.ts", "b.ts"]);
        await replaceKeywordIndex();
        await run("openContext.removeFromIndex", { path: "a.ts" });
        expect(await filesIn()).toEqual([]);
    });
});
