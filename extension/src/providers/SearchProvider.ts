import * as vscode from "vscode";
import { ContextService } from "../services/ContextService";

export class SearchProvider {
    public static async search(): Promise<void> {
        const query = await vscode.window.showInputBox({
            prompt: "Search codebase",
            placeHolder: "Describe what you are looking for...",
        });
        if (!query) return;

        const svc = ContextService.getInstance();
        try {
            const { finalResults: results, keywordOnlyReason } = await svc.searchDebug(query);
            if (!results.length) {
                vscode.window.showInformationMessage("No results found.");
                return;
            }

            const items = results.slice(0, 15).map((r: any) => ({
                label: r.chunk.path,
                description: "L" + r.chunk.startLine + "-" + r.chunk.endLine + " (" + (r.score * 100).toFixed(1) + "%)",
                detail: r.chunk.contents.split("\n").slice(0, 3).join("  ").trim(),
            }));

            await vscode.window.showQuickPick(items, {
                title: keywordOnlyReason ? "Search Results (keywords only)" : "Search Results",
                placeHolder: keywordOnlyReason && `Embeddings did not work: ${svc.explainError(keywordOnlyReason)}`,
            });
        } catch (err: any) {
            vscode.window.showErrorMessage("Search failed: " + svc.explainError(err));
        }
    }
}
