import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import type { Task } from "./tasks";
import { TranscriptBook } from "./transcript-book";
import { ReviewBook } from "./review-book";
import { EngineeringBook } from "./engineering";
import { Routines } from "./routines";
import {SkillBook} from "./skill-market";
import {PluginBook} from "./check-plugins";
import { ProfileBook } from "./profile-book";
import { RepairBook } from "./repair-memory";

export type RecoveryContext = {
  // An empty conversation must restart empty, even if a different saved
  // conversation happens to be the most recent in this checkout.
  conversation?: string;
  transcript: string;
  mode: string;
  settings: string;
};

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function open(dir: string, file: string) {
  const Sqlite = require("better-sqlite3") as typeof import("better-sqlite3");
  return new Sqlite(join(dir, file), { timeout: 0 });
}

// One writer per project's task files. A process exit, including SIGKILL,
// releases the SQLite lock without PID reuse or stale lock file heuristics.
// Keep the lease separate from the short, durable schedule transactions.
export class TaskWriter {
  private lease?: Database;
  private db?: Database;
  readonly repairs: RepairBook;
  readonly profiles: ProfileBook;
  readonly plugins:PluginBook;
  readonly skills: SkillBook;
  readonly routines:Routines;
  readonly engineering:EngineeringBook;
  readonly reviews:ReviewBook;
  readonly imports: TranscriptBook;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      this.lease = open(dir, "writer.sqlite");
      this.lease.exec("BEGIN IMMEDIATE");
      this.db = open(dir, "schedules.sqlite");
      this.db.exec(
        "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY, digest TEXT NOT NULL, record TEXT NOT NULL, conversation TEXT)",
      );
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS restore_points(id TEXT PRIMARY KEY, record TEXT NOT NULL, digest TEXT NOT NULL)",
      );
      this.repairs = new RepairBook(this.db);
      this.profiles = new ProfileBook(this.db);
      this.plugins=new PluginBook(this.db);
      this.skills=new SkillBook(this.db);
      this.routines=new Routines(this.db);
      this.engineering=new EngineeringBook(this.db);
      this.reviews=new ReviewBook(this.db);
      this.imports = new TranscriptBook(this.db);
    } catch (error) {
      this.close();
      if ((error as { code?: string })?.code === "SQLITE_BUSY")
        throw Error(
          "Another Trace server manages tasks for this project. Use that server or close it first.",
        );
      throw Error("Cannot open the project task journal. Check the directory and available disk space.");
    }
  }
  close() {
    this.engineering?.stop();
    void this.routines?.stop();
    try {
      this.db?.close();
    } finally {
      this.lease?.close();
    }
  }
  // Bind authorisation to the original queue record and resolved settings.
  // No executable strings, prompts or third-party credentials in this table.
  // Advisory text is deliberately omitted from the on-disk task journal.
  private record(t: Task) {
    return { ...t, assessment: undefined };
  }
  private digest(t: Task, context: RecoveryContext) {
    return fingerprint([this.record(t), context]);
  }
  // Separate from automatic schedules. This receipt can only enable manual
  // review, and only for the exact final task and original target branch.
  saveRestore(t: Task, target: string, digest: string) {
    if (t.stage !== "ready" || !t.revision || !target || !/^[0-9a-f]{64}$/.test(digest))
      throw Error("Missing verified rollback evidence.");
    this.db!.prepare("INSERT OR REPLACE INTO restore_points(id,record,digest) VALUES(?,?,?)").run(
      t.id,
      fingerprint([this.record(t), target]),
      digest,
    );
  }
  lookupRestore(t: Task, target: string) {
    const row = this.db!.prepare("SELECT digest FROM restore_points WHERE id=? AND record=?").get(
      t.id,
      fingerprint([this.record(t), target]),
    ) as { digest: string } | undefined;
    return row?.digest;
  }
  revokeRestore(id: string) {
    this.db!.prepare("DELETE FROM restore_points WHERE id=?").run(id);
  }
  authorize(t: Task, context: RecoveryContext) {
    if (
      t.stage !== "queued" ||
      !t.scheduledAt ||
      !t.scheduledRevision ||
      !t.durable ||
      context.mode === "full-auto"
    )
      throw Error("Only unstarted scheduled tasks can be recovered automatically.");
    this.db!.prepare("INSERT INTO schedules(id,digest,record,conversation) VALUES (?,?,?,?)").run(
      t.id,
      this.digest(t, context),
      fingerprint(this.record(t)),
      context.conversation ?? null,
    );
  }
  lookup(task: Task) {
    return this.db!.prepare("SELECT conversation FROM schedules WHERE id=? AND record=?").get(
      task.id,
      fingerprint(this.record(task)),
    ) as { conversation: string | null } | undefined;
  }
  matches(t: Task, context: RecoveryContext) {
    return !!this.db!.prepare("SELECT 1 FROM schedules WHERE id=? AND digest=?").get(
      t.id,
      this.digest(t, context),
    );
  }
  revoke(id: string) {
    this.db!.prepare("DELETE FROM schedules WHERE id=?").run(id);
  }
  // This commit must precede preparation, model invocation and all edits.
  // A crash following the commit deliberately loses automatic retry.
  consume(t: Task, context: RecoveryContext) {
    if (
      this.db!.prepare("DELETE FROM schedules WHERE id=? AND digest=?").run(t.id, this.digest(t, context))
        .changes !== 1
    )
      throw Error("Schedule changed or was already claimed. Review before resuming.");
  }
}
