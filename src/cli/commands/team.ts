import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import { fileURLToPath } from "url";
import { OpenContext, defaultStorePath } from "../../core/context";
import { SqliteStore } from "../../core/sqlite-store";
import { resolveConfig, staticEmbedder, requireTeamIndex } from "../config";
import { ensureStoreDir } from "../../core/store-dir";
import { CliIo } from "../io";

/**
 * Where an artifact goes to or comes from: an http(s) URL, or a file on disk.
 * Anything else with a scheme is refused, because as a file path
 * `s3://team/main.db.gz` is a new local folder called `s3:`.
 */
function artifactLocation(given: string, io: CliIo): { url: string } | { file: string } {
  // Two letters at least: the C of C:/ and C:\\ is a Windows drive.
  const scheme = /^([a-z][a-z0-9+.-]+):\/\//i.exec(given)?.[1].toLowerCase();
  if (!scheme) return { file: given };
  if (scheme === "http" || scheme === "https") return { url: given };
  if (scheme === "file") {
    try {
      return { file: fileURLToPath(given) };
    } catch (err: any) {
      io.fatal(`Cannot use ${given}: ${err?.message ?? err}.`);
    }
  }
  return io.fatal(`${scheme}:// is not supported. Create a presigned https URL for the object and use that, or give a file path.`);
}

