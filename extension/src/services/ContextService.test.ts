import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

const created: any[] = [];
/** The core refuses a keyword fallback over an index built with vectors. */
let semanticIndexOnDisk = false;
/** A folder with files, but no index yet. */
let indexIsEmpty = false;
/** An index that lacks the code between functions. */
let madeByOlderVersion = false;
/** Another process is building the index in the folder with other settings. */
let busy = false;
vi.mock("../../../src/core/license", async (original) => ({ ...(await original<object>()), isEntitled: () => true }));
vi.mock("../../../src/core/context", () => ({ OpenContext: { create: vi.fn(async (config) => { if (busy && !config.storePath) throw Object.assign(new Error("being built"), { name: "IndexBusyError" }); if (semanticIndexOnDisk && config.keywordOnly === "fallback" && !config.storePath && !config.readOnly) throw Object.assign(new Error("refused"), { name: "KeywordFallbackRefusedError" }); let indexedFiles = indexIsEmpty ? 0 : 1, ran = false; const run = async () => { indexedFiles = 1; ran = true; return { indexedFiles: 1, totalChunks: 2 }; }; const ctx = { config, incrementalIndex: vi.fn(run), indexWorkspace: vi.fn(run), getStatus: () => ({ indexedFiles, totalChunks: 2, provider: config.embedding.provider, model: config.embedding.model, lastSynced: "now", ...(config.keywordOnly ? { searchMode: "keyword-only", degradedKind: "keyword_only", degradedReason: "core's words" } : { searchMode: "hybrid" }) }), getStorePath: () => config.storePath ?? path.join(config.workspaceRoot, ".open-context"), getStore: () => ({ getMetaValue: () => "main", wasReplaced: () => false, areChunksCurrent: () => !madeByOlderVersion }), getChunkCount: () => indexedFiles * 2, getIndexHealth: () => ({ state: indexedFiles ? "ready" : "empty", failedFiles: 0, ran }), getWorkspaceRoot: () => config.workspaceRoot, search: vi.fn(async () => "answer"), searchRaw: vi.fn(async () => []), searchDebug: vi.fn(async () => ({})), addFiles: vi.fn(async () => ({ indexedFiles: 1, totalChunks: 1 })), checkFreshness: vi.fn(async () => ({ stale: false })), listFiles: vi.fn(async () => []), close: vi.fn() }; created.push(ctx); return ctx; }) } }));
vi.mock("../../../src/core/file-watcher", () => ({ FileWatcher: class { constructor(public ctx: any, public config: any) {} start = vi.fn(async () => {}); stop = vi.fn(async () => {}); } }));
vi.mock("../../../src/core/file-filter", () => ({ FileFilter: class { constructor(public max: number) {} collectStats = vi.fn(async () => ({ includedFiles: 1 })); } }));
// The real check imports @huggingface/transformers, which this repository has as
// a dev dependency and an installed extension does not.
vi.mock("./open-index", async (original) => ({ ...(await original<typeof import("./open-index")>()), checkLocalEmbeddings: vi.fn(async () => undefined), checkOllama: vi.fn(async () => undefined) }));

import { handleConfigMessage } from "../shared/open-context-config";
import { ContextService } from "./ContextService";
import { SqliteStore } from "../../../src/core/sqlite-store";
import { checkLocalEmbeddings, checkOllama } from "./open-index";

function extCtx() { const memory = () => { const state = new Map<string, any>(); return { get: (k: string) => state.get(k), update: async (k: string, v: any) => v === undefined ? state.delete(k) : state.set(k, v) }; }; const secrets = new Map<string, string>(); return { subscriptions: [], globalState: memory(), workspaceState: memory(), secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => secrets.set(k, v), delete: async (k: string) => secrets.delete(k) } } as any; }

beforeEach(async () => { created.length = 0; semanticIndexOnDisk = false; indexIsEmpty = false; madeByOlderVersion = false; busy = false; vi.stubEnv("VOYAGE_API_KEY", ""); vi.stubEnv("OPENAI_API_KEY", ""); vi.mocked(checkLocalEmbeddings).mockResolvedValue(undefined); vi.mocked(checkOllama).mockReset().mockResolvedValue(undefined); vscode.workspace._config = new Map([["embedding.provider", "local"], ["embedding.model", "all-MiniLM-L6-v2"], ["search.topK", 7]]); await ContextService.getInstance().dispose(); });

