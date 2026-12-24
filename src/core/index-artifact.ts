import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { pipeline } from "stream/promises";
import { errText } from "./log";
import { RUN_KEY } from "./index-run";

/**
 * Team index sync — index artifacts.
 *
 * An artifact is the store database itself (a complete SQLite file with
 * vectors, FTS, graph, and file hashes) gzipped, with a manifest stamped into
 * its `meta` table under `artifact_*` keys. Build the index once — in CI or
 * on a lead's machine — publish the artifact anywhere (S3 presigned URL,
 * artifact registry, a shared drive), and teammates pull it instead of paying
 * to re-embed the whole repo. After a pull, a normal incremental index
 * reconciles the local working-tree diff: the file-hash table rode along in
 * the artifact, so only files that differ from the artifact get re-embedded.
 *
 * This module is transport-thin on purpose: local paths and HTTP(S) GET/PUT
 * (which covers presigned S3/GCS URLs) — your CI's artifact store does the
 * heavy lifting. No OCE cloud service is involved; the privacy story is
 * "code goes only to storage YOU control".
 */

export interface IndexArtifactManifest {
  formatVersion: 1;
  createdAt: string;
  /** What the vectors were built with. "none" when the index has none: the
   *  dimension means nothing then. */
  embeddingProvider: string;
  embeddingModel: string;
  dimension: number;
  chunkCount: number;
  fileCount: number;
  git?: { branch?: string; commit?: string };
}

/** What the installing machine will open the index with. */
export interface InstallTarget {
  model: string;
  /** 0 when nobody knows it: oce does not list the model. */
  dimension: number;
  /** When given, must match exactly along with the model: the store rebuilds
   *  on any provider:model difference, so accepting a looser match would
   *  install an artifact only to discard it on the next open. */
  provider?: string;
  /** Set when this machine will run keyword-only (OpenContextConfig.keywordOnly).
   *  Implied by provider "none" and by a sqlite-vec that cannot load. */
  keywordOnly?: "explicit" | "fallback";
}

export interface TransportOptions {
  /** Bearer token attached to HTTP(S) requests. */
  token?: string;
  /** Request timeout in ms. Default 60s. */
  timeoutMs?: number;
}

const MANIFEST_KEY = "artifact_manifest";

/** How long an install waits for another process to finish writing the store. */
const STORE_LOCK_WAIT_MS = 5_000;

/** What better-sqlite3 copies at a time by itself. */
const PAGES_PER_STEP = 100;

function isHttpUrl(target: string): boolean {
  return /^https?:\/\//i.test(target);
}

/** gzip src → dest (streaming; index DBs can be hundreds of MB). */
async function gzipFile(src: string, dest: string): Promise<void> {
  await pipeline(fs.createReadStream(src), zlib.createGzip({ level: 6 }), fs.createWriteStream(dest));
}

async function gunzipFile(src: string, dest: string): Promise<void> {
  await pipeline(fs.createReadStream(src), zlib.createGunzip(), fs.createWriteStream(dest));
}

/** Read the manifest out of a (plain, un-gzipped) artifact database. */
export async function readArtifactManifest(dbFile: string): Promise<IndexArtifactManifest> {
  const { loadBetterSqlite3 } = await import("./sqlite-store");
  const Database = await loadBetterSqlite3();
  const db = new Database(dbFile, { readonly: true });
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(MANIFEST_KEY) as { value: string } | undefined;
    if (!row) throw new Error("Not an index artifact: no manifest found (was it produced by 'oce push-index'?)");
    return JSON.parse(row.value) as IndexArtifactManifest;
  } finally {
    db.close();
  }
}

/**
 * Package a store snapshot (produced by SqliteStore.backupTo) into a gzipped
 * artifact file. The manifest must already be stamped into the snapshot's
 * meta table — OpenContext.exportIndex does both.
 *
 * Written beside destFile and renamed over it, so that a full disk or a killed
 * push leaves the artifact teammates are pulling as it was. Where that would
 * change what destFile is, or who may read it, the file itself is written.
 */
export async function packArtifact(snapshotDb: string, destFile: string): Promise<void> {
  // A rename replaces a symlink itself; writing goes to the file it points at.
  const dest = await fs.promises.realpath(destFile).catch(() => path.resolve(destFile));
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const old = await fs.promises.lstat(dest).catch(() => null);
  // A pipe, a device, a link to a file that is not there yet.
  if (old && !old.isFile()) return gzipFile(snapshotDb, dest);

  const partial = `${dest}.${process.pid}.tmp`;
  try {
    // The same owner and readers as the old file, before there is code in it.
    await fs.promises.writeFile(partial, "", { flag: "wx", mode: old ? 0o600 : 0o666 });
    if (old) {
      await fs.promises.chown(partial, old.uid, old.gid);
      await fs.promises.chmod(partial, old.mode & 0o777);
    }
  } catch (err) {
    await fs.promises.rm(partial, { force: true });
    if (!old) throw err;
    return gzipFile(snapshotDb, dest); // Not our folder, or not our group.
  }
  try {
    await gzipFile(snapshotDb, partial);
    await fs.promises.rename(partial, dest).catch((err) => {
      if (!old) throw err;
      // A file that is mounted on its own, or that somebody has open on Windows.
      return fs.promises.copyFile(partial, dest);
    });
  } finally {
    await fs.promises.rm(partial, { force: true });
  }
}

