import { createHash, randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { z } from "zod";

const spec = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(56)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  goal: z.string().trim().min(1).max(12000),
  hours: z.union([z.literal(1), z.literal(6), z.literal(24), z.literal(168)]),
  runs: z.number().int().min(2).max(30),
  first: z.number().int().positive().max(8640000000000000).optional(),
  budget: z.number().int().min(1000).max(500000),
  limit: z.number().int().min(0).max(5),
  maxUSD: z.number().positive().max(100000).optional(),
  durable: z.boolean(),
});
export type RoutineSpec = z.infer<typeof spec>;
const rowSchema = z.strictObject({
  id: z.string().uuid(),
  ticket: z.string().uuid(),
  binding: z.string().length(64),
  spec,
  branch: z.string().min(1),
  model: z.string().min(1),
  state: z.enum(["waiting", "running", "paused", "complete", "cancelled"]),
  used: z.number().int().min(0).max(30),
  next: z.number().int().positive(),
  session: z.string().optional(),
  detail: z.string().max(320),
  hold: z.boolean().optional(),
});
export type Routine = z.infer<typeof rowSchema>;
export type RoutineContext = {
  branch: string;
  model: string;
  mode: string;
  checks: string[];
  prepare?: string;
  plugins: string[];
  dailyUSD?: number;
  priced: boolean;
  resume: boolean;
  binding: string;
};
export type RoutineAction =
  | { op: "preview"; spec: RoutineSpec }
  | { op: "confirm"; ticket: string }
  | { op: "pause" | "resume" | "run" | "cancel" | "remove"; id: string; ticket: string };
export type RoutinePanel = {
  context?: RoutineContext;
  unavailable?: string;
  rows: Routine[];
  proposal?: { spec: RoutineSpec; ticket: string; expires: number };
};
type Launch = (r: Routine, guard: () => void, finish: (passed: boolean) => void) => Promise<void>;
type Host = { context: () => RoutineContext; unavailable?: () => string | undefined; launch: Launch };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const stale = "Routine changed. Refresh and review it again.";

