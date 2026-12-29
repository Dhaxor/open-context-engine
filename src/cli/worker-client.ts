import { spawn } from "node:child_process";
import { connect, type ClientHttp2Session } from "node:http2";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { localDaemon } from "./sandbox-project";
import { launch } from "../core/program";
import {
  pipeTransport,
  responseHeaders,
  studioPath,
  workerReply,
  type WorkerOp,
  type WorkerReply,
} from "./worker-protocol";

export type Target = { ssh?: string; container?: string };
export function workerCommand(target: Target) {
  const cmd = ["oce", "worker", "stdio"];
  if (target.ssh !== undefined && target.container !== undefined)
    throw Error("Choose SSH or a Docker container.");
  if (target.ssh !== undefined) {
    if (!/^(?:[A-Za-z0-9_][\w.-]{0,63}@)?[A-Za-z0-9][A-Za-z0-9_.-]{0,252}$/.test(target.ssh))
      throw Error("Use a trusted SSH host alias or user@host. Configure a port in SSH config.");
    return launch("ssh", [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "ForwardAgent=no",
      "-o",
      "ForwardX11=no",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=2",
      "--",
      target.ssh,
      ...cmd,
    ]);
  }
  if (target.container !== undefined) {
    if (!/^[a-zA-Z0-9][\w.-]{0,127}$/.test(target.container))
      throw Error("Choose a running Docker container by name or ID.");
    return launch("docker", ["--host", localDaemon(), "exec", "-i", target.container, ...cmd]);
  }
  return launch(process.execPath, [require.resolve("./index"), "worker", "stdio"]);
}
export type Connection = { session: ClientHttp2Session; reply: WorkerReply; close: () => void };
export async function dialWorker(target: Target, cmd: WorkerOp): Promise<Connection> {
  const { file, args, options } = workerCommand(target);
  const proc = spawn(file, args, { ...options, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const wire = pipeTransport(proc.stdout, proc.stdin);
  const session = connect("http://trace.invalid", { createConnection: () => wire });
  function close() {
    session.destroy();
    wire.destroy();
    if (proc.exitCode === null && !proc.killed) proc.kill();
  }
  session.on("error", close);
  session.on("close", close);
  proc.on("error", close);
  proc.once("exit", () => session.destroy());
  const failure = Error(
    "Worker unavailable. Check the target, trust settings, Trace version and workspace. Inspect status before retrying.",
  );
  try {
    const reply = await new Promise<WorkerReply>((resolve, reject) => {
      const req = session.request({ ":path": "/worker/v1", ":method": "POST" });
      let data = "",
        ok = false;
      const timer = setTimeout(
        () => {
          reject(failure);
          close();
        },
        cmd.op === "connect" ? 25000 : 165000,
      );
      req.on("response", (headers) => {
        ok = headers[":status"] === 200;
      });
      req.on("data", (chunk) => {
        data += chunk;
        if (data.length > 1000) close();
      });
      req.on("error", () => reject(failure));
      req.on("close", () => {
        clearTimeout(timer);
        reject(failure);
      });
      req.on("end", () => {
        clearTimeout(timer);
        try {
          if (!ok) throw failure;
          resolve(workerReply.parse(JSON.parse(data)));
        } catch {
          reject(failure);
        }
      });
      req.end(JSON.stringify(cmd));
    });
    return { session, reply, close };
  } catch {
    close();
    throw failure;
  }
}

function error(res: ServerResponse, code: number) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(code, { "cache-control": "no-store", "content-type": "application/json" });
  res.end(
    JSON.stringify({
      error: code === 401 ? "Unauthorized" : "Worker disconnected. Check the task before retrying.",
    }),
  );
}
export async function workerBridge(
  target: Target,
  cmd: Extract<WorkerOp, { op: "connect" }>,
  port = 0,
  notice = (_text: string) => {},
  dial = dialWorker,
) {
  let channel = await dial(target, cmd);
  const original = channel.reply;
  if (!original.identity) {
    channel.close();
    throw Error("Incompatible Trace worker.");
  }
  const token = randomBytes(24).toString("base64url");
  let stopped = false,
    origin = "",
    retries = 0;
  let retry: NodeJS.Timeout | undefined;
  async function reconnect() {
    if (stopped) return;
    try {
      const next = await dial(target, cmd);
      if (stopped || next.reply.identity !== original.identity) {
        next.close();
        if (!stopped) notice("The service changed. Disconnect and explicitly attach to the new worker.");
        return;
      }
      channel = next;
      retries = 0;
      observe();
      notice("Worker reconnected. Check the latest task state.");
    } catch {
      schedule();
    }
  }
  function schedule() {
    if (stopped) return;
    if (!retries) notice("Worker offline. Reconnecting without replaying actions…");
    retry = setTimeout(() => void reconnect(), Math.min(1000 * 2 ** Math.min(retries++, 5), 30000));
  }
  function observe() {
    if (channel.session.destroyed || channel.session.closed) schedule();
    else channel.session.once("close", schedule);
  }
  // The browser only gets an ephemeral local capability. No path, token or
  // headers from this gateway determine the worker-side host or port.
  const proxy = createServer((req, res) => {
    try {
      const input = req.url ?? "";
      const method = req.method ?? "";
      const path = studioPath(input);
      if (
        "http://" + req.headers.host !== origin ||
        (req.headers.origin && req.headers.origin !== origin) ||
        !["GET", "POST"].includes(method)
      )
        return error(res, 401);
      const api = path.startsWith("/api/");
      if (api || method === "POST") {
        const query = new URL(input, origin).searchParams;
        const streamAccess =
          method === "GET" && path.split("?")[0] === "/api/events" && query.get("token") === token;
        if (!streamAccess && req.headers.authorization !== "Bearer " + token) return error(res, 401);
      }
      const session = channel.session;
      if (session.destroyed || session.closed) return error(res, 503);
      const stream = session.request(
        {
          ":path": "/studio" + path,
          ":method": method,
          ...(req.headers["if-none-match"] ? { "if-none-match": req.headers["if-none-match"] } : {}),
        },
        { endStream: method === "GET" },
      );
      stream.on("response", (headers) => {
        if (res.destroyed) return;
        try {
          const status = Number(headers[":status"] || 502);
          res.writeHead(status, responseHeaders(headers));
          stream.pipe(res);
        } catch {
          error(res, 502);
          stream.destroy();
        }
      });
      stream.on("error", () => error(res, 502));
      stream.once("close", () => {
        if (!res.writableEnded) error(res, 502);
      });
      res.once("close", () => stream.destroy());
      if (method === "POST") req.pipe(stream);
      else req.resume();
    } catch {
      error(res, 502);
    }
  });
  proxy.maxConnections = 48;
  proxy.listen(port, "127.0.0.1");
  try {
    await once(proxy, "listening");
  } catch (err) {
    channel.close();
    throw err;
  }
  const address = proxy.address();
  if (!address || typeof address === "string") {
    proxy.close();
    channel.close();
    throw Error("Local bridge did not start.");
  }
  origin = "http://127.0.0.1:" + address.port;
  observe();
  return {
    reply: original,
    url: origin + "/#token=" + token,
    close: async () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(retry);
      channel.close();
      await new Promise<void>((resolve) => {
        proxy.close(() => resolve());
        proxy.closeAllConnections();
      });
    },
  };
}
