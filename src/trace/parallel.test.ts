import { test, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { resolveHunks } from "./worker-resolution";
import { runBatch, type Batch } from "./parallel";
import type { TraceSession } from "./session";
import { verifyBatchTree } from "./rollback";
import { WorktreeManager } from "./worktree";
import type { EditProposal } from "../agent/types";
import { planBatches, type PlanStep } from "./task-plan";

test("schedules ready steps together without running a dependent early", () => {
  const make = (id: string, ...needs: string[]): PlanStep => ({
    id,
    role: "implementation",
    title: id,
    instruction: id,
    needs,
  });
  const input = [
    make("a"),
    make("b", "a"),
    make("c"),
    make("d", "c", "a"),
    make("e", "b"),
    make("f", "e", "d"),
  ];
  const grouped = planBatches(input, 2);
  expect(grouped.steps.map((s) => s.id)).toEqual(["a", "c", "b", "d", "e", "f"]);
  expect(grouped.batches).toEqual([2, 2, 1, 1]);
  expect(planBatches(grouped.steps, 2)).toEqual(grouped);
  expect(
    planBatches(
      Array.from("abcdef", (s) => make(s)),
      4,
    ).batches,
  ).toEqual([4, 2]);
  expect(() => planBatches(input, 8)).toThrow();
});

type Scenario =
  | "integrate"
  | "shared"
  | "same"
  | "remove"
  | "resolve"
  | "original"
  | "stale-parent"
  | "stale-worker"
  | "staged"
  | "conflict"
  | "delete-edit"
  | "manual"
  | "unrecorded"
  | "interrupt"
  | "settings"
  | "fail";
test.each([
  "integrate",
  "shared",
  "same",
  "remove",
  "resolve",
  "original",
  "stale-parent",
  "stale-worker",
  "staged",
  "conflict",
  "delete-edit",
  "manual",
  "unrecorded",
  "interrupt",
  "settings",
  "fail",
] as Scenario[])(
  "isolated Git batches · %s",
  async (which) => {
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worker git ")));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    const put = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
    const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");
    const trees = new WorktreeManager({ repoRoot: cwd });
    const dirs = new Set<string>();
    const retained: string[] = [];
    const controller = new AbortController();
    const parent = {
      interrupt: () => controller.abort(),
      coordinateWorkers: async (run: Function) => run(controller.signal, () => {}),
      recordBatch: vi.fn(async () => {}),
    } as unknown as TraceSession;
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    try {
      git("init");
      git("config", "core.autocrlf", "false");
      put(cwd, "main.ts", "initial\n");
      put(cwd, "other.ts", "original\n");
      git("add", ".");
      git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "seed");
      const before = which === "shared" ? "top\nuntouched\nbottom\n" : "from earlier step\n";
      put(cwd, "main.ts", before);
      put(cwd, "new.ts", "untracked\n");
      git("add", "main.ts");
      const staged = git("write-tree");
      const revision = (await trees.snapshot(cwd)).revision;
      const batch: Batch = {
        revision,
        steps: ["a", "b"].map((id) => ({ id, agent: "trace", prompt: id, label: id, meter: {} })),
        guard: async () => {},
        retained: (paths) => retained.push(...paths),
      };
      if (["resolve", "original", "stale-parent", "stale-worker", "staged"].includes(which)) {
        batch.reviewConflict = async (proposal) => {
          expect(proposal).toMatchObject({
            file: "main.ts",
            left: "a",
            right: "b",
            hunks: [{ current: "a\n", base: before, incoming: "b\n" }],
          });
          expect(read(cwd, "main.ts")).toBe(before);
          const child = [...dirs][0];
          if (which === "stale-parent") put(cwd, "other.ts", "manual edit\n");
          if (which === "stale-worker") put(child, "other.ts", "manual edit\n");
          if (which === "staged") {
            put(child, "other.ts", "manual edit\n");
            git("-C", child, "add", "other.ts");
            put(child, "other.ts", "original\n");
          }
          return resolveHunks(proposal, [which === "original" ? "base" : "incoming"]);
        };
      }
      const close = vi.fn(async () => {});
      const run = runBatch(
        {
          cwd,
          trees,
          parent,
          settings: "same",
          build: async ({ workspace: root, title }) => {
            dirs.add(root);
            const edits: EditProposal[] = [];
            return {
              close,
              settingsKey: which === "settings" ? "changed" : "same",
              session: {
                turnCount: () => 0,
                exportTrace: () => ({ checkpoints: [{ edits }] }),
                prompt: async () => {
                  expect(read(root, "main.ts")).toBe(before);
                  expect(read(root, "new.ts")).toBe("untracked\n");
                  if (++arrivals === 2) release();
                  await barrier;
                  const file =
                    batch.reviewConflict ||
                    ["shared", "same", "conflict", "delete-edit"].includes(which) ||
                    title === "a"
                      ? "main.ts"
                      : "new.ts";
                  const edit: EditProposal = {
                    id: title,
                    kind: "str-replace",
                    path: file,
                    oldContents: read(root, file),
                    newContents:
                      which === "shared"
                        ? before.replace(title === "a" ? "top" : "bottom", title)
                        : which === "same"
                          ? "same\n"
                          : title + "\n",
                    diff: "test",
                  };
                  edits.push(edit);
                  if ((which === "remove" || which === "delete-edit") && title === "b") {
                    edit.kind = "remove";
                    delete edit.newContents;
                    fs.unlinkSync(path.join(root, file));
                  } else put(root, file, edit.newContents!);
                  if (title === "a") {
                    if (which === "manual") put(cwd, "other.ts", "manual edit\n");
                    if (which === "unrecorded") put(root, "other.ts", "shell change\n");
                    if (which === "interrupt") controller.abort();
                    if (which === "fail") throw Error("child failed");
                  }
                },
              } as unknown as TraceSession,
            };
          },
        },
        batch,
      );
      if (which === "resolve" || which === "original") {
        const final = await run;
        expect(final).toBe((await trees.snapshot(cwd)).revision);
        expect(read(cwd, "main.ts")).toBe(which === "resolve" ? "b\n" : before);
        expect(retained).toEqual([]);
        const [, edits, summary] = vi.mocked(parent.recordBatch).mock.calls[0];
        expect(edits).toHaveLength(which === "resolve" ? 1 : 0);
        expect(summary).toContain("Reviewed 1 conflicting hunk");
      } else if (which === "integrate" || which === "remove" || which === "same" || which === "shared") {
        const integrated = await run;
        expect(integrated).toBe((await trees.snapshot(cwd)).revision);
        expect(retained).toHaveLength(0);
        if (which === "shared" || which === "same") {
          const result = which === "shared" ? "a\nuntouched\nb\n" : "same\n";
          expect(read(cwd, "main.ts")).toBe(result);
          expect(read(cwd, "new.ts")).toBe("untracked\n");
          const [, recorded, summary] = vi.mocked(parent.recordBatch).mock.calls[0];
          expect(recorded).toHaveLength(1);
          expect(recorded[0]).toMatchObject({ path: "main.ts", oldContents: before, newContents: result });
          expect(recorded[0].diff).toContain("+");
          await expect(
            verifyBatchTree(cwd, revision, integrated, [{ ...recorded[0], newContents: "unrelated text" }]),
          ).rejects.toThrow(/does not match worker edits/);
          expect(summary).toContain("Combined shared edits · main.ts");
        } else {
          expect(read(cwd, "main.ts")).toBe("a\n");
          if (which === "remove") expect(fs.existsSync(path.join(cwd, "new.ts"))).toBe(false);
          else expect(read(cwd, "new.ts")).toBe("b\n");
        }
        expect(parent.recordBatch).toHaveBeenCalledTimes(1);
        expect(await trees.list()).toHaveLength(1);
        expect(close).toHaveBeenCalledTimes(2);
      } else {
        await expect(run).rejects.toThrow(
          {
            "stale-parent": /Parent checkout changed/,
            "stale-worker": /Worker checkout changed/,
            staged: /Worker checkout changed/,
            conflict: /Parallel conflict/,
            "delete-edit": /Parallel conflict/,
            manual: /Parent checkout changed/,
            unrecorded: /history does not match/,
            interrupt: /stopped/,
            settings: /settings/,
            fail: /child failed/,
          }[which],
        );
        expect(read(cwd, "main.ts")).toBe("from earlier step\n");
        expect(read(cwd, "new.ts")).toBe("untracked\n");
        expect(read(cwd, "other.ts")).toBe(
          which === "manual" || which === "stale-parent" ? "manual edit\n" : "original\n",
        );
        expect(parent.recordBatch).not.toHaveBeenCalled();
        if (which === "settings") expect(arrivals).toBe(0);
        else {
          expect(retained.length).toBe(2);
          expect(read(retained[0], "main.ts")).toBe("a\n");
        }
      }
      expect(git("write-tree")).toBe(staged);
    } finally {
      for (const dir of dirs) {
        if (!fs.existsSync(dir)) continue;
        const top = path.dirname(dir);
        if (
          path.dirname(top) !== fs.realpathSync(os.tmpdir()) ||
          !path.basename(top).startsWith("trace-batch-")
        )
          throw Error("Unexpected temporary checkout");
        git("worktree", "remove", "--force", dir);
        if (!fs.readdirSync(top).length) fs.rmdirSync(top);
      }
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  45000,
);
