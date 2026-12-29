import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { Collaboration } from "./collaboration";
import { listenCompanion, type CompanionConfig } from "./companion";
import { privateLine, type ReviewLine } from "./review-file";
import { reviewSelection, type Discussion, type ReviewBoard } from "./review-book";
import type { SessionRegistry } from "./registry";

const opaque = () => randomBytes(32).toString("base64url");
type Target = { registry: SessionRegistry; id: string; revision: string };
type Access = Awaited<ReturnType<SessionRegistry["reviewAccess"]>>;
type Member = { slot: number; seen: number };
type Gate = {
  id: string;
  until: number;
  invite?: string;
  pending?: { key: string; name: string; code: string; seen: number };
};
type Room = Target & {
  ticket: string;
  source: string;
  selection: number[];
  until: number;
  hostSeen: number;
  group: boolean;
  gate?: Gate;
  members: Map<string, Member>;
  record?: string;
  current?: { version: string; discussion: Discussion; lines: ReviewLine[] };
  verifying?: Promise<Access>;
  checkedAt?: number;
};
type Frame = { until: number };
export type Invitation = Frame & { id: string; group?: true } & (
    | { state: "inviting"; url: string }
    | { state: "pending"; name: string; code: string }
  );
export type LiveState =
  | Invitation
  | (Frame & {
      state: "active";
      version: string;
      discussion: Discussion;
      lines: ReviewLine[];
      online?: number[];
      self?: number;
      invitation?: Invitation;
      presence?: string;
    });
export type HostState = LiveState & { ticket: string };
type Unchanged = { state: "unchanged" };
const write = z.strictObject({
  index: z.number().int().min(0).max(199),
  version: z.string().uuid(),
  body: z.string().trim().min(1).max(1000),
});
const expired = "Live review ended. Open peer review again to see saved comments.";
const maxIdle = 20000;
const newGate = (end: number): Gate => ({
  id: randomUUID(),
  invite: opaque(),
  until: Math.min(end, Date.now() + 120000),
});
function unchanged(snapshot: LiveState, request: any) {
  return (
    snapshot.state === "active" &&
    request?.version === snapshot.version &&
    request?.presence === snapshot.presence
  );
}

export class LiveReviews {
  private room?: Room;
  private closed = false;
  private timer?: ReturnType<typeof setInterval>;
  constructor(readonly origin: string) {}
  private clear(r?: Room) {
    if (r !== this.room) return;
    clearInterval(this.timer);
    this.room = undefined;
  }
  close() {
    this.closed = true;
    this.clear(this.room);
  }
  private valid(r: Room) {
    if (this.closed || this.room !== r) return false;
    const now = Date.now();
    for (const [key, member] of r.members) if (now - member.seen >= maxIdle) r.members.delete(key);
    if (r.gate && (now >= r.gate.until || (r.gate.pending && now - r.gate.pending.seen >= maxIdle)))
      r.gate = undefined;
    if (
      now >= r.until ||
      now - r.hostSeen >= maxIdle ||
      (!r.gate && !r.members.size && !(r.group && r.current))
    ) {
      this.clear(r);
      return false;
    }
    return true;
  }
  private invitation(r: Room, gate: Gate): Invitation {
    const meta = { id: gate.id, until: gate.until, ...(r.group ? { group: true as const } : {}) };
    if (gate.pending) return { ...meta, state: "pending", name: gate.pending.name, code: "" };
    return {
      ...meta,
      state: "inviting",
      url: this.origin + "/#invite=" + gate.invite + (r.group ? "&group=1" : ""),
    };
  }
  // The host sees a single outstanding invitation. Confirmed guests see
  // only approved identities, never pending names, challenges or links.
  private snapshot(r: Room, key?: string): LiveState {
    if (!this.valid(r)) throw Error(expired);
    const member = key ? r.members.get(key) : undefined;
    if (key && !member) {
      const g = r.gate;
      if (!g?.pending || g.pending.key !== key) throw Error(expired);
      return {
        state: "pending",
        id: g.id,
        until: g.until,
        name: g.pending.name,
        code: g.pending.code,
        ...(r.group ? { group: true } : {}),
      };
    }
    if (!r.current) return this.invitation(r, r.gate!);
    const base = { state: "active" as const, until: r.until, ...r.current };
    if (!r.group) return base;
    const online = Array.from(r.members.values(), (m) => m.slot);
    const invitation = !key && r.gate ? this.invitation(r, r.gate) : undefined;
    return {
      ...base,
      online,
      presence: online.join(",") + (invitation ? ":" + invitation.id + ":" + invitation.state : ""),
      ...(member ? { self: member.slot } : {}),
      ...(invitation ? { invitation } : {}),
    };
  }