/**
 * Throw when this machine could not use the unpacked artifact.
 *
 * The store itself answers most of it, opened read-only on the unpacked copy:
 * whatever makes it report itself stale would make the next real open discard
 * the index, after the one it replaced is gone. The manifest alone is not
 * enough. A machine without sqlite-vec builds a keyword-only index under
 * whatever provider it is configured for, and older versions stamped that
 * provider on it.
 */
async function assertInstallable(unpacked: string, manifest: IndexArtifactManifest, expected: InstallTarget): Promise<void> {
  // Library callers may pass only the model, and "none" is that provider's model.
  const keywordOnly = expected.keywordOnly ?? ((expected.provider ?? expected.model) === "none" ? "explicit" : undefined);
  const { SqliteStore, LOST_VECTORS } = await import("./sqlite-store");
  // Not asked of the model: it may not be running, and the files that need
  // embedding after this show it anyway.
  const dimension = expected.dimension || manifest.dimension;
  const store = new SqliteStore(path.dirname(unpacked), dimension, { readOnly: true, ...(keywordOnly ? { keywordOnly } : {}) });
  let hasVectors: boolean, readsVectors: boolean, staleReason: string | null;
  try {
    await store.initialize();
    hasVectors = store.getMetaValue("vector_state") !== "fts-only";
    readsVectors = store.isVectorAvailable();
    staleReason = store.getStaleReason();
  } finally {
    store.close();
  }

  const name = (provider: string | undefined, model: string) => (expected.provider !== undefined ? `${provider}:${model}` : model);
  const theirs = `${name(manifest.embeddingProvider, manifest.embeddingModel)} (${manifest.dimension}d)`;
  const ours = `${name(expected.provider, expected.model)}${expected.dimension ? ` (${expected.dimension}d)` : ""}`;
  if (!hasVectors && readsVectors) {
    throw new Error(
      `Artifact is a keyword-only index (no embeddings), but this workspace is configured for semantic search with ${ours}. ` +
      `Rebuild the artifact with that embedding provider, or set this workspace's provider to "none" to search by keyword only.`,
    );
  }
  if (hasVectors && !readsVectors) {
    const chosen = keywordOnly === "explicit";
    throw new Error(
      `Artifact was built with ${theirs} embeddings, but this ` +
      (chosen ? `workspace is set to keyword-only search (provider "none"). Configure the team's provider to use it, or run`
        : expected.provider === "none" ? "workspace has no embedding provider to search them with. Name the team's with --provider, or run"
          : "machine can only search by keyword (sqlite-vec is unavailable). Run") +
      ` 'oce index' to build a keyword-only index here, which needs no embeddings.`,
    );
  }
  if (hasVectors) {
    // Embedding space must match EXACTLY or every stored vector is garbage
    // relative to local queries. Model names may differ in registry alias vs
    // fully-qualified id, so compare the tail segment case-insensitively.
    const norm = (m: string) => m.split("/").pop()!.toLowerCase();
    const sameSpace = expected.provider !== undefined
      ? manifest.embeddingProvider === expected.provider && manifest.embeddingModel === expected.model
      : norm(manifest.embeddingModel) === norm(expected.model);
    if (manifest.dimension !== dimension || !sameSpace) {
      throw new Error(
        `Artifact was built with ${theirs} but this workspace is configured for ${ours}. ` +
        `Align your embedding settings with the team's, or rebuild the artifact.`,
      );
    }
  }
  if (staleReason === LOST_VECTORS) {
    throw new Error("The artifact is damaged: its index has lost its embeddings. Whoever publishes it should run 'oce clean --yes', then 'oce push-index' again.");
  }
  if (staleReason) {
    throw new Error(`This version of open-context-engine would discard the artifact's index: ${staleReason}. Rebuild the artifact with the version your team runs.`);
  }
}

/**
 * Overwrite dest with src through SQLite's own backup, which is one
 * transaction on dest: a full disk or a crash rolls back to what was there.
 * Copying the files instead can stop halfway, misses rows still in the WAL,
 * and changes the database underneath a process that has it open (an editor or
 * an MCP server on the same store).
 */
