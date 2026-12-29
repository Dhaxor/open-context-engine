/**
 * Worker protocol v1. One authenticated SSH or local exec channel carries a
 * single control request, then multiplexed Studio requests. There is no
 * network listener on the far side except Studio's original loopback socket.
 */
import { Duplex, Readable, Writable } from "node:stream";
import { performServerHandshake, type ServerHttp2Stream } from "node:http2";
import { request } from "node:http";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { localTag } from "../core/inference-policy";
import { companionConfig } from "../trace/companion";
import { serviceCommand, serviceInstance, startBackground } from "./trace-service";

const pathName = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
// Start these listeners on the worker only. The H2 connection serves
// authenticated Studio and never transports a phone or guest capability.
const listener = z
  .strictObject({
    port: z.number().int().min(1024).max(65535),
    origin: z.string().min(1).max(199).optional(),
  })
  .refine(({ port, origin }) => {
    try {
      companionConfig("phone", port, origin);
      return true;
    } catch {
      return false;
    }
  });
const base = { protocol: z.literal(1), workspace: pathName };
export const workerOp = z.discriminatedUnion("op", [
  z.object({ ...base, op: z.literal("status") }).strict(),
  z.object({ ...base, op: z.literal("stop") }).strict(),
  z.object({ ...base, op: z.literal("connect") }).strict(),
  z
    .object({
      ...base,
      op: z.literal("start"),
      model: z
        .string()
        .min(1)
        .max(150)
        .regex(/^[\w][\w./:-]*$/)
        .refine((s) => localTag(s)),
      checks: z
        .array(
          z
            .string()
            .min(1)
            .max(1000)
            .regex(/^[^\u0000-\u001f\u007f]+$/),
        )
        .max(12),
      workers: z.number().int().min(1).max(4),
      autoEdit: z.boolean(),
      sandbox: z.boolean(),
      resume: z.boolean(),
      environment: pathName.optional(),
      phone: listener.optional(),
      review: listener.optional(),
    })
    .strict(),
]);
export type WorkerOp = z.infer<typeof workerOp>;
export const workerReply = z
  .object({
    protocol: z.literal(1),
    status: z.enum(["running", "starting", "stopping", "stopped", "attached"]),
    identity: z.string().uuid().optional(),
    platform: z.string().regex(/^[a-z0-9_-]{1,40}$/),
    node: z.string().regex(/^v[0-9.]+$/),
  })
  .strict();
