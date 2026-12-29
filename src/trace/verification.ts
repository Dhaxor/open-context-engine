import { evaluatePlugin, type Installed } from "./check-plugins";
import { detectSandbox, runSandboxed, sandboxRequested } from "../agent/sandbox";
import { shellTool } from "../agent/extra-tools";
import type { EffectivePolicy } from "../core/policy";
import type { WorktreeManager } from "./worktree";

export interface CheckResult {
  plugin?: string;
  exitCode?:number|null;
  name: string;
  passed: boolean;
  output: string;
  duration: number;
}
export interface Verification {
  revision: string;
  checks: CheckResult[];
  passed: boolean;
  stale: boolean;
}
export interface CheckConfig {
  commands: string[];
  policy?: EffectivePolicy | null;
}

export type CheckMode = "host" | "bwrap" | "seatbelt" | "blocked" | "unavailable";
export function checkMode(config?: EffectivePolicy | null): CheckMode {
  const shell = config?.agent?.shell;
  if (
    shell?.enabled === false ||
    (shell?.allowlist && !shell.allowlist.some((s) => s.trim())) ||
    (shell?.maxTimeoutMs !== undefined && !(shell.maxTimeoutMs >= 1))
  )
    return "blocked";
  if (!sandboxRequested(shell)) return "host";
  const kind = detectSandbox();
  return kind === "none" ? "unavailable" : kind;
}

export function requireChecks(policy?: EffectivePolicy | null) {
  const mode = checkMode(policy);
  if (mode === "blocked") throw Error("Shell checks are blocked by policy.");
  if (mode === "unavailable") throw Error("Required shell sandbox unavailable. Checks are blocked.");
  return mode;
}

// The wrapper may be installed but disabled by kernel or host policy.
// Test the actual worktree before asking a model to generate any changes.
export async function probeChecks(
  cwd: string,
  policy: EffectivePolicy | null | undefined,
  signal: AbortSignal,
) {
  if (requireChecks(policy) === "host") return;
  let started = false;
  await runSandboxed(
    {
      cwd,
      env: { PATH: process.env.PATH },
      command: ":",
      timeoutMs: 5000,
      maxOutput: 256,
      signal,
      onExit: (code) => {
        started = code === 0;
      },
    },
    cwd,
  );
  signal.throwIfAborted();
  if (!started)
    throw Error(
      "Trace could not start the required shell sandbox in this checkout. Check the host sandbox permissions.",
    );
}

// Only commands supplied by the operator at launch. No commands are taken
// from an HTTP request, the model, or the repository's configuration.
export async function runCheck(
  cwd: string,
  command: string,
  config?: EffectivePolicy | null,
  signal?: AbortSignal,
): Promise<CheckResult> {
  signal?.throwIfAborted();
  const policy = config?.agent?.shell;
  const at = Date.now();
  let passed = false;
  let exitCode:number|null|undefined;
  let output: string;
  if (policy?.allowlist && !policy.allowlist.some((name) => name.trim())) {
    output = "Shell commands blocked by policy.";
  } else {
    const tool = shellTool({
      workspaceRoot: cwd,
      finiteCheck: true,
      enabled: policy?.enabled,
      allowlist: policy?.allowlist,
      sandbox: policy?.sandbox,
      maxTimeoutMs: policy?.maxTimeoutMs,
      timeoutMs: Math.min(policy?.maxTimeoutMs ?? 120000, 120000),
      onExit: (code) => {
        exitCode=code;
        passed = code === 0;
      },
    });
    output = await tool.handler({ command }, signal);
    signal?.throwIfAborted();
  }
  return { name: command, passed, exitCode, output: output.slice(0, 8000), duration: Date.now() - at };
}

export async function verifyChanges(
  manager: WorktreeManager,
  cwd: string,
  primary: boolean,
  revision: string,
  config: CheckConfig,
  plugins: Installed[] = [],
  allowed: (file: string) => boolean = () => true,
  signal?: AbortSignal,
): Promise<Verification> {
  signal?.throwIfAborted();
  const start = Date.now();
  const snapshot = await manager.snapshot(cwd, primary);
  if (snapshot.revision !== revision) throw new Error("Changes moved. Reopen review before running checks.");
  signal?.throwIfAborted();
  const diff = await manager.checkDiff(cwd, snapshot.base, snapshot.tree);
  const checks: CheckResult[] = [{ name: "Git diff --check", ...diff, duration: Date.now() - start }];
  for (const command of config.commands) checks.push(await runCheck(cwd, command, config.policy, signal));
  signal?.throwIfAborted();
  const active = plugins.filter((p) => p.enabled);
  if (active.length) {
    const access = new Set(active.flatMap((p) => p.permissions));
    const evidence = await manager.pluginEvidence(cwd, snapshot.base, snapshot.tree, access, allowed, signal);
    signal?.throwIfAborted();
    for (const pkg of active) {
      const granted = Object.fromEntries(pkg.permissions.map((key) => [key, evidence[key]]));
      checks.push(evaluatePlugin(pkg, granted));
    }
  }
  const stale = (await manager.snapshot(cwd, primary)).revision !== revision;
  signal?.throwIfAborted();
  return { revision, checks, passed: !stale && checks.every((check) => check.passed), stale };
}
