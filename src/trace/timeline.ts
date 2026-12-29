import { quantity } from "./format";
import type { Block, Turn, ViewState } from "./view-model";
import type { Task } from "./tasks";
export type MomentKind =
  | "goal"
  | "evidence"
  | "action"
  | "edit"
  | "decision"
  | "checkpoint"
  | "check"
  | "repair"
  | "result";
export interface Moment {
  key: string;
  kind: MomentKind;
  turn?: number;
  at?: number;
  replayed?: true;
  revision?: string;
  title: string;
  description?: string;
  links?: Array<{ file: string; line: number; why?: string }>;
  diff?: string;
  checkpoint?: string;
  status?: "error" | "ok" | "live";
  evidence?: "run" | "criterion";
  proof?: import("./acceptance").Proof["state"];
}
const short = (s: string) => s.trim().replace(/\s+/g, " ").slice(0, 160);
// Only present facts the user can inspect. Never infer what a model was
// thinking from its progress, or interpret a proposed edit as a passing test.
export function turnMoments(t: Turn) {
  const items: Moment[] = [];
  let at = t.began;
  const add = (m: Omit<Moment, "turn" | "key">) =>
    items.push({ key: t.turn + "-" + items.length, turn: t.turn, at, replayed: t.replayed, ...m });
  add({ kind: "goal", title: short(t.prompt) || "Turn " + t.turn, description: t.prompt });
  let marker = 0;
  function recordThrough(after: number) {
    while (t.marks?.[marker] && t.marks[marker].after <= after) {
      const mark = t.marks[marker++];
      add({
        kind: mark.kind,
        title: mark.title,
        description: mark.detail,
        at: mark.at,
        status: mark.failed ? "error" : undefined,
      });
    }
  }
  function walk(blocks: Block[]) {
    for (const [index, b] of blocks.entries()) {
      if (blocks === t.blocks) {
        recordThrough(index);
        at = t.recorded?.[index];
      }
      switch (b.kind) {
        case "retrieval":
          add({
            kind: "evidence",
            title: short(b.trace.query),
            description:
              b.trace.chunks.length +
              " matches · " +
              b.trace.searchMode +
              " · " +
              Math.round(b.trace.durationMs) +
              " ms",
            links: b.trace.chunks.map((c) => ({
              file: c.path,
              line: c.startLine,
              why: c.via + " · " + c.tokens + " tokens",
            })),
          });
          break;
        case "edit":
          add({
            kind: "edit",
            title:
              { create: "Created", remove: "Removed", "str-replace": "Edited" }[b.edit.kind] +
              " " +
              b.edit.path,
            diff: b.edit.diff,
            links: [{ file: b.edit.path, line: 1 }],
          });
          break;
        case "tool": {
          const path = typeof b.args?.path === "string" ? b.args.path : undefined;
          const command = typeof b.args?.command === "string" ? b.args.command : undefined;
          const label = path || command;
          add({
            kind: /^(read-file|view|view-range|codebase-retrieval|search|find-files|list-directory|list-files|repo-map|find-symbol-definition|find-symbol-references)$/.test(
              b.name,
            )
              ? "evidence"
              : "action",
            title: b.name + (label ? " · " + short(label) : ""),
            links: path ? [{ file: path, line: 1 }] : undefined,
            description: [command, b.result, b.ms !== undefined ? b.ms + " ms" : ""]
              .filter(Boolean)
              .join("\n"),
            status: b.ok === undefined ? undefined : b.ok ? "ok" : "error",
          });
          break;
        }
        case "subagent":
          add({
            kind: "action",
            title: "Delegated · " + short(b.task),
            description: b.task,
            status: b.done ? (b.done.ok ? "ok" : "error") : undefined,
          });
          walk(b.blocks);
          break;
        case "text":
          if (b.text.trim()) add({ kind: "result", title: "Agent response", description: b.text });
          break;
      }
    }
  }
  walk(t.blocks);
  recordThrough(t.blocks.length);
  if (t.checkpoint)
    add({
      kind: "checkpoint",
      at: Date.parse(t.checkpoint.ts),
      title: "Checkpoint " + t.checkpoint.short,
      description:
        quantity(t.checkpoint.filesTouched, "recorded file change") +
        " · " +
        t.checkpoint.ts +
        (t.stats
          ? "\n" +
            quantity(t.stats.toolCalls, "tool call") +
            " · " +
            quantity(t.stats.toolErrors, "error") +
            " · " +
            t.stats.durationMs +
            " ms"
          : ""),
      checkpoint: t.checkpoint.hash,
    });
  return items;
}
export function taskMoments(task?: Task): Moment[] {
  if (!task) return [];
  const items: Moment[] = [];
  const add = (m: Omit<Moment, "key">) => items.push({ key: "task-" + items.length, ...m });
  const latest = task.log.at(-1)?.time;
  const start = task.log[0]?.time;
  add({ kind: "goal", title: "Task · " + short(task.title || task.goal), description: task.goal, at: start });
  if (task.acceptance) {
    const a = task.acceptance;
    add({
      kind: "decision",
      title: "Approved evidence plan",
      at: start,
      description: [
        a.baseline ? "Check the original revision first" : "Check the final revision",
        ...a.criteria.map((r, i) => i + 1 + ". " + r.label + " · " + r.kind),
      ].join("\n"),
    });
  }
  if (task.contextPlan) {
    const c = task.contextPlan;
    add({
      kind: "evidence",
      title: "Compiled project context",
      at: latest,
      links: c.sources
        .filter((x) => x.path)
        .map((x) => ({ file: x.path!, line: x.line ?? 1, why: x.kind + " · " + x.reason })),
      description:
        "Latest selection · ~" +
        c.estimated +
        " of " +
        c.window +
        " tokens\n" +
        c.sources
          .filter((x) => !x.path)
          .map((x) => x.reason)
          .join("\n"),
    });
  }
  for (const e of task.log) {
    add({
      kind: e.stage === "repairing" ? "repair" : e.stage === "checking" ? "check" : "action",
      title: e.stage,
      description: e.detail,
      at: e.time,
      status: e.stage === "blocked" ? "error" : undefined,
    });
  }
  const attempts = task.attempts ?? [];
  for (const [idx, run] of attempts.entries()) {
    const failed = run.checks.filter((c) => !c.passed).length;
    add({
      kind: "check",
      evidence: "run",
      at: run.at,
      revision: run.revision,
      title: "Run " + (idx + 1) + " · " + (run.passed ? "Passed" : "Failed"),
      status: run.passed ? "ok" : "error",
      description:
        run.checks.length -
        failed +
        " of " +
        run.checks.length +
        " checks passed · " +
        run.files +
        " changed files\n" +
        run.checks
          .map((c) => (c.passed ? "Passed" : "Failed") + " · " + c.name + " · " + c.duration + " ms")
          .join("\n"),
    });
  }
  if (!attempts.length)
    for (const check of task.checks ?? [])
      add({
        kind: "check",
        at: latest,
        revision: task.revision,
        evidence: "run",
        title: check.name,
        status: check.passed ? "ok" : "error",
        description: (check.passed ? "Passed" : "Failed") + " · " + check.duration + " ms",
      });
  const result = task.acceptance?.result;
  if (result) {
    for (const [i, p] of result.proofs.entries()) {
      const rule = task.acceptance!.criteria[i];
      add({
        kind: p.state === "passed" || p.state === "missing" ? "check" : "decision",
        evidence: "criterion",
        proof: p.state,
        title: rule?.label ?? "Acceptance evidence",
        at: latest,
        revision: result.revision,
        description:
          p.state + " · " + p.detail + (p.changedCheck ? "\nChanged check · " + p.changedCheck : ""),
        status:
          p.state === "passed"
            ? "ok"
            : p.state === "missing"
              ? "error"
              : p.state === "review"
                ? "live"
                : undefined,
        links: rule && "path" in rule ? [{ file: rule.path, line: 1 }] : undefined,
      });
    }
    if (result.changes.length)
      add({
        kind: "check",
        at: latest,
        title: "Baseline comparison",
        revision: result.revision,
        description: result.changes
          .map((status, i) => (task.checks?.[i]?.name ?? "Check " + (i + 1)) + " · " + status)
          .join("\n"),
      });
  }
  if (task.assessment)
    add({
      kind: "decision",
      title: "Review assessment",
      description: task.assessment,
      at: latest,
      revision: task.revision,
    });
  if (["ready", "blocked", "paused", "cancelled"].includes(task.stage))
    add({
      kind: "result",
      at: latest,
      revision: task.revision,
      title:
        task.stage === "ready"
          ? "Ready for review"
          : task.stage === "paused"
            ? "Paused"
            : task.stage === "cancelled"
              ? "Cancelled"
              : "Blocked",
      description: task.detail,
      status: task.stage === "blocked" ? "error" : undefined,
    });
  return items;
}