// Owned by the same SQLite writer lease as the task queue. Commit a numbered
// occurrence BEFORE creating its worktree. A crash can lose one slot, never
// replay an issued task, even if no task JSON reached disk.
export class Routines {
  private host?: Host;
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private closing = false;
  private error?: string;
  private proposals = new Map<string, { spec: RoutineSpec; binding: string; expires: number }>();
  constructor(private db: Database) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS routines(id TEXT PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL)",
    );
  }
  private decode(row: { id: string; body: string; digest: string }) {
    if (hash(row.body) !== row.digest) throw Error("Routine journal damaged. Scheduling stopped.");
    const parsed = rowSchema.safeParse(JSON.parse(row.body));
    if (!parsed.success || parsed.data.id !== row.id || parsed.data.used > parsed.data.spec.runs)
      throw Error("Invalid routine record. Scheduling stopped.");
    return parsed.data;
  }
  private all() {
    const rows = this.db.prepare("SELECT id,body,digest FROM routines ORDER BY rowid DESC").all() as {
      id: string;
      body: string;
      digest: string;
    }[];
    return rows.map((row) => this.decode(row));
  }
  private get(id: string) {
    const row = this.db.prepare("SELECT id,body,digest FROM routines WHERE id=?").get(id) as
      | { id: string; body: string; digest: string }
      | undefined;
    return row ? this.decode(row) : undefined;
  }
  private save(input: Routine) {
    const row = rowSchema.parse({ ...input, ticket: randomUUID() });
    const body = JSON.stringify(row);
    this.db
      .prepare(
        "INSERT INTO routines VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,digest=excluded.digest",
      )
      .run(row.id, body, hash(body));
    return row;
  }
  private context() {
    if (this.closing || !this.host || this.error) throw Error(this.error ?? "Routine scheduler stopped.");
    return this.host.context();
  }
  private matches(r: Routine) {
    try {
      return this.context().binding === r.binding;
    } catch {
      return false;
    }
  }
  open(host: Host, recover: boolean) {
    if (this.host) return;
    this.host = host;
    try {
      for (const r of this.all()) {
        if (r.state === "running")
          this.save({
            ...r,
            state: "paused",
            detail: "Interrupted during a run. Review saved tasks. This occurrence will not replay.",
          });
        else if (r.state === "waiting" && (!recover || !r.spec.durable || !this.matches(r)))
          this.save({
            ...r,
            state: "paused",
            detail: "Restarted without matching authorization. Check settings before resuming.",
          });
      }
      this.arm();
    } catch {
      this.error = "Cannot restore routine records. Automatic runs stopped.";
    }
  }
  private validate(s: RoutineSpec, ctx: RoutineContext) {
    if (s.durable && !ctx.resume) throw Error("Restart recovery requires --resume-scheduled.");
    if ((s.maxUSD !== undefined || ctx.dailyUSD !== undefined) && !ctx.priced)
      throw Error("Configure model prices with --rates before scheduling.");
    if (s.first !== undefined && s.first <= Date.now())
      throw Error("Choose a future time or start immediately.");
  }
  manage(action?: RoutineAction): RoutinePanel {
    let context: RoutineContext | undefined,
      unavailable: string | undefined,
      proposal: RoutinePanel["proposal"];
    try {
      context = this.context();
    } catch (e) {
      unavailable = e instanceof Error ? e.message : "Scheduler unavailable.";
    }
    if (action !== undefined) {
      if (!action || this.closing || this.error) throw Error(this.error ?? "Invalid routine operation.");
      if (action.op === "preview") {
        const s = spec.safeParse(action.spec);
        if (!s.success) throw Error("Review the name, goal, interval, number of runs and per-run limits.");
        const ctx = this.context();
        this.validate(s.data, ctx);
        const ticket = randomUUID(),
          expires = Date.now() + 120000;
        if (this.proposals.size >= 8) this.proposals.delete(this.proposals.keys().next().value!);
        this.proposals.set(ticket, { spec: s.data, expires, binding: ctx.binding });
        proposal = { spec: s.data, ticket, expires };
      } else if (action.op === "confirm") {
        const p = this.proposals.get(action.ticket);
        this.proposals.delete(action.ticket);
        const ctx = this.context();
        if (!p || p.expires <= Date.now() || p.binding !== ctx.binding)
          throw Error("Schedule preview expired or settings changed. Review again.");
        this.validate(p.spec, ctx);
        if (this.all().length >= 20)
          throw Error("Remove a completed routine first. A project holds up to 20.");
        this.save({
          id: randomUUID(),
          ticket: "",
          spec: p.spec,
          binding: p.binding,
          model: ctx.model,
          branch: ctx.branch,
          state: "waiting",
          used: 0,
          next: p.spec.first ?? Date.now(),
          detail: "Scheduled",
        });
      } else {
        const r = typeof action.id === "string" ? this.get(action.id) : undefined;
        if (!r || r.ticket !== action.ticket) throw Error(stale);
        if (action.op === "pause" && r.state === "running")
          this.save({ ...r, hold: true, detail: "Pausing after this run" });
        else if (action.op === "pause" && r.state === "waiting")
          this.save({ ...r, state: "paused", detail: "Paused by you" });
        else if (action.op === "cancel" && ["paused", "waiting", "running"].includes(r.state))
          this.save({
            ...r,
            state: "cancelled",
            detail:
              r.state === "running"
                ? "Future runs cancelled. Manage the current task in the queue."
                : "Cancelled by you",
          });
        else if (action.op === "remove" && ["complete", "cancelled"].includes(r.state))
          this.db.prepare("DELETE FROM routines WHERE id=?").run(r.id);
        else if (
          ((action.op === "resume" && r.state === "paused") ||
            (action.op === "run" && r.state === "waiting")) &&
          r.used < r.spec.runs
        ) {
          if (!this.matches(r) || (r.spec.durable && !this.context().resume))
            throw Error("Restore the reviewed settings or create a new routine.");
          this.save({
            ...r,
            state: "waiting",
            next: action.op === "run" ? Date.now() : Math.max(Date.now(), r.next),
            hold: false,
            detail: "Scheduled",
          });
        } else throw Error(stale);
      }
      this.arm();
    }
    return { context, unavailable, rows: this.all(), proposal };
  }
  private arm() {
    clearTimeout(this.timer);
    if (this.closing || this.pending || this.error) return;
    const due = Math.min(
      ...this.all()
        .filter((r) => r.state === "waiting")
        .map((r) => r.next),
    );
    if (!Number.isFinite(due)) return;
    this.timer = setTimeout(() => void this.tick(), Math.max(0, Math.min(60000, due - Date.now())));
    this.timer.unref();
  }
  private stopOnError() {
    this.error = "Routine journal unavailable. Automatic runs stopped.";
    clearTimeout(this.timer);
  }
  async tick() {
    if (this.pending) return this.pending;
    if (this.closing || this.error || !this.host) return;
    clearTimeout(this.timer);
    this.pending = Promise.resolve()
      .then(async () => {
        for (const saved of this.all().reverse()) {
          if (this.closing) return;
          const r = this.get(saved.id);
          if (!r || r.state !== "waiting" || r.next > Date.now()) continue;
          if (r.used >= r.spec.runs || !this.matches(r)) {
            this.save({
              ...r,
              state: "paused",
              detail: "Settings changed. Restore the original launch settings to resume.",
            });
            continue;
          }
          // Capacity and daily limits must not burn an occurrence. Keep this
          // preflight synchronous with saving the dispatch record.
          const reason = this.host!.unavailable?.();
          if (reason) {
            this.save({ ...r, state: "paused", detail: reason });
            continue;
          }
          const issued = this.save({
            ...r,
            state: "running",
            used: r.used + 1,
            session: "routine-" + randomUUID(),
            detail: "Starting fresh worktree",
          });
          const guard = () => {
            const live = this.get(r.id);
            if (
              this.closing ||
              live?.state !== "running" ||
              live.session !== issued.session ||
              !this.matches(issued)
            )
              throw Error("Routine stopped or settings changed.");
          };
          try {
            await this.host!.launch(issued, guard, (passed) => this.finish(issued, passed));
          } catch (err) {
            this.finish(
              issued,
              false,
              err instanceof RoutineError
                ? err.message
                : "Could not start. Check the session limit, branch and launch settings.",
            );
          }
        }
      })
      .catch(() => this.stopOnError())
      .finally(() => {
        this.pending = undefined;
        try {
          this.arm();
        } catch {
          this.stopOnError();
        }
      });
    return this.pending;
  }
  private finish(issued: Routine, passed: boolean, why?: string) {
    try {
      const r = this.get(issued.id);
      if (!r || r.state !== "running" || r.session !== issued.session) return;
      const done = r.used >= r.spec.runs;
      const state = !passed ? "paused" : done ? "complete" : r.hold ? "paused" : "waiting";
      this.save({
        ...r,
        state,
        hold: false,
        next: Date.now() + r.spec.hours * 3600000,
        detail:
          why ??
          (!passed
            ? "Run stopped. Inspect the task before continuing."
            : done
              ? "All runs issued. Review each branch."
              : r.hold
                ? "Paused by you"
                : "Checks passed. Changes await review."),
      });
      this.arm();
    } catch {
      this.stopOnError();
    }
  }
  async stop() {
    this.closing = true;
    clearTimeout(this.timer);
    this.proposals.clear();
    await this.pending;
  }
}

export class RoutineError extends Error {}