describe("ContextService", () => {
  it("builds workspace config from VS Code settings and secret storage", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-")); vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    vscode.workspace._config.set("embedding.provider", "voyage");
    const ec = extCtx(); await ec.secrets.store("openContext.embedding.apiKey", "secret"); ContextService.getInstance().bindExtensionContext(ec);
    const cfg = await ContextService.getInstance().getWorkspaceConfig();
    expect(cfg.workspaceRoot).toBe(root); expect(cfg.embedding.provider).toBe("voyage"); expect(cfg.embedding.apiKey).toBe("secret"); expect(cfg.search.topK).toBe(7);
  });
  it("persists an explicit index workspace root and resets the cached context", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-")); const chosen = fs.mkdtempSync(path.join(os.tmpdir(), "oce-chosen-"));
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }]; const ec = extCtx(); ContextService.getInstance().bindExtensionContext(ec);
    await ContextService.getInstance().setIndexWorkspaceRoot(chosen);
    expect(ContextService.getInstance().getIndexWorkspaceRoot()).toBe(chosen);
    const ctx = await ContextService.getInstance().getContext(); expect(ctx.getWorkspaceRoot()).toBe(chosen);
  });
  it("passes IDE context into raw searches", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-")); vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }]; ContextService.getInstance().bindExtensionContext(extCtx());
    vscode.window.activeTextEditor = { document: { uri: vscode.Uri.file(path.join(root, "src/a.ts")), getText: () => "selected" }, selection: { isEmpty: false } };
    vscode.window.visibleTextEditors = [vscode.window.activeTextEditor];
    await ContextService.getInstance().searchRaw("q");
    expect(created[0].searchRaw.mock.calls[0][2]).toMatchObject({ activePath: "src/a.ts", openPaths: ["src/a.ts"], contextText: "selected" });
  });
});

/** A semantic index on disk, as the core or the CLI left it. */
async function semanticIndex(root: string, embeddingModel: string, dimension: number): Promise<void> {
  const store = new SqliteStore(path.join(root, ".open-context"), dimension, { embeddingModel });
  await store.initialize();
  store.add({ id: "a", path: "a.ts", startLine: 1, endLine: 1, contents: "const a = 1", vector: Array(dimension).fill(0.1) });
  store.close();
}

