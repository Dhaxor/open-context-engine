import * as vscode from "vscode";
import * as path from "path";
import { chooseAddress } from "./trace/agent-settings";
import { ContextService, type ContextStatus } from "./services/ContextService";
import { explainKeywordSearch, keywordNotice, noEmbeddingKeyNeeded, providerLabel, takesEmbeddingKey } from "./shared/embedding-messages";
import { llmProviderLabel } from "./shared/model-settings";
import { AgentView } from "./trace/AgentView";
import { TraceHost } from "./trace/TraceHost";
import { TracePanel } from "./trace/TracePanel";
import { SessionNotifier } from "./trace/SessionNotifier";
import {
    FIX_COMMAND, FixCodeActionProvider, TerminalFailures, diagnosticAtCursor, diagnosticPrompt, terminalPrompt, terminalSelection,
    type DiagnosticInfo, type FixPrompt,
} from "./trace/fix-with-agent";
import { MCP_CLIENTS, applyInstall, onPath, planInstall, serverCommand } from "../../src/cli/mcp-install";
import { IndexedFilesProvider } from "./providers/IndexedFilesProvider";
import { SearchProvider } from "./providers/SearchProvider";
import { IndexHealthPanel } from "./health/IndexHealthPanel";
import { RetrievalDebugPanel } from "./health/RetrievalDebugPanel";
import { SettingsPanel } from "./settings/SettingsPanel";
import { EditReviewService } from "./services/EditReviewService";
import { ensureNativeBinding } from "./services/NativeBindingSelector";
import { SearchResult } from "../../src/core/types";
import { classifyNativeBindingError } from "../../src/core/native-binding-error";

let statusBarItem: vscode.StatusBarItem;
let outputChannel: vscode.OutputChannel | undefined;

/** Settings the store is built from (ContextService.getConfigForPath, the watcher). */
const STORE_SETTINGS = [
    "openContext.embedding",
    "openContext.search",
    "openContext.chunkSize",
    "openContext.chunkOverlap",
    "openContext.autoIndex",
];

/** Tells the index command that the extension runs it, not the user. */
const SCHEDULED = "scheduled";

/** Show the user a real, actionable error for any failure that initializes the
 *  native SQLite binding (NMV mismatch, glibc skew, wrong arch, etc.). Until
 *  v0.1.1 the startup-index catch site swallowed these with a console.error
 *  the user could never see, which is why "indexing silently failed" was the
 *  first-run experience for paying customers on mismatched VS Code builds. */
function reportIndexingError(err: unknown): void {
  const diag = classifyNativeBindingError(err);
  outputChannel?.appendLine("");
  outputChannel?.appendLine(`[${new Date().toISOString()}] ${diag.title}`);
  outputChannel?.appendLine(diag.raw);
  if (!diag.recognized) {
    // Not a native-binding failure the classifier knows, so its generic title
    // ("failed to load native SQLite binding") would misdiagnose it. Say what
    // actually failed.
    const reason = (err instanceof Error ? err.message : String(err)).split("\n")[0];
    vscode.window.showErrorMessage(`Open Context Engine: indexing failed — ${reason}`, "Open Output").then((pick) => {
      if (pick === "Open Output") outputChannel?.show(true);
    });
    return;
  }
  vscode.window.showErrorMessage(diag.title + " — " + diag.message, "Open Output", "Open Releases").then((pick) => {
    if (pick === "Open Output") outputChannel?.show(true);
    else if (pick === "Open Releases") vscode.env.openExternal(vscode.Uri.parse("https://github.com/Dhaxor/open-context-engine/releases"));
  });
}

