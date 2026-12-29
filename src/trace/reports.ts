import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { writeLocal } from "./intelligence";
import type { Task } from "./tasks";
import { taskKinds, taskKind } from "./task-kind";

// A report is historical evidence, never authorization to merge or run code.
// No prompts, reviewer responses, output or executable command lines on disk.
const count = z.number().int().nonnegative();
const attempt = z.object({
  revision: z.string().max(256),
  suite: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  at: count,
  passed: z.boolean(),
  files: count,
  checks: z.array(z.object({ name: z.string().max(40), duration: count, passed: z.boolean() })),
});
export type Attempt = z.infer<typeof attempt>;
const schema = z.object({
  id: z.string().uuid(),
  agent: z.string().max(192),
  category: z.enum(taskKinds).optional(),
  reportOnly:z.literal(true).optional(),
  exceptions: count.optional(),
  evidence: z.object({tokens:count, budget:count, sources:count, stale:count}).optional(),
  profile: z.object({
    id: z.string().uuid(),
    name: z.string().min(1).max(64),
    version: z.string().regex(/^[0-9a-f]{64}$/),
    skills: z.array(z.string().min(1).max(64)).max(6),
  }).optional(),
  engineKey: z.string().max(1024).optional(),
  team: z.array(z.string().min(1).max(192)).min(1).max(3).optional(),
  finished: count,
  rolledBackAt: count.optional(),
  result: z.enum(["ready", "blocked", "cancelled", "paused"]),
  reviewedBy: z.string().max(192).optional(),
  attempts: z.array(attempt).max(6),
  repairs: count,
  inspectionOnly: z.literal(true).optional(),
  textOnly: z.enum(["stopped", "retried", "unchanged", "changed"]).optional(),
  tokens: count,
  estimated: count,
  cost: z.number().nonnegative().optional(),
  toolCharges: z.array(z.object({
    key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), calls: count, usd: z.number().nonnegative(),
  })).max(64).optional(),
  models: z.array(z.object({
    key: z.string().min(1).max(256), calls: count, usd: z.number().nonnegative(), unknown: count,
  })).max(128).optional(),
  charges: z
    .partialRecord(
      z.enum(["primary", "review", "delegate", "summary", "planner", "tests", "docs"]),
      z.object({
        calls: count,
        usd: z.number().nonnegative(),
        unknown: count,
      }),
    )
    .optional(),
  elapsedMs: count,
});
export type TaskReport = z.infer<typeof schema>;
const limit = 200;
export class ReportStore {
  private rows: TaskReport[] = [];
  private file?: string;
  warning?: string;
  constructor(dir?: string) {
    if (!dir) return;
    this.file = path.join(dir, "reports.json");
    try {
      if (fs.existsSync(this.file)) {
        this.rows = schema
          .array()
          .max(limit)
          .parse(JSON.parse(fs.readFileSync(this.file, "utf8")));
      }
    } catch {
      this.warning = "Report history could not be read. New reports will stay in memory.";
      this.file = undefined;
    }
  }
  list() {
    return { reports: this.rows, warning: this.warning };
  }
  record(t: Task) {
    const report = schema.safeParse({
      id: t.id,
      agent: t.agent ?? "trace",
      category: taskKind(t.goal ?? ""),
      reportOnly:t.reportKind?true:undefined,
      exceptions: t.acceptance?.result?.proofs.filter(p=>p.state==="exception").length,
      evidence: t.contextPlan && {tokens:t.contextPlan.estimated, budget:t.contextPlan.budget,
        sources:t.contextPlan.sources.length, stale:t.contextPlan.stale},
      engineKey: t.engineKey,
      profile: t.profile,
      // Keep planned work distinct from direct runs in performance routing.
      team: t.planning
        ? [
            ...new Set(
              [t.agent ?? "trace", t.planning.tests, t.planning.docs].filter((s): s is string => !!s),
            ),
          ]
        : undefined,
      finished: Date.now(),
      result: t.stage,
      reviewedBy: t.assessment && t.stage === "ready" ? t.reviewer : undefined,
      attempts: t.attempts ?? [],
      repairs: t.retries,
      textOnly: t.textOnly,
      inspectionOnly: t.inspectionOnly,
      tokens: t.tokens,
      estimated: t.estimated ?? 0,
      cost: t.unpriced ? undefined : t.cost,
      charges: t.charges,
      models: t.models,
      toolCharges: t.toolCharges,
      elapsedMs: t.elapsedMs,
    });
    if (!report.success) {
      this.warning = "A task report could not be recorded.";
      return;
    }
    this.rows = [report.data, ...this.rows.filter((row) => row.id !== t.id)].slice(0, limit);
    this.persist();
  }
  rollback(id: string) {
    const report = this.rows.find((r) => r.id === id);
    if (!report || report.rolledBackAt !== undefined) return;
    report.rolledBackAt = Date.now();
    this.persist();
  }
  private persist() {
    if (this.file) {
      try {
        writeLocal(this.file, this.rows);
        this.warning = undefined;
      } catch {
        this.warning = "Could not save reports. Recent results are in memory.";
      }
    }
  }
}