describe("when the embedding provider can't be used", () => {
  const open = (settings: [string, any][], secrets: Record<string, string> = {}) => {
    vscode.workspace._config = new Map(settings);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-")); vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    const ec = extCtx(); for (const [k, v] of Object.entries(secrets)) void ec.secrets.store(k, v);
    const svc = ContextService.getInstance(); svc.bindExtensionContext(ec);
    return { svc, root };
  };

  it("searches by keyword with no settings and no key, and says why", async () => {
    const { svc } = open([]);
    const status = await svc.getStatus();
    expect(created[0].config).toMatchObject({ keywordOnly: "fallback", embedding: { provider: "voyage" } });
    expect(status).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "no-key", provider: "voyage" } });
    expect(status.degradedReason).toBe("Keyword-only (BM25) search: no Voyage API key is set.");
  });

  it("uses the key when there is one", async () => {
    const { svc } = open([["embedding.provider", "openai"]], { "openContext.embedding.apiKey": "sk-proj-test" });
    expect((await svc.getStatus()).searchMode).toBe("hybrid");
    expect(created[0].config.keywordOnly).toBeUndefined();
  });

  it.each([["voyage", "VOYAGE_API_KEY"], ["openai", "OPENAI_API_KEY"]])("takes a %s key from %s", async (provider, name) => {
    vi.stubEnv(name, "from-the-environment");
    const { svc } = open([["embedding.provider", provider]]);
    expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid" });
    expect(created[0].config.keywordOnly).toBeUndefined();
    // The other provider's variable is not a key for this one.
    await svc.dispose();
    vscode.workspace._config = new Map([["embedding.provider", provider === "voyage" ? "openai" : "voyage"]]);
    expect((await svc.getStatus()).keywordReason).toMatchObject({ kind: "no-key" });
  });

  it("falls back to keywords for `local` when the package is there but its model does not load", async () => {
    vi.mocked(checkLocalEmbeddings).mockResolvedValue({ kind: "local-failed", error: "no network" });
    const { svc } = open([["embedding.provider", "local"]]);
    expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "local-failed" }, degradedReason: expect.stringContaining("no network") });
    expect(created[0].config.keywordOnly).toBe("fallback");
  });

  it("falls back to keywords while Ollama is off, and moves up when it is back", async () => {
    vi.mocked(checkOllama).mockResolvedValue({ kind: "ollama-off", model: "nomic-embed-text" });
    const { svc } = open([["embedding.provider", "ollama"]]);
    expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "ollama-off" } });
    expect(created[0].config.keywordOnly).toBe("fallback");

    expect(await svc.closeForSemanticRun()).toBe(false);
    expect(created).toHaveLength(1); // still open: a turn may be using it
    vi.mocked(checkOllama).mockResolvedValue({ kind: "ollama-no-model", model: "nomic-embed-text" });
    expect(await svc.closeForSemanticRun()).toBe(false);
    expect((await svc.getStatus()).keywordReason).toMatchObject({ kind: "ollama-no-model" });
    vi.mocked(checkOllama).mockResolvedValue(undefined);
    expect(await svc.closeForSemanticRun()).toBe(true);
    expect((await svc.getStatus()).searchMode).toBe("hybrid");
  });

  it("opens Ollama's own index without asking whether Ollama runs", async () => {
    vi.mocked(checkOllama).mockResolvedValue({ kind: "ollama-off", model: "nomic-embed-text" });
    const { svc, root } = open([["embedding.provider", "ollama"]]);
    await semanticIndex(root, "ollama:nomic-embed-text", 768);
    expect((await svc.getStatus()).searchMode).toBe("hybrid");
    expect(checkOllama).not.toHaveBeenCalled();
  });

  it("builds an empty keyword index on the first search, once, and tells the window", async () => {
    indexIsEmpty = true;
    const { svc } = open([]);
    const built = vi.fn(); svc.onKeywordIndexBuilt(built);
    await svc.getStatus(); // opening alone, as the watcher does, indexes nothing
    expect(created[0].incrementalIndex).not.toHaveBeenCalled();
    await Promise.all([svc.searchRaw("a"), svc.search("b"), svc.searchable()]);
    await svc.searchRaw("c");
    expect(created[0].incrementalIndex).toHaveBeenCalledTimes(1);
    expect(built).toHaveBeenCalledTimes(1);
  });

  it("never starts an index run that costs money because of a search", async () => {
    indexIsEmpty = true;
    const { svc } = open([], { "openContext.embedding.apiKey": "pa-test" });
    // "No results" would read as "no such code".
    await expect(svc.searchRaw("a")).rejects.toThrow(/not indexed yet.*Index Workspace/);
    expect(created[0].incrementalIndex).not.toHaveBeenCalled();
  });

  it("falls back to keywords for `local` without the package, and checks once per open store", async () => {
    vi.mocked(checkLocalEmbeddings).mockClear().mockResolvedValue({ kind: "local-missing" });
    const { svc } = open([["embedding.provider", "local"]]);
    const status = await svc.getStatus();
    await svc.getWorkspaceConfig();
    expect(created[0].config).toMatchObject({ keywordOnly: "fallback", embedding: { provider: "local" } });
    expect(status.keywordReason).toEqual({ kind: "local-missing" });
    expect(status.degradedReason).toContain("@huggingface/transformers");
    expect(checkLocalEmbeddings).toHaveBeenCalledTimes(1);

    // Installed since: a reopened store checks again.
    vi.mocked(checkLocalEmbeddings).mockResolvedValue(undefined);
    await svc.dispose();
    expect((await svc.getStatus()).searchMode).toBe("hybrid");
  });

  it("keeps a semantic index it can't use, searches a keyword one, and catches up once there is a key", async () => {
    semanticIndexOnDisk = true;
    const { svc, root } = open([]);
    await semanticIndex(root, "voyage:voyage-code-3", 1024);
    const status = await svc.getStatus();
    expect(status).toMatchObject({ searchMode: "keyword-only", keptIndex: { builtWith: "voyage:voyage-code-3" } });
    expect(status.keptIndex).not.toHaveProperty("change");
    expect((await svc.getContext()).getStorePath()).toBe(path.join(root, ".open-context", "keyword"));
    expect((await svc.getIndexHealthReport()).index.storeDir).toBe(path.join(root, ".open-context", "keyword"));
    await svc.indexWorkspace();

    // The semantic index missed every change made meanwhile.
    expect(await svc.setEmbeddingApiKey("pa-test")).toBe(true);
    expect((await svc.getContext()).getStorePath()).toBe(path.join(root, ".open-context"));
    expect((await svc.getStatus()).keptIndex).toBeUndefined();
  });

  it("looks for a key saved in another window when an index run is asked for", async () => {
    const { svc } = open([]);
    await svc.getStatus();
    expect(await svc.closeForSemanticRun()).toBe(false); // there is still none
    expect(created).toHaveLength(1);
    vi.stubEnv("VOYAGE_API_KEY", "found-now");
    expect(await svc.closeForSemanticRun()).toBe(true);
    expect((await svc.getStatus()).searchMode).toBe("hybrid");
  });

  it.each([[true, true], [false, false]])("catches a kept index up by itself with indexOnStartup %s: %s", async (indexOnStartup, rebuilds) => {
    semanticIndexOnDisk = true;
    const { svc, root } = open([["indexOnStartup", indexOnStartup]]);
    await svc.clearIndexWorkspaceRoot();
    await semanticIndex(root, "voyage:voyage-code-3", 1024);
    expect((await svc.getStatus()).keptIndex).toBeDefined();
    await svc.dispose(); // as for a setting that changes
    expect(svc.needsRebuild((await svc.getStatus()).indexedFiles)).toBe(rebuilds);
  });

  it("says which settings differ from the ones a kept index needs", async () => {
    semanticIndexOnDisk = true;
    const { svc, root } = open([["embedding.provider", "openai"]]);
    await semanticIndex(root, "openai:text-embedding-3-large", 3072);
    expect((await svc.getStatus()).keptIndex).toEqual({
      builtWith: "openai:text-embedding-3-large",
      opensWith: { provider: "openai", model: "text-embedding-3-large" },
      change: { model: "text-embedding-3-large" },
    });
  });
});

