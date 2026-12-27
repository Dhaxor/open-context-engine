import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sandboxRequested, detectSandbox, seatbeltProfile, runSandboxed } from "./sandbox";
import { shellTool } from "./extra-tools";
import { defaultAgentTools } from "./agent";
import { runCheck, probeChecks } from "../trace/verification";
import { inheritPolicy, loadPolicy, describePolicy, type EffectivePolicy } from "../core/policy";

const roots: string[] = [];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace shell "));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
});
function policy(shell: NonNullable<EffectivePolicy["agent"]>["shell"]): EffectivePolicy {
  return { agent: { shell }, warnings: [], locked: false, sources: ["test"] };
}
function agentShell(workspaceRoot: string, rules: EffectivePolicy, shell: any = true) {
  return defaultAgentTools({
    context: { getWorkspaceRoot: () => workspaceRoot } as any,
    policy: rules,
    shell,
  }).find((t) => t.name === "run-command")!;
}
describe("required shell isolation", () => {
  it("accepts explicit and environment requests", () => {
    for (const value of ["true", "1", "0", "false"]) {
      vi.stubEnv("OCE_SANDBOX", value);
      expect(sandboxRequested({ sandbox: false })).toBe(["true", "1"].includes(value));
      expect(sandboxRequested({ sandbox: true })).toBe(true);
    }
  });
  it("keeps a sandbox-only policy across user, project and child worktree layers", () => {
    const userDir = fixture(),
      project = fixture(),
      child = fixture();
    fs.writeFileSync(
      path.join(userDir, "policy.json"),
      JSON.stringify({ agent: { shell: { sandbox: true } } }),
    );
    fs.mkdirSync(path.join(project, ".open-context"));
    fs.writeFileSync(
      path.join(project, ".open-context", "policy.json"),
      JSON.stringify({ agent: { shell: { sandbox: false } } }),
    );
    const user = loadPolicy(child, { userDir });
    expect(user.agent?.shell).toEqual({ sandbox: true });
    const parent = loadPolicy(project, { userDir });
    expect(describePolicy(parent)).toContain("sandbox required");
    const other = policy({ enabled: false, sandbox: false });
    const combined = inheritPolicy(parent, other);
    expect(combined.agent?.shell).toEqual({ enabled: false, sandbox: true });
    expect(combined.sources).toEqual([...parent.sources, ...other.sources]);
    expect(parent.agent?.shell).toEqual({ sandbox: true });
  });
  it("rejects an empty intersection and never loosens a shorter policy timeout", async () => {
    const root = fixture();
    const denied = agentShell(root, policy({ allowlist: ["git"] }), { allowlist: ["node"] });
    expect(await denied.handler({ command: "node -v" })).toMatch(/disabled/);
    const allowed = agentShell(root, policy({ allowlist: ["node"], maxTimeoutMs: 100 }));
    expect(
      await allowed.handler({ command: 'node -e "setTimeout(()=>{},5000)"', timeout_ms: 10000 }),
    ).toMatch(/timeout 100ms/);
  });
  it("blocks a pre-cancelled command before it can start", async () => {
    const root = fixture();
    const abort = new AbortController();
    abort.abort();
    await expect(runCheck(root, "echo started > signal", null, abort.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fs.existsSync(path.join(root, "signal"))).toBe(false);
  });
  it("never falls back to the host when a required sandbox is unavailable", async () => {
    const root = fixture();
    const previous = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const rules = policy({ sandbox: true });
      const command = "echo started > marker";
      const t = agentShell(root, rules, { sandbox: false });
      expect(await t.handler({ command })).toMatch(/sandbox unavailable/i);
      expect(await runCheck(root, command, rules)).toMatchObject({
        passed: false,
        output: expect.stringMatching(/sandbox unavailable/i),
      });
      await expect(probeChecks(root, rules, new AbortController().signal)).rejects.toThrow(
        /sandbox unavailable/i,
      );
      expect(fs.existsSync(path.join(root, "marker"))).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", previous);
    }
  });
  it("quotes the exact Seatbelt paths and grants no broad temporary folder or user state", () => {
    const root = '/Users/test/project "docs"';
    const profile = seatbeltProfile(root, "/private/tmp/check");
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain("(subpath " + JSON.stringify(root) + ")");
    expect(profile).toContain('(subpath "/private/tmp/check")');
    expect(profile).not.toContain('(subpath "/private/tmp")');
    expect(profile).not.toContain('(subpath "/tmp")');
    expect(() => seatbeltProfile("bad\npath", "/tmp")).toThrow();
  });
  it.runIf(process.platform === "darwin")(
    "allows a project write but denies a sibling write on macOS",
    async () => {
      const dir = fixture(),
        root = path.join(dir, "repo");
      fs.mkdirSync(root);
      expect(detectSandbox()).toBe("seatbelt");
      const output = await shellTool({ workspaceRoot: root, sandbox: true }).handler({
        command: "echo ok > local && echo no > ../outside",
      });
      expect(output).toMatch(/Seatbelt/);
      expect(fs.existsSync(path.join(root, "local"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "outside"))).toBe(false);
    },
  );
  it.runIf(process.platform === "linux" && detectSandbox() === "bwrap")(
    "denies the filesystem root as a workspace",
    async () => {
      const text = await runSandboxed(
        { cwd: "/", env: {}, command: ":", maxOutput: 10, timeoutMs: 1000 },
        "/",
      );
      expect(text).toMatch(/project directory/);
    },
  );
});
