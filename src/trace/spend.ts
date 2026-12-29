import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "better-sqlite3";

export type SpendStatus = {
  day: string;
  limit: number;
  spent: number;
  held?: number;
  perCall?: number;
  overrides?: ModelReserve[];
  reservations?: ModelReserve[];
  toolCharges?: ToolCharge[];
  unknown: boolean;
};
export type ModelReserve = { key: string; usd: number };
export type ModelCharge = ModelReserve & { calls: number; unknown: number };

export type ToolCharge = ModelReserve & { calls: number };

// Rates are operator estimates per dispatch. Accept explicit zero but never
// coerce an empty string, a typo or a negative price into a free tool.
export function parseToolRates(value?: string): ModelReserve[] {
  if (value === undefined) return [];
  const seen = new Set<string>();
  return value.split(",").map((entry) => {
    const [key, amount, extra] = entry.split("=");
    if (
      seen.size >= 64 ||
      seen.has(key) ||
      extra !== undefined ||
      !/^(?:mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+|web-search|run-command)$/.test(key) ||
      key.length > 64 ||
      !/^(?:0|[1-9]\d{0,7})(?:\.\d{1,8})?$/.test(amount ?? "")
    )
      throw Error(
        "Use --tool-rates with up to 64 unique tool=USD entries, e.g. mcp__docs__lookup=0.01. Use 0 for free calls.",
      );
    seen.add(key);
    return { key, usd: Number(amount) };
  });
}

export function exceedsLimit(total: number, limit: number) {
  return total > limit + Number.EPSILON * limit;
}

// Keep only public model identifiers in reports and the cross-process journal.
export function modelKey(key: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/.test(key)
    ? key
    : key.split(":")[0] === "trace"
      ? "trace"
      : "other";
}

export function parseReserves(value: string | undefined, fallback?: number, limit?: number): ModelReserve[] {
  if (value === undefined) return [];
  if (fallback === undefined || limit === undefined)
    throw Error("Use --reserve-models with --reserve-usd and --daily-usd.");
  const seen = new Set<string>();
  return value.split(",").map((entry) => {
    const [key, amount, extra] = entry.split("=");
    const usd = Number(amount);
    if (
      seen.size >= 64 ||
      !key ||
      modelKey(key) !== key ||
      seen.has(key) ||
      extra !== undefined ||
      !Number.isFinite(usd) ||
      usd <= 0 ||
      usd > limit
    )
      throw Error(
        "Use --reserve-models model=amount with unique names and positive USD amounts within the daily limit.",
      );
    seen.add(key);
    return { key, usd };
  });
}

export type Role = "primary" | "summary" | "delegate" | "review" | "planner" | "tests" | "docs";
export type Charges = Partial<Record<Role, { calls: number; usd: number; unknown: number }>>;

