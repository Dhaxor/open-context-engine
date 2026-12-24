import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

// The bundled binding needs a newer Linux than some developers have; the core
// that these tests search with brings its own.
vi.mock("./services/NativeBindingSelector", () => ({ ensureNativeBinding: () => ({ ok: true, detail: "loaded", abi: "0" }) }));

import { activate } from "./extension";
import { ContextService } from "./services/ContextService";
import { OpenContext } from "../../src/core/context";
import { SqliteStore, readStoreIdentity } from "../../src/core/sqlite-store";
import type { OpenContextConfig } from "../../src/core/types";

/** What activate() connects: the pieces have tests of their own. */
const run = (command: string, ...args: unknown[]) => vscode.commands._handlers.get(command)(...args);
const messages = () => (vscode.window as any)._messages.map((m: any) => m.message).join("\n");

beforeEach(async () => {
    const nothing = () => ({ dispose() {} });
    Object.assign(vscode.window, {
        createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        createTreeView: nothing, registerWebviewViewProvider: nothing,
        showInputBox: vi.fn(async () => undefined), showErrorMessage: vscode.window.showWarningMessage,
    });
    vscode.window._messages.length = 0;
    vscode.languages.registerCodeActionsProvider = nothing;
    vscode.commands.registerCommand = (name: string, fn: any) => { vscode.commands._handlers.set(name, fn); return nothing(); };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-activate-"));
    fs.writeFileSync(path.join(root, "a.ts"), "export function alpha() { return 1; }\n");
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    vscode.workspace._config = new Map<string, any>([["indexOnStartup", false], ["autoIndex", false], ["embedding.provider", "voyage"]]);
    vi.stubEnv("VOYAGE_API_KEY", "");
    await ContextService.getInstance().clearIndexWorkspaceRoot();
    const memory = () => { const kept = new Map<string, any>(); return { get: (k: string) => kept.get(k), update: async (k: string, v: any) => { kept.set(k, v); }, keys: () => [...kept.keys()] }; };
    const secrets = new Map<string, string>();
    await activate({
        subscriptions: [], extensionUri: vscode.Uri.file(root), globalState: memory(), workspaceState: memory(), globalStorageUri: vscode.Uri.file(path.join(root, "storage")),
        secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } },
    } as any);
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
    const svc = ContextService.getInstance();
    const root = () => vscode.workspace.workspaceFolders[0].uri.fsPath as string;
    const storeDir = () => path.join(root(), ".open-context");
    const add = (name: string, word: string) => fs.writeFileSync(path.join(root(), name), `export function ${word}() { return 2; }\n`);
    const found = async (query: string) => (await svc.searchRaw(query)).map(r => r.chunk.path);
    const ollama = { provider: "ollama", model: "nomic-embed-text", dimension: 768 } as const;
    let server: http.Server;

    /** `oce index` in a terminal: the same core, with a connection of its own. */
    async function indexElsewhere(config: Partial<OpenContextConfig>): Promise<void> {
        const other = await OpenContext.create({ workspaceRoot: root(), embedding: ollama, ...config });
        await other.incrementalIndex();
        other.close();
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
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        vi.stubEnv("OLLAMA_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        vscode.workspace._config.set("embedding.cache.enabled", false);
    });
    afterEach(async () => {
        await svc.dispose();
        await new Promise(r => { server.close(r); server.closeAllConnections(); });
        vi.unstubAllEnvs();
    });

    it("searches the new one when it was made for the same settings", async () => {
        expect(await found("alpha")).toEqual(["a.ts"]);
        fs.rmSync(storeDir(), { recursive: true });
        add("b.ts", "beta");
        await indexElsewhere({ keywordOnly: "fallback" });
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
        await vi.waitFor(() => expect(messages()).toContain("Another process, such as oce index, rebuilt the index"));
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
        fs.rmSync(storeDir(), { recursive: true });
        await indexElsewhere({ keywordOnly: "fallback" });
        add("b.ts", "beta");
        await vi.waitFor(async () => expect(await filesIn()).toEqual(["a.ts", "b.ts"]), { timeout: 40_000, interval: 200 });
        // Now for settings this window can't use: into the keyword index beside it.
        await indexElsewhere({});
        const before = identity();
        add("c.ts", "gamma");
        await vi.waitFor(async () => expect(await filesIn(path.join(storeDir(), "keyword"))).toContain("c.ts"), { timeout: 40_000, interval: 200 });
        expect(identity()).toEqual(before);
        expect(await filesIn()).toEqual(["a.ts", "b.ts"]);
        expect(await found("gamma")).toEqual(["c.ts"]);
        expect((await found("alpha"))[0]).toBe("a.ts");
    });

    it("re-indexes and removes a single file in the new one", async () => {
        expect(await found("alpha")).toEqual(["a.ts"]);
        fs.rmSync(storeDir(), { recursive: true });
        await indexElsewhere({ keywordOnly: "fallback" });
        const file = path.join(root(), "b.ts");
        vscode.workspace._files.set(file, "export function beta() { return 2; }\n");
        await run("openContext.reindexFile", vscode.Uri.file(file));
        expect(await filesIn()).toEqual(["a.ts", "b.ts"]);
        fs.rmSync(storeDir(), { recursive: true });
        await indexElsewhere({ keywordOnly: "fallback" });
        await run("openContext.removeFromIndex", { path: "a.ts" });
        expect(await filesIn()).toEqual([]);
    });
});
