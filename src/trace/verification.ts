import { shellTool } from "../agent/extra-tools";
import { sandboxRequested, detectSandbox } from "../agent/sandbox";
import type { EffectivePolicy } from "../core/policy";
import type { WorktreeManager } from "./worktree";

export interface CheckResult { name: string; passed: boolean; output: string; duration: number }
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

// Only commands supplied by the operator at launch. No commands are taken
// from an HTTP request, the model, or the repository's configuration.
export async function runCheck(cwd: string, command: string, config?: EffectivePolicy | null): Promise<CheckResult> {
  const policy = config?.agent?.shell;
  const at = Date.now();
  let passed = false;
  let output: string;
  if (sandboxRequested(policy) && detectSandbox(cwd).kind === "none") {
    output = "Required shell sandbox unavailable.";
  } else if (policy?.allowlist && !policy.allowlist.length) {
    output = "Shell commands blocked by policy.";
  } else {
    const tool = shellTool({
      workspaceRoot: cwd, enabled: policy?.enabled, allowlist: policy?.allowlist,
      sandbox: policy?.sandbox, timeoutMs: Math.min(policy?.maxTimeoutMs ?? 120000, 120000),
      onExit: code => { passed = code === 0; },
    });
    output = await tool.handler({ command });
  }
  return {name:command, passed, output:output.slice(0,8000), duration:Date.now()-at};
}

export async function verifyChanges(manager: WorktreeManager, cwd: string, primary: boolean,
  revision: string, config: CheckConfig): Promise<Verification> {
  const start = Date.now();
  const snapshot = await manager.snapshot(cwd, primary);
  if (snapshot.revision !== revision) throw new Error("Changes moved. Reopen review before running checks.");
  const diff = await manager.checkDiff(cwd, snapshot.base, snapshot.tree);
  const checks: CheckResult[] = [{ name: "Git diff --check", ...diff, duration: Date.now() - start }];
  for (const command of config.commands) checks.push(await runCheck(cwd, command, config.policy));
  const stale = (await manager.snapshot(cwd, primary)).revision !== revision;
  return { revision, checks, passed: !stale && checks.every(check => check.passed), stale };
}