// The reducer produces immutable turns. Streaming one token should never have
// to traverse every past diff, result and retrieval list in a long session.
const past = new WeakMap<Turn, Moment[]>();
function cached(t: Turn) {
  const known = past.get(t);
  if (known) return known;
  const now = turnMoments(t);
  past.set(t, now);
  return now;
}
export function timeline(state: Pick<ViewState, "turns">, task?: Task) {
  const records = state.turns.flatMap(cached);
  if (!task) return records;
  const taskLog = taskMoments(task);
  // Replayed message times are unknown. Keep message and tool order intact.
  if (records.some((m) => m.at === undefined || m.replayed)) return records.concat(taskLog);
  return records.concat(taskLog).sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
}
// The compact view answers "what's happening now?". Do not flatten and
// sort a long conversation on every streamed token. Full replay keeps prior
// turns and superseded attempts, including checks on abandoned revisions.
export function currentRoute(turn?: Turn, task?: Task, log = taskMoments(task)) {
  const words = turn ? cached(turn) : [];
  const steps: Partial<Record<"goal" | "evidence" | "work" | "checks" | "result", Moment>> = {};
  let active: keyof typeof steps = "goal";
  for (const item of words) {
    switch (item.kind) {
      case "checkpoint":
        // A snapshot marks the end of a turn. Leave the actual edit and the
        // last response reachable, even if the checkpoint was emitted later.
        if (!steps.work) steps.work = item;
        continue;
      case "goal":
        active = "goal";
        break;
      case "evidence":
      case "decision":
        active = "evidence";
        break;
      case "result":
        active = "result";
        break;
      default:
        active = "work";
    }
    steps[active] = item;
  }

  let verified = false;
  let attention: string | undefined;
  if (task) {
    const newest = log.slice().reverse();
    const find = (kind: MomentKind) => newest.find((item) => item.kind === kind);
    steps.goal = find("goal") ?? steps.goal;
    steps.evidence ??= find("evidence") ?? find("decision");
    // Agent text can precede verification. Only a real task outcome can
    // occupy Result while a job is attached to the conversation.
    steps.result = find("result");
    const latestAttempt = task.attempts?.at(-1);
    const current = !!task.revision && (!latestAttempt || latestAttempt.revision === task.revision);
    const matches = log.filter(
      (item) =>
        item.evidence === "run" &&
        (current ? item.revision === task.revision : item.revision === latestAttempt?.revision),
    );
    const criteria = log.filter(
      (item) => current && item.revision === task.revision && item.evidence === "criterion",
    );
    const missing = criteria.find((item) => item.proof === "missing");
    const pending = criteria.find((item) => item.proof === "review");
    const exception = criteria.find((item) => item.proof === "exception");
    if (task.checks?.length) {
      const failing = task.checks.some((c) => !c.passed) || latestAttempt?.passed === false;
      const latest = matches.at(-1);
      if (failing)
        steps.checks =
          matches
            .slice()
            .reverse()
            .find((m) => m.status === "error") ?? latest;
      else if (current) {
        steps.checks = missing ?? pending ?? exception ?? latest;
        if (!missing) {
          if (pending) attention = "Waiting for human confirmation";
          else if (exception) attention = "Accepted with an exception";
          else if (criteria.length < (task.acceptance?.criteria.length ?? 0))
            attention = "Current revision lacks acceptance evidence";
          else verified = latest?.status === "ok";
        }
      }
    }
    if (steps.result) active = "result";
    else if (task.stage === "checking") {
      const progress = newest.find(
        (item) => item.kind === "check" && !item.evidence && item.status === undefined && !item.revision,
      );
      steps.checks = progress ?? steps.checks;
      verified = false;
      attention = undefined;
      active = "checks";
    } else if (task.stage === "repairing") {
      steps.work = find("repair") ?? steps.work;
      active = "work";
    } else if (task.stage === "working" && (!steps.work || active === "result")) {
      steps.work ??= find("action");
      if (active !== "evidence") active = "work";
    } else if (task.stage === "queued") active = "goal";
  }
  return { steps, active, verified, attention };
}

export function frameAt(items: Moment[], index: number) {
  const edits = new Map<string, number>(),
    sources = new Map<string, number>();
  let before: number | undefined;
  const links = new Map<Moment["kind"], number>();
  for (let i = 0; i <= index && i < items.length; i++) {
    const item = items[i];
    links.set(item.kind, i);
    if (item.kind === "checkpoint") before = i;
    if (item.kind === "edit" || item.kind === "evidence")
      for (const l of item.links ?? []) (item.kind === "edit" ? edits : sources).set(l.file, i);
  }
  const after = items.findIndex(
    (m, i) => i > index && m.kind === "checkpoint" && m.turn === items[index]?.turn,
  );
  return { edits, sources, before, after: after === -1 ? undefined : after, links };
}
