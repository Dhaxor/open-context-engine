import { spawn, execFile, type ChildProcess } from "node:child_process";
import { canSuperviseChecks, interpreter, supervisor } from "./check-supervisor";
import { hasJobHost, startWindowsCheck } from "./windows-check-job";
import { join } from "node:path";
import { promisify } from "node:util";

export function checkCleanup() {
  if (hasJobHost()) return "job" as const;
  return canSuperviseChecks() ? ("subreaper" as const) : ("basic" as const);
}

const exec = promisify(execFile);
async function terminate(child: ChildProcess, supervised: boolean) {
  if (supervised) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // Keep the supervisor alive while it reaps adopted grandchildren.
    await new Promise<void>((done) => {
      const finish = () => {
        clearTimeout(timer);
        child.off("exit", finish);
        done();
      };
      const timer = setTimeout(finish, 3000);
      child.once("exit", finish);
      if (process.platform === "win32") child.stdin?.destroy();
      else child.stdio[3]?.destroy();
    });
    if (child.exitCode !== null || child.signalCode !== null) return;
  }
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      const system = process.env.SystemRoot ?? "C:\\Windows";
      await exec(join(system, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 4000,
      });
      return;
    } catch {
      /* Fall back to the direct child when tree termination is unavailable. */
    }
  } else {
    // Only target the detached process group created below. Its shell can exit
    // while descendants still hold the output pipes open.
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      /* Child may have already exited. */
    }
  }
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

export type ShellLaunch = { file: string; args: string[]; description: string };
export async function executeCommand(input: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutput: number;
  signal?: AbortSignal;
  onExit?: (code: number | null) => void;
  wrapped?: ShellLaunch;
  finiteCheck?: boolean;
}): Promise<string> {
  const { command, cwd, env, timeoutMs, maxOutput, signal, onExit, wrapped } = input;
  signal?.throwIfAborted();
  const cleanup = input.finiteCheck && !wrapped ? checkCleanup() : "basic";
  const job = cleanup === "job";
  const supervised = cleanup !== "basic";
  const options = { cwd, env, windowsHide: true, detached: process.platform !== "win32" };
  const child = job
    ? startWindowsCheck(command, cwd, env)
    : supervised
      ? spawn(interpreter, ["-ISB", "-c", supervisor, command], {
          ...options,
          stdio: ["ignore", "pipe", "pipe", "pipe"],
        })
      : spawn(wrapped?.file ?? command, wrapped?.args ?? [], {
          ...options,
          shell: !wrapped,
          stdio: ["ignore", "pipe", "pipe"],
        });
  let out = "",
    err = "";
  let reason: "cancelled" | "timeout" | undefined;
  let terminating: Promise<void> | undefined;
  let drain: NodeJS.Timeout | undefined;
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  function stop(cause: typeof reason) {
    if (reason) return;
    reason = cause;
    terminating = terminate(child, supervised).then(() => {
      // A detached grandchild may have inherited a pipe. Don't wait forever
      // for that descriptor once we've stopped the command.
      drain = setTimeout(() => {
        child.stdout!.destroy();
        child.stderr!.destroy();
      }, 1000);
    });
  }
  const abort = () => stop("cancelled");
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => stop("timeout"), timeoutMs);
  child.stdout!.on("data", (b) => {
    if (out.length <= maxOutput) out = (out + b.toString("utf8")).slice(0, maxOutput * 2);
  });
  child.stderr!.on("data", (b) => {
    if (err.length <= maxOutput) err = (err + b.toString("utf8")).slice(0, maxOutput * 2);
  });
  let code: number | null;
  try {
    code = await closed;
  } catch (e) {
    onExit?.(null);
    return "Command failed to start: " + (e instanceof Error ? e.message : "unknown error");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    await terminating;
    clearTimeout(drain);
  }
  if (job) {
    if (!reason && !/^TRACE_JOB_READY\r?\n/.test(out)) {
      code = null;
      err =
        "Could not supervise this check with a Windows Job Object. Check Windows PowerShell permissions.\n" +
        err;
    }
    out = out.replace(/^TRACE_JOB_READY\r?\n/, "");
  }
  onExit?.(reason ? null : code);
  signal?.throwIfAborted();
  const truncate = (s: string) => (s.length > maxOutput ? s.slice(0, maxOutput) + "\n… (truncated)" : s);
  return [
    "$ " + command,
    "cwd: " + cwd,
    wrapped ? "sandbox: " + wrapped.description : "",
    "exit: " + (reason ? "killed (timeout " + timeoutMs + "ms)" : code),
    out && "--- stdout ---\n" + truncate(out),
    err && "--- stderr ---\n" + truncate(err),
    !out && !err ? "(no output)" : "",
  ]
    .filter(Boolean)
    .join("\n");
}
