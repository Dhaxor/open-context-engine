import { randomUUID } from "node:crypto";

export interface CiSnapshot {
  number: number;
  head: string;
  base: string;
  target: string;
  branch: string;
  sameRepo: boolean;
  status: "pending" | "failed" | "passed" | "inconclusive";
  checks: number;
  failed: string[];
}
export type CiLimits = { limit: number; budget: number };
export interface CiWatch {
  id: string;
  snapshot: CiSnapshot;
  limits?: CiLimits;
  until: number;
  checked?: number;
  stage: "watching" | "starting" | "dispatched" | "passed" | "failed" | "stopped" | "expired" | "blocked";
  detail: string;
  session?: string;
}
export interface CiPreview {
  ticket: string;
  snapshot: CiSnapshot;
  unavailable?: string;
  commands: string[];
  prepare?: string;
}
type Read = (number: number) => Promise<CiSnapshot>;
type Start = (snapshot: CiSnapshot, limits: CiLimits, guard: () => void) => Promise<string>;
const lifetime = 30 * 60_000;
const interval = 45_000;
const live = (w: CiWatch) => w.stage === "watching" || w.stage === "starting";

export function parseCi(number: number, data: unknown): CiSnapshot {
  if (!data || typeof data !== "object") throw Error("Invalid GitHub response.");
  const pr = data as Record<string, unknown>;
  const {
    headRefOid: head,
    baseRefOid: base,
    headRefName: branch,
    baseRefName: target,
    statusCheckRollup: checks,
  } = pr;
  if (
    pr.number !== number ||
    pr.state !== "OPEN" ||
    typeof head !== "string" ||
    typeof base !== "string" ||
    ![head, base].every((v) => /^[a-f0-9]{40}$/.test(v)) ||
    typeof branch !== "string" ||
    !branch ||
    typeof target !== "string" ||
    !target ||
    !Array.isArray(checks) ||
    checks.length > 100
  )
    throw Error("Pull request is closed or its checks are unavailable.");
  let pending = !checks.length,
    unknown = false,
    success = false;
  const failed: string[] = [];
  for (const check of checks) {
    if (!check || typeof check !== "object") {
      unknown = true;
      continue;
    }
    const state =
      check.status && check.status !== "COMPLETED" ? check.status : check.conclusion || check.state;
    if (["PENDING", "IN_PROGRESS", "QUEUED", "WAITING", "REQUESTED", "EXPECTED"].includes(state))
      pending = true;
    else if (["FAILURE", "ERROR", "TIMED_OUT"].includes(state))
      failed.push(
        String(check.name || check.context || "Unnamed check")
          .replace(/[\x00-\x1f\x7f]/g, " ")
          .slice(0, 120),
      );
    else if (state === "SUCCESS") success = true;
    else if (!["SKIPPED", "NEUTRAL"].includes(state)) unknown = true;
  }
  return {
    number,
    head,
    base,
    branch,
    target,
    sameRepo: pr.isCrossRepository === false,
    checks: checks.length,
    failed,
    status: pending
      ? "pending"
      : unknown
        ? "inconclusive"
        : failed.length
          ? "failed"
          : success
            ? "passed"
            : "inconclusive",
  };
}

export function assertCiPin(pin: CiSnapshot, now: CiSnapshot) {
  if (
    pin.number !== now.number ||
    pin.head !== now.head ||
    pin.base !== now.base ||
    pin.target !== now.target ||
    pin.branch !== now.branch ||
    pin.sameRepo !== now.sameRepo
  )
    throw Error("Pull request changed. Review the new head and base.");
}

export function assertCiFailure(pin: CiSnapshot, now: CiSnapshot) {
  assertCiPin(pin, now);
  if (
    !now.sameRepo ||
    now.status !== "failed" ||
    JSON.stringify([...now.failed].sort()) !== JSON.stringify([...pin.failed].sort())
  )
    throw Error("The failing checks changed. Review CI before continuing.");
}

