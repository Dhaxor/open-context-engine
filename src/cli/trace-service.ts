/** Local supervisor for one launch group. The launcher exits after readiness.
 * The supervisor stores only its private instance record. Optional sign-in
 * profiles are managed separately. The control channel takes no launch arguments.
 */
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

type Launch = { root: string; args: string[] };
type Ready = { url: string; pid: number; restarts: number };
const failed = "Background Trace did not start. Run the same command in the foreground for diagnostics.";
function directory(root: string) {
  return join(
    homedir(),
    ".open-context",
    "studio",
    createHash("sha256").update(root).digest("hex"),
    "service",
  );
}
function endpoint(name: string) {
  if (!/^[0-9a-f-]{36}$/.test(name)) throw Error("Invalid service identifier.");
  if (process.platform === "win32") return "\\\\.\\pipe\\trace-" + name;
  // The controlling shell may have a different TMPDIR than the launcher.
  return join("/tmp", "trace-" + name, "control");
}

/** Public identifier for detecting a replacement supervisor across a reconnect. */
export function serviceInstance(root:string) {
  const name=readFileSync(join(directory(root), "instance"), "utf8").split(" ",1)[0];
  endpoint(name);
  return name;
}
export async function serviceCommand(root: string, action: string) {
  if (!["status", "stop", "url"].includes(action)) throw Error("Use --service status, url, stop, start, enable-login or disable-login.");
  let name: string, authorization: string;
  try {
    [name, authorization] = readFileSync(join(directory(root), "instance"), "utf8").split(" ");
    if (!authorization) throw Error("Invalid service record.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && action !== "url") return "Trace is stopped.";
    throw Error("No accessible Trace service for this workspace.");
  }
  return new Promise<string>((resolve, reject) => {
    const socket = createConnection(endpoint(name));
    let reply = "";
    socket.setTimeout(action === "stop" ? 150000 : 5000, () =>
      socket.destroy(Error("Trace service timed out.")),
    );
    socket.on("connect", () => socket.write(authorization + " " + action + "\n"));
    socket.on("data", (d) => {
      reply += d;
      if (reply.length > 4096) socket.destroy(Error("Invalid service reply."));
    });
    socket.on("end", () => {
      if (!reply || reply.startsWith("Error:")) reject(Error(reply || "No response from Trace."));
      else resolve(reply);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (["ECONNREFUSED", "ENOENT"].includes(error.code ?? "") && action !== "url")
        resolve("Trace is stopped.");
      else reject(Error("Cannot reach the Trace service."));
    });
  });
}

export function startBackground(root: string, args: string[], loginCwd?: string) {
  if (args.filter((a) => a === "--background").length !== 1) throw Error("Use --background once.");
  const launch: Launch = { root, args: args.filter((a) => a !== "--background").concat("--no-open") };
  return new Promise<Ready>((resolve, reject) => {
    const supervisor = fork(__filename, [], {
      ...(loginCwd
        ? {
            cwd: loginCwd,
            env: {
              ...process.env,
              PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
            },
          }
        : {}),
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      execArgv: [],
    });
    const timer = setTimeout(() => {
      if (supervisor.connected) supervisor.disconnect();
      reject(Error(failed));
    }, 120000);
    const fail = () => {
      clearTimeout(timer);
      reject(Error(failed));
    };
    supervisor.once("error", fail);
    supervisor.once("exit", fail);
    supervisor.once("message", (message: Ready | { error: string }) => {
      clearTimeout(timer);
      if ("error" in message) reject(Error(message.error));
      else resolve(message);
      if (supervisor.connected) supervisor.disconnect();
      supervisor.unref();
    });
    supervisor.send(launch);
  });
}

function supervise({ root, args }: Launch) {
  const Sqlite = require("better-sqlite3") as typeof import("better-sqlite3");
  const dir = directory(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lease = new Sqlite(join(dir, "owner.sqlite"), { timeout: 0 });
  try {
    lease.exec("BEGIN IMMEDIATE");
  } catch {
    lease.close();
    process.send?.({ error: "A background Trace service already owns this workspace." });
    return;
  }
  // Pipe names can be visible to other local users. Require an independent
  // per-launch value from the owner's private directory on both transports.
  const authorization = randomUUID();
  const name = randomUUID(),
    address = endpoint(name),
    pointer = join(dir, "instance");
  const folder = join("/tmp", "trace-" + name);
  if (process.platform !== "win32") mkdirSync(folder, { mode: 0o700 });
  let child: ChildProcess | undefined,
    ready: Ready | undefined,
    stopping = false,
    launched = false;
  let retries: number[] = [],
    restarts = 0;
  let retry: NodeJS.Timeout | undefined,
    boot: NodeJS.Timeout | undefined,
    deadline: NodeJS.Timeout | undefined;
  const waiters = new Set<Socket>();
  const status = () =>
    ready
      ? "Trace is running (PID " + ready.pid + ", restarts " + restarts + ")."
      : stopping
        ? "Trace is stopping."
        : "Trace is starting.";
  const control = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.on("close", () => waiters.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    let buffer = "";
    socket.on("data", function receive(data) {
      buffer += data;
      if (buffer.length > 64) {
        socket.destroy();
        return;
      }
      if (!buffer.includes("\n")) return;
      socket.off("data", receive);
      if (!buffer.startsWith(authorization + " ")) {
        socket.destroy();
        return;
      }
      switch (buffer.slice(authorization.length + 1).trim()) {
        case "status":
          socket.end(status());
          break;
        case "url":
          socket.end(ready?.url ?? "Error: " + status());
          break;
        case "stop":
          socket.setTimeout(0);
          waiters.add(socket);
          stop();
          break;
        default:
          socket.destroy();
      }
    });
  });
  function finish() {
    clearTimeout(retry);
    clearTimeout(boot);
    clearTimeout(deadline);
    control.close();
    try {
      rmSync(pointer, { force: true });
    } finally {
      lease.close();
    }
    if (process.platform !== "win32") rmSync(folder, { recursive: true, force: true });
    for (const waiter of waiters) waiter.end("Trace is stopped.");
    if (!launched && process.connected) process.send?.({ error: failed });
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    ready = undefined;
    if (!child) {
      finish();
      return;
    }
    if (child.connected) child.send("stop", () => {});
    deadline = setTimeout(() => child?.kill("SIGKILL"), 130000);
  }
  function start() {
    if (stopping) return;
    const worker = fork(require.resolve("./index"), args, {
      stdio: "ignore",
      windowsHide: true,
      execArgv: [],
      env: { ...process.env, OCE_TRACE_SUPERVISED: "1" },
    });
    child = worker;
    boot = setTimeout(() => worker.kill("SIGKILL"), 110000);
    worker.on("error", () => {
      if (!worker.pid) stop();
    });
    worker.once("message", (message: { url: string }) => {
      if (stopping) {
        if (worker.connected) worker.send("stop", () => {});
        return;
      }
      if (!message?.url || !worker.pid) return;
      clearTimeout(boot);
      ready = { url: message.url, pid: worker.pid, restarts };
      if (!launched) {
        if (!process.connected) {
          stop();
          return;
        }
        launched = true;
        process.send?.(ready);
      }
    });
    worker.once("close", (code) => {
      child = undefined;
      ready = undefined;
      clearTimeout(boot);
      const now = Date.now();
      retries = retries.filter((at) => now - at < 300000);
      if (stopping || !launched || code === 0 || retries.length >= 3) {
        finish();
        return;
      }
      retries.push(now);
      restarts++;
      retry = setTimeout(start, 1000 * 2 ** (retries.length - 1));
    });
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.once("disconnect", () => {
    if (!launched) stop();
  });
  control.once("error", stop);
  control.listen(address, () => {
    if (stopping) return;
    if (process.platform !== "win32") chmodSync(address, 0o600);
    rmSync(pointer, { force: true });
    writeFileSync(pointer, name + " " + authorization, { mode: 0o600, flag: "wx" });
    start();
  });
}
if (require.main === module) process.once("message", (launch: Launch) => supervise(launch));
