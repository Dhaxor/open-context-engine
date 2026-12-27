import type { Checkpoint, RunPhase, SessionMeta, TraceEnvelope } from "./protocol";
import type { SessionSummary } from "./registry";
import type { InboxItem } from "./inbox";

export interface TraceOverview {
  sessions: SessionSummary[];
  parallel: boolean;
  /** Project paths and cross-project Inbox rows are absent on a minimal server. */
  projects?: string[];
  inbox?: InboxItem[];
}
export interface TraceState {
  meta: SessionMeta;
  phase: RunPhase;
  cursor: number;
}
export interface TraceConnection {
  port: number;
  token: string;
  project?: number;
}

export class TraceCursorError extends Error {
  constructor(
    readonly expected: number,
    readonly received: number,
  ) {
    super("Trace history changed or expired. Read the current session and resume at its cursor.");
    this.name = "TraceCursorError";
  }
}

function integer(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("Expected a non-negative integer.");
  return n;
}

function checkEvent(item: TraceEnvelope, id: string, expected?: number) {
  if (
    item?.sessionId !== id ||
    typeof item.event?.type !== "string" ||
    !Number.isSafeInteger(item.seq) ||
    item.seq < 0
  )
    throw Error("Invalid Trace event.");
  if (expected !== undefined && item.seq !== expected) throw new TraceCursorError(expected, item.seq);
}

/**
 * Observe one local Trace project. These methods only issue GET requests.
 * A server token still grants control of the agent. Never share it with
 * untrusted integrations, even if they use this read-only API.
 */
export class TraceObserver {
  readonly #port: number;
  readonly #token: string;
  readonly #project: number;
  constructor({ port, token, project = 0 }: TraceConnection) {
    if (!integer(port) || port > 65535) throw new RangeError("Invalid Trace port.");
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token))
      throw Error("A Trace session token is required.");
    this.#port = port;
    this.#token = token;
    this.#project = integer(project);
  }

  async #get(
    route: string,
    session: string | undefined,
    signal?: AbortSignal,
    fields?: Record<string, string>,
  ) {
    const url = new URL("http://127.0.0.1:" + this.#port + "/api/" + route);
    url.search = new URLSearchParams({ ...fields, project: String(this.#project) }).toString();
    if (route !== "sessions") {
      if (typeof session !== "string" || !session.trim()) throw Error("Choose a session ID.");
      url.searchParams.set("session", session);
    }
    const response = await fetch(url, {
      signal,
      headers: { Authorization: "Bearer " + this.#token },
      redirect: "error",
      cache: "no-store",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error("Trace request failed (HTTP " + response.status + ").");
    }
    return response;
  }

  async overview(signal?: AbortSignal): Promise<TraceOverview> {
    // The full registry response also contains private action tickets and
    // preparation commands. Only pass on the overview fields.
    const { sessions, parallel, projects, inbox } = await (
      await this.#get("sessions", undefined, signal)
    ).json();
    return { sessions, parallel, projects, inbox };
  }

  async session(id: string, signal?: AbortSignal): Promise<TraceState> {
    return (await this.#get("session", id, signal)).json();
  }

  async checkpoints(id: string, signal?: AbortSignal): Promise<Checkpoint[]> {
    return (await (await this.#get("checkpoints", id, signal)).json()).checkpoints;
  }

  async since(
    id: string,
    cursor: number,
    signal?: AbortSignal,
  ): Promise<{ events: TraceEnvelope[]; cursor: number }> {
    const data = await (await this.#get("since", id, signal, { seq: String(integer(cursor)) })).json();
    let next = cursor;
    for (const e of data.events) checkEvent(e, id, ++next);
    if (next !== data.cursor) throw new TraceCursorError(next, data.cursor);
    return data;
  }

  /**
   * Omit since for a sequence-zero snapshot and all retained history.
   * Pass the last consumed sequence to require contiguous replay. A gap
   * requires resynchronization. No automatic retries or agent actions.
   */
  async *events(
    id: string,
    { since, signal }: { since?: number; signal?: AbortSignal } = {},
  ): AsyncGenerator<TraceEnvelope> {
    if (since !== undefined) {
      integer(since);
      const state = await this.session(id, signal);
      if (since > state.cursor) throw new TraceCursorError(since, state.cursor);
    }
    const response = await this.#get(
      "events",
      id,
      signal,
      since === undefined ? undefined : { since: String(since) },
    );
    if (!response.body || response.headers.get("content-type")?.split(";")[0] !== "text/event-stream") {
      await response.body?.cancel();
      throw Error("Expected a Trace event stream.");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "",
      expected: number | undefined = since === undefined ? 0 : since + 1;
    try {
      while (true) {
        signal?.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) {
          if (buffer || decoder.decode()) throw Error("Incomplete Trace event.");
          return;
        }
        // Trace emits a single JSON data line per frame, plus comment heartbeats.
        const lines = decoder.decode(value, { stream: true }).split("\n");
        lines[0] = buffer + lines[0];
        if (lines.some((line) => line.length > 16 * 1024 * 1024)) throw Error("Oversized Trace event.");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          signal?.throwIfAborted();
          const item: TraceEnvelope = JSON.parse(line.slice(6));
          checkEvent(item, id, expected);
          // A fresh subscriber may start after the oldest buffered event.
          if (expected === 0) expected = undefined;
          else expected = item.seq + 1;
          yield item;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
