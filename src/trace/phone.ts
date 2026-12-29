import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { companionConfig, listenCompanion, type CompanionConfig } from "./companion";
import type { TraceSession } from "./session";
import type { SessionRegistry } from "./registry";
import type { PendingApproval, RunPhase, TraceEnvelope } from "./protocol";
import { countOccurrences } from "../core/diff";
import { privateLine, reviewPath } from "./review-file";

export type PhoneConfig = CompanionConfig;
export const phoneConfig = (port: unknown, origin?: unknown) => companionConfig("phone", port, origin);
type SessionTarget = { project: number; session: string; trace: TraceSession; registry?: SessionRegistry };
type Rights = { edits: boolean; answers: boolean; monitor?: boolean };
// Only outcome counts leave the task journal. Keep task titles, check names,
// logs, branch names, identities and repository paths out of status access.
const stages = [
  "queued",
  "working",
  "checking",
  "repairing",
  "paused",
  "blocked",
  "ready",
  "cancelled",
] as const;
export type PhoneWork = {
  stage: (typeof stages)[number];
  passed: number;
  failed: number;
  needsReview: boolean;
};
export function progress(target: SessionTarget): PhoneWork | undefined {
  const task = target.registry?.tasks?.list().find((t) => t.session === target.session && t.attached);
  if (!task || !stages.includes(task.stage)) return;
  const checks = task.stage === "ready" || task.stage === "blocked" ? (task.checks ?? []) : [];
  return {
    stage: task.stage,
    passed: checks.filter((c) => c.passed === true).length,
    failed: checks.filter((c) => c.passed === false).length,
    needsReview: !!(task.awaitingCriteria || task.plan?.awaiting || task.conflict),
  };
}

type Info = { project: number; session: string; ticket: string; until: number };
export type PhonePanel =
  | { state: "off"; origin: string }
  | (Info &
      (
        | { state: "inviting"; url: string }
        | { state: "pending"; device: string; code: string }
        | ({ state: "active"; device: string } & Rights)
      ));
export type PhoneAction =
  | { op: "invite"; session: string }
  | { op: "stop"; ticket: string }
  | ({ op: "approve"; ticket: string; minutes: number } & Rights);
type Edit = { ticket: string; path: string; before: string; after: string; until: number };
type Proposal = { edit: Edit; revision: string; request: PendingApproval };
export type PhoneSnapshot =
  | { state: "pending"; code: string; until: number }
  | (Rights & {
      state: "active";
      until: number;
      turn: number;
      phase: RunPhase;
      tools: number;
      failed: number;
      changes: number;
      input: number;
      output: number;
      activity: string[];
      work?: PhoneWork;
      answer?: string;
      edit?: Edit;
      desktop: boolean;
    });
