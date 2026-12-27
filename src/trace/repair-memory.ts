import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import { isKeyishPath } from "../core/keyish";
import type { EditProposal } from "../agent/types";
import type { Verification } from "./verification";
import { formatRepairHint } from "./repair-hint";
import { repairBlobDiff, verifiedRepairEdits } from "./rollback";

// These labels are the complete vocabulary that can be learned. Neither
// diagnostic output nor a source line becomes a reusable instruction.
const operations = [
  "Filled a missing expression",
  "Added a guard",
  "Added await",
  "Updated imports",
  "Adjusted whitespace",
  "Changed a test",
  "Added a file",
  "Removed a file",
  "Inserted lines",
  "Removed lines",
  "Replaced code",
  "Combined edits",
] as const;
const categories = [
  "Syntax error",
  "Type error",
  "Missing dependency",
  "Assertion failure",
  "Whitespace error",
  "Check failure",
] as const;
const tree = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const pathLabel = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (file) =>
      !isKeyishPath(file) &&
      file
        .split("/")
        .every((part) => /^[a-zA-Z0-9_.@+-]+$/.test(part) && !/^(\.{1,2}|\.git|\.open-context)$/i.test(part)),
  );
const line = z.number().int().positive().max(16777217);
const rangeLimit = 16;
const change = z.object({ file: pathLabel, start: line, end: line, operation: z.enum(operations) }).strict();
const lesson = z
  .object({
    task: z.string().uuid(),
    signature: digest,
    from: tree,
    to: tree,
    category: z.enum(categories),
    changes: z.array(change).min(1).max(rangeLimit),
    checks: z.number().int().positive(),
    time: z.number().int().nonnegative(),
  })
  .strict();
export type Lesson = z.infer<typeof lesson>;
export type RepairCard = Omit<Lesson, "task" | "signature"> & {
  id: string;
  version: string;
  approved: boolean;
};