  // Only the selection and this room's own discussion may cross the port.
  private refresh(r: Room, board: ReviewBoard) {
    const packet = board.packets.find((p) => p.id === r.record);
    if (!packet?.discussion || board.source !== r.source) {
      this.clear(r);
      throw Error(expired);
    }
    r.current = {
      version: packet.version,
      discussion: packet.discussion,
      lines: packet.anchors.map((i) => board.lines[i]),
    };
    r.checkedAt = Date.now();
  }
  private async verify(r: Room) {
    try {
      const pending = (r.verifying ??= r.registry.reviewAccess(r.id, r.revision));
      const access = await pending;
      if (r.verifying === pending) r.verifying = undefined;
      if (!this.valid(r)) throw Error(expired);
      const board = access();
      if (board.source !== r.source) throw Error(expired);
      if (r.record) this.refresh(r, board);
      return access;
    } catch {
      this.clear(r);
      throw Error("Review closed because the checkout or access changed.");
    }
  }
  private async run(r: Room, op: string, payload: unknown, key?: string) {
    if (op === "state") {
      if (r.current && Date.now() - r.checkedAt! >= 1800) await this.verify(r);
      return;
    }
    if (!r.current || !r.record) throw Error("Wait for approval.");
    const result = (op === "resolve" ? write.omit({ body: true }) : write).safeParse(payload);
    if (!result.success) throw Error("Check the selected line and message.");
    const { version, index } = result.data;
    const access = await this.verify(r);
    // Revocation, expiry and competing writes can all win during verification.
    if (!this.valid(r) || (key && !r.members.has(key))) throw Error(expired);
    if (version !== r.current.version)
      throw Error("New comments or reviewers arrived. Read the discussion and try again.");
    const board =
      op === "resolve" && !key
        ? access({ op: "resolve", id: r.record, version, index })
        : access({
            op: "post",
            id: r.record,
            version,
            index,
            by: key ? "guest" : "host",
            slot: key ? r.members.get(key)?.slot : undefined,
            body: write.parse(payload).body,
          });
    this.refresh(r, board);
  }
  private async approve(r: Room, action: any) {
    const gate = r.gate;
    const pending = gate?.pending;
    if (!gate || !pending || pending.code !== action.code || (r.group && action.request !== gate.id))
      throw Error("Check the pairing code.");
    const access = await this.verify(r);
    if (!this.valid(r) || r.gate !== gate) throw Error("Invitation expired or cancelled.");
    const slot = r.current?.discussion.reviewers?.length ?? 0;
    const board =
      r.current && r.record
        ? access({ op: "admit", id: r.record, version: r.current.version, reviewer: pending.name })
        : access({
            op: "pair",
            source: r.source,
            selection: r.selection,
            reviewer: pending.name,
            group: r.group,
          });
    if (!r.record) {
      r.record = board.file!.id;
      r.until = Date.now() + 15 * 60000;
    }
    r.members.set(pending.key, { slot, seen: pending.seen });
    r.gate = undefined;
    this.refresh(r, board);
  }
  async manage(t: Target, action: any): Promise<HostState | Unchanged | null> {
    if (this.closed) throw Error(expired);
    let r = this.room;
    if (action?.op === "invite") {
      if (r && this.valid(r)) throw Error("End the current live review first.");
      const board = (await t.registry.reviewAccess(t.id, t.revision))();
      if (this.room || this.closed) throw Error("Live review is unavailable.");
      if (board.source !== action.source) throw Error("Refresh the review before sharing.");
      if (board.packets.length + board.archived.length >= 12) throw Error("Forget an earlier review first.");
      const { anchors } = reviewSelection(board, action.selection);
      const until = Date.now() + 120000;
      r = this.room = {
        ...t,
        source: board.source,
        selection: anchors,
        ticket: randomUUID(),
        gate: newGate(until),
        group: action.group === true,
        members: new Map(),
        hostSeen: Date.now(),
        until,
      };
      this.timer = setInterval(() => this.valid(r!), 1000);
      this.timer.unref();
    } else {
      if (
        !r ||
        !this.valid(r) ||
        action?.ticket !== r.ticket ||
        t.registry !== r.registry ||
        t.id !== r.id ||
        t.revision !== r.revision
      )
        throw Error(expired);
      if (action.op === "stop") {
        this.clear(r);
        return null;
      }
      r.hostSeen = Date.now();
      if (action.op === "approve") await this.approve(r, action);
      else if (["state", "post", "resolve"].includes(action.op)) await this.run(r, action.op, action.payload);
      else if (r.group && r.current && action.op === "add") {
        await this.verify(r);
        if (!this.valid(r) || r.gate || (r.current.discussion.reviewers?.length ?? 4) >= 4)
          throw Error("Finish the current invitation or start a new group.");
        r.gate = newGate(r.until);
      } else if (
        r.group &&
        r.current &&
        action.op === "cancel" &&
        r.gate &&
        action.payload?.id === r.gate.id
      ) {
        r.gate = undefined;
      } else if (r.group && r.current && action.op === "remove") {
        const entry = Array.from(r.members).find(([, m]) => m.slot === action.payload?.slot);
        if (!entry) throw Error("Reviewer has already left.");
        r.members.delete(entry[0]);
      } else throw Error("Unknown review request.");
    }
    const snapshot = this.snapshot(r);
    if (action.op === "state" && unchanged(snapshot, action.payload)) return { state: "unchanged" };
    return { ...snapshot, ticket: r.ticket };
  }
  async guest(path: string, key: string, body: any): Promise<[number, unknown]> {
    const r = this.room;
    if (!r || !this.valid(r)) return [401, {}];
    if (path === "/join") {
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      const gate = r.gate;
      const canonical = name.normalize("NFKC").toLowerCase();
      if (
        !gate?.invite ||
        gate.invite !== body?.invite ||
        r.group !== (body?.group === true) ||
        !name ||
        name.length > 48 ||
        name.includes("\t") ||
        privateLine(name) ||
        canonical === "author" ||
        r.current?.discussion.reviewers?.some((n) => n.normalize("NFKC").toLowerCase() === canonical)
      )
        return [403, {}];
      gate.invite = undefined;
      const next = opaque();
      gate.pending = { name, key: next, code: String(randomInt(100000, 1000000)), seen: Date.now() };
      return [200, { key: next, ...this.snapshot(r, next) }];
    }
    const member = r.members.get(key);
    const pending = r.gate?.pending;
    if (!key || (!member && pending?.key !== key)) return [401, {}];
    if (path === "/leave") {
      if (member) r.members.delete(key);
      else r.gate = undefined;
      this.valid(r);
      return [200, {}];
    }
    if (path !== "/state" && path !== "/post") return [404, {}];
    if (!member) {
      if (path !== "/state") return [409, {}];
      pending!.seen = Date.now();
      return [200, this.snapshot(r, key)];
    }
    member.seen = Date.now();
    try {
      await this.run(r, path.slice(1), body, key);
      const snapshot = this.snapshot(r, key);
      if (path === "/state" && unchanged(snapshot, body)) return [200, { state: "unchanged" }];
      return [200, snapshot];
    } catch {
      return this.valid(r) && r.members.has(key) ? [409, {}] : [401, {}];
    }
  }
}

export async function listenReview(config: CompanionConfig, dir: string) {
  const reviews = new LiveReviews(config.origin);
  const pair = new Collaboration(config.origin);
  const listener = await listenCompanion(
    config,
    dir,
    "live.html",
    ["/join", "/state", "/leave", "/post", "/pair/join", "/pair/state", "/pair/leave", "/pair/post"],
    8192,
    () => {
      reviews.close();
      pair.close();
    },
    async (path, key, body) =>
      path.startsWith("/pair/") ? pair.guest(path, key, body) : reviews.guest(path, key, body),
  );
  return { reviews, pair, ...listener };
}
