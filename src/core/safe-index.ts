import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { defaultStorePath, OpenContext, type ProgressCb } from "./context";
import { IndexBusyError, IndexMismatchError } from "./sqlite-store";
import { isInTheWay, liveRun, RUN_KEY } from "./index-run";
import type { OpenContextConfig } from "./types";

/**
 * One-shot CLI builds only. Keep incremental updates in place, but never
 * destroy a populated index to try a different embedding space. SQLite's
 * backup transaction replaces the contents, not the inode (or a live WAL).
 */
export async function buildIndex(config: OpenContextConfig, incremental: boolean, progress?: ProgressCb) {
  const dir = config.storePath || defaultStorePath(config.workspaceRoot);
  const keyword = !!config.keywordOnly || config.embedding.provider === "none";
  const run = async (ctx: OpenContext) => {
    const result = incremental ? await ctx.incrementalIndex(progress) : await ctx.indexWorkspace(progress);
    return { result, status: ctx.getStatus(), chunks: ctx.getChunkCount() };
  };
  // Ask the store itself about compatibility (including schema and vector
  // damage). A fallback refusal or any other open error must propagate.
  let current: OpenContext | undefined;
  try {
    current = await OpenContext.create(config.onMismatch === "verify" ? { ...config, onMismatch: "stage" } : config);
  } catch (err) {
    if (!(err instanceof IndexMismatchError) || config.onMismatch !== "verify") throw err;
  }
  if (current) {
    try { return await run(current); } finally { current.close(); }
  }
  const Database = require("better-sqlite3") as typeof import("better-sqlite3");
  const target = path.join(dir, "context.db");
  const inode = () => fs.statSync(target, { bigint: true }).ino;
  const original = inode();
  const monitor = new Database(target, { readonly: true, fileMustExist: true });
  let staging: string | undefined;
  try {
    const version = () => monitor.pragma("data_version", { simple: true });
    const before = version();
    // A writer may already have committed its claim by the time we read
    // data_version. Later claims are covered by the version check below.
    const marker = monitor.prepare("SELECT value FROM meta WHERE key = ?").get(RUN_KEY) as { value: string } | undefined;
    const active = liveRun(marker?.value);
    if (isInTheWay(active)) throw new IndexBusyError(active);
    staging = fs.mkdtempSync(path.join(os.tmpdir(), "oce-rebuild-"));
    const ctx = await OpenContext.create({ ...config, storePath: staging });
    try {
      if (!keyword && !ctx.getStore().isVectorAvailable()) throw new Error("Vector search is unavailable.");
      const report = await run(ctx);
      if (report.result.failed?.length || ctx.getIndexHealth().state === "incomplete") {
        throw new Error(report.result.failedReason || "Replacement index is incomplete.");
      }
      const unchanged = () => {
        if (original !== inode() || before !== version()) throw new Error("The index changed during the build. Retry oce index.");
      };
      unchanged();
      // The first progress call is after SQLite acquires its destination
      // lock (zero pages copied). Throwing rolls the transaction back.
      await ctx.getStore().backupTo(target, unchanged);
      return report;
    } finally { ctx.close(); }
  } catch (err) {
    if (err instanceof IndexBusyError) throw err;
    throw new Error(`Existing index kept. ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  } finally {
    monitor.close();
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
  }
}