export async function activate(context: vscode.ExtensionContext): Promise<E2EHandles | undefined> {
    outputChannel = vscode.window.createOutputChannel("Open Context Engine");
    context.subscriptions.push(outputChannel);

    // Prove the native SQLite binding loads before anything can touch the
    // store: one Node-API binary serves every Electron ABI, so a failure here
    // is the host (musl, old glibc, wrong arch), and it deserves a clear error.
    const binding = ensureNativeBinding();
    outputChannel.appendLine(`[${new Date().toISOString()}] native binding: ${binding.detail} (ABI ${binding.abi})`);
    // The loader's own error (dlopen text, .node path, stack): what anyone
    // debugging an inert extension actually needs.
    if (binding.raw) outputChannel.appendLine(binding.raw);
    if (!binding.ok) {
        vscode.window.showErrorMessage(`Open Context Engine cannot start — ${binding.detail}`, "Open Output").then((pick) => {
            if (pick === "Open Output") outputChannel?.show(true);
        });
        return undefined; // Inert rather than broken: no commands that would all fail anyway.
    }

    const svc = ContextService.getInstance();
    svc.bindExtensionContext(context);
    const reviewService = new EditReviewService(async () => (await svc.getContext()).getWorkspaceRoot());
    context.subscriptions.push(reviewService);
    const traceHost = new TraceHost(reviewService, context);
    const agentView = new AgentView(context.extensionUri, traceHost, reviewService);
    // The license plan rides in the host state every agent webview receives.
    SettingsPanel.onLicenseChanged = () => traceHost.notifyStateChanged();
    const treeProvider = new IndexedFilesProvider(context);

    // Background sessions say when they finish or need an approval. "Watching"
    // is either surface showing that session; the sidebar carries the badge.
    const notifier = new SessionNotifier(traceHost, {
        isWatching: id => agentView.isWatching(id) || TracePanel.isWatching(id),
        onDidChangeVisibility: agentView.onDidChangeVisibility,
        setBadge: (n, tooltip) => agentView.setBadge(n, tooltip),
        open: sheet => agentView.open(sheet),
    });

    // "Fix with agent" from where the problem shows: a squiggle, a failed command.
    const terminalFailures = new TerminalFailures();
    const runFix = async (fsPath: string | null, fix: FixPrompt) => {
        try {
            const sessionId = await traceHost.promptFor(fsPath, fix.text, fix.label);
            agentView.open({ sheet: "session", sessionId });
        } catch (err: any) {
            void vscode.window.showWarningMessage(String(err?.message ?? err));
        }
    };

    context.subscriptions.push(
        terminalFailures,
        vscode.languages.registerCodeActionsProvider({ scheme: "file" }, new FixCodeActionProvider(), {
            providedCodeActionKinds: FixCodeActionProvider.kinds,
        }),
        vscode.commands.registerCommand(FIX_COMMAND, async (uri?: vscode.Uri, info?: DiagnosticInfo) => {
            const editor = vscode.window.activeTextEditor;
            const target = uri ?? editor?.document.uri;
            const diagnostic = info ?? (editor ? diagnosticAtCursor(editor) : undefined);
            if (!target || !diagnostic) {
                void vscode.window.showInformationMessage("No error or warning here to fix. Put the cursor on a squiggle, or use the light bulb.");
                return;
            }
            const doc = await vscode.workspace.openTextDocument(target);
            const root = traceHost.workspaceFor(target.fsPath) ?? svc.getIndexWorkspaceRoot();
            const rel = root ? path.relative(root, target.fsPath).replace(/\\/g, "/") : path.basename(target.fsPath);
            await runFix(target.fsPath, diagnosticPrompt({
                relPath: rel.startsWith("..") ? target.fsPath : rel,
                languageId: doc.languageId,
                lines: doc.getText().split(/\r?\n/),
                diagnostic,
            }));
        }),
        vscode.commands.registerCommand("openContext.fixLastCommand", async () => {
            const failure = terminalFailures.lastFailure();
            if (!failure) {
                void vscode.window.showInformationMessage("No failed terminal command yet. This needs terminal shell integration (on by default for bash, zsh, fish and PowerShell).");
                return;
            }
            await runFix(failure.cwd ?? null, terminalPrompt({ commandLine: failure.commandLine, exitCode: failure.exitCode, cwd: failure.cwd, output: failure.output() }));
        }),
        // The same index, served to other tools over MCP — `oce mcp install` from the palette.
        vscode.commands.registerCommand("openContext.setUpMcp", async () => {
            const root = svc.getIndexWorkspaceRoot();
            if (!root) { void vscode.window.showInformationMessage("Open a folder first — the MCP server indexes it."); return; }
            const pick = await vscode.window.showQuickPick(
                MCP_CLIENTS.map(c => ({
                    label: c.label,
                    description: c.defaultScope === "project" ? "this project's config" : "its global config, for this project",
                    client: c.id,
                })),
                { title: "Add Open Context to an MCP client", placeHolder: "Which tool should get this codebase's search and memory?" },
            );
            if (!pick) return;
            const installed = onPath("oce");
            try {
                const plan = planInstall({ client: pick.client, workspace: root, server: serverCommand(installed) });
                const { status, file } = applyInstall(plan);
                const where = path.relative(root, file).startsWith("..") ? file : path.relative(root, file);
                const message = `${status === "unchanged" ? "Already set up" : status === "updated" ? "Updated" : "Added Open Context"} in ${where}. Restart ${plan.label} to pick it up.`
                    + (installed ? "" : " It starts with npx; `npm i -g @dhaxor/open-context` makes it start faster.");
                if (await vscode.window.showInformationMessage(message, "Open File") === "Open File") {
                    await vscode.window.showTextDocument(vscode.Uri.file(file));
                }
            } catch (err: any) {
                void vscode.window.showErrorMessage(String(err?.message ?? err));
            }
        }),
        vscode.commands.registerCommand("openContext.fixTerminalSelection", async () => {
            const selection = (await terminalSelection()).trim();
            if (!selection) {
                // Nothing selected: the useful reading is "the thing that just failed".
                await vscode.commands.executeCommand("openContext.fixLastCommand");
                return;
            }
            await runFix(null, terminalPrompt({ output: selection }));
        }),
    );

    context.subscriptions.push(
        traceHost,
        agentView,
        notifier,
        vscode.window.registerWebviewViewProvider(AgentView.viewType, agentView, {
            // Keep the agent DOM (and any in-progress turn) alive when the panel is
            // hidden or moved, instead of tearing it down and losing the conversation.
            webviewOptions: { retainContextWhenHidden: true },
        }),
    );

    const treeView = vscode.window.createTreeView("indexedFiles", {
        treeDataProvider: treeProvider,
        showCollapseAll: true,
    });

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = "openContext.showStatus";
    statusBarItem.text = "$(database) Open Context";
    statusBarItem.show();
    context.subscriptions.push(statusBarItem);

    const refreshStatus = async () => {
        try {
            const s = await svc.getStatus();
            const rootName = path.basename(s.workspaceRoot) || s.workspaceRoot;
            const modeSuffix = s.searchMode === "keyword-only" ? " · keyword-only" : "";
            statusBarItem.text = `$(database) Open Context: ${rootName} · ${s.indexedFiles} files${modeSuffix}`;
            const keywordOnly = s.degradedKind === "keyword_only" ? s.degradedReason : "Keyword-only (BM25) search — sqlite-vec unavailable on this platform.";
            statusBarItem.tooltip = `Open Context index: ${s.workspaceRoot}\n${s.totalChunks} chunks${s.searchMode === "keyword-only" ? `\n${keywordOnly}` : ""}`;
            treeProvider.refresh();
        } catch {}
    };
    // Keyword-only search is announced once; after that the status bar, the
    // settings page and Index Health carry it. `chosen`: the user just picked
    // the provider, so answer even if this was said before.
    const announceKeywordSearch = async (s: ContextStatus, chosen = false) => {
        const flags = ["openContext.keywordOnlyNoticeShown", "openContext.noKeyNoticeShown", "openContext.localNoticeShown", "openContext.ollamaNoticeShown", "openContext.notBuiltNoticeShown", "openContext.rebuiltNoticeShown"];
        if (s.searchMode === "hybrid") {
            // Healthy again — re-arm so a future degraded period gets its one
            // notice instead of being suppressed forever.
            for (const memory of [context.globalState, context.workspaceState]) {
                for (const flag of flags) if (memory.get<boolean>(flag)) await memory.update(flag, undefined);
            }
            return;
        }
        const reason = s.keywordReason;
        const flag = !reason ? flags[0] : reason.kind === "no-key" ? flags[1] : reason.kind.startsWith("local") ? flags[2] : reason.kind === "not-built" ? flags[4] : reason.kind === "rebuilt" ? flags[5] : flags[3];
        // An index of this folder that is kept is this folder's news; the rest is the machine's.
        const memory = s.keptIndex || reason?.kind === "not-built" || reason?.kind === "rebuilt" ? context.workspaceState : context.globalState;
        if (!chosen && memory.get<boolean>(flag)) return;
        if (reason) {
            await memory.update(flag, true);
            outputChannel?.appendLine(`[${new Date().toISOString()}] ${explainKeywordSearch(reason, s.keptIndex)}`);
            const notice = keywordNotice(reason, s.keptIndex);
            const actions = [...new Set([notice.action, "Choose Provider"])];
            vscode.window.showInformationMessage(notice.message, ...actions).then((pick) => {
                if (pick === "Set API Key") void vscode.commands.executeCommand("openContext.setEmbeddingApiKey");
                else if (pick === "Index Workspace") void vscode.commands.executeCommand("openContext.indexWorkspace");
                // A kept index can need its model set as well.
                else if (pick === "Choose Provider") void vscode.commands.executeCommand("workbench.action.openSettings", s.keptIndex ? "openContext.embedding" : "openContext.embedding.provider");
            });
        } else if (s.degradedKind !== "keyword_only") {
            await memory.update(flag, true);
            outputChannel?.appendLine(`[${new Date().toISOString()}] keyword-only mode: ${s.degradedReason ?? "sqlite-vec unavailable"}`);
            vscode.window.showWarningMessage(
                "Open Context: semantic search is unavailable on this platform — running keyword-only (BM25) search. Indexing and search still work.",
                "Open Output",
            ).then((pick) => { if (pick === "Open Output") outputChannel?.show(true); });
        }
    };
    context.subscriptions.push(svc.onReindex((result) => {
        // Watch-mode reindexes are background work — failures shouldn't toast
        // on every save, but they must not be invisible either.
        if (result.failed?.length) {
            outputChannel?.appendLine(`[${new Date().toISOString()}] watch reindex: ${result.failed.length} file(s) failed to embed (will retry on next index). ${result.failedReason ?? ""}`);
        }
        void refreshStatus();
    }));
    context.subscriptions.push(svc.onDidOpenIndex(async ({ rebuilt }) => {
        // Nothing else says it in a window without a startup run, which ends in
        // the same two lines, or when another process rebuilt the index since.
        if (!rebuilt && vscode.workspace.getConfiguration("openContext").get<boolean>("indexOnStartup", true)) return;
        await refreshStatus();
        const s = await svc.getStatus();
        if (s.indexedFiles) await announceKeywordSearch(s);
    }));
    context.subscriptions.push(svc.onKeywordIndexBuilt(async () => {
        await refreshStatus();
        await announceKeywordSearch(await svc.getStatus());
    }));
    // One debounced re-index for every change that reopens the store in a new
    // embedding space. Settling first matters: a second change moments later
    // would close the store under a run the first one started.
    let reindexTimer: ReturnType<typeof setTimeout> | undefined;
    let deactivated = false;
    const scheduleReindex = (wait = 1500) => {
        if (reindexTimer) clearTimeout(reindexTimer);
        if (deactivated) return; // a run that this has stopped gets here afterwards
        reindexTimer = setTimeout(() => {
            reindexTimer = undefined;
            void vscode.commands.executeCommand("openContext.indexWorkspace", SCHEDULED);
        }, wait);
    };
    context.subscriptions.push({ dispose: () => { deactivated = true; if (reindexTimer) clearTimeout(reindexTimer); } });

    context.subscriptions.push(svc.onEmbeddingKeyChanged(({ rebuild }) => {
        // Every key-save path lands here — the command, the settings panel,
        // the chat's key form. A new key reopens the store empty in vector
        // mode (or behind, if it was refused without one); rebuild what this
        // workspace is meant to have. One indexed only by hand, and never
        // indexed, stays that way: nobody asked for a paid index run.
        if (rebuild) scheduleReindex();
        else void refreshStatus();
    }));

    const runIndex = async (
        label: string,
        /** `rebase` is for ops that reopen the store themselves (a new index
         *  root): call it after that reopen so it isn't taken for an
         *  interruption, while a later, external reopen still is. */
        op: (progress: vscode.Progress<{ message?: string }>, token: vscode.CancellationToken, rebase: () => void) => Promise<import("../../src/core/types").IndexingResult | void>,
    ) => {
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: label, cancellable: true },
            async (progress, token) => {
                let generation = svc.getContextGeneration();
                const rebase = () => { generation = svc.getContextGeneration(); };
                try {
                    const result = await op(progress, token, rebase);
                    await refreshStatus();
                    const s = await svc.getStatus();
                    if (result?.failed?.length) {
                        // Partial success: be honest about what didn't make it in,
                        // and that the next index run will retry those files.
                        vscode.window.showWarningMessage(
                            `Indexed ${s.indexedFiles} files, but ${result.failed.length} failed to embed and will be retried on the next index. ${svc.explainError(result.failedReason)}`.trim(),
                        );
                    } else {
                        // After "rebuilt" the user may have to run it again, so say how to go on.
                        const mode = s.keywordReason?.kind === "rebuilt" ? explainKeywordSearch(s.keywordReason, s.keptIndex) : s.degradedReason;
                        vscode.window.showInformationMessage(`Indexed ${path.basename(s.workspaceRoot)}: ${s.indexedFiles} files (${s.totalChunks} chunks)${s.keywordReason ? `. ${mode}` : ""}`);
                    }
                } catch (err: any) {
                    // The run may have rebuilt the store before failing; don't
                    // leave the status bar showing the old count.
                    await refreshStatus();
                    if (err instanceof vscode.CancellationError) return;
                    // The store was reopened under this run (a setting or key
                    // changed). Not a failure to report: run again once things
                    // settle — the debounce folds this into any run the reopen
                    // itself scheduled, and a run already started on the
                    // reopened store covers it.
                    if (svc.getContextGeneration() !== generation) {
                        if (!svc.indexRunSinceReopen()) scheduleReindex();
                        return;
                    }
                    vscode.window.showErrorMessage(`Indexing failed: ${svc.explainError(err)}`);
                }
            },
        );
    };

    context.subscriptions.push(
        vscode.commands.registerCommand("openContext.indexWorkspace", async (by?: unknown) => {
            const asked = by !== SCHEDULED;
            if (!asked && svc.waitsForAnother()) return scheduleReindex(3000);
            await runIndex("Indexing workspace...", async (progress, token, rebase) => {
                if (await svc.closeForSemanticRun(asked)) rebase();
                return svc.indexWorkspace((status, current, total) => {
                    progress.report({ message: total > 0 ? `${status}: ${current}/${total}` : status });
                }, token, asked);
            });
        }),

        vscode.commands.registerCommand("openContext.selectIndexWorkspace", async () => {
            const current = svc.getIndexWorkspaceRoot();
            const picked = await vscode.window.showOpenDialog({
                title: "Select folder to index",
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                openLabel: "Index Folder",
                defaultUri: current ? vscode.Uri.file(current) : undefined,
            });
            const dir = picked?.[0]?.fsPath;
            if (!dir) return;
            await runIndex(`Indexing ${path.basename(dir)}...`, (progress, token, rebase) =>
                svc.indexDirectory(dir, (status, current, total) => {
                    progress.report({ message: total > 0 ? `${status}: ${current}/${total}` : status });
                }, token, rebase),
            );
            traceHost.notifyStateChanged();
        }),

        vscode.commands.registerCommand("openContext.reindexFile", async (uri?: vscode.Uri) => {
            const fileUri = uri ?? vscode.window.activeTextEditor?.document.uri;
            if (!fileUri) return;
            try {
                const ctx = await svc.getContext();
                const root = ctx.getWorkspaceRoot();
                const filePath = path.relative(root, fileUri.fsPath);
                if (!filePath || filePath.startsWith("..") || path.isAbsolute(filePath)) {
                    throw new Error(`Current file is not under the indexed workspace: ${root}`);
                }
                const content = await vscode.workspace.fs.readFile(fileUri);
                const r = await svc.write(index => index.addFiles([{ path: filePath, contents: new TextDecoder().decode(content) }]));
                if (r.failed?.length) {
                    vscode.window.showWarningMessage(`Failed to embed ${filePath}: ${svc.explainError(r.failedReason ?? "embedding error")} — it will be retried on the next index.`);
                } else {
                    vscode.window.showInformationMessage(`Re-indexed: ${filePath}`);
                }
                treeProvider.refresh();
            } catch (err: any) {
                vscode.window.showErrorMessage(`Re-index failed: ${err.message}`);
            }
        }),

        vscode.commands.registerCommand("openContext.removeFromIndex", async (item: any) => {
            const indexedPath = item?.file?.path ?? item?.path;
            if (!indexedPath) return;
            try {
                await svc.write(index => index.removeFromIndex([indexedPath]));
                vscode.window.showInformationMessage(`Removed: ${indexedPath}`);
                treeProvider.refresh();
            } catch (err: any) {
                vscode.window.showErrorMessage(`Remove failed: ${err.message}`);
            }
        }),

        vscode.commands.registerCommand("openContext.searchCodebase", async () => {
            const query = await vscode.window.showInputBox({ prompt: "Search codebase", placeHolder: "Describe what you are looking for..." });
            if (!query) return;
            try {
                const result = await svc.search(query);
                const doc = await vscode.workspace.openTextDocument({ content: result, language: "plaintext" });
                await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
            } catch (err: any) {
                vscode.window.showErrorMessage(`Search failed: ${svc.explainError(err)}`);
            }
        }),

        vscode.commands.registerCommand("openContext.quickSearch", async () => SearchProvider.search()),
        vscode.commands.registerCommand("openContext.openChat", () => agentView.focus()),
        vscode.commands.registerCommand("openContext.clearChat", () => agentView.newConversation()),
        // The guided tour belonged to the old chat UI; the agent's empty state
        // now carries the quick starts it pointed at, so this opens that.
        vscode.commands.registerCommand("openContext.restartTour", () => agentView.focus()),
        vscode.commands.registerCommand("openContext.openTrace", () => TracePanel.show(context.extensionUri, traceHost, reviewService)),
        vscode.commands.registerCommand("openContext.showIndexHealth", () => IndexHealthPanel.show()),
        vscode.commands.registerCommand("openContext.debugRetrieval", () => RetrievalDebugPanel.show()),
        vscode.commands.registerCommand("openContext.openIndexedFile", async (relPath: string, line?: number) => {
            const ctx = await svc.getContext();
            const uri = vscode.Uri.file(path.resolve(ctx.getWorkspaceRoot(), relPath));
            const doc = await vscode.workspace.openTextDocument(uri);
            const ed = await vscode.window.showTextDocument(doc, { preview: false });
            if (line && line > 0) {
                const pos = new vscode.Position(line - 1, 0);
                ed.selection = new vscode.Selection(pos, pos);
                ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
            }
        }),

        vscode.commands.registerCommand("openContext.showStatus", async () => {
            try {
                const s = await svc.getStatus();
                vscode.window.showInformationMessage(`Open Context: ${s.workspaceRoot} | ${s.indexedFiles} files, ${s.totalChunks} chunks | ${s.embeddingProvider}/${s.embeddingModel}${s.searchMode === "keyword-only" ? " | ⚠ keyword-only (BM25) search" : ""} | Last: ${s.lastSynced || "never"}`);
            } catch {
                vscode.window.showInformationMessage("Open Context: Not initialized yet");
            }
        }),

        vscode.commands.registerCommand("openContext.openSettings", () => {
            SettingsPanel.show(context.extensionUri, "model-keys");
        }),

        vscode.commands.registerCommand("openContext.activateLicense", async () => {
            const key = await vscode.window.showInputBox({ prompt: "Paste your Open Context license key", ignoreFocusOut: true });
            if (!key) return;
            const r = svc.activateLicense(key.trim());
            if (r.ok) vscode.window.showInformationMessage(`Activated ${r.status.plan} license.`);
            else vscode.window.showErrorMessage(`Activation failed: ${r.error}`);
            traceHost.notifyStateChanged();
        }),

        // The memory panel in the sidebar: view, correct, forget, add.
        vscode.commands.registerCommand("openContext.showMemories", () => agentView.open({ sheet: "memory" })),
        vscode.commands.registerCommand("openContext.openMemoryFile", async () => {
            // memories.md is the readable twin of memories.json (the source of truth).
            try {
                const ctx = await svc.getContext();
                const memPath = path.join(ctx.getWorkspaceRoot(), ".open-context", "memories.md");
                const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(memPath));
                await vscode.window.showTextDocument(doc, { preview: true });
            } catch {
                vscode.window.showInformationMessage("No memories stored yet for this workspace.");
            }
        }),
        vscode.commands.registerCommand("openContext.rememberSelection", () => {
            const editor = vscode.window.activeTextEditor;
            const selection = editor?.document.getText(editor.selection).trim();
            // Prefilled, not saved: a memory is a sentence the agent will be
            // told is true, so the user gets to word it first.
            agentView.open({ sheet: "memory", ...(selection ? { draft: selection.slice(0, 500) } : {}) });
        }),

        vscode.commands.registerCommand("openContext.clearMemories", async () => {
            const pick = await vscode.window.showWarningMessage(
                "Clear all remembered codebase insights for this workspace?",
                { modal: true },
                "Clear",
            );
            if (pick !== "Clear") return;
            let cleared = traceHost.clearMemories();
            if (cleared === null) {
                // Agent (and its memory) not built this session — clear the file directly.
                try {
                    const ctx = await svc.getContext();
                    const memPath = path.join(ctx.getWorkspaceRoot(), ".open-context", "memories.json");
                    await vscode.workspace.fs.delete(vscode.Uri.file(memPath));
                    cleared = -1;
                } catch { cleared = 0; }
            }
            vscode.window.showInformationMessage(cleared === 0 ? "No memories to clear." : "Memories cleared.");
        }),

        vscode.commands.registerCommand("openContext.undoLastEdit", async () => {
            try {
                const reverted = await reviewService.undoLast();
                if (reverted) {
                    treeProvider.refresh();
                    vscode.window.showInformationMessage(`Reverted agent edit to ${reverted}`);
                } else {
                    vscode.window.showInformationMessage("No agent edits to undo.");
                }
            } catch (err: any) {
                vscode.window.showErrorMessage(`Undo failed: ${err?.message ?? String(err)}`);
            }
        }),

        vscode.commands.registerCommand("openContext.setEmbeddingApiKey", async () => {
            // The key belongs to whichever provider is selected, so name it.
            const provider = vscode.workspace.getConfiguration("openContext").get<string>("embedding.provider", "voyage");
            if (!takesEmbeddingKey(provider)) {
                vscode.window.showInformationMessage(noEmbeddingKeyNeeded(provider));
                return;
            }
            const label = providerLabel(provider);
            const value = await vscode.window.showInputBox({
                prompt: `${label} embedding API key (stored in VS Code SecretStorage). To use another provider, change openContext.embedding.provider first.`,
                password: true,
            });
            if (value === undefined) return;
            // setEmbeddingApiKey fires onEmbeddingKeyChanged, which re-indexes
            // when the workspace is meant to have an index.
            const rebuilding = await svc.setEmbeddingApiKey(value);
            const status = await svc.getStatus().catch(() => undefined);
            vscode.window.showInformationMessage(
                !value ? `${label} embedding API key cleared.`
                    : rebuilding ? `${label} key saved — re-indexing with semantic search.`
                    : status?.totalChunks && !status.keywordReason ? `${label} key saved. Search is semantic now.`
                    : `${label} key saved. Run "Open Context: Index Workspace" to build the index.`,
            );
        }),

        vscode.commands.registerCommand("openContext.setLLMApiKey", async () => {
            const provider = vscode.workspace.getConfiguration("openContext").get<string>("llm.provider", "openai");
            const label = `${llmProviderLabel(provider)} API key`;
            const value = await vscode.window.showInputBox({
                prompt: `Agent: ${label}${provider === "ollama" ? " (usually not needed)" : ""}, stored in VS Code SecretStorage. To use another provider, change openContext.llm.provider first.`,
                password: true,
            });
            if (value === undefined) return;
            await svc.setLLMApiKey(value, provider);
            vscode.window.showInformationMessage(`Agent: ${label} ${value ? "saved" : "cleared"}.`);
        }),

        vscode.commands.registerCommand("openContext.chooseLLMAddress", chooseAddress),

        vscode.commands.registerCommand("openContext.explainWithContext", async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            const selection = editor.document.getText(editor.selection);
            if (!selection) return;
            agentView.compose("Explain this code with context from the codebase:\n\n```\n" + selection + "\n```", true);
        }),

        vscode.commands.registerCommand("openContext.findSimilar", async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            const selection = editor.document.getText(editor.selection);
            if (!selection) return;
            try {
                const ctx = await svc.getContext();
                const results = await svc.searchRaw(selection);
                if (!results.length) { vscode.window.showInformationMessage("No similar code found."); return; }
                const wsRoot = ctx.getWorkspaceRoot();
                const items = results.slice(0, 10).map((r: SearchResult) => ({
                    label: r.chunk.path,
                    description: `${(r.score * 100).toFixed(1)}%`,
                    detail: r.chunk.contents.split("\n").slice(0, 2).join(" ").trim(),
                    result: r,
                }));
                const picked = await vscode.window.showQuickPick(items);
                if (picked) {
                    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(wsRoot, picked.result.chunk.path)));
                    const ed = await vscode.window.showTextDocument(doc);
                    const start = new vscode.Position(picked.result.chunk.startLine - 1, 0);
                    const end = new vscode.Position(picked.result.chunk.endLine, 0);
                    ed.selection = new vscode.Selection(start, end);
                    ed.revealRange(new vscode.Range(start, end));
                }
            } catch (err: any) {
                vscode.window.showErrorMessage(`Search failed: ${svc.explainError(err)}`);
            }
        }),
    );

    const cfg = vscode.workspace.getConfiguration("openContext");
    if (cfg.get<boolean>("indexOnStartup", true)) {
        vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Indexing workspace..." }, async () => {
            const generation = svc.getContextGeneration();
            try {
                const r = await svc.indexWorkspace();
                await refreshStatus();
                await announceKeywordSearch(await svc.getStatus());
                if (r.failed?.length) {
                    outputChannel?.appendLine(`[${new Date().toISOString()}] startup index: ${r.failed.length} file(s) failed to embed (will retry on next index). ${r.failedReason ?? ""}`);
                    vscode.window.showWarningMessage(
                        `Open Context: ${r.failed.length} file(s) failed to embed and will be retried on the next index. ${svc.explainError(r.failedReason)}`.trim(),
                        "Open Output",
                    ).then((pick) => { if (pick === "Open Output") outputChannel?.show(true); });
                }
            } catch (err: any) {
                // A key or setting saved while the first index ran reopened the
                // store under it: not a failure — run it again once settled,
                // unless a run already started on the reopened store.
                if (svc.getContextGeneration() !== generation) {
                    if (!svc.indexRunSinceReopen()) scheduleReindex();
                    return;
                }
                reportIndexingError(err);
            }
        });
    }

    if (cfg.get<boolean>("autoIndex", true)) {
        svc.startWatching().catch((err) => {
            outputChannel?.appendLine(`[${new Date().toISOString()}] watcher failed: ${err?.message ?? String(err)}`);
        });
    }

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(async (e) => {
            // Reopen the store only for settings it is built from. Chat and agent
            // settings are read per turn; reopening for them would close the
            // store under an index in flight — the model & keys form writes
            // llm.* on every save, right beside the key save that starts one.
            if (!STORE_SETTINGS.some((key) => e.affectsConfiguration(key))) return;
            await svc.dispose();
            svc.bindExtensionContext(context);
            // A reopen in a new embedding space (provider, model, key — or a key
            // saved in another window, since SecretStorage is shared, taking
            // effect here) rebuilds the store empty, and the watcher only picks
            // up files as they change. Rebuild it when this workspace is meant to
            // have an index (needsRebuild) — not for one indexed only by hand.
            try {
                const s = await svc.getStatus();
                if (svc.needsRebuild(s.indexedFiles)) scheduleReindex();
                if (e.affectsConfiguration("openContext.embedding.provider") || e.affectsConfiguration("openContext.embedding.model")) await announceKeywordSearch(s, true);
            } catch { /* reported by the index run or the next command */ }
            await refreshStatus();
        }),
    );

    context.subscriptions.push({ dispose: () => svc.dispose() });
    context.subscriptions.push(treeView);

    // The end-to-end suite (test/e2e) drives the agent through the same host
    // the sidebar uses. Not an API: it exists only when that suite launched
    // this window, so no other extension can steer the agent through it.
    if (process.env.OCE_E2E === "1") return { traceHost, agentView } satisfies E2EHandles;
    return undefined;
}

/** What `activate` hands the end-to-end suite (only under OCE_E2E=1). */
export interface E2EHandles { traceHost: TraceHost; agentView: AgentView }

export function deactivate(): void {
    ContextService.getInstance().dispose().catch(() => {});
    statusBarItem?.dispose();
}