export type WorkerReply = z.infer<typeof workerReply>;
export function serviceArgs(cmd: Extract<WorkerOp, { op: "start" }>, workspace: string) {
  if (cmd.environment && !isAbsolute(cmd.environment))
    throw Error("Use an absolute worker environment path.");
  if (
    cmd.phone &&
    cmd.review &&
    (cmd.phone.port === cmd.review.port ||
      (cmd.phone.origin &&
        cmd.review.origin &&
        new URL(cmd.phone.origin).origin === new URL(cmd.review.origin).origin))
  )
    throw Error("Use separate ports and origins for phone and review.");
  const listeners = (["phone", "review"] as const).flatMap((kind) => {
    const value = cmd[kind];
    if (!value) return [];
    const { port, origin } = companionConfig(kind, value.port, value.origin);
    return ["--" + kind + "-port=" + port, ...(value.origin ? ["--" + kind + "-origin=" + origin] : [])];
  });
  if (cmd.resume && !cmd.checks.length) throw Error("Scheduled work requires a verification command.");
  return [
    "trace",
    "--background",
    "--workspace=" + workspace,
    "--no-open",
    "--no-mcp",
    "--zero-cost",
    "--provider=ollama",
    "--llm-model=" + cmd.model,
    "--workers=" + cmd.workers,
    ...listeners,
    ...(cmd.environment ? ["--environment=" + cmd.environment] : []),
    ...cmd.checks.map((c) => "--check=" + c),
    ...(cmd.autoEdit ? ["--auto-edit"] : []),
    ...(cmd.sandbox ? ["--sandbox-shell"] : []),
    ...(cmd.resume ? ["--resume-scheduled"] : []),
  ];
}
export function studioDestination(url: string) {
  const m = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/#token=([a-zA-Z0-9_-]{32})$/.exec(url);
  if (!m || Number(m[1]) > 65535) throw Error("Only authenticated IPv4 loopback Studio can be attached.");
  return { port: Number(m[1]), authorization: "Bearer " + m[2] };
}
export function studioPath(input: string) {
  if (
    !/^\/(?:[a-z0-9._/-]*)(?:\?[^\s#]*)?$/i.test(input) ||
    input.startsWith("//") ||
    input.includes("..") ||
    input.length > 8192
  )
    throw Error("Invalid Studio path.");
  const url = new URL(input, "http://127.0.0.1");
  url.searchParams.delete("token");
  return url.pathname + url.search;
}
const allowedResponse = new Set([
  "content-type",
  "cache-control",
  "content-encoding",
  "etag",
  "vary",
  "x-content-type-options",
  "content-security-policy",
  "referrer-policy",
  "content-disposition",
]);
export function responseHeaders(incoming: Record<string, string | number | string[] | undefined>) {
  const out: Record<string, string> = {};
  for (const key of allowedResponse)
    if (typeof incoming[key] === "string") out[key] = incoming[key] as string;
  return { ...out, "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
}
async function control(cmd: WorkerOp) {
  const { workspace } = cmd;
  if (!isAbsolute(workspace)) throw Error();
  const root = realpathSync(workspace);
  if (!statSync(root).isDirectory()) throw Error();
  const info = {
    protocol: 1 as const,
    platform: process.platform + "-" + process.arch,
    node: process.version,
  };
  if (cmd.op === "connect") {
    const identity = serviceInstance(root);
    const dest = studioDestination(await serviceCommand(root, "url"));
    if (identity !== serviceInstance(root)) throw Error();
    return { reply: { ...info, status: "attached" as const, identity }, dest };
  }
  if (cmd.op === "start") {
    if ((await serviceCommand(root, "status")) !== "Trace is stopped.") throw Error();
    await startBackground(root, serviceArgs(cmd, root), root);
  }
  if (cmd.op === "stop") await serviceCommand(root, "stop");
  const value = await serviceCommand(root, "status");
  const status = value.match(/^Trace is (running|starting|stopped|stopping)\b/)?.[1];
  if (!status) throw Error();
  return { reply: workerReply.parse({ ...info, status }) };
}
function serveStudio(
  stream: ServerHttp2Stream,
  path: string,
  method: string,
  dest: ReturnType<typeof studioDestination>,
  match?: string,
) {
  const url = studioPath(path);
  if (!["GET", "POST"].includes(method)) throw Error();
  const upstream = request(
    {
      method,
      hostname: "127.0.0.1",
      port: dest.port,
      path: url,
      agent: false,
      headers: {
        ...(url.startsWith("/api/") ? { authorization: dest.authorization } : {}),
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        ...(match ? { "if-none-match": match } : {}),
      },
    },
    (response) => {
      if (stream.destroyed || stream.closed) return void response.destroy();
      stream.respond({ ":status": response.statusCode ?? 502, ...responseHeaders(response.headers) });
      response.on("error", () => stream.destroy()).pipe(stream);
    },
  );
  upstream.on("error", () => {
    if (stream.destroyed || stream.closed) return;
    if (stream.headersSent) return void stream.destroy();
    stream.respond({ ":status": 502 });
    stream.end();
  });
  stream.once("close", () => upstream.destroy());
  stream.pipe(upstream);
}
export async function serveWorker(wire: Duplex) {
  const session = performServerHandshake(wire, { settings: { maxConcurrentStreams: 40 } });
  let claimed = false,
    destination: ReturnType<typeof studioDestination> | undefined;
  const timer = setTimeout(() => session.destroy(), 25000);
  session.on("error", () => session.destroy());
  wire.on("error", () => session.destroy());
  wire.once("end", () => session.destroy());
  session.on("stream", async (stream, h) => {
    stream.on("error", () => stream.destroy());
    try {
      const path = h[":path"] ?? "",
        method = h[":method"] ?? "";
      if (path === "/worker/v1" && method === "POST" && !claimed) {
        claimed = true;
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const buffer of stream) {
          size += buffer.length;
          if (size > 32768) throw Error();
          chunks.push(buffer);
        }
        const cmd = workerOp.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        clearTimeout(timer);
        const { reply, dest } = await control(cmd);
        if (stream.destroyed || stream.closed) return;
        destination = dest;
        stream.respond({ ":status": 200 });
        stream.end(JSON.stringify(reply));
        return;
      }
      if (!destination || !path.startsWith("/studio/")) throw Error();
      const etag = h["if-none-match"];
      serveStudio(stream, path.slice(7), method, destination, typeof etag === "string" ? etag : undefined);
    } catch {
      if (stream.destroyed || stream.closed) return;
      if (stream.headersSent) return void stream.destroy();
      stream.respond({ ":status": 409 });
      stream.end();
    }
  });
  await new Promise<void>((resolve) =>
    session.once("close", () => {
      clearTimeout(timer);
      resolve();
    }),
  );
}

export function pipeTransport(readable: Readable, writable: Writable) {
  const channel = Duplex.from({ readable: Readable.toWeb(readable), writable: Writable.toWeb(writable) });
  channel.on("error", () => channel.destroy());
  return channel;
}