const opaque = () => randomBytes(32).toString("base64url");
// Only a complete, single-match edit to the original indexed document can
// leave the host. Never send shell commands, raw tool calls or truncated diffs.
function inspect(trace: TraceSession, request: PendingApproval) {
  try {
    const tools = trace.workspaceTools;
    const args = request.call.arguments;
    if (
      request.kind !== "edit" ||
      request.call.name !== "str-replace" ||
      !tools ||
      !args ||
      request.onceOnly ||
      Object.keys(args).some((k) => !["path", "old_str", "new_str", "replace_all"].includes(k))
    )
      return;
    const { path, old_str: before, new_str: after } = args;
    if (
      typeof path !== "string" ||
      !reviewPath(path) ||
      request.title !== "edit " + path ||
      args.replace_all ||
      typeof before !== "string" ||
      !before.trim() ||
      typeof after !== "string" ||
      (after.length > 0 && !after.trim()) ||
      before.length + after.length > 6000 ||
      [before, after].some((v) => v.split("\n").some(privateLine)) ||
      !tools.gitPathAllowed(path)
    )
      return;
    const doc = tools.document(path);
    if (!doc.editable || countOccurrences(doc.text, before) !== 1) return;
    return { path, before, after, revision: doc.revision };
  } catch {
    return;
  }
}
export class PhoneAccess {
  private panel: PhonePanel;
  private target?: SessionTarget;
  private invite?: string;
  private key?: string;
  private untilSeen = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private unsubscribe?: () => void;
  private unwatch?: () => void;
  private proposal?: Proposal;
  private output?: string;
  private answer?: string;
  private stats = { tools: 0, failed: 0, input: 0, output: 0, changes: 0 };
  private activity: string[] = [];
  private closed = false;
  constructor(readonly origin: string) {
    this.panel = { state: "off", origin };
  }
  private valid() {
    const t = this.target;
    return t && (!t.registry || t.registry.get(t.session) === t.trace);
  }
  private clear() {
    clearTimeout(this.timer);
    this.unsubscribe?.();
    this.unwatch?.();
    this.unsubscribe = this.unwatch = undefined;
    this.key = this.invite = this.proposal = this.answer = this.target = undefined;
    this.output = undefined;
    this.activity = [];
    this.untilSeen = 0;
    this.stats = { tools: 0, failed: 0, input: 0, output: 0, changes: 0 };
    this.panel = { state: "off", origin: this.origin };
  }
  close() {
    this.closed = true;
    this.clear();
  }
  private schedule() {
    if (this.panel.state === "off") return;
    clearTimeout(this.timer);
    const deadline = Math.min(this.panel.until, this.untilSeen || Infinity);
    this.timer = setTimeout(
      () => {
        this.view();
        this.schedule();
      },
      Math.max(1, deadline - Date.now()),
    );
    this.timer.unref();
  }
  view(): PhonePanel {
    if (
      this.panel.state !== "off" &&
      (!this.valid() || this.panel.until <= Date.now() || (this.untilSeen && this.untilSeen <= Date.now()))
    )
      this.clear();
    return this.panel;
  }
  state() {
    const panel = this.view();
    return panel.state === "off" ? { state: panel.state } : { state: panel.state, project: panel.project };
  }
  manage(target: SessionTarget, action?: PhoneAction): PhonePanel {
    const p = this.view();
    if (this.closed) throw Error("Phone access has stopped.");
    if (action === undefined) return p;
    if (!action) throw Error("Invalid pairing request.");
    if (action.op === "invite") {
      if (
        p.state !== "off" ||
        action.session !== target.session ||
        (target.registry
          ? target.registry.get(target.session) !== target.trace
          : target.trace.meta().id !== target.session)
      )
        throw Error("Check the selected session and close any previous invitation.");
      this.target = target;
      this.invite = opaque();
      this.panel = {
        state: "inviting",
        project: target.project,
        session: target.session,
        ticket: randomUUID(),
        url: this.origin + "/#invite=" + this.invite,
        until: Date.now() + 90000,
      };
      this.unwatch = target.registry?.onChange(() => this.view());
      this.unsubscribe = target.trace.subscribe((e) => this.event(e), target.trace.cursor());
    } else {
      if (p.state === "off" || p.ticket !== action.ticket)
        throw Error("Phone connection changed. Check its status.");
      if (action.op === "stop") {
        this.clear();
        return this.panel;
      }
      if (
        action.op !== "approve" ||
        p.state !== "pending" ||
        this.target?.trace !== target.trace ||
        p.session !== target.session ||
        p.project !== target.project ||
        ![5, 15, 60].includes(action.minutes) ||
        typeof action.answers !== "boolean" ||
        typeof action.edits !== "boolean" ||
        (action.monitor !== undefined && typeof action.monitor !== "boolean") ||
        (action.monitor && (action.edits || action.answers))
      )
        throw Error("Review the request from the original session.");
      this.panel = {
        state: "active",
        ticket: randomUUID(),
        until: Date.now() + action.minutes * 60000,
        session: p.session,
        project: p.project,
        device: p.device,
        edits: action.edits,
        answers: action.answers,
        ...(action.monitor ? { monitor: true } : {}),
      };
      if (action.monitor) this.untilSeen = 0;
      this.record("Connected");
    }
    this.schedule();
    return this.panel;
  }
  join(invite: unknown, device: unknown) {
    const p = this.view();
    if (
      p.state !== "inviting" ||
      typeof invite !== "string" ||
      invite !== this.invite ||
      typeof device !== "string" ||
      !/^[\p{L}\p{N} ._()-]{1,36}$/u.test(device) ||
      !device.trim()
    )
      return;
    this.invite = undefined;
    const code = String(randomInt(1000000)).padStart(6, "0");
    this.panel = {
      state: "pending",
      ticket: randomUUID(),
      session: p.session,
      project: p.project,
      code,
      device: device.trim(),
      until: Date.now() + 60000,
    };
    this.untilSeen = Date.now() + 25000;
    this.key = opaque();
    this.schedule();
    return { key: this.key, code, until: this.panel.until };
  }
  private record(note: string) {
    this.activity = [note, ...this.activity.slice(0, 5)];
  }
  private event({ event: e, agentId }: TraceEnvelope) {
    if (e.type === "cleared" || e.type === "rewound" || e.type === "mode") {
      this.clear();
      return;
    }
    const p = this.view();
    if (p.state !== "active" || agentId) return;
    switch (e.type) {
      case "turn_start":
        this.record("Started turn " + e.turn);
        this.output = "";
        this.answer = undefined;
        break;
      case "text":
        if (p.answers && this.output !== undefined) this.output = (this.output + e.text).slice(0, 6001);
        break;
      case "tool_call":
        if (this.output !== undefined) this.output = "";
        break;
      case "turn_end":
        if (p.answers && this.output)
          this.answer =
            this.output.length > 6000 || this.output.split("\n").some(privateLine)
              ? "Response held for desktop review."
              : this.output;
        this.output = undefined;
        this.record("Turn finished");
        break;
      case "usage":
        this.stats.input += e.usage.inputTokens;
        this.stats.output += e.usage.outputTokens;
        break;
      case "tool_result":
        this.stats.tools++;
        if (!e.ok) this.stats.failed++;
        this.record(e.ok ? "Tool completed" : "Tool failed");
        break;
      case "edit":
        this.stats.changes++;
        this.record("File edited");
        break;
      case "approval_request": {
        this.record("Approval requested");
        this.proposal = undefined;
        const info = p.edits && inspect(this.target!.trace, e.request);
        if (info)
          this.proposal = {
            edit: {
              path: info.path,
              before: info.before,
              after: info.after,
              ticket: randomUUID(),
              until: Date.now() + 60000,
            },
            revision: info.revision,
            request: e.request,
          };
        break;
      }
      case "approval_resolved":
        if (e.id === this.proposal?.request.id) this.proposal = undefined;
        this.record(e.decision === "deny" ? "Request declined" : "Request allowed");
        break;
    }
  }
  private currentEdit() {
    const hold = this.proposal;
    if (!hold) return;
    const session = this.target!.trace;
    if (hold.edit.until <= Date.now() || !session.pendingApproval().includes(hold.request.id)) {
      this.proposal = undefined;
      return;
    }
    return hold;
  }
  read(key: string): PhoneSnapshot | undefined {
    const p = this.view();
    if (!this.key || key !== this.key || p.state === "off" || p.state === "inviting") return;
    this.untilSeen = p.state === "active" && p.monitor ? 0 : Date.now() + 25000;
    this.schedule();
    if (p.state === "pending") return { state: "pending", code: p.code, until: p.until };
    const session = this.target!.trace,
      edit = this.currentEdit()?.edit;
    return {
      state: "active",
      phase: session.getPhase(),
      turn: session.meta().turn,
      until: p.until,
      ...this.stats,
      activity: [...this.activity],
      ...(p.monitor ? { monitor: true } : {}),
      work: progress(this.target!),
      answers: p.answers,
      edits: p.edits,
      answer: p.answers ? this.answer : undefined,
      edit,
      desktop: !edit && session.pendingApproval().length > 0,
    };
  }
  decide(key: string, ticket: unknown, decision: unknown) {
    const panel = this.view();
    if (
      !this.key ||
      this.key !== key ||
      panel.state !== "active" ||
      !panel.edits ||
      !(decision === "allow" || decision === "deny")
    )
      return false;
    const hold = this.currentEdit();
    if (!hold || ticket !== hold.edit.ticket) return false;
    this.proposal = undefined;
    const session = this.target!.trace;
    const check = inspect(session, hold.request);
    if (
      !check ||
      check.revision !== hold.revision ||
      check.path !== hold.edit.path ||
      check.before !== hold.edit.before ||
      check.after !== hold.edit.after ||
      this.view() !== panel
    )
      return false;
    const done = session.approve(hold.request.id, decision);
    if (done) this.record(decision === "allow" ? "Allowed once on phone" : "Declined on phone");
    return done;
  }
  leave(key: string) {
    if (!this.key || key !== this.key) return false;
    this.clear();
    return true;
  }
}

// Deliberately separate from Studio's HTTP router. Only this listener may
// be forwarded to a phone. It never receives the Studio access token.
export async function listenPhone(config: PhoneConfig, dir: string) {
  const phone = new PhoneAccess(config.origin);
  const server = await listenCompanion(
    config,
    dir,
    "phone.html",
    ["/join", "/state", "/leave", "/decide"],
    2048,
    () => phone.close(),
    async (url, key, body) => {
      if (url === "/join") {
        const accepted = phone.join(body.invite, body.device);
        return [accepted ? 200 : 403, accepted ?? {}];
      }
      const current = phone.read(key);
      if (!current) return [401, {}];
      if (url === "/leave") {
        phone.leave(key);
        return [200, {}];
      }
      if (url === "/decide") {
        if (!phone.decide(key, body.ticket, body.decision)) return [409, {}];
        return [200, phone.read(key) ?? {}];
      }
      return [200, current];
    },
  );
  return { phone, ...server };
}