describe("a window that indexes only when asked", () => {
  it("goes on with the keyword index it finds, until a run is asked for", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-"));
    const words = new SqliteStore(path.join(root, ".open-context"), 8, { keywordOnly: "fallback" });
    await words.initialize();
    words.add({ id: "a", path: "a.ts", startLine: 1, endLine: 1, contents: "const a = 1" } as any);
    words.close();
    vscode.workspace._config = new Map<string, any>([["embedding.provider", "ollama"], ["indexOnStartup", false]]);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    const svc = ContextService.getInstance(); svc.bindExtensionContext(extCtx()); await svc.clearIndexWorkspaceRoot();
    expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "not-built" }, degradedReason: expect.stringContaining("not built yet") });
    expect(created[0].config.keywordOnly).toBe("fallback");

    // Another setting changes: the store is opened again, and nothing is built.
    await svc.dispose();
    expect(await svc.getStatus()).toMatchObject({ keywordReason: { kind: "not-built" } });
    expect(created[1].config.keywordOnly).toBe("fallback");
    expect(svc.needsRebuild(1)).toBe(false);

    expect(await svc.closeForSemanticRun()).toBe(true);
    await svc.indexWorkspace();
    expect(created[2].config.keywordOnly).toBeUndefined();

    // One that indexes on startup is about to build the semantic one.
    await svc.clearIndexWorkspaceRoot();
    vscode.workspace._config.set("indexOnStartup", true);
    expect((await svc.getStatus()).searchMode).toBe("hybrid");
  });
});

describe("an index run that the user asks for", () => {
  it.each([
    ["goes over every file of an index that an older version made", true, false, true, "indexWorkspace"],
    ["looks only at what changed in one that has it all", true, false, false, "incrementalIndex"],
    // A run that failed for some files would otherwise start from nothing again.
    ["fills an empty one step by step", true, true, true, "incrementalIndex"],
    ["does what a run of the extension's own does not", false, false, true, "incrementalIndex"],
  ] as const)("%s", async (_, asked, empty, old, how) => {
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-"))) }];
    const svc = ContextService.getInstance(); svc.bindExtensionContext(extCtx());
    indexIsEmpty = empty; madeByOlderVersion = old;
    await svc.indexWorkspace(undefined, undefined, asked);
    for (const run of ["indexWorkspace", "incrementalIndex"]) expect(created[0][run]).toHaveBeenCalledTimes(run === how ? 1 : 0);
  });
});

describe("a new embedding key in a window that indexes only when asked", () => {
  it("rebuilds an index that got its files after the only run", async () => {
    vscode.workspace._config = new Map<string, any>([["indexOnStartup", false]]);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-"))) }];
    const svc = ContextService.getInstance(); svc.bindExtensionContext(extCtx()); await svc.clearIndexWorkspaceRoot();
    indexIsEmpty = true;
    await svc.getStatus();
    let files = 0;
    const status = created[0].getStatus();
    created[0].getStatus = () => ({ ...status, indexedFiles: files });
    await svc.searchable(); // goes over an empty folder
    expect(created[0].incrementalIndex).toHaveBeenCalledTimes(1);
    files = 3; // and then the watcher adds some
    expect(await svc.setEmbeddingApiKey("pa-test")).toBe(true);
  });
});

