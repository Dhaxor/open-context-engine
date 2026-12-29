import type { SessionSummary } from "./registry";
import type { InboxItem } from "./inbox";

export type AlertSettings = {
  mode: "off" | "decisions" | "all";
  snooze: number;
  quiet?: { start: string; end: string };
  remind: boolean;
};
export const initialAlerts: AlertSettings = { mode: "off", snooze: 0, remind: true };

// Only these fields are allowed across the desktop bridge or into a profile.
// Times are local wall-clock times, including when travelling or across DST.
export function readAlerts(raw: unknown): AlertSettings | null {
  if (typeof raw !== "string" || raw.length > 384) return null;
  try {
    const a = JSON.parse(raw);
    if (
      !a ||
      !["off", "decisions", "all"].includes(a.mode) ||
      typeof a.remind !== "boolean" ||
      !Number.isSafeInteger(a.snooze) ||
      a.snooze < 0 ||
      a.snooze > 8640000000000000
    )
      return null;
    const result: AlertSettings = { mode: a.mode, remind: a.remind, snooze: a.snooze };
    if (a.quiet !== undefined) {
      const { start, end } = a.quiet;
      const valid = (value: unknown) =>
        typeof value === "string" && /^([01][0-9]|2[0-3]):[0-5]\d$/.test(value);
      if (!valid(start) || !valid(end) || start === end) return null;
      result.quiet = { start, end };
    }
    return result;
  } catch {
    return null;
  }
}
export function silent(settings: AlertSettings, now: number) {
  if (settings.mode === "off" || now < settings.snooze) return true;
  if (!settings.quiet) return false;
  const date = new Date(now);
  const local = [date.getHours(), date.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  const { start, end } = settings.quiet;
  return start < end ? local >= start && local < end : local >= start || local < end;
}

export type AlertTarget = { project: number; session: string; task?: string };
export type AlertSignal = AlertTarget & {
  type: "approval" | "blocked" | "review" | "finished" | "running";
  stamp: string;
};
const rank = { approval: 0, blocked: 1, review: 2, finished: 3, running: 4 };
const key = (r: AlertTarget) => JSON.stringify([r.project, r.session, r.task ?? null]);

/** No text, prompts, branches, file names or raw errors in alerts. Keep
 * a running marker so even a turn shorter than the poll can be recognized. */
export function alertSignals(project: number, sessions: SessionSummary[], rows: InboxItem[]): AlertSignal[] {
  const found = new Set<string>();
  const signals: AlertSignal[] = [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  for (const row of rows) {
    if (row.project !== project) continue;
    if (row.attached) found.add(row.session);
    const type =
      row.kind === "paused" || row.kind === "cancelled" || row.kind === "working" ? "running" : row.kind;
    signals.push({
      project,
      session: row.session,
      ...(row.task ? { task: row.task } : {}),
      type,
      stamp: [
        type,
        type === "approval" || !row.task ? byId.get(row.session)?.attention?.seq : 0,
        row.time,
        row.revision ?? "",
        row.passed,
        row.failed,
      ].join(":"),
    });
  }
  for (const s of sessions) {
    if (found.has(s.id) || s.status !== "ready") continue;
    const type = s.needsApproval
      ? "approval"
      : s.running || s.turn < 1 || s.attention?.event === "interrupted"
        ? "running"
        : s.attention?.event === "error"
          ? "blocked"
          : "finished";
    signals.push({
      project,
      session: s.id,
      type,
      stamp: type + ":" + s.turn + ":" + (s.attention?.seq ?? 0),
    });
  }
  return signals;
}

export type AlertNotice = { title: string; body: string; target?: AlertTarget };
interface Seen {
  stamp: string;
  since: number;
  due: boolean;
  reminded: boolean;
}
const reminder = 10 * 60 * 1000;
const groupWindow = 15_000;

/** One high-priority alert per batch. Remember muted events only while
 * still relevant. No burst of historical results when Studio starts. */
export class AlertQueue {
  private seen = new Map<string, Seen>();
  private sent?: { at: number; rank: number };
  private initialized = false;

  poll(
    rows: AlertSignal[],
    settings: AlertSettings,
    focused: boolean,
    now = Date.now(),
  ): AlertNotice | undefined {
    if (settings.mode === "off") {
      this.seen.clear();
      this.initialized = false;
      this.sent = undefined;
      return;
    }
    const next = new Map<string, Seen>();
    const pending: AlertSignal[] = [];
    for (const row of rows) {
      const id = key(row);
      if (next.has(id)) continue;
      const prev = this.seen.get(id);
      const same = prev?.stamp === row.stamp;
      const action = row.type === "approval" || row.type === "blocked";
      const permitted = action || (settings.mode === "all" && row.type !== "running");
      const seen: Seen = same
        ? prev
        : {
            stamp: row.stamp,
            since: now,
            reminded: false,
            due: this.initialized && (row.type !== "finished" || !!prev),
          };
      if (!permitted || focused) {
        seen.due = false;
        seen.since = now;
      } else if (
        row.type === "approval" &&
        settings.remind &&
        !seen.reminded &&
        now - seen.since >= reminder
      ) {
        seen.due = true;
        seen.reminded = true;
      }
      if (seen.due) pending.push(row);
      next.set(id, seen);
    }
    this.seen = next;
    this.initialized = true;
    if (focused || !pending.length || silent(settings, now)) return;
    pending.sort((a, b) => rank[a.type] - rank[b.type]);
    const top = pending[0],
      priority = rank[top.type];
    if (this.sent && now >= this.sent.at && now - this.sent.at < groupWindow && priority >= this.sent.rank)
      return;
    this.sent = { at: now, rank: priority };
    for (const change of pending) {
      const info = next.get(key(change))!;
      info.due = false;
      info.since = now;
    }
    if (pending.length > 1) {
      const count = pending.filter((r) => r.type === "approval" || r.type === "blocked").length;
      return {
        title: "Trace · " + pending.length + " updates",
        body: count
          ? count + " waiting for your attention. Open Inbox to review."
          : "Open Inbox to review the latest results.",
      };
    }
    const target: AlertTarget = {
      project: top.project,
      session: top.session,
      ...(top.task ? { task: top.task } : {}),
    };
    switch (top.type) {
      case "approval":
        return { title: "Trace needs approval", body: "A decision is waiting in Studio.", target };
      case "blocked":
        return {
          title: "Trace needs attention",
          body: "Open Studio to inspect a blocked task or failed session.",
          target,
        };
      case "review":
        return {
          title: "Trace is ready for review",
          body: "Inspect the changes and check results in Studio.",
          target,
        };
      case "finished":
        return { title: "Trace finished a turn", body: "Open Studio to review the response.", target };
    }
    return undefined;
  }
}
