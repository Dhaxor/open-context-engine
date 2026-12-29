/**
 * Studio's transport: an EventSource that resumes rather than restarts.
 *
 * The token arrives in the URL fragment (`#token=…`) so it never reaches the
 * server as a query string a proxy or log could keep. It is read once, stashed
 * in memory, and stripped from the address bar immediately.
 *
 * Reconnect carries the cursor, so a laptop waking from sleep rejoins mid-turn
 * with nothing missing — the failure mode this whole protocol was shaped
 * around.
 */

import type { ApprovalDecision, ApprovalMode, TraceEnvelope } from "../protocol";
import type { StudioSessions, TraceTransport, TraceTransportHandlers } from "./transport";

export type TraceClientHandlers = TraceTransportHandlers;

/** The launch fragment is deliberately not persisted. A refresh without
 * the original link needs a fresh navigation, not an infinite reconnect. */
export class StudioAccessError extends Error {}

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 8000;

export class TraceClient implements TraceTransport {
  private source: EventSource | null = null;
  private cursor = 0;
  private retryMs = RECONNECT_MIN_MS;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Null addresses the server's active session; an id pins this client to one. */
  private project = 0;
  private sessionId: string | null = null;
  private choosing=new Set<(session:string|null)=>void>();
  private settleScope(session:string|null){
    for(const resolve of this.choosing) resolve(session);
    this.choosing.clear();
  }
  private waitForScope(){
    // At startup some readers (agent list, discovery) race the SSE greeting.
    // They must not silently get the next project's or session's response.
    return new Promise<string|null>(resolve=>{
      if(this.stopped||!this.source)return resolve(null);
      const done=(id:string|null)=>{clearTimeout(timer);this.choosing.delete(done);resolve(id);};
      const timer=setTimeout(()=>done(null),8000);
      this.choosing.add(done);
    });
  }

  constructor(private token: string, private handlers: TraceClientHandlers) {}