describe("an index that another process has rebuilt", () => {
  const start = async (settings: [string, any][] = []) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-"));
    vscode.workspace._config = new Map<string, any>(settings);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    vi.stubEnv("VOYAGE_API_KEY", "dummy");
    const svc = ContextService.getInstance(); svc.bindExtensionContext(extCtx()); await svc.clearIndexWorkspaceRoot();
    await semanticIndex(root, "voyage:voyage-code-3", 1024);
    await svc.getContext();
    return { svc, root };
  };
  const refused = "The index was rebuilt by another process, such as oce index. Nothing was written. Restart this one to use the new index.";
  /** From now on this store is not the one on disk. */
  const replace = (ctx: any) => { ctx.getStore = () => ({ getMetaValue: () => "main", wasReplaced: () => true, isReplacementUnfinished: () => false }); };

  it.each(["throws", "returns failed files"])("runs again on the new one when a run %s", async how => {
    const { svc } = await start();
    created[0].incrementalIndex = vi.fn(async () => {
      replace(created[0]);
      if (how === "throws") throw new Error(refused);
      return { indexedFiles: 0, totalChunks: 0, failed: ["a.ts"], failedReason: refused };
    });
    const generation = svc.getContextGeneration();
    await expect(svc.indexWorkspace()).rejects.toMatchObject({ name: "IndexRunInterruptedError" });
    // What tells the index command to schedule another run.
    expect(svc.getContextGeneration()).not.toBe(generation);
    expect(svc.indexRunSinceReopen()).toBe(false);
    expect(created[0].close).toHaveBeenCalledTimes(1);
    await svc.indexWorkspace();
    expect(created).toHaveLength(2);
    expect(created[1].incrementalIndex).toHaveBeenCalledTimes(1);
  });

  it("is looked for before a search and before a run", async () => {
    const { svc } = await start([["indexOnStartup", false]]);
    replace(created[0]);
    await svc.searchRaw("a");
    expect(created[0].searchRaw).not.toHaveBeenCalled();
    replace(created[1]);
    await svc.indexWorkspace();
    expect(created[1].incrementalIndex).not.toHaveBeenCalled();
    expect(created[2].incrementalIndex).toHaveBeenCalledTimes(1);
    await svc.searchRaw("b");
    expect(created).toHaveLength(3);
  });

  it.each([[true], [false]])("gives way to a new embedding key, noticed before: %s", async noticed => {
    const { svc, root } = await start([["indexOnStartup", false]]);
    fs.rmSync(path.join(root, ".open-context"), { recursive: true });
    const words = new SqliteStore(path.join(root, ".open-context"), 8, { keywordOnly: "explicit" });
    await words.initialize();
    words.add({ id: "a", path: "a.ts", startLine: 1, endLine: 1, contents: "const a = 1" } as any);
    words.close();
    replace(created[0]);
    if (noticed) {
      await svc.searchRaw("a");
      expect((await svc.getStatus()).keywordReason).toEqual({ kind: "rebuilt" });
    }
    indexIsEmpty = true; // as the semantic one is when it opens
    expect(await svc.setEmbeddingApiKey("pa-test")).toBe(true);
    expect((await svc.getStatus()).searchMode).toBe("hybrid");
  });

  it("gets a change that the old one refused, once, and the watcher goes on", async () => {
    const { svc } = await start();
    await svc.startWatching();
    const watcher = (svc as any)._watcher;
    const change = [{ path: "b.ts", contents: "const b = 2" }];
    created[0].addFiles.mockImplementation(async () => { replace(created[0]); throw new Error(refused); });
    await watcher.ctx.addFiles(change);
    expect(created).toHaveLength(2);
    expect(created[0].addFiles).toHaveBeenCalledTimes(1);
    expect(created[1].addFiles).toHaveBeenCalledTimes(1);
    expect(created[1].addFiles).toHaveBeenCalledWith(change, undefined);
    // The watcher says when it tries again, so that nothing is embedded twice.
    await watcher.ctx.addFiles(change, true);
    expect(created[1].addFiles).toHaveBeenLastCalledWith(change, true);
    expect((svc as any)._watcher).toBe(watcher);
    expect(watcher.stop).not.toHaveBeenCalled();
    // Any other failure is reported, not tried again.
    created[1].addFiles.mockClear().mockRejectedValue(new Error("disk full"));
    await expect(watcher.ctx.addFiles(change)).rejects.toThrow("disk full");
    expect(created[1].addFiles).toHaveBeenCalledTimes(1);
  });
});

describe("other embedding settings", () => {
  it("replace this window's own index, also when the model setting is left over from it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-"));
    vscode.workspace._config = new Map<string, any>([["embedding.provider", "voyage"], ["embedding.model", "voyage-code-3"]]);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    vi.stubEnv("VOYAGE_API_KEY", "made-up");
    const svc = ContextService.getInstance(); svc.bindExtensionContext(extCtx()); await svc.clearIndexWorkspaceRoot();
    await semanticIndex(root, "voyage:voyage-code-3", 1024);
    await svc.getContext();
    vscode.workspace._config.set("embedding.provider", "ollama");
    await svc.dispose();
    expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", embeddingProvider: "ollama", embeddingModel: "nomic-embed-text" });
  });

  it("replace it also when its model was put into the setting while the folder was closed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-"));
    vscode.workspace._config = new Map<string, any>([["embedding.provider", "ollama"]]);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    vi.stubEnv("VOYAGE_API_KEY", "made-up");
    const svc = ContextService.getInstance(); svc.bindExtensionContext(extCtx()); await svc.clearIndexWorkspaceRoot();
    await semanticIndex(root, "ollama:nomic-embed-text", 768);
    await svc.getContext();
    await svc.dispose();
    vscode.workspace._config.set("embedding.model", "nomic-embed-text");
    vscode.workspace._config.set("embedding.provider", "voyage");
    expect(await svc.getStatus()).toMatchObject({ searchMode: "hybrid", embeddingProvider: "voyage" });
  });
});

