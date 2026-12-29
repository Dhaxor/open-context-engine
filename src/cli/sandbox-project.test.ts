import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { localDaemon, planSandbox, provisionSandbox, sandboxOptions } from "./sandbox-project";
vi.mock("../core/policy", async (load) => ({
  ...(await load<typeof import("../core/policy")>()),
  loadPolicy: () => ({ sources: [], warnings: [] }),
}));
const spec = { image: "sha256:" + "b".repeat(64), name: "trace-sample" };
describe("disposable environments", () => {
  it("uses immutable images, local sockets, no credentials, no bind mounts, and no network by default", () => {
    expect(localDaemon("win32")).toMatch(/^npipe:/);
    const opts = sandboxOptions(spec);
    expect(opts).toEqual(
      expect.arrayContaining([
        "--network",
        "none",
        "--rm",
        "--read-only",
        "--pull=never",
        "--cap-drop=ALL",
        "--user=1000:1000",
      ]),
    );
    expect(opts.join(" ")).not.toMatch(/docker\.sock|--mount|--volume/);
    for (const change of [{ image: "latest" }, { name: "-v" }, { modelContainer: "host port" }])
      expect(() => sandboxOptions({ ...spec, ...change })).toThrow();
  });
  it("requires fresh approval and imports a real filtered archive. Failure stops only the created container", async () => {
    const root = mkdtempSync(join(tmpdir(), "trace-fixture-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    try {
      git("init");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(root, "readme"), "sample");
      writeFileSync(join(root, ".env"), "local");
      writeFileSync(join(root, ".npmrc"), "private");
      git("add", "-f", ".");
      git("commit", "-qm", "base");
      const plan = await planSandbox(root, spec);
      const launched = "8".repeat(64);
      const run = vi.fn(async (args: string[], bytes?: Buffer) => {
        if (args[0] === "run") return launched;
        if (bytes) {
          const files = execFileSync("tar", ["-tf", "-"], { input: bytes, encoding: "utf8" });
          expect(files).toContain("readme");
          expect(files).not.toMatch(/\.git|\.env|\.npmrc|late/);
        }
        if (args.includes("rev-parse")) return "e".repeat(40);
        return "";
      });
      writeFileSync(join(root, "untracked-late"), "skip");
      await expect(provisionSandbox(plan, "wrong", run)).rejects.toThrow(/Review/);
      expect(run).not.toHaveBeenCalled();
      const result = await provisionSandbox(plan, plan.approval, run);
      expect(result.id).toEqual(launched);
      expect(run.mock.calls.filter((c) => !!c[1])).toHaveLength(1);
      run.mockClear();
      run.mockResolvedValueOnce(launched).mockRejectedValueOnce(Error("no disk"));
      await expect(provisionSandbox(plan, plan.approval, run)).rejects.toThrow(/no disk/);
      expect(run.mock.calls.at(-1)?.[0]).toEqual(["stop", "--time", "5", launched]);
      git("add", ".");
      git("commit", "-qm", "new");
      await expect(provisionSandbox(plan, plan.approval, run)).rejects.toThrow(/changed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 25000);
});