// One row per project per UTC day. The atomic upsert also covers a second
// Studio process opened on the same project. No provider payloads are kept.
// This is a response threshold. Concurrent in-flight calls can overshoot.
export class DailySpend {
  private readonly file: string;
  private failed = false;
  private readonly overrides: ModelReserve[];
  constructor(
    dir: string,
    readonly limit: number,
    readonly perCall?: number,
    overrides?: string,
  ) {
    if (!Number.isFinite(limit) || limit <= 0) throw Error("Choose a positive --daily-usd threshold.");
    if (perCall !== undefined && (!Number.isFinite(perCall) || perCall <= 0 || perCall > limit))
      throw Error("Choose a positive --reserve-usd no larger than --daily-usd.");
    this.overrides = parseReserves(overrides, perCall, limit);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "spend.sqlite");
    this.use((db) =>
      db
        .transaction(() => {
          db.exec(
            "CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, spent REAL NOT NULL, unknown INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS holds(id TEXT PRIMARY KEY,day TEXT NOT NULL,amount REAL NOT NULL); CREATE INDEX IF NOT EXISTS holds_day ON holds(day)",
          );
          db.exec(
            "CREATE TABLE IF NOT EXISTS tool_spend(day TEXT NOT NULL, tool TEXT NOT NULL, calls INTEGER NOT NULL, usd REAL NOT NULL, PRIMARY KEY(day,tool))",
          );
          // Preserve in-flight holds made by earlier versions, including unattributed ones.
          if (!db.prepare("SELECT 1 FROM pragma_table_info('holds') WHERE name='model'").get())
            db.exec("ALTER TABLE holds ADD COLUMN model TEXT");
        })
        .immediate(),
    );
  }
  private use<T>(op: (db: Database) => T) {
    if (this.failed) throw Error("Cannot verify daily spending. Check the project journal and restart.");
    let db: Database | undefined;
    try {
      const Sqlite = require("better-sqlite3") as typeof import("better-sqlite3");
      db = new Sqlite(this.file);
      return op(db);
    } catch {
      this.failed = true;
      throw Error("Cannot verify daily spending. Check the project journal and restart.");
    } finally {
      db?.close();
    }
  }
  private day() {
    return new Date().toISOString().slice(0, 10);
  }
  private read(db: Database): SpendStatus {
    const day = this.day();
    const row = db
      .prepare(
        `SELECT d.spent, d.unknown,
    (SELECT coalesce(sum(amount),0) FROM holds WHERE day=@day) AS held
    FROM (SELECT 1) LEFT JOIN daily d ON d.day=@day`,
      )
      .get({ day }) as { spent: number | null; unknown: number | null; held: number };
    return {
      day,
      limit: this.limit,
      spent: row.spent ?? 0,
      unknown: !!row.unknown,
      held: row.held,
      perCall: this.perCall,
    };
  }
  status(): SpendStatus {
    return this.use((db) =>
      db.transaction(() => {
        const status = this.read(db);
        const tools = db
          .prepare("SELECT tool AS key, calls, usd FROM tool_spend WHERE day=? ORDER BY usd DESC,tool")
          .all(status.day) as ToolCharge[];
        if (tools.length) status.toolCharges = tools;
        if (this.overrides.length) status.overrides = this.overrides;
        if (status.held)
          status.reservations = db
            .prepare(
              "SELECT coalesce(model,'unattributed') AS key, sum(amount) AS usd FROM holds WHERE day=? GROUP BY model ORDER BY usd DESC",
            )
            .all(status.day) as ModelReserve[];
        return status;
      })(),
    );
  }
  private reason(status: SpendStatus) {
    if (status.unknown) return "Missing usage. Cannot enforce today's project cost limit.";
    if (status.spent >= this.limit) return "Daily project cost limit reached. Resets at 00:00 UTC.";
    return undefined;
  }
  check() {
    const reason = this.use((db) => this.reason(this.read(db)));
    if (reason) throw Error(reason);
  }

  // Reserve before *each* attempt, including retries. Without a response we
  // cannot prove zero cost. Its hold stays in the journal until UTC rollover.
  amountFor(key?: string) {
    const model = key && modelKey(key);
    return this.overrides.find((row) => row.key === model)?.usd ??
      this.overrides.find((row) => row.key === model?.split(":")[0])?.usd ??
      this.perCall;
  }

  reserve(key?: string) {
    const model = key && modelKey(key);
    const amount = this.amountFor(key);
    const result = this.use((db) =>
      db
        .transaction(() => {
          const current = this.read(db);
          const error = this.reason(current);
          if (error) return { error };
          const held = current.held ?? 0;
          if (
            current.spent + held >= this.limit ||
            exceedsLimit(current.spent + held + (amount ?? 0), this.limit)
          )
            return {
              error:
                "Insufficient daily allowance for another model request. Check reserved spending in Task reports.",
            };
          if (!amount) return {};
          const id = randomUUID();
          db.prepare("INSERT INTO holds(id,day,amount,model) VALUES(?,?,?,?)").run(
            id,
            current.day,
            amount,
            model ?? null,
          );
          return { id };
        })
        .immediate(),
    );
    if (result.error) throw Error(result.error);
    return result.id;
  }

  // A fixed tool rate is debited once, before dispatch, even on timeout.
  // Do not use reserve() then record(): another server could take the same
  // balance in between. Model holds and tool debits share the write lock.
  debitTool(rate: ModelReserve) {
    if (!Number.isFinite(rate.usd) || rate.usd < 0 || !/^[a-zA-Z0-9_-]{1,64}$/.test(rate.key))
      throw Error("Invalid tool rate.");
    const denial = this.use((db) =>
      db
        .transaction(() => {
          const current = this.read(db);
          const reason = this.reason(current);
          if (reason) return reason;
          if (exceedsLimit(current.spent + (current.held ?? 0) + rate.usd, this.limit))
            return (
              "Insufficient daily allowance for " + rate.key + ". Check reserved spending in Task reports."
            );
          db.prepare(
            "INSERT INTO daily(day,spent,unknown) VALUES(?,?,0) ON CONFLICT(day) DO UPDATE SET spent=spent+excluded.spent",
          ).run(current.day, rate.usd);
          db.prepare(
            "INSERT INTO tool_spend(day,tool,calls,usd) VALUES(?,?,1,?) ON CONFLICT(day,tool) DO UPDATE SET calls=calls+1, usd=usd+excluded.usd",
          ).run(current.day, rate.key, rate.usd);
          return undefined;
        })
        .immediate(),
    );
    if (denial) throw Error(denial);
  }

  record(usd: number | undefined, hold?: string) {
    const known = usd !== undefined && Number.isFinite(usd) && usd >= 0;
    this.use((db) =>
      db
        .transaction(() => {
          // Debit and release in one transaction, even across a day boundary.
          // A late response is billed on the day it arrives.
          if (hold && !db.prepare("DELETE FROM holds WHERE id=?").run(hold).changes)
            throw Error("Unknown reservation.");
          db.prepare(
            `INSERT INTO daily VALUES (?,?,?)
      ON CONFLICT(day) DO UPDATE SET spent=spent+excluded.spent, unknown=unknown+excluded.unknown`,
          ).run(this.day(), known ? usd : 0, known ? 0 : 1);
        })
        .immediate(),
    );
  }
}