export function registerTeamCommands(program: import("commander").Command, io: CliIo): void {
  const { text, info, progress } = io;

  program.command("push-index <dest>").description("Export the index as an artifact and publish it — Team feature. <dest> is a file path or HTTP(S) URL (PUT; presigned S3/GCS URLs work).")
    .option("-w, --workspace <path>", "Workspace", process.cwd())
    .option("-p, --provider <provider>", "Embedding provider")
    .option("-m, --model <model>", "Embedding model")
    .option("--api-key <key>", "API key")
    .option("--store-path <path>", "Custom store directory")
    .option("--token <token>", "Bearer token for HTTP uploads (or OCE_INDEX_TOKEN)")
    .option("--no-index", "Export the store as-is without refreshing the index first")
    .option("--no-embed-cache", "Disable the shared embedding cache")
    .action(async (dest: string, opts: any) => {
      requireTeamIndex(io, "push-index");
      const target = artifactLocation(dest, io);
      if ("file" in target && (target.file.endsWith("/") || fs.statSync(target.file, { throwIfNoEntry: false })?.isDirectory())) {
        io.fatal(`${target.file} is a folder. Add a file name, for example ${path.join(target.file, "index.db.gz")}.`);
      }
      const refresh = opts.index !== false;
      const config = resolveConfig(opts, io, { requireCreds: refresh, mayRebuild: refresh });
      // Refused, not warned about: nobody reads the log of a CI job that
      // passes, and the upload would replace the index the team is using.
      if (config.keywordOnly !== "explicit") {
        const { provider, model } = config.embedding;
        const broken = provider === "none" ? null : SqliteStore.whyNoVectors();
        const [why, who, instead] = provider === "none"
          ? ["no embedding provider is set", "have semantic search", "Name the team's provider with --provider, and set its API key if it needs one."]
          : [broken && `sqlite-vec does not work on this machine (${broken})`, `use ${provider}:${model}`, "Publish from a machine where sqlite-vec works."];
        if (why) {
          io.fatal(
            `Nothing was published. This index would have no embeddings, because ${why}, and teammates who ${who} could not install it.\n` +
            `${instead} To share a keyword-only index on purpose, add --provider none.`,
          );
        }
      }
      if (!refresh) {
        config.embedder = staticEmbedder(config.embedding);
        // Exporting as-is must not rebuild: without this, naming a provider
        // other than the one the index was built with wipes the index, and the
        // default provider counts.
        config.readOnly = true;
      }
      const { pushArtifact } = await import("../../core/index-artifact");
      const ctx = await OpenContext.create(config);
      try {
        if (refresh) {
          info("Refreshing index...");
          const r = await ctx.incrementalIndex((s, c, t) => t > 0 && progress(`\r[${s}] ${c}/${t}   `));
          progress("\n");
          if (r.failed?.length) {
            io.fatal(
              `Nothing was published. ${r.failed.length} file(s) failed to embed, and teammates who install the index would have to embed them.` +
              (r.failedReason ? `\n  Reason: ${r.failedReason}` : "") +
              "\nRun push-index again: the files that are done are kept. To publish the index without the others, add --no-index.",
            );
          }
        }
        if (!ctx.getChunkCount()) { io.fatal("Index is empty — run 'oce index' first."); }
        const { state, failedFiles, reason } = ctx.getIndexHealth();
        if (state !== "ready") {
          io.warn(
            `⚠ The index is ${state === "indexing" ? "still being built" : `incomplete${failedFiles ? `: ${failedFiles} file(s) could not be indexed` : ""}`}. ` +
            `Teammates will embed what is missing when they pull.${reason ? `\n  Reason: ${reason}` : ""}`,
          );
        }
        let manifest: Awaited<ReturnType<typeof ctx.exportIndex>>;
        let size = "";
        if ("file" in target) {
          manifest = await ctx.exportIndex(target.file);
          size = ` (${(fs.statSync(target.file).size / 1e6).toFixed(1)} MB)`;
        } else {
          const upload = path.join(os.tmpdir(), `oce-index-${Date.now()}.db.gz`);
          try {
            manifest = await ctx.exportIndex(upload);
            progress(`Uploading to ${dest} ...\n`);
            await pushArtifact(upload, target.url, { token: opts.token || process.env.OCE_INDEX_TOKEN });
          } finally {
            await fs.promises.rm(upload, { force: true });
          }
        }
        const built = manifest.embeddingProvider === "none" ? "keyword-only (no embeddings)" : `${manifest.embeddingModel} ${manifest.dimension}d`;
        text(`Published index artifact${size}: ${manifest.chunkCount} chunks, ${manifest.fileCount} files, ${built}${manifest.git?.commit ? `, commit ${manifest.git.commit.slice(0, 8)}` : ""}.`);
        text(`Teammates install it with: oce pull-index ${"file" in target ? dest : "<url>"}`);
      } finally {
        ctx.close();
      }
    });

  program.command("pull-index <src>").description("Install a team index artifact, then re-index only your local changes — Team feature. <src> is a file path or HTTP(S) URL.")
    .option("-w, --workspace <path>", "Workspace", process.cwd())
    .option("-p, --provider <provider>", "Embedding provider")
    .option("-m, --model <model>", "Embedding model")
    .option("--api-key <key>", "API key")
    .option("--store-path <path>", "Custom store directory")
    .option("--token <token>", "Bearer token for HTTP downloads (or OCE_INDEX_TOKEN)")
    .option("--no-reconcile", "Install the artifact without re-indexing local changes")
    .option("--no-embed-cache", "Disable the shared embedding cache")
    .action(async (src: string, opts: any) => {
      requireTeamIndex(io, "pull-index");
      const source = artifactLocation(src, io);
      const reconcile = opts.reconcile !== false;
      const config = resolveConfig(opts, io, { requireCreds: reconcile, mayRebuild: true });
      const { pullArtifact, installArtifact } = await import("../../core/index-artifact");
      const storeDir = config.storePath || defaultStorePath(config.workspaceRoot);
      const isLocal = "file" in source;
      const artifactFile = isLocal ? source.file : path.join(os.tmpdir(), `oce-index-pull-${Date.now()}.db.gz`);
      try {
        if (!isLocal) {
          progress(`Downloading ${src} ...\n`);
          await pullArtifact(source.url, artifactFile, { token: opts.token || process.env.OCE_INDEX_TOKEN });
        }
        const manifest = await installArtifact(artifactFile, storeDir, {
          provider: config.embedding.provider,
          model: config.embedding.model,
          dimension: config.embedding.dimension,
          keywordOnly: config.keywordOnly,
        });
        ensureStoreDir(storeDir);
        text(`Installed team index: ${manifest.chunkCount} chunks, ${manifest.fileCount} files, built ${manifest.createdAt.slice(0, 19)}${manifest.git?.commit ? ` at commit ${manifest.git.commit.slice(0, 8)}` : ""}.`);
        if (reconcile) {
          const ctx = await OpenContext.create(config);
          try {
            progress("Reconciling local changes...\n");
            const r = await ctx.incrementalIndex((s, c, t) => t > 0 && progress(`\r[${s}] ${c}/${t}   `));
            progress("\n");
            text(`Reconciled: ${r.newlyIndexed.length} file(s) re-embedded locally, ${r.alreadyIndexed.length} reused from the artifact, ${r.removed.length} removed.`);
            if (r.failed?.length) { io.fail(`⚠ ${r.failed.length} file(s) failed to embed — retried on the next index. ${r.failedReason ?? ""}`); }
          } finally {
            ctx.close();
          }
        } else {
          text("Skipped reconciliation (--no-reconcile) — run 'oce index --incremental' to fold in local changes.");
        }
      } finally {
        if (!isLocal) await fs.promises.rm(artifactFile, { force: true });
      }
    });
}
