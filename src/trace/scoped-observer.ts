import { connect } from "node:net";
import { z } from "zod";

export const optionalScopes = ["usage", "tools", "retrieval", "checkpoints"] as const;
const scope = z.enum(optionalScopes);
export type ObservationScope = z.infer<typeof scope>;
export const scopes = z
  .array(scope)
  .max(optionalScopes.length)
  .refine((v) => new Set(v).size === v.length);
export const observerHello = z.strictObject({
  protocol: z.literal("trace.observe/1"),
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,39}$/),
  scopes,
});
const count = z.number().int().nonnegative();
const duration = z.number().nonnegative();
const status = z.enum(["idle", "thinking", "retrieving", "calling-tool", "awaiting-approval", "interrupted"]);
// A closed wire vocabulary keeps unexpected provider fields and free text out
// of both the server output and the typed client (including CLI output).
export const observation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("pending"), code: z.string().regex(/^[0-9]{6}$/) }),
  z.strictObject({ type: z.literal("connected"), scopes, expiresAt: count }),
  z.strictObject({ type: z.literal("status"), phase: status, turn: count }),
  z.strictObject({ type: z.literal("usage"), inputTokens: count, outputTokens: count }),
  z.strictObject({ type: z.literal("tools"), ok: z.boolean(), ms: duration.optional() }),
  z.strictObject({
    type: z.literal("retrieval"),
    hits: count,
    dropped: count,
    graphAdded: count,
    ms: duration,
  }),
  z.strictObject({ type: z.literal("checkpoints"), turn: count, files: count, restorable: z.boolean() }),
  z.strictObject({
    type: z.literal("closed"),
    reason: z.enum(["declined", "revoked", "expired", "session-ended", "shutdown", "slow-reader", "invalid"]),
  }),
]);
export type TraceObservation = z.infer<typeof observation>;
export interface ObserveOptions {
  /** One-use port shown in Studio's SDK access dialog, distinct from the control API. */
  port: number;
  /** Self-reported client label. Never include sensitive values. */
  name: string;
  scopes?: readonly ObservationScope[];
  signal?: AbortSignal;
}

/** Read future session metrics from one approved loopback connection. No server token, replay or control operations. */
export async function* observeTrace({
  port,
  name,
  scopes = [],
  signal,
}: ObserveOptions): AsyncGenerator<TraceObservation> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw RangeError("Choose the pairing port shown in Studio.");
  const hello = observerHello.safeParse({ protocol: "trace.observe/1", name, scopes });
  if (!hello.success) throw Error("Invalid observer name or scopes.");
  signal?.throwIfAborted();
  const socket = connect({ host: "127.0.0.1", port, signal });
  socket.setTimeout(10000, () => socket.destroy(Error("Observer handshake timed out.")));
  socket.write(JSON.stringify(hello.data) + "\n");
  let buffer = "";
  let pending = false;
  let approved: ObservationScope[] | undefined;
  try {
    for await (const chunk of socket) {
      const parts = chunk.toString("utf8").split("\n");
      parts[0] = buffer + parts[0];
      if (parts.some((v: string) => v.length > 1024)) throw Error("Invalid observer frame.");
      buffer = parts.pop()!;
      for (const line of parts) {
        signal?.throwIfAborted();
        let frame: TraceObservation;
        try {
          frame = observation.parse(JSON.parse(line));
        } catch {
          throw Error("Invalid observer frame.");
        }
        if (!pending) {
          if (frame.type !== "pending") throw Error("Expected a pairing request.");
          pending = true;
          socket.setTimeout(75000);
        } else if (frame.type === "closed") {
          socket.destroy();
          yield frame;
          return;
        } else if (!approved) {
          if (frame.type !== "connected" || frame.scopes.some((s) => !hello.data.scopes.includes(s)))
            throw Error("Invalid observer grant.");
          approved = [...frame.scopes];
          socket.setTimeout(0);
        } else if (
          frame.type !== "status" &&
          (frame.type === "pending" || frame.type === "connected" || !approved.includes(frame.type))
        ) {
          throw Error("Unexpected observer event.");
        }
        yield frame;
      }
    }
    signal?.throwIfAborted();
    throw Error("Observer disconnected. Start a fresh pairing in Studio.");
  } finally {
    socket.destroy();
  }
}