// Process-local watches carry no restart authority. Never retry a failed
// dispatch, even after a partial checkout. A queue task has its own controls.
export class CiMonitor {
  private watches = new Map<string, CiWatch>();
  private tickets = new Map<string, { pin: CiSnapshot; until: number; repair: boolean }>();
  private timers = new Map<string, NodeJS.Timeout>();
  private running = new Map<string, Promise<void>>();
  private dispatched = new Set<string>();
  private closed = false;
  constructor(
    private read: Read,
    private start: Start,
  ) {}
  list() {
    return [...this.watches.values()].reverse().map((w) => structuredClone(w));
  }
  async preview(
    number: number,
    head: string,
    config: { commands: string[]; prepare?: string; unavailable?: string },
  ): Promise<CiPreview> {
    const pin = await this.read(number);
    if (pin.head !== head || this.closed) throw Error("Pull request changed. Refresh checks.");
    const ticket = randomUUID();
    const unavailable = !pin.sameRepo
      ? "Forks can be watched without running code."
      : config.unavailable ||
        (!config.commands.length ? "Launch Trace with a trusted --check to repair." : undefined);
    while (this.tickets.size >= 32) this.tickets.delete(this.tickets.keys().next().value!);
    this.tickets.set(ticket, { pin, until: Date.now() + 300000, repair: !unavailable });
    return { ...config, unavailable, snapshot: structuredClone(pin), ticket };
  }
  arm(ticket: string, limits?: CiLimits, confirmedHead?: string) {
    const preview = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (this.closed || !preview || preview.until <= Date.now())
      throw Error("Review CI again before starting.");
    const { pin } = preview;
    if (limits && pin.head.slice(0, 8) !== confirmedHead) throw Error("Confirm the reviewed head commit.");
    if (
      limits &&
      (!preview.repair || ![1, 2, 3].includes(limits.limit) || ![10000, 25000, 50000].includes(limits.budget))
    )
      throw Error("Choose available CI repair limits.");
    const active = this.list().filter(live);
    if (active.length >= 4 || active.some((w) => w.snapshot.number === pin.number))
      throw Error("Stop an existing CI watch first.");
    if (
      limits &&
      (this.dispatched.has(pin.head) || active.some((w) => w.limits && w.snapshot.head === pin.head))
    )
      throw Error("A repair was already started for this commit.");
    while (this.watches.size >= 24) {
      const old = [...this.watches.values()].find((w) => !live(w))!;
      this.watches.delete(old.id);
    }
    const w: CiWatch = {
      id: randomUUID(),
      snapshot: pin,
      limits: limits && { ...limits },
      until: Date.now() + lifetime,
      stage: "watching",
      detail: "Checking GitHub",
    };
    this.watches.set(w.id, w);
    this.poll(w);
    return structuredClone(w);
  }
  stop(id: string) {
    const w = this.watches.get(id);
    if (!w || !live(w)) throw Error("Watch ended. Use the task controls for a started repair.");
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    w.stage = "stopped";
    w.detail = "Stopped by user";
  }
  async pollNow(id: string) {
    const w = this.watches.get(id);
    if (!w || !live(w)) return;
    if (this.running.has(id)) return this.running.get(id);
    if (w.checked && Date.now() - w.checked < 5000) throw Error("Wait five seconds before checking again.");
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    return this.poll(w);
  }
  private poll(w: CiWatch) {
    const job = this.check(w).finally(() => this.running.delete(w.id));
    this.running.set(w.id, job);
    return job;
  }
  private async check(w: CiWatch) {
    const guard = () => {
      if (!live(w) || this.closed || Date.now() >= w.until) throw Error("CI watch stopped or expired.");
    };
    try {
      guard();
      const now = await this.read(w.snapshot.number);
      guard();
      assertCiPin(w.snapshot, now);
      w.snapshot = now;
      w.checked = Date.now();
      if (now.status === "pending") {
        w.detail = now.checks ? "Waiting for checks to finish" : "Waiting for the first check";
        const timer = setTimeout(
          () => {
            this.timers.delete(w.id);
            void this.poll(w);
          },
          Math.min(interval, w.until - Date.now()),
        );
        timer.unref?.();
        this.timers.set(w.id, timer);
        return;
      }
      if (now.status === "inconclusive")
        throw Error("No definitive result. Review skipped, cancelled or unknown checks.");
      if (now.status === "passed") {
        w.stage = "passed";
        w.detail = "CI passed";
        return;
      }
      if (!w.limits) {
        w.stage = "failed";
        w.detail = "CI failed";
        return;
      }
      w.stage = "starting";
      w.detail = "Preparing an isolated checkout";
      w.session = await this.start(now, w.limits, guard);
      this.dispatched.add(now.head);
      w.stage = "dispatched";
      w.detail = "Repair task started";
    } catch (e) {
      if (!live(w)) return;
      w.stage = Date.now() >= w.until ? "expired" : "blocked";
      w.detail =
        w.stage === "expired"
          ? "Watch expired"
          : e instanceof Error
            ? e.message.slice(0, 220)
            : "Unable to check GitHub.";
    }
  }
  async close() {
    this.closed = true;
    for (const w of this.watches.values()) if (live(w)) this.stop(w.id);
    this.tickets.clear();
    await Promise.all([...this.running.values()]);
  }
}
