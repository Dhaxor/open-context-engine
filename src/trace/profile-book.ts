import type { Database } from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseProfile, checkBindings, type InstalledProfile, type ProfileRef } from "./profile";
import type { Engine } from "./hub";

function version(item: Omit<InstalledProfile, "version">, nonce: string) {
  return createHash("sha256")
    .update(JSON.stringify([item.id, nonce, item.body, item.bindings]))
    .digest("hex");
}
function decode(row: unknown): InstalledProfile {
  const { id, nonce, version: seal, body, bindings } = row as Record<string, string>;
  const result = { id, body: parseProfile(JSON.parse(body)), bindings: JSON.parse(bindings), version: seal };
  if (version(result, nonce) !== seal) throw Error("Invalid profile record.");
  return result;
}
function list(db: Database) {
  return db.prepare("SELECT * FROM task_profiles ORDER BY title").all().map(decode);
}
export function readProfiles(dir: string) {
  const file = join(dir, "schedules.sqlite");
  if (!existsSync(file)) return [];
  const SQLite = require("better-sqlite3") as typeof import("better-sqlite3");
  const db = new SQLite(file, { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_profiles'").get())
      return [];
    return list(db);
  } finally {
    db.close();
  }
}

export class ProfileBook {
  constructor(private db: Database) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS task_profiles(id TEXT PRIMARY KEY, title TEXT UNIQUE NOT NULL, nonce TEXT NOT NULL, version TEXT NOT NULL, body TEXT NOT NULL, bindings TEXT NOT NULL)",
    );
  }
  list() {
    return list(this.db);
  }
  load(ref: ProfileRef) {
    const row =
      typeof ref?.id === "string" &&
      (this.db.prepare("SELECT * FROM task_profiles WHERE id=?").get(ref.id) as
        | { version: string }
        | undefined);
    if (!row || row.version !== ref.version)
      throw Error("This profile changed or was removed. Review the current version.");
    return decode(row);
  }
  save(input: unknown, bindings: unknown, engines: Engine[], capacity: number, replace?: ProfileRef) {
    const body = parseProfile(input);
    const id = replace === undefined ? randomUUID() : this.load(replace).id;
    if (!Array.isArray(bindings) || bindings.some((k) => typeof k !== "string"))
      throw Error("Review the selected agents.");
    const draft = { id, body, bindings, version: "" };
    checkBindings(draft, engines, capacity);
    const title = body.name.normalize("NFC").toLowerCase();
    if (this.db.prepare("SELECT 1 FROM task_profiles WHERE title=? AND id<>?").get(title, id))
      throw Error("That profile name is taken.");
    if (
      !replace &&
      (this.db.prepare("SELECT count(*) AS n FROM task_profiles").get() as { n: number }).n >= 40
    )
      throw Error("Remove a profile before adding more than 40.");
    const nonce = randomUUID();
    draft.version = version(draft, nonce);
    this.db
      .prepare(
        "INSERT INTO task_profiles VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, nonce=excluded.nonce, version=excluded.version, body=excluded.body, bindings=excluded.bindings",
      )
      .run(id, title, nonce, draft.version, JSON.stringify(body), JSON.stringify(bindings));
    return draft;
  }
  remove(ref: ProfileRef) {
    const p = this.load(ref);
    this.db.prepare("DELETE FROM task_profiles WHERE id=? AND version=?").run(p.id, p.version);
  }
}
