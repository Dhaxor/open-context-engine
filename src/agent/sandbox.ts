/** Shell sandboxing is opt-in. A requested sandbox must start or the
 * command fails. Never retry a sandbox failure in the host shell. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { executeCommand, type ShellLaunch } from "./command-runner";

export type SandboxKind = "seatbelt" | "bwrap" | "none";
export const SANDBOX_ENV = "OCE_SANDBOX";
export function sandboxRequested(opts?: { sandbox?: boolean }) {
  return !!opts?.sandbox || process.env[SANDBOX_ENV] === "1" || process.env[SANDBOX_ENV] === "true";
}

export function detectSandbox(): SandboxKind {
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) return "seatbelt";
  // Don't run a wrapper supplied by a package script or workspace PATH.
  if (process.platform === "linux") {
    try {
      fs.accessSync("/usr/bin/bwrap", fs.constants.X_OK);
      return "bwrap";
    } catch {
      /* missing */
    }
  }
  return "none";
}

export function seatbeltProfile(root: string, temp: string) {
  const literal = (p: string) => {
    if (/[\x00-\x1f\x7f]/.test(p)) throw Error("Unsupported sandbox path.");
    return JSON.stringify(p);
  };
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    "(allow file-write*",
    "  (subpath " + literal(root) + ")",
    "  (subpath " + literal(temp) + ")",
    '  (literal "/dev/null")',
    '  (literal "/dev/dtracehelper")',
    ")",
    ...[".git", ".open-context"].map(
      (name) => "(deny file-write* (subpath " + literal(path.join(root, name)) + "))",
    ),
  ].join("\n");
}

function linuxShell(root: string, relative: string, command: string): ShellLaunch {
  // Start with an empty filesystem. Worktrees may be under HOME or /tmp.
  // Give every worktree the same in-sandbox path without mounting its parents.
  const args = [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-net",
    "--unshare-ipc",
    "--unshare-uts",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/home",
  ];
  for (const dir of ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/alternatives", "/etc/ld.so.cache"]) {
    if (fs.existsSync(dir)) args.push("--ro-bind", dir, dir);
  }
  // Support nvm and standalone Node installs without exposing the rest
  // of the user's home or third-party global packages.
  if (path.basename(process.execPath) === "node" && !process.execPath.startsWith("/usr/")) {
    args.push("--ro-bind", process.execPath, "/opt/trace/bin/node");
    const npm = path.resolve(path.dirname(process.execPath), "../lib/node_modules/npm");
    if (fs.existsSync(path.join(npm, "bin/npm-cli.js")) && fs.realpathSync(npm) === npm) {
      args.push(
        "--ro-bind",
        npm,
        "/opt/trace/npm",
        "--symlink",
        "../npm/bin/npm-cli.js",
        "/opt/trace/bin/npm",
        "--symlink",
        "../npm/bin/npx-cli.js",
        "/opt/trace/bin/npx",
      );
    }
  }
  args.push("--bind", root, "/workspace");
  for (const name of [".git", ".open-context"]) {
    const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (!stat) continue;
    const target = "/workspace/" + name;
    if (stat.isDirectory()) args.push("--tmpfs", target, "--remount-ro", target);
    else if (stat.isFile()) args.push("--ro-bind", "/dev/null", target);
    else throw Error("Unsupported sandbox metadata path.");
  }
  args.push(
    "--chdir",
    path.join("/workspace", relative),
    "--",
    "/bin/bash",
    "--noprofile",
    "--norc",
    "-c",
    command,
  );
  return {
    file: "/usr/bin/bwrap",
    args,
    description: "bubblewrap · private network and temp · checkout at /workspace",
  };
}

export async function runSandboxed(
  input: Omit<Parameters<typeof executeCommand>[0], "wrapped">,
  workspaceRoot: string,
): Promise<string> {
  const kind = detectSandbox();
  if (kind === "none") return "Required shell sandbox unavailable. Command blocked.";
  const root = fs.realpathSync(workspaceRoot),
    relative = path.relative(root, fs.realpathSync(input.cwd));
  if (
    root === path.parse(root).root ||
    root === os.homedir() ||
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  )
    return "Required sandbox needs a project directory and a working directory inside it.";
  // Opt in only to build settings. In particular there is no agent socket,
  // provider configuration, shell startup file or inherited NODE_OPTIONS.
  const env: NodeJS.ProcessEnv = {
    LANG: "C.UTF-8",
    PATH: "/opt/trace/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: "/tmp/home",
    TMPDIR: "/tmp",
  };
  for (const key of ["NODE_ENV", "CI", "NO_COLOR", "FORCE_COLOR", "TZ"])
    if (input.env[key] !== undefined) env[key] = input.env[key];
  if (kind === "bwrap")
    return executeCommand({ ...input, env, wrapped: linuxShell(root, relative, input.command) });
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trace-check-")));
  try {
    const wrapped = {
      file: "/usr/bin/sandbox-exec",
      args: ["-p", seatbeltProfile(root, temp), "/bin/bash", "--noprofile", "--norc", "-c", input.command],
      description: "Seatbelt · network denied · writes limited to checkout and private temp",
    };
    return await executeCommand({
      ...input,
      wrapped,
      env: { ...env, HOME: temp, TMPDIR: temp, PATH: input.env.PATH },
    });
  } finally {
    fs.rmSync(temp, { force: true, recursive: true, maxRetries: 3 });
  }
}