describe("an index that another process is building with other settings", () => {
  it("does not promise semantic search for a key that is saved meanwhile", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-"));
    vscode.workspace._config = new Map<string, any>([]);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    const svc = ContextService.getInstance(); svc.bindExtensionContext(extCtx()); await svc.clearIndexWorkspaceRoot();
    await semanticIndex(root, "ollama:nomic-embed-text", 768);
    busy = true;
    expect(await svc.setEmbeddingApiKey("pa-test")).toBe(false);
    expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "rebuilt" }, keptIndex: { builtWith: "ollama:nomic-embed-text" } });
    await vi.waitFor(() => expect((svc as any)._watcher).not.toBeNull());
    // Nor does anything but the user bring it about later.
    busy = false;
    await svc.dispose();
    await svc.searchRaw("a");
    expect((await svc.getStatus()).searchMode).toBe("keyword-only");
    expect(await svc.closeForSemanticRun()).toBe(true);
    expect((await svc.getStatus()).searchMode).toBe("hybrid");
  });

  it("does not promise it either in a window that has files to index again", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-"));
    vscode.workspace._config = new Map<string, any>([]);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    const svc = ContextService.getInstance(); svc.bindExtensionContext(extCtx()); await svc.clearIndexWorkspaceRoot();
    await semanticIndex(root, "ollama:nomic-embed-text", 768);
    busy = true;
    await svc.indexWorkspace(); // by keyword, as long as there is no key
    const changed = vi.fn(); svc.onEmbeddingKeyChanged(changed);
    expect(await svc.setEmbeddingApiKey("pa-test")).toBe(false);
    // There is a run to come, but it goes to the keyword index.
    expect(changed).toHaveBeenCalledWith({ hasKey: true, rebuild: true });
    expect(await svc.getStatus()).toMatchObject({ searchMode: "keyword-only", keywordReason: { kind: "rebuilt" } });
    // Once the other process is done, the same key does bring it about.
    busy = false;
    expect(await svc.setEmbeddingApiKey("pa-test")).toBe(true);
    expect((await svc.getStatus()).searchMode).toBe("hybrid");
  });
});

it("leaves the index of another folder as it is when it searches there too", async () => {
  const [mine, other] = ["mine", "other"].map(name => fs.mkdtempSync(path.join(os.tmpdir(), `oce-${name}-`)));
  vscode.workspace._config = new Map<string, any>([["embedding.provider", "ollama"]]);
  vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(mine) }];
  const svc = ContextService.getInstance(); svc.bindExtensionContext(extCtx()); await svc.clearIndexWorkspaceRoot();
  await semanticIndex(other, "ollama:another-model", 768);
  await svc.multiRepoSearch("a", [other]);
  expect(created.map(ctx => ctx.getStorePath())).toEqual([path.join(other, ".open-context", "keyword")]);
});

