import { randomInt, randomUUID } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type { TraceSession } from "./session";
import type { SessionRegistry } from "./registry";
import type { TraceEvent } from "./protocol";
import {
  observation,
  observerHello,
  scopes,
  type ObservationScope,
  type TraceObservation,
} from "./scoped-observer";

type EndReason = Extract<TraceObservation, { type: "closed" }>["reason"];
type State =
  | { state: "off" }
  | ({ session: string; ticket: string; expiresAt: number } & (
      | { state: "listening"; port: number }
      | { state: "pending"; name: string; code: string; requested: ObservationScope[] }
      | { state: "active"; name: string; shared: ObservationScope[] }
    ));
export type AccessPanel = State;
export type AccessAction =
  | { op: "listen"; session: string }
  | { op: "approve"; ticket: string; shared: ObservationScope[]; minutes: number }
  | { op: "stop"; ticket: string };

function metric(event: TraceEvent, allowed: ObservationScope[]): TraceObservation | undefined {
  switch (event.type) {
    case "usage":
      if (allowed.includes("usage"))
        return {
          type: "usage",
          inputTokens: event.usage.inputTokens,
          outputTokens: event.usage.outputTokens,
        };
      break;
    case "tool_result":
      if (allowed.includes("tools")) return { type: "tools", ok: event.ok, ms: event.ms };
      break;
    case "checkpoint":
      if (allowed.includes("checkpoints"))
        return {
          type: "checkpoints",
          turn: event.checkpoint.turn,
          files: event.checkpoint.filesTouched,
          restorable: event.checkpoint.restorable,
        };
      break;
    case "retrieval":
      if (allowed.includes("retrieval"))
        return {
          type: "retrieval",
          hits: event.trace.chunks.length,
          ms: event.trace.durationMs,
          dropped: event.trace.droppedChunks,
          graphAdded: event.trace.graphAdded,
        };
      break;
  }
  return undefined;
}

