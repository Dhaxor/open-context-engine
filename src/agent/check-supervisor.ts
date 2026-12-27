import { spawnSync } from "node:child_process";

// Host checks are finite commands. On Linux a separate subreaper owns
// their descendants, even if a build tool starts a new session and exits.
// FD 3 is the lifetime of the command. EOF also covers a crashed Trace.
// Use only the system interpreter in isolated mode, never a workspace shim.
// The snippet is bundled into both CLI and extension builds. No user input
// is interpolated into it. The original command is a single argv entry.
export const interpreter = "/usr/bin/python3";
export const supervisor = String.raw`
import ctypes, os, select, signal, subprocess, sys, time

def children():
    with open("/proc/thread-self/children", "rb") as f:
        return [int(pid) for pid in f.read().split()]

# PR_SET_CHILD_SUBREAPER. Never launch the shell if setup fails.
if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:
    sys.exit(125)
children()
if len(sys.argv) == 1:
    sys.exit(0)

def drain():
    # A single thread owns waitpid. Between reading the direct child list
    # and signalling, even an exited child retains its PID until we reap it.
    # Re-read after each wave because exiting parents yield new adoptees.
    end = time.monotonic() + 2
    while True:
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        for pid in children():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if time.monotonic() >= end:
            raise RuntimeError("Check processes did not stop in time")
        time.sleep(0.005)

signal.signal(signal.SIGCHLD, signal.SIG_DFL)
lifetime = select.poll()
lifetime.register(3, select.POLLIN)
if lifetime.poll(0):
    sys.exit(125)
try:
    shell = subprocess.Popen(["/bin/sh", "-c", sys.argv[1]], close_fds=True)
    while shell.poll() is None:
        if lifetime.poll(25):
            sys.exit(125)
    code = shell.returncode
finally:
    drain()
sys.exit(code if code >= 0 else 128 - code)
`;

let available: boolean | undefined;
export function canSuperviseChecks() {
  if (process.platform !== "linux") return false;
  if (available === undefined) {
    const probe = spawnSync(interpreter, ["-ISB", "-c", supervisor], {
      cwd: "/",
      env: {},
      stdio: "ignore",
      timeout: 1500,
    });
    available = probe.status === 0;
  }
  return available;
}