describe("a key belongs to one provider", () => {
  const start = (settings: [string, any][], secrets: Record<string, string> = {}) => {
    vscode.workspace._config = new Map(settings);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(fs.mkdtempSync(path.join(os.tmpdir(), "oce-ctx-"))) }];
    const ec = extCtx(); for (const [k, v] of Object.entries(secrets)) void ec.secrets.store(k, v);
    const svc = ContextService.getInstance(); svc.bindExtensionContext(ec);
    return { svc, ec };
  };
  /** The same, with the settings in the user's own file. */
  const real = vscode.workspace.getConfiguration;
  afterEach(() => { vscode.workspace.getConfiguration = real; });
  const user = (...args: Parameters<typeof start>) => {
    vscode.workspace.getConfiguration = () => ({ ...real(), inspect: (k: string) => ({ globalValue: vscode.workspace._config.get(k) }) });
    return start(...args);
  };

  it("keeps the agent key saved by an earlier version for the provider it was used with", async () => {
    const { svc } = user([["llm.provider", "anthropic"]], { "openContext.llm.apiKey": "old-key", "openContext.llm.apiKey.google": "google-key" });
    await svc.noteKeyOwners();
    vscode.workspace._config.set("llm.provider", "openai");
    expect(await svc.getLLMApiKey("anthropic")).toBe("old-key");
    expect(await svc.getLLMApiKey("openai")).toBeUndefined();
    expect(await svc.getLLMApiKey("google")).toBe("google-key");

    // Clearing Anthropic's key clears the old one too; it does not come back.
    await svc.setLLMApiKey("sk-new", "openai");
    await svc.setLLMApiKey("", "anthropic");
    expect(await svc.getLLMApiKey("anthropic")).toBeUndefined();
    expect(await svc.getLLMApiKey("openai")).toBe("sk-new");
  });

  it("does the same for the embedding key, and falls back to keywords for a provider without one", async () => {
    const { svc } = user([["embedding.provider", "voyage"]], { "openContext.embedding.apiKey": "old-voyage" });
    await svc.noteKeyOwners();
    expect((await svc.getWorkspaceConfig()).embedding.apiKey).toBe("old-voyage");

    vscode.workspace._config.set("embedding.provider", "openai");
    await svc.dispose();
    const { embedding } = await svc.getWorkspaceConfig();
    expect(embedding).toMatchObject({ provider: "openai", apiKey: undefined });
    expect((await svc.getStatus()).keywordReason).toEqual({ kind: "no-key", provider: "openai" });

    await svc.setEmbeddingApiKey("new-openai");
    expect((await svc.getWorkspaceConfig()).embedding.apiKey).toBe("new-openai");
    vscode.workspace._config.set("embedding.provider", "voyage");
    expect((await svc.getWorkspaceConfig()).embedding.apiKey).toBe("old-voyage");
  });

  it("treats a key in the settings the same way, until another one is put there", async () => {
    const { svc } = user([["llm.provider", "openai"], ["llm.apiKey", "from-settings"]]);
    await svc.noteKeyOwners();
    vscode.workspace._config.set("llm.provider", "anthropic");
    await svc.noteKeyOwners();
    expect(await svc.getLLMApiKey("anthropic")).toBeUndefined();
    expect(await svc.getLLMApiKey("openai")).toBe("from-settings");
    vscode.workspace._config.set("llm.apiKey", "another");
    await svc.noteKeyOwners();
    expect(await svc.getLLMApiKey("anthropic")).toBe("another");
    expect(await svc.getLLMApiKey("openai")).toBeUndefined();
  });

  it("does not let the first folder opened decide whose key it is", async () => {
    const { svc } = start([["embedding.provider", "openai"], ["llm.provider", "anthropic"]], { "openContext.embedding.apiKey": "mine", "openContext.llm.apiKey": "mine" });
    expect(await svc.getEmbeddingApiKey()).toBeUndefined();
    expect(await svc.getLLMApiKey("anthropic")).toBeUndefined();
    expect(await svc.getLLMApiKey("openai")).toBe("mine");
    vscode.workspace._config.set("embedding.provider", "voyage");
    expect(await svc.getEmbeddingApiKey()).toBe("mine");
  });

  it("goes by what the key looks like when the selected provider did not use it", async () => {
    // Ollama is selected now, and takes none.
    const { svc } = user([["embedding.provider", "ollama"], ["llm.provider", "ollama"]], { "openContext.embedding.apiKey": "pa-1", "openContext.llm.apiKey": "sk-proj-1" });
    expect(await svc.getLLMApiKey("ollama")).toBeUndefined();
    expect(await svc.getLLMApiKey("openai")).toBe("sk-proj-1");
    vscode.workspace._config.set("embedding.provider", "voyage");
    expect(await svc.getEmbeddingApiKey()).toBe("pa-1");

    // OpenAI is selected now, and has its own.
    const own = { "openContext.llm.apiKey.openai": "sk-proj-2" };
    const { svc: other } = user([["llm.provider", "openai"]], { "openContext.llm.apiKey": "sk-ant-1", ...own });
    expect(await other.getLLMApiKey("anthropic")).toBe("sk-ant-1");
    expect(await other.getLLMApiKey("openai")).toBe("sk-proj-2");

    // A custom server's key may look like any other.
    const { svc: custom } = user([["llm.provider", "custom"]], { "openContext.llm.apiKey": "sk-ant-1" });
    expect(await custom.getLLMApiKey("custom")).toBe("sk-ant-1");
    expect(await custom.getLLMApiKey("anthropic")).toBeUndefined();
  });

  it.each([
    ["anthropic", "sk-1234"], ["google", "sk-1234"], ["ollama", "sk-1234"], ["openai", "sk-or-v1-1"],
  ])("leaves a gateway's key with %s", async (provider, key) => {
    const { svc } = user([["llm.provider", provider], ["llm.baseUrl", "https://gateway.test/v1"]], { "openContext.llm.apiKey": key });
    expect(await svc.getLLMApiKey(provider)).toBe(key);
    vscode.workspace._config = new Map([["llm.provider", "openai"]]);
    expect(await svc.getLLMApiKey(provider === "openai" ? "custom" : "openai")).toBeUndefined();
  });

  it("leaves a hosted provider's key with that one when Ollama has an address", async () => {
    for (const [key, owner] of [["sk-ant-1", "anthropic"], ["sk-proj-1", "openai"], ["AIza1", "google"]]) {
      const { svc } = user([["llm.provider", "ollama"], ["llm.baseUrl", "https://gateway.test/v1"]], { "openContext.llm.apiKey": key });
      expect(await svc.getLLMApiKey("ollama")).toBeUndefined();
      expect(await svc.getLLMApiKey(owner)).toBe(key);
    }
  });

  it("never gives the old key to an Ollama on this machine", async () => {
    const old = { "openContext.llm.apiKey": "gateway-key" };
    for (const baseUrl of ["http://localhost:11434/v1", "http://127.0.0.1:1234/v1", "http://[::1]:8080"]) {
      const { svc } = user([["llm.provider", "ollama"], ["llm.baseUrl", baseUrl]], old);
      expect(await svc.getLLMApiKey("ollama")).toBeUndefined();
    }
    // Nor when the gateway it belongs to is no longer the address, or not used.
    const gateway = "https://gateway.test/v1";
    const { svc } = user([["llm.provider", "ollama"], ["llm.baseUrl", gateway]], old);
    expect(await svc.getLLMApiKey("ollama")).toBe("gateway-key");
    await svc.setUsesAddress("ollama", gateway, false);
    expect(await svc.getLLMApiKey("ollama")).toBeUndefined();
    await svc.setUsesAddress("ollama", gateway, true);
    expect(await svc.getLLMApiKey("ollama")).toBe("gateway-key");
    vscode.workspace._config.set("llm.baseUrl", "http://localhost:11434/v1");
    expect(await svc.getLLMApiKey("ollama")).toBeUndefined();
    // One saved for Ollama itself is another matter.
    await svc.setLLMApiKey("for-ollama", "ollama");
    expect(await svc.getLLMApiKey("ollama")).toBe("for-ollama");
  });

  it.each(["gsk_groq123", "sk-litellm-master"])("gives %s to nobody when Ollama on this machine is selected", async key => {
    // One in SecretStorage, or in the settings.
    for (const [settings, secrets] of [[[], { "openContext.llm.apiKey": key }], [[["llm.apiKey", key]], {}]] as [[string, any][], Record<string, string>][]) {
      const { svc } = user([["llm.provider", "ollama"], ...settings], secrets);
      await svc.noteKeyOwners();
      for (const provider of ["openai", "anthropic", "google", "custom"]) {
        vscode.workspace._config.set("llm.provider", provider);
        await svc.noteKeyOwners();
        expect(await svc.hasLLMApiKey(provider)).toBe(false);
      }
    }
  });

  it.each(["ollama", "local"])("gives an embedding key that says nothing to nobody when %s is selected", async provider => {
    const { svc } = user([["embedding.provider", provider]], { "openContext.embedding.apiKey": "some-key" });
    await svc.noteKeyOwners();
    for (const other of ["voyage", "openai"]) {
      vscode.workspace._config.set("embedding.provider", other);
      await svc.noteKeyOwners();
      expect(await svc.hasEmbeddingApiKey()).toBe(false);
    }
  });

  it("notes the owner of a key as soon as it is put in the settings", async () => {
    const { svc, ec } = user([["llm.provider", "openai"]]);
    await svc.noteKeyOwners();
    const noted = () => ec.globalState.get("openContext.providerOf.openContext.llm.apiKey setting")?.provider;
    expect(noted()).toBeUndefined();
    vscode.workspace._config.set("llm.apiKey", "typed-for-openai");
    vscode.workspace._fireConfig("openContext.llm");
    await vi.waitFor(() => expect(noted()).toBe("openai"));
    vscode.workspace._config.set("llm.provider", "anthropic");
    expect(await svc.getLLMApiKey("anthropic")).toBeUndefined();
  });

  it("goes by the provider selected when the key was looked at, not a moment later", async () => {
    const { svc } = user([["llm.provider", "openai"]], { "openContext.llm.apiKey": "old-key" });
    const noted = svc.noteKeyOwners();
    vscode.workspace._config.set("llm.provider", "anthropic");
    await noted;
    expect(await svc.getLLMApiKey("anthropic")).toBeUndefined();
    expect(await svc.getLLMApiKey("openai")).toBe("old-key");
  });

  it("does not save an embedding key for a provider that takes none", async () => {
    const { svc, ec } = start([["embedding.provider", "ollama"]]);
    vscode.window._messages.length = 0;
    await handleConfigMessage({ type: "saveEmbeddingKey", apiKey: "pa-test" });
    expect(vscode.window._messages[0].message).toContain("nothing was saved");
    expect(await ec.secrets.get("openContext.embedding.apiKey.ollama")).toBeUndefined();
    expect(await svc.hasEmbeddingApiKey()).toBe(false);
  });
});