function hash(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
function category(output: string): Lesson["category"] {
  if (/SyntaxError|syntax error|unexpected token|TS1\d{3}:/i.test(output)) return "Syntax error";
  if (/Cannot find (?:module|package)|ModuleNotFoundError|unresolved import/i.test(output))
    return "Missing dependency";
  if (/TypeError|type mismatch|TS2\d{3}:/i.test(output)) return "Type error";
  if (/AssertionError|assertion failed|expected .* to (?:be|equal)/i.test(output)) return "Assertion failure";
  if (/trailing whitespace|space before tab/i.test(output)) return "Whitespace error";
  return "Check failure";
}

// Normalize worktree locations only. Other variations are deliberately a
// miss, including a different test command with the same executable name.
export function failureSignal(result: Verification, cwd: string) {
  const bad = result.checks.filter((c) => !c.passed);
  if (result.stale || result.passed || !bad.length || !cwd) return;
  const from = result.revision.split(":")[1];
  if (!tree.safeParse(from).success) return;
  const checks = hash(result.checks.map((c) => c.name));
  // Node prints both native paths and escaped string literals in the
  // requireStack of a MODULE_NOT_FOUND error on Windows.
  const escaped = cwd.replaceAll("\\", "\\\\");
  const failures = bad.map((c) => [
    c.name,
    c.output
      .replaceAll(escaped, "<checkout>")
      .replaceAll(cwd, "<checkout>")
      .replaceAll(cwd.replaceAll("\\", "/"), "<checkout>"),
  ]);
  return {
    revision: result.revision,
    // Commands and Git whitespace checks cap their reports at 8,000
    // characters. A matching prefix cannot prove the same failure.
    truncated: bad.some((c) => c.output.length >= 8000),
    from,
    checks,
    category: category(bad[0].output),
    signature: hash([from, checks, failures]),
  };
}
export type FailureSignal = NonNullable<ReturnType<typeof failureSignal>>;

function summarize(file: string, before: string | null, after: string | null) {
  const a = before === null ? [] : before.split("\n");
  const b = after === null ? [] : after.split("\n");
  let i = 0,
    j = a.length,
    k = b.length;
  while (i < j && i < k && a[i] === b[i]) i++;
  while (j > i && k > i && a[j - 1] === b[k - 1]) {
    j--;
    k--;
  }
  const old = a.slice(i, j).join("\n"),
    next = b.slice(i, k).join("\n");
  // Use line numbers in the failing file, even if the fix changed its length.
  const start = Math.min(i + 1, Math.max(1, a.length));
  let operation: (typeof operations)[number] = "Replaced code";
  if (before === null) operation = "Added a file";
  else if (after === null) operation = "Removed a file";
  else if (/(?:^|\/)(?:tests?|__tests__)\//i.test(file) || /\.(?:spec|test)\./i.test(file))
    operation = "Changed a test";
  else if (old.replace(/\s/g, "") === next.replace(/\s/g, "")) operation = "Adjusted whitespace";
  else if (/=\s*;/.test(old) && !/[=]\s*;/.test(next) && /=\s*[^;\s]/.test(next))
    operation = "Filled a missing expression";
  else if (!/\bawait\b/.test(old) && /\bawait\b/.test(next)) operation = "Added await";
  else if (/^(?:[ \t]*(?:import |from ))|\brequire\(/m.test(next)) operation = "Updated imports";
  else if (!/\bif\s*\(/.test(old) && /\bif\s*\(/.test(next)) operation = "Added a guard";
  else if (i === j) operation = "Inserted lines";
  else if (i === k) operation = "Removed lines";
  return { file, start, end: Math.max(start, j), operation };
}

// Ask Git for the gaps between two already verified blobs, never for the
// current checkout or a patch supplied by a model. Keep failure coordinates
// even when an earlier insertion shifted the passing file's line numbers.
async function regions(
  cwd: string,
  width: number,
  file: string,
  before: string | null,
  after: string | null,
) {
  const whole = summarize(file, before, after);
  if (!before || !after || whole.start === whole.end) return [whole];
  const patch = await repairBlobDiff(cwd, before, after, width);
  const a = before.split(/(?<=\n)/),
    b = after.split(/(?<=\n)/);
  const parts: Lesson["changes"] = [];
  let left = 0,
    right = 0;
  for (const h of patch.matchAll(/(?:^|\n)@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/g)) {
    const oldCount = Number(h[2] ?? 1),
      newCount = Number(h[4] ?? 1);
    const start = Number(h[1]) - Number(oldCount > 0),
      next = Number(h[3]) - Number(newCount > 0);
    if (
      start < left ||
      next < right ||
      start + oldCount > a.length ||
      next + newCount > b.length ||
      !(oldCount || newCount) ||
      a.slice(left, start).join("") !== b.slice(right, next).join("")
    )
      throw Error("Inconsistent repair ranges.");
    left = start + oldCount;
    right = next + newCount;
    const old = a.slice(start, left).join(""),
      value = b.slice(next, right).join("");
    const operation = summarize(file, old, value).operation;
    const anchor = Math.min(start + 1, a.length);
    parts.push({ file, start: anchor, end: Math.max(anchor, left), operation });
    if (parts.length > rangeLimit) return [{ ...whole, operation: "Combined edits" as const }];
  }
  if (!parts.length || a.slice(left).join("") !== b.slice(right).join(""))
    throw Error("Incomplete repair ranges.");
  return parts;
}

export async function provenLesson(
  task: string,
  cwd: string,
  failed: FailureSignal,
  passed: Verification,
  edits: EditProposal[],
  current: () => Promise<string>,
) {
  if (
    failed.truncated ||
    !passed.passed ||
    passed.stale ||
    passed.checks.some((c) => !c.passed) ||
    hash(passed.checks.map((c) => c.name)) !== failed.checks
  )
    return;
  const net = await verifiedRepairEdits(cwd, failed.revision, passed.revision, edits, current);
  if (
    net.size > 8 ||
    [...net].some(
      ([file, d]) =>
        !pathLabel.safeParse(file).success ||
        (d.before?.length ?? 0) > 262144 ||
        (d.after?.length ?? 0) > 262144,
    )
  )
    return;
  const groups = [];
  for (const [file, d] of net) groups.push(await regions(cwd, failed.from.length, file, d.before, d.after));
  if ((await current()) !== passed.revision) throw Error("Checkout changed during repair analysis.");
  const ranges = groups.flat();
  // Keep every file even in large repairs. A combined span is marked
  // explicitly rather than silently omitting later edits from the prompt.
  const changes =
    ranges.length <= rangeLimit
      ? ranges
      : groups.map((group) =>
          group.length === 1
            ? group[0]
            : {
                file: group[0].file,
                start: group[0].start,
                end: group[group.length - 1].end,
                operation: "Combined edits" as const,
              },
        );
  return lesson.parse({
    task,
    from: failed.from,
    to: passed.revision.split(":")[1],
    signature: failed.signature,
    category: failed.category,
    checks: passed.checks.length,
    time: Date.now(),
    changes,
  });
}

const row = z.object({
  id: z.string().uuid(),
  version: z.string().uuid(),
  approved: z.literal(0).or(z.literal(1)),
  record: z.string().max(8192),
  seal: digest,
  task: z.string().uuid(),
});
function read(raw: unknown) {
  const r = row.parse(raw);
  const data = lesson.parse(JSON.parse(r.record));
  if (data.task !== r.task || hash([r.id, r.version, r.approved, r.record]) !== r.seal)
    throw Error("Repair record changed.");
  return { id: r.id, version: r.version, approved: !!r.approved, ...data };
}
function cards(db: Database): RepairCard[] {
  return db
    .prepare("SELECT * FROM repair_lessons ORDER BY rowid DESC LIMIT 100")
    .all()
    .map((raw) => {
      const { task, signature, ...card } = read(raw);
      return card;
    });
}

// Opening Intelligence in a second Studio must not take the project lease.
export function readRepairs(dir?: string) {
  if (!dir || !existsSync(join(dir, "schedules.sqlite"))) return [];
  const Sqlite = require("better-sqlite3") as typeof import("better-sqlite3");
  const db = new Sqlite(join(dir, "schedules.sqlite"), { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='repair_lessons'").get())
      return [];
    return cards(db);
  } finally {
    db.close();
  }
}

// All mutations run under the exclusive TaskWriter lease. An observation
// never inherits approval from an older repair of the same failure.
export class RepairBook {
  constructor(private db: Database) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS repair_lessons (id TEXT PRIMARY KEY, version TEXT NOT NULL, approved INTEGER NOT NULL, record TEXT NOT NULL, seal TEXT NOT NULL, task TEXT NOT NULL)",
    );
  }
  list() {
    return cards(this.db);
  }
  private all() {
    return this.db.prepare("SELECT * FROM repair_lessons ORDER BY rowid DESC LIMIT 100").all().map(read);
  }
  record(value: Lesson) {
    const data = lesson.parse(value);
    const id = randomUUID(),
      version = randomUUID(),
      record = JSON.stringify(data);
    this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO repair_lessons VALUES(?,?,?,?,?,?)")
        .run(id, version, 0, record, hash([id, version, 0, record]), data.task);
      this.db.exec(
        "DELETE FROM repair_lessons WHERE rowid NOT IN (SELECT rowid FROM repair_lessons ORDER BY rowid DESC LIMIT 100)",
      );
    })();
  }
  decide(id: string, version: string, action: "approve" | "pause" | "forget") {
    const raw = this.db.prepare("SELECT * FROM repair_lessons WHERE id=? AND version=?").get(id, version);
    if (!raw) throw Error("Repair changed. Refresh the list before deciding.");
    const item = read(raw);
    if (action === "forget") {
      this.db.prepare("DELETE FROM repair_lessons WHERE id=? AND version=?").run(id, version);
      return;
    }
    if (action !== (item.approved ? "pause" : "approve")) throw Error("Invalid repair decision.");
    const next = randomUUID(),
      approved = Number(!item.approved);
    const { record } = row.parse(raw);
    this.db
      .prepare("UPDATE repair_lessons SET approved=?,version=?,seal=? WHERE id=? AND version=?")
      .run(approved, next, hash([id, next, approved, record]), id, version);
  }
  revoke(task: string) {
    this.db.prepare("DELETE FROM repair_lessons WHERE task=?").run(task);
  }
  hint(signal: FailureSignal, allowed: (file: string) => boolean) {
    if (signal.truncated) return;
    const prior = this.all().find(
      (r) =>
        r.approved &&
        r.signature === signal.signature &&
        r.from === signal.from &&
        r.changes.every((c) => allowed(c.file)),
    );
    if (!prior) return;
    return { id: prior.id, text: formatRepairHint(prior.changes) };
  }
}