// A transient, separate listener keeps observers out of the Studio control API.
// One invitation per project, one socket per invitation. No saved credentials.
class Invitation {
  private server: Server;
  private clients = new Set<Socket>();
  private peer?: Socket;
  private timer?: ReturnType<typeof setTimeout>;
  private unsubscribe?: () => void;
  private unwatch?: () => void;
  private closed = false;
  private state: State = { state: "off" };
  constructor(
    private session: TraceSession,
    private id: string,
    private registry: SessionRegistry | undefined,
    private done: () => void,
  ) {
    this.server = createServer((socket) => this.accept(socket));
    this.server.maxConnections = 6;
    this.server.on("error", () => this.close("invalid"));
  }
  async open() {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === "string" || this.closed || !this.current()) {
      this.server.close();
      throw Error("Session changed. Open a new invitation.");
    }
    this.state = {
      state: "listening",
      port: address.port,
      session: this.id,
      ticket: randomUUID(),
      expiresAt: this.expiry(60000),
    };
    this.unwatch = this.registry?.onChange(() => {
      if (!this.current()) this.close("session-ended");
    });
    this.unsubscribe = this.session.subscribe(({ event }) => {
      if (event.type === "cleared" || !this.current()) {
        this.close("session-ended");
        return;
      }
      const state = this.view();
      if (state.state !== "active") return;
      if (event.type === "turn_start" || event.type === "phase" || event.type === "turn_end") this.status();
      else {
        const data = metric(event, state.shared);
        if (data) this.send(data);
      }
    }, this.session.cursor());
  }
  private current() {
    return !this.registry || this.registry.get(this.id) === this.session;
  }
  private expiry(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close("expired"), ms);
    this.timer.unref();
    return Date.now() + ms;
  }
  view(): State {
    if (this.state.state !== "off" && Date.now() >= this.state.expiresAt) this.close("expired");
    return this.state;
  }
  private accept(socket: Socket) {
    if (this.view().state !== "listening") {
      socket.destroy();
      return;
    }
    this.clients.add(socket);
    socket.setTimeout(3000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      this.clients.delete(socket);
      if (this.peer === socket) this.close("session-ended");
    });
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (data: string) => {
      if (this.view().state !== "listening") {
        socket.destroy();
        return;
      }
      buffer += data;
      if (buffer.length > 512) {
        socket.destroy();
        return;
      }
      if (!buffer.includes("\n")) return;
      if (buffer.indexOf("\n") !== buffer.length - 1) {
        socket.destroy();
        return;
      }
      let request;
      try {
        request = observerHello.parse(JSON.parse(buffer));
      } catch {
        socket.destroy();
        return;
      }
      this.peer = socket;
      socket.setTimeout(0);
      this.server.close();
      for (const client of this.clients) if (client !== socket) client.destroy();
      const code = String(randomInt(1000000)).padStart(6, "0");
      this.state = {
        state: "pending",
        session: this.id,
        name: request.name,
        requested: request.scopes,
        ticket: randomUUID(),
        code,
        expiresAt: this.expiry(60000),
      };
      this.send({ type: "pending", code });
    });
  }
  private status() {
    this.send({ type: "status", phase: this.session.getPhase(), turn: this.session.meta().turn });
  }
  private send(frame: TraceObservation) {
    if (!this.peer?.writable || this.closed) return;
    if (this.peer.writableLength > 32768) {
      this.close("slow-reader");
      return;
    }
    const result = observation.safeParse(frame);
    if (result.success) this.peer.write(JSON.stringify(result.data) + "\n");
  }
  decide(action: Exclude<AccessAction, { op: "listen" }>) {
    const s = this.view();
    if (s.state === "off" || action.ticket !== s.ticket)
      throw Error("Observer request changed. Review it again.");
    if (action.op === "stop") {
      this.close(s.state === "pending" ? "declined" : "revoked");
      return;
    }
    if (action.op !== "approve" || s.state !== "pending" || !this.peer?.writable || !this.current())
      throw Error("No matching request.");
    const grant = scopes.safeParse(action.shared);
    if (
      !grant.success ||
      grant.data.some((v) => !s.requested.includes(v)) ||
      ![5, 15, 60].includes(action.minutes)
    )
      throw Error("Select a valid duration and only the requested metrics.");
    const expiresAt = this.expiry(action.minutes * 60000);
    this.state = {
      state: "active",
      session: this.id,
      name: s.name,
      shared: grant.data,
      ticket: randomUUID(),
      expiresAt,
    };
    this.send({ type: "connected", scopes: grant.data, expiresAt });
    this.status();
  }
  close(reason: EndReason) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.unwatch?.();
    this.unsubscribe?.();
    if (this.server.listening) this.server.close();
    for (const socket of this.clients) {
      if (socket === this.peer && socket.writable) {
        socket.end(JSON.stringify({ type: "closed", reason }) + "\n");
        // A reader that stopped consuming frames must not hold Studio open.
        socket.setTimeout(1000, () => socket.destroy());
        socket.destroySoon();
      } else socket.destroy();
    }
    this.state = { state: "off" };
    this.done();
  }
}
export class ObserverAccess {
  private invite?: Invitation;
  private stopped = false;
  view(): AccessPanel {
    return this.invite?.view() ?? { state: "off" };
  }
  async manage(
    session: TraceSession,
    registry: SessionRegistry | undefined,
    action?: AccessAction,
  ): Promise<AccessPanel> {
    if (this.stopped) throw Error("Studio is closing.");
    if (action === undefined) return this.view();
    if (!action) throw Error("Invalid observer request.");
    if (action.op === "listen") {
      if (this.invite) throw Error("Another invitation or connection is already open.");
      if (action.session !== session.meta().id) throw Error("Session changed. Refresh before pairing.");
      const invitation: Invitation = new Invitation(session, action.session, registry, () => {
        if (this.invite === invitation) this.invite = undefined;
      });
      this.invite = invitation;
      try {
        await invitation.open();
      } catch {
        invitation.close("invalid");
        throw Error("Unable to start a local invitation. Check the session and retry.");
      }
    } else {
      if (!this.invite) throw Error("Observer is no longer connected.");
      const invitation = this.invite;
      const state = invitation.view();
      if (action.op === "approve" && (state.state !== "pending" || state.session !== session.meta().id))
        throw Error("Return to the invited session before approving.");
      invitation.decide(action);
    }
    return this.view();
  }
  close() {
    this.stopped = true;
    this.invite?.close("shutdown");
  }
}