  /** Read the token from the fragment and remove it from the visible URL. */
  static tokenFromLocation(loc: { hash: string } = window.location): string {
    const match = /(?:^|[#&])token=([^&]+)/.exec(loc.hash ?? "");
    if (!match) return "";
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch {}
    try { return decodeURIComponent(match[1]); } catch { return ""; }
  }

  connect(from = this.cursor): void {
    this.stopped = false;
    this.close();
    const params = new URLSearchParams({ token: this.token, project: String(this.project), view: "studio" });
    if (from > 0) params.set("since", String(from));
    if (this.sessionId) params.set("session", this.sessionId);
    const source = new EventSource(`/api/events?${params.toString()}`);
    this.source = source;

    source.addEventListener("open", () => {
      if (source !== this.source) return;
      this.retryMs = RECONNECT_MIN_MS;
      this.handlers.onConnectionChange(true);
    });

    source.addEventListener("trace", (ev) => {
      try {
        if (source !== this.source) return;
        const envelope = JSON.parse((ev as MessageEvent).data) as TraceEnvelope;
        if(!this.sessionId && envelope.seq===0 && envelope.event.type==="session"){
          // Capture the actual address once. Another window can change the
          // server default while this tab still shows the first checkout.
          this.sessionId=envelope.routeSession ?? envelope.sessionId;
          this.settleScope(this.sessionId);
          this.handlers.onScope?.(this.sessionId);
        }
        // Track the cursor here, not in the reducer: reconnect must resume from
        // what was RECEIVED even if the view chose to ignore something.
        if (envelope.presentation && envelope.seq===0 && envelope.event.type==="session") this.cursor=0;
        if (envelope.seq > this.cursor) this.cursor = envelope.seq;
        this.handlers.onEvent(envelope);
      } catch {}
    });

    source.addEventListener("error", () => {
      if (source !== this.source) return;
      this.handlers.onConnectionChange(false);
      source.close();
      if (this.stopped) return;
      // Backoff, but always resume from the cursor — never from zero, which
      // would replay the whole session into the transcript.
      this.timer = setTimeout(() => this.connect(this.cursor), this.retryMs);
      this.retryMs = Math.min(RECONNECT_MAX_MS, this.retryMs * 2);
    });
  }

  close(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.source?.close();
    this.source = null;
  }

  stop(): void {
    this.stopped = true;
    this.settleScope(null);
    this.close();
  }

  getCursor(): number { return this.cursor; }

  // ─── commands ──────────────────────────────────────────────────────────────

  /**
   * Point this client at a different session.
   *
   * The cursor resets and the stream reconnects from zero — the new session has
   * its own sequence, and carrying the old cursor across would silently skip
   * everything it had already emitted.
   */
  switchTo(sessionId: string | null): void {
    if (this.sessionId === sessionId) return;
    this.settleScope(null);
    this.sessionId = sessionId;
    this.cursor = 0;
    this.connect(0);
  }

  getSessionId(): string | null { return this.sessionId; }

  async sessions(): Promise<StudioSessions> {
    const res = await fetch(this.withSession("/api/sessions"), {
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (res.status === 401 || res.status === 403) throw new StudioAccessError("Open the Studio link again.");
    if (!res.ok) throw Error("Cannot refresh sessions.");
    return res.json();
  }

  workspace(action: string, fields: Record<string, unknown> = {}, signal?:AbortSignal, notify=!signal) {
    return this.post("/api/workspace", { ...fields, action }, notify, signal);
  }
  task(control: string, id: string, fields: Record<string, unknown> = {}, notify = true) {
    // Keep review errors in the confirmation dialog for a retry.
    return this.post("/api/sessions", { ...fields, action: "task", control, id }, notify && control !== "rollback" && control !== "resolve-conflict");
  }
  switchProject(index: number,session:string|null=null) {
    this.settleScope(null);
    this.project = index;
    this.sessionId = session;
    this.cursor = 0;
    this.handlers.onReset?.();
    this.connect(0);
  }
  createSession(title: string) { return this.post("/api/sessions", { action: "create", title }); }
  reviewSession(id: string) { return this.post("/api/sessions", { action: "review", id }); }
  revertHunk(id:string,revision:string,index:number){return this.post("/api/sessions",{action:"hunk",id,revision,index});}
  verifySession(id: string, revision: string) { return this.post("/api/sessions", { action: "verify", id, revision }); }
  landSession(id: string, revision?: string) { return this.post("/api/sessions", { action: "land", id, revision }, false); }
  closeSession(id: string, discardChanges = false) {
    return this.post("/api/sessions", { action: "close", id, discardChanges });
  }

  private async post(route: string, body: unknown, notify = true, signal?:AbortSignal): Promise<any> {
    if(route!=="/api/sessions" && !this.sessionId) {
      const project=this.project, session=await this.waitForScope();
      if(!session||session!==this.sessionId||project!==this.project||this.stopped){
        const message="Select a connected session and try again.";
        if(notify&&!this.stopped)this.handlers.onError?.(message);
        throw Error(message);
      }
    }
    const res = await fetch(this.withSession(route), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body ?? {}), signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message = payload?.error ?? `Request failed (${res.status})`;
      if (notify) this.handlers.onError?.(message);
      throw new Error(message);
    }
    return payload;
  }

  /** Registry routes address the server, not a session; everything else is
   *  scoped to the one this client is pinned to. */
  private withSession(route: string): string {
    const params = new URLSearchParams({ project: String(this.project) });
    if (this.sessionId && route !== "/api/sessions") params.set("session", this.sessionId);
    return route + "?" + params;
  }

  /** Ranked indexed paths for the composer's `@` menu. Failures produce an
   *  empty menu rather than an error banner on every keystroke. */
  async files(query: string): Promise<string[]> {
    try {
      if(!this.sessionId) {
        const project=this.project, session=await this.waitForScope();
        if(!session || project!==this.project || session!==this.sessionId || this.stopped) return [];
      }
      const params = new URLSearchParams({ q: query, project: String(this.project) });
      if (this.sessionId) params.set("session", this.sessionId);
      const res = await fetch(`/api/files?${params.toString()}`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      return res.ok ? (await res.json()).files ?? [] : [];
    } catch {
      return [];
    }
  }

  prompt(text: string) { return this.post("/api/prompt", { text }); }
  shell(command: string, capture = false) { return this.post("/api/shell", { command, capture }); }
  mention(paths: string[]) { return this.post("/api/mention", { paths }); }
  interrupt() { return this.post("/api/interrupt", {}); }
  approve(id: string, decision: ApprovalDecision) { return this.post("/api/approve", { id, decision }); }
  setMode(mode: ApprovalMode) { return this.post("/api/mode", { mode }); }
  compact() { return this.post("/api/compact", {}); }
  reset() { return this.post("/api/reset", {}); }
  rewind(hash: string) { return this.post("/api/rewind", { hash }); }
  context(action: "pin" | "unpin" | "evict" | "restore", entryId: string) {
    return this.post("/api/context", { action, entryId });
  }
}