async function copyDatabase(src: string, dest: string): Promise<void> {
  const { loadBetterSqlite3 } = await import("./sqlite-store");
  const Database = await loadBetterSqlite3();
  // SQLite would try again and again to write to a file it may only read.
  if (fs.existsSync(dest)) await fs.promises.access(dest, fs.constants.W_OK);
  const db = new Database(src, { fileMustExist: true });
  try {
    let deadline = Date.now() + STORE_LOCK_WAIT_MS;
    const giveUpWhenStuck = () => {
      if (Date.now() > deadline) throw new Error("another process is writing to the index. Wait for it to finish, then try again");
    };
    // A copy starts over whenever another process changes src, and stands still
    // while one holds a lock. Neither ends by itself.
    let fewest = Infinity;
    const progress = ({ remainingPages }: { remainingPages: number }) => {
      if (remainingPages < fewest) {
        fewest = remainingPages;
        deadline = Date.now() + STORE_LOCK_WAIT_MS;
      }
      giveUpWhenStuck();
      return PAGES_PER_STEP;
    };
    // backup() resolves with zero pages, having copied nothing, when another
    // process holds dest's write lock.
    while ((await db.backup(dest, { progress })).totalPages === 0) {
      giveUpWhenStuck();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally {
    db.close();
  }
}

/** An index can be exported while a run goes on in it, which is over there. */
async function dropRunNote(unpacked: string): Promise<void> {
  const { loadBetterSqlite3 } = await import("./sqlite-store");
  const Database = await loadBetterSqlite3();
  const db = new Database(unpacked, { fileMustExist: true });
  try { db.prepare("DELETE FROM meta WHERE key = ?").run(RUN_KEY); } finally { db.close(); }
}

/** Put the unpacked database in place, keeping the old one as `.pre-pull`. */
async function replaceDatabase(unpacked: string, dbPath: string): Promise<void> {
  const backup = dbPath + ".pre-pull";
  const partial = backup + ".tmp";
  if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0) {
    try {
      await fs.promises.rm(partial, { force: true });
      await copyDatabase(dbPath, partial);
      await fs.promises.rename(partial, backup);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "SQLITE_NOTADB" && code !== "SQLITE_CORRUPT") throw err;
      // Not a readable database, so SQLite cannot overwrite it and there is no
      // index in it to protect. Set the bytes aside and start a new file.
      await fs.promises.rename(dbPath, backup);
      for (const suffix of ["-wal", "-shm"]) await fs.promises.rm(dbPath + suffix, { force: true });
    }
  }
  await copyDatabase(unpacked, dbPath);
}

/**
 * Unpack an artifact and install it as a workspace's store database.
 * Refuses one this machine could not use, backs up any existing database to
 * `context.db.pre-pull`, then replaces it. If any step fails, the existing
 * index is left as it was.
 */
export async function installArtifact(
  artifactFile: string,
  storeDir: string,
  expected: InstallTarget,
): Promise<IndexArtifactManifest> {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oce-artifact-"));
  const unpacked = path.join(tmp, "context.db");
  try {
    let manifest: IndexArtifactManifest;
    try {
      await gunzipFile(artifactFile, unpacked);
      manifest = await readArtifactManifest(unpacked);
      if (manifest.formatVersion !== 1) {
        throw new Error(`Unsupported artifact format v${manifest.formatVersion} — upgrade open-context-engine.`);
      }
      await assertInstallable(unpacked, manifest, expected);
    } catch (err) {
      // From zlib or SQLite: cut short, or not an artifact, such as a login page.
      if (!/^(Z|SQLITE)_/.test(String((err as { code?: string }).code))) throw err;
      throw new Error(`This is not a complete index artifact (${errText(err)}). Download it again, or have it published again. Your own index was not changed.`, { cause: err });
    }
    await dropRunNote(unpacked);
    await fs.promises.mkdir(storeDir, { recursive: true });
    const dbPath = path.join(storeDir, "context.db");
    try {
      await replaceDatabase(unpacked, dbPath);
    } catch (err) {
      const kept = fs.existsSync(dbPath) ? " Your existing index is unchanged." : "";
      throw new Error(`Could not install the index: ${errText(err)}.${kept}`, { cause: err });
    }
    return manifest;
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
}

/** Upload/copy an artifact file to a destination (local path or HTTP(S) PUT). */
export async function pushArtifact(artifactFile: string, dest: string, opts: TransportOptions = {}): Promise<void> {
  if (!isHttpUrl(dest)) {
    await fs.promises.mkdir(path.dirname(path.resolve(dest)), { recursive: true });
    await fs.promises.copyFile(artifactFile, dest);
    return;
  }
  const body = await fs.promises.readFile(artifactFile);
  const resp = await fetch(dest, {
    method: "PUT",
    headers: {
      "Content-Type": "application/gzip",
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Upload failed: HTTP ${resp.status} ${text.slice(0, 200)}`);
  }
}

/** Download/copy an artifact from a source (local path or HTTP(S) GET) to destFile. */
export async function pullArtifact(src: string, destFile: string, opts: TransportOptions = {}): Promise<void> {
  await fs.promises.mkdir(path.dirname(path.resolve(destFile)), { recursive: true });
  if (!isHttpUrl(src)) {
    await fs.promises.copyFile(src, destFile);
    return;
  }
  const resp = await fetch(src, {
    headers: opts.token ? { Authorization: `Bearer ${opts.token}` } : {},
    signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`Download failed: HTTP ${resp.status}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  await fs.promises.writeFile(destFile, buf);
}

export const ARTIFACT_MANIFEST_KEY = MANIFEST_KEY;
