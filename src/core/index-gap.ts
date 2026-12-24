import type { OpenContext } from "./context";

/**
 * What a tool must say when the index does not cover the workspace, or null
 * when it does. Without it an agent reads "nothing found" as "does not exist".
 * `willIndex`: the process that asks also builds the index, so one that was
 * not built yet is about to be.
 */
export function indexGap(context: Pick<OpenContext, "getIndexHealth" | "getChunkCount" | "getWorkspaceRoot">, willIndex = false): string | null {
  const { state, reason, failedFiles, progress, ran } = context.getIndexHealth();
  // A server that has just opened the index goes through the files first.
  const aboutTo = willIndex && !ran && !reason;
  if (state === "ready" && !aboutTo) return null;
  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  const soFar = progress?.total ? ` (${progress.done} of ${files(progress.total)} done)` : "";
  const why = reason ? ` Reason: ${reason}` : "";
  if (context.getChunkCount()) {
    return state === "indexing" || aboutTo
      ? `Note: the index is being updated${soFar}, so something missing here may still exist.`
      : `Note: the index is incomplete${failedFiles ? `, ${files(failedFiles)} could not be indexed` : ""}, so something missing here may still exist.${why}`;
  }
  const instead = "This does not mean the code does not exist: read or search the files directly.";
  if (state === "indexing" || aboutTo) return `The index is still being built${soFar}. Try again shortly. ${instead}`;
  if (reason) return `The index is empty because indexing failed${failedFiles ? ` for ${files(failedFiles)}` : ""}.${why}\n${instead}`;
  if (ran) return `The index is empty: no files to index were found in ${context.getWorkspaceRoot()}.`;
  return `The index is empty: ${context.getWorkspaceRoot()} has not been indexed yet. Run 'oce index' there. ${instead}`;
}

/** Runs a tool that answers from the index, and says so when the index cannot. */
export async function answerFromIndex(context: Parameters<typeof indexGap>[0], answer: () => string | Promise<string>, willIndex = false): Promise<{ text: string; empty: boolean }> {
  const gap = indexGap(context, willIndex);
  if (gap && !context.getChunkCount()) return { text: gap, empty: true };
  const text = await answer();
  return { text: gap ? `${text}\n\n${gap}` : text, empty: false };
}
