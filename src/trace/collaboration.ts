import { randomBytes, randomInt } from "node:crypto";
import { z } from "zod";
import { privateLine } from "./private-line";
import { progress } from "./phone";
import type { TraceSession } from "./session";
import type { SessionRegistry } from "./registry";

const message = z
  .string()
  .trim()
  .min(1)
  .max(600)
  .refine((t) => !privateLine(t) && !t.includes("\t"));
const handle = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((t) => !privateLine(t) && !t.includes("\t") && !/^(owner|trace|agent)$/i.test(t.normalize("NFKC")));
const post = z.strictObject({
  kind: z.enum(["note", "proposal"]),
  text: message,
  version: z.number().int().nonnegative(),
});
export type Contribution = {
  number: number;
  by: "host" | "guest";
  text: string;
  kind: "note" | "proposal";
  decision?: "drafted" | "dismissed";
};
type Frame = { until: number };
export type PairView = Frame &
  (
    | { state: "inviting"; url: string }
    | { state: "pending"; name: string; code?: string }
    | {
        state: "active";
        name: string;
        brief: string;
        turn: number;
        phase: "waiting" | "working" | "idle";
        work?: ReturnType<typeof progress>;
        messages: Contribution[];
        version: number;
      }
  );
export type OwnerView = PairView & { ticket: string };
type Room = {
  registry: SessionRegistry;
  id: string;
  trace: TraceSession;
  until: number;
  seen: number;
  brief: string;
  ticket: string;
  invite?: string;
  pending?: string;
  key?: string;
  alias?: string;
  guestSeen: number;
  messages: Contribution[];
  version: number;
  attempts: number;
};
const secret = () => randomBytes(32).toString("base64url");
const ended = "This collaboration ended. Create a new invitation.";
const old = "The discussion changed. Review the latest messages and try again.";
const roomIdle = 90_000;
const maxPosts = 50;

/** A live planning channel. It deliberately has no prompt, tool, path,
 * attachment, file, raw task, approval or model APIs. The host alone can
 * move a proposed instruction into an editable, unsent local draft. */
export class Collaboration {
  private room?: Room;
  private closed = false;
  private clock?: ReturnType<typeof setInterval>;

  constructor(private origin: string) {}
  private clear() {
    if (this.clock) clearInterval(this.clock);
    this.room = undefined;
  }
  close() {
    this.closed = true;
    this.clear();
  }
  private active() {
    const r = this.room;
    const now = Date.now();
    if (
      !r ||
      this.closed ||
      now >= r.until ||
      now - r.seen >= roomIdle ||
      (r.key && now - r.guestSeen >= roomIdle) ||
      r.registry.get(r.id) !== r.trace
    ) {
      this.clear();
      return;
    }
    return r;
  }

  private snapshot(r: Room, guest: boolean): PairView {
    const until = r.until;
    if (!guest && r.invite) return { state: "inviting", until, url: this.origin + "/#pair=" + r.invite };
    if (!r.alias || !r.key) throw Error(ended);
    const name = r.alias;
    if (r.pending) return { state: "pending", until, name, ...(guest ? { code: r.pending } : {}) };
    const work = progress({ trace: r.trace, session: r.id, registry: r.registry, project: 0 });
    const phase = r.trace.pendingApproval().length ? "waiting" : r.trace.isRunning() ? "working" : "idle";
    return {
      state: "active",
      until,
      name,
      brief: r.brief,
      turn: r.trace.meta().turn,
      phase,
      work,
      messages: r.messages.map((m) => ({ ...m })),
      version: r.version,
    };
  }

  private add(r: Room, guest: boolean, body: unknown) {
    const parsed = post.safeParse(body);
    if (!parsed.success || (!guest && parsed.data.kind === "proposal"))
      throw Error("Send one short line without sensitive text.");
    const input = parsed.data;
    if (r.version !== input.version) throw Error(old);
    if (r.messages.length >= maxPosts) throw Error("This collaboration has reached 50 messages.");
    r.messages.push({
      number: r.messages.length + 1,
      kind: input.kind,
      text: input.text,
      by: guest ? "guest" : "host",
    });
    r.version++;
  }

  manage(registry: SessionRegistry, trace: TraceSession, change: any): OwnerView | null {
    if (this.closed) throw Error(ended);
    const now = Date.now();
    let r = this.active();
    if (change?.op === "invite") {
      if (r) throw Error("End the existing collaboration first.");
      const brief = message.safeParse(change.brief);
      if (!brief.success) throw Error("Write a short brief on one line, without sensitive data.");
      const id = trace.meta().id;
      if (registry.get(id) !== trace) throw Error(ended);
      this.room = r = {
        id,
        trace,
        registry,
        until: now + 120000,
        seen: now,
        brief: brief.data,
        ticket: secret(),
        invite: secret(),
        guestSeen: 0,
        attempts: 0,
        messages: [],
        version: 0,
      };
      this.clock = setInterval(() => this.active(), 1000);
      this.clock.unref();
    } else {
      if (!r || change?.ticket !== r.ticket) throw Error(ended);
      if (change.op === "stop") {
        this.clear();
        return null;
      }
      if (r.registry !== registry || r.trace !== trace) throw Error(ended);
      r.seen = now;
      if (change.op === "approve" && r.pending) {
        if (change.code !== r.pending) {
          if (++r.attempts >= 3) {
            this.clear();
            throw Error(ended);
          }
          throw Error("The codes differ. Compare with your teammate.");
        }
        r.pending = undefined;
        r.until = now + 15 * 60_000;
      } else if (change.op === "post" && r.key && !r.pending) this.add(r, false, change.payload);
      else if (change.op === "mark" && r.key && !r.pending) {
        const m = r.messages.find((x) => x.number === change.number && x.kind === "proposal" && !x.decision);
        if (
          !m ||
          r.version !== change.version ||
          (change.decision !== "drafted" && change.decision !== "dismissed")
        )
          throw Error(old);
        m.decision = change.decision;
        r.version++;
      } else if (change.op !== "state") throw Error("Check collaborator access.");
    }
    return { ...this.snapshot(r, false), ticket: r.ticket };
  }

  guest(route: string, key: string, body: any): [number, unknown] {
    const r = this.active(),
      now = Date.now();
    if (!r) return [401, {}];
    if (route === "/pair/join") {
      const name = handle.safeParse(body?.name);
      if (!name.success || !r.invite || r.invite !== body.invite) return [403, {}];
      r.invite = undefined;
      r.key = secret();
      r.alias = name.data;
      r.pending = String(randomInt(100000, 1000000));
      r.guestSeen = now;
      return [200, { ...this.snapshot(r, true), key: r.key }];
    }
    if (!key || r.key !== key) return [401, {}];
    if (route === "/pair/leave") {
      this.clear();
      return [200, {}];
    }
    if (route !== "/pair/state" && route !== "/pair/post") return [404, {}];
    r.guestSeen = now;
    if (route === "/pair/post") {
      if (r.pending) return [403, {}];
      try {
        this.add(r, true, body);
      } catch {
        return [409, {}];
      }
    }
    return [200, this.snapshot(r, true)];
  }
}
