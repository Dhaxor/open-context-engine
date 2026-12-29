import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { reservePair, compareSolutions, changeKinds, type CompareRequest } from "./solutions";
import { SessionRegistry } from "./registry";
import { type TraceSession } from "./session";
import { AgentHub } from "./hub";
import { WorktreeManager } from "./worktree";

describe("Solution comparison", () => {
  it("accounts for already-held and overlapping reservations, without dividing up a single request", () => {
    const day = { spent: 0.1, held: 0.5, day: "2026-01-01", limit: 1, unknown: false };
    expect(() => reservePair(1, [0.2, 0.21], day)).toThrow(/daily/);
    expect(() => reservePair(1, [0.2, 0.2], day)).not.toThrow();
    expect(() => reservePair(1, [0.1, 0.6])).toThrow(/half/);
    expect(() => reservePair(1, [undefined, 0.1])).toThrow(/reserve/);
    expect(() => reservePair(1, [0, 0], { ...day, unknown: true })).toThrow(/daily/);
    expect(() => reservePair(1, [NaN, 0])).toThrow();
    expect(changeKinds(["lib/a.spec.ts", "ui/package.json", "tests/b.ts", "src/b.ts", "go.mod"])).toEqual({
      dependencies: ["ui/package.json", "go.mod"],
      tests: ["lib/a.spec.ts", "tests/b.ts"],
    });
  });
  it("starts two checked-out solutions on one real Git commit and never edits or lands in the primary", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-compare-"));
    const cwd = path.join(dir, "repo");
    fs.mkdirSync(cwd);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(cwd, "index.js"), "module.exports=0;\n");
    fs.writeFileSync(path.join(cwd, "test.cjs"), "if(!require('./index'))throw Error('expected answer');\n");
    git("add", "-A");
    git("commit", "-m", "base");
    const head = git("rev-parse", "HEAD");
    const worktrees = new WorktreeManager({ repoRoot: cwd, baseDir: path.join(dir, "trees") });
    const commands = ["node test.cjs"];
    const calls: string[] = [];
    const build = async ({ workspace }: { workspace: string }) => {
      const hub = new AgentHub(
        { hub: "ollama", rates: "trace=1=1,ollama=2=2" },
        "first",
        new Set(["second"]),
        "ollama",
      );
      const session = {
        hub,
        meta: () => ({ mode: "auto-edit" }),
        turnCount: () => 0,
        isRunning: () => false,
        handoff: (agent: string) => hub.select(agent),
        prompt: async (_q: string, opts: any) => {
          const key = hub.billingKey();
          opts.beforeModelCall(key);
          calls.push(key);
          fs.writeFileSync(
            path.join(workspace, "index.js"),
            "module.exports=" + (hub.selected === "trace" ? 1 : 2) + ";\n",
          );
          opts.onUsage(10);
          opts.onPrice(hub.selected === "trace" ? 0.01 : 0.02);
        },
        exportTrace: () => ({ checkpoints: [] }),
      } as unknown as TraceSession;
      return { session, close: async () => {} };
    };
    const registry = new SessionRegistry({
      taskDir: path.join(dir, "journal"),
      worktrees,
      workers: 2,
      dailyUSD: 1,
      reserveUSD: 0.15,
      verification: { commands },
      build,
    });
    try {
      registry.adopt("main", await build({ workspace: cwd }), {
        workspace: cwd,
        branch: "main",
        title: "primary",
      });
      const comparison: CompareRequest = {
        agents: ["trace", "ollama:second"],
        approved: true,
        goal: "return a positive number",
        budget: 10000,
        limit: 0,
        maxUSD: 0.4,
        commands,
        acceptance: {
          approved: true,
          commands,
          baseline: true,
          criteria: [{ kind: "fix", check: 0, label: "Nonzero result", symptom: "expected answer" }],
        },
      };
      for (const change of [
        { maxUSD: 0.2 },
        { agents: ["trace", "trace"] },
        { commands: ["wrong"] },
        { approved: false },
        { agents: ["trace", "other"] },
      ])
        await expect(
          registry.task("compare", "main", { comparison: { ...comparison, ...change } as CompareRequest }),
        ).rejects.toThrow();
      expect(registry.list()).toHaveLength(1);
      expect(calls).toEqual([]);
      await registry.task("compare", "main", { comparison });
      await registry.tasks.settle();
      const [a, b] = registry.tasks.list();
      for (const t of [a, b]) {
        expect(t.stage, t.detail).toBe("ready");
        expect(t.pair?.head).toBe(head);
        expect(t.budget).toBe(5000);
        expect(t.maxUSD).toBe(0.2);
        expect(t.acceptance?.result?.changes).toEqual(["fixed"]);
        expect(t.reservedUSD).toBe(0);
      }
      expect(a.workspace).not.toBe(b.workspace);
      expect(calls).toHaveLength(2);
      expect(git("status", "--porcelain")).toBe("");
      expect(git("rev-parse", "HEAD")).toBe(head);
      expect(compareSolutions(a, b).pick).toBe(a.id);
      expect(compareSolutions({ ...a, stage: "blocked" }, b).pick).toBe(b.id);
      expect(compareSolutions({ ...a, stage: "working" }, b).pick).toBeUndefined();
      expect(() => compareSolutions(a, { ...b, limit: b.limit + 1 })).toThrow();
    } finally {
      await registry.closeAll();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 60000);
});
