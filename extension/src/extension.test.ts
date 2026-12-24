import { beforeEach, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

// The bundled binding needs a newer Linux than some developers have; the core
// that these tests search with brings its own.
vi.mock("./services/NativeBindingSelector", () => ({ ensureNativeBinding: () => ({ ok: true, detail: "loaded", abi: "0" }) }));

import { activate } from "./extension";
import { ContextService } from "./services/ContextService";

/** What activate() connects: the pieces have tests of their own. */
const run = (command: string) => vscode.commands._handlers.get(command)();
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
