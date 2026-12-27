import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { launch } from "../core/program";
import { reviewHunks } from "./worker-review";
import type { WorkerConflict } from "./worker-resolution";
import { engineKey } from "./routing";
import type { EditProposal } from "../agent/types";
import type { TraceSession } from "./session";
import type { WorktreeManager } from "./worktree";
import type { BuiltSessionHandle, SessionRegistryOptions } from "./registry";
import { verifiedRepairEdits, verifyBatchTree, matchesDisk, blob } from "./rollback";

export type WorkerStep = {
  id: string;
  label: string;
  prompt: string;
  agent: string;
  meter: Pick<NonNullable<Parameters<TraceSession["prompt"]>[1]>, "beforeToolDispatch" | "beforeModelCall" | "onPrice" | "onUsage">;
};
export interface Batch {
  revision: string;
  steps: WorkerStep[];
  guard(): Promise<void>;
  reviewConflict?(conflict: WorkerConflict, signal: AbortSignal): Promise<string>;
  registered?(paths: string[]): void;
  retained(paths: string[]): void;
}
type Config = {
  cwd: string;
  parent: TraceSession;
  settings?: string;
  build: SessionRegistryOptions["build"];
  trees: WorktreeManager;
};
const exec = promisify(execFile);
async function git(cwd: string, args: string[], index?: string) {
  const p = launch("git", args);
  return (
    await exec(p.file, p.args, {
      ...p.options,
      cwd,
      env: { ...process.env, ...(index ? { GIT_INDEX_FILE: index } : {}) },
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    })
  ).stdout.trim();
}

type Lane = {
  step: WorkerStep;
  cwd: string;
  added?: boolean;
  verified?: string;
  changes?: Awaited<ReturnType<typeof verifiedRepairEdits>>;
  edits: EditProposal[];
};

// Each participant proved the same before-image. Use Git's ordinary three-way
// text merge for existing files only. Conflict output stays in scratch space.
async function mergeShared(
  cwd: string,
  dir: string,
  tree: string,
  index: string,
  file: string,
  group: Lane[],
  review?: (conflict: WorkerConflict) => Promise<string>,
): Promise<EditProposal | undefined> {
  const conflict = () =>
    Error(
      "Parallel conflict in " +
        file +
        " (" +
        group.map((l) => l.step.id).join(", ") +
        "). No batch edits applied.",
    );
  const deltas = group.map((l) => l.changes!.get(file)!);
  const base = deltas[0].before;
  if (base === null || deltas.some((d) => d.before !== base || d.after === null)) throw conflict();
  const entry = await git(cwd, ["--literal-pathspecs", "ls-tree", tree, "--", file]);
  const match = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(entry);
  if (!match || match[2] !== blob(base, tree.length)) throw conflict();
  const scratch = fs.mkdtempSync(path.join(dir, "combine-"));
  const paths = ["current", "original", "incoming"].map((name) => path.join(scratch, name));
  const [current, original, incoming] = paths;
  try {
    fs.writeFileSync(original, base);
    fs.writeFileSync(current, deltas[0].after!);
    for (let i = 1; i < deltas.length; i++) {
      const left = fs.readFileSync(current, "utf8");
      const right = deltas[i].after!;
      fs.writeFileSync(incoming, right);
      try {
        await git(cwd, [
          "merge-file",
          "--quiet",
          "--diff3",
          "-L",
          "current",
          "-L",
          "base",
          "-L",
          "incoming",
          current,
          original,
          incoming,
        ]);
      } catch (err) {
        const n = (err as { code?: unknown }).code;
        if (!review || typeof n !== "number" || n <= 0 || n > 64) throw conflict();
        const text = fs.readFileSync(current, "utf8");
        const proposal = reviewHunks(text, n, [left, base, right], {
          tree,
          file,
          left: group
            .slice(0, i)
            .map((l) => l.step.label)
            .join(" + "),
          right: group[i].step.label,
        });
        const resolved = await review(proposal);
        fs.writeFileSync(current, resolved);
      }
    }
    const after = fs.readFileSync(current, "utf8");
    if (after === base) return;
    if (Buffer.byteLength(after) > 16 * 1024 * 1024) throw conflict();
    const id = await git(cwd, ["hash-object", "-w", "--no-filters", current]);
    if (id !== blob(after, tree.length)) throw conflict();
    await git(cwd, ["update-index", "--cacheinfo", match[1], id, file], index);
    return {
      id: randomUUID(),
      kind: "str-replace",
      path: file,
      oldContents: base,
      newContents: after,
      diff: "",
    };
  } finally {
    for (const f of paths) fs.rmSync(f, { force: true });
    fs.rmdirSync(scratch);
  }
}

function validateAgent(parent: TraceSession, handle: BuiltSessionHandle, agent: string, settings?: string) {
  if (handle.settingsKey !== settings || handle.session.turnCount() !== 0)
    throw Error("Worker settings or history differ from the approved task.");
  const lookup = (s: TraceSession) =>
    s.hub?.list().engines.find((e) => e.id === agent && e.enabled && e.available);
  const a = lookup(parent),
    b = lookup(handle.session);
  if ((agent !== "trace" || parent.hub || handle.session.hub) && (!a || !b || engineKey(a) !== engineKey(b)))
    throw Error("Assigned worker model changed.");
}

export async function runBatch(cfg: Config, batch: Batch) {
  const { cwd, parent, trees } = cfg;
  const { revision, steps } = batch;
  if (
    steps.length < 2 ||
    steps.length > 4 ||
    !/^[a-f0-9]{40,64}:[a-f0-9]{40,64}:[a-f0-9]{40,64}$/.test(revision)
  )
    throw Error("Invalid parallel assignment.");
  const [head, tree, target] = revision.split(":");
  const snapshot = async (dir: string) => (await trees.snapshot(dir)).revision;
  const hasStaged = async (dir: string) =>
    !!(await git(dir, ["diff", "--cached", "--name-only", "-z", "HEAD", "--"]));
  const checkParent = async () => {
    await batch.guard();
    if ((await snapshot(cwd)) !== revision)
      throw Error("Parent checkout changed. No parallel edits applied.");
  };
  await checkParent();
  // A private directory and detached HEAD per participant. Start from the
  // parent's exact uncommitted tree, then restore the ordinary HEAD index.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trace-batch-")));
  const lanes: Lane[] = steps.map((step, i) => ({
    step,
    cwd: path.join(dir, "worker-" + (i + 1)),
    edits: [],
  }));
  let merged = false;
  const files = new Map<string, string>();
  const patches: string[] = [];
  try {
    batch.registered?.(lanes.map((l) => l.cwd));
    return await parent.coordinateWorkers(async (signal, bind) => {
      const guard = () => {
        if (signal.aborted) throw Error("Parallel work stopped.");
      };
      // Git enumerates sibling worktrees while adding one. Register them
      // serially so it never reads a half-written commondir. Run agents together.
      for (const lane of lanes) {
        guard();
        await git(cwd, ["worktree", "add", "--detach", "--no-checkout", lane.cwd, head]);
        lane.added = true;
      }
      const start = async (lane: Lane) => {
        const { step, cwd: child } = lane;
        await git(child, ["read-tree", "--reset", "-u", tree]);
        await git(child, ["read-tree", "HEAD"]);
        guard();
        const handle = await cfg.build({ workspace: child, id: randomUUID(), title: step.label });
        try {
          guard();
          validateAgent(parent, handle, step.agent, cfg.settings);
          if ((await snapshot(child)) !== revision)
            throw Error("Worker did not start from the reviewed Git tree.");
          guard();
          bind(handle.session, step.label);
          await handle.session.prompt(step.prompt, {
            ...step.meter,
            label: step.label,
            task: true,
            taskAgent: step.agent,
          });
          guard();
          lane.edits = handle.session.exportTrace().checkpoints.flatMap((p) => p.edits);
        } finally {
          await handle.close();
        }
        guard();
        lane.verified = await snapshot(child);
        const [tip, , base] = lane.verified.split(":");
        if (tip !== head || base !== target || (await git(child, ["branch", "--show-current"])))
          throw Error("Worker changed branches or the target moved.");
        if (lane.verified === revision) {
          if (lane.edits.length) throw Error("Worker edits could not be attributed to a Git change.");
          return;
        }
        // Reuse the same byte-for-byte proof as rollback and learned repairs.
        lane.changes = await verifiedRepairEdits(child, revision, lane.verified, lane.edits, () =>
          snapshot(child),
        );
      };
      let failed: Error | undefined;
      await Promise.all(
        lanes.map(async (lane) => {
          try {
            await start(lane);
          } catch (e) {
            failed ??= e instanceof Error ? e : Error("Worker failed.");
            parent.interrupt();
          }
        }),
      );
      if (failed) throw failed;
      guard();
      const edits: EditProposal[] = [];
      const owners = new Map<string, Lane[]>();
      const spelling = new Map<string, string>();
      for (const lane of lanes) {
        if (!lane.changes) continue;
        for (const [file, change] of lane.changes) {
          if (parent.workspaceTools && !parent.workspaceTools.gitPathAllowed(file))
            throw Error("Excluded worker path.");
          const key = file.normalize("NFC").toLowerCase();
          if (spelling.has(key) && spelling.get(key) !== file)
            throw Error("Parallel conflict in path spelling. No batch edits applied.");
          spelling.set(key, file);
          owners.set(file, [...(owners.get(file) ?? []), lane]);
          files.set(file, blob(change.before, head.length));
        }
      }
      if (files.size > 50) throw Error("The combined batch exceeds 50 files.");
      let reviewed = 0;
      const checkWorkers = async () => {
        for (const lane of lanes) {
          if (
            (await snapshot(lane.cwd)) !== lane.verified ||
            (await hasStaged(lane.cwd)) ||
            (await git(lane.cwd, ["branch", "--show-current"]))
          )
            throw Error("Worker checkout changed during review. No batch edits applied.");
        }
      };
      const review = batch.reviewConflict
        ? async (proposal: WorkerConflict) => {
            guard();
            await checkParent();
            const answer = await batch.reviewConflict!(proposal, signal);
            guard();
            await checkParent();
            await checkWorkers();
            if (parent.workspaceTools && !parent.workspaceTools.gitPathAllowed(proposal.file))
              throw Error("Excluded worker path.");
            reviewed += proposal.hunks.length;
            return answer;
          }
        : undefined;
      const shared = [...owners].filter(([, group]) => group.length > 1);
      let combined = revision;
      if (files.size) {
        const index = path.join(dir, "index");
        const patch = path.join(dir, "combined.patch");
        patches.push(index, patch);
        const args = ["apply", "--whitespace=nowarn", "-p1"];
        const diff = [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "--binary",
          "--src-prefix=a/",
          "--dst-prefix=b/",
        ];
        // Assemble only verified paths from the immutable worker trees in a
        // private index. Never use a worker's potentially changing disk copy.
        await git(cwd, ["read-tree", tree], index);
        for (const lane of lanes) {
          if (!lane.changes) continue;
          const own = [...lane.changes.keys()].filter((file) => owners.get(file)!.length === 1);
          if (!own.length) continue;
          await git(
            cwd,
            [
              "--literal-pathspecs",
              "restore",
              "--staged",
              "--source=" + lane.verified!.split(":")[1],
              "--",
              ...own,
            ],
            index,
          );
          edits.push(...lane.edits.filter((edit) => own.includes(edit.path)));
        }
        for (const [file, group] of shared) {
          guard();
          const edit = await mergeShared(cwd, dir, tree, index, file, group, review);
          if (edit) edits.push(edit);
        }
        const result = await git(cwd, ["write-tree"], index);
        combined = [head, result, target].join(":");
        if (combined === revision && !edits.length && reviewed) {
          await checkParent();
          guard();
        } else {
          await verifyBatchTree(cwd, revision, combined, edits);
          await git(cwd, [...diff, "--output=" + patch, tree, result, "--"]);
          for (const edit of edits) {
            if (owners.get(edit.path)!.length > 1)
              edit.diff =
                (await git(cwd, ["--literal-pathspecs", ...diff, tree, result, "--", edit.path])) + "\n";
          }
          await git(cwd, [...args, "--check", patch]);
          if (reviewed) await checkWorkers();
          await checkParent();
          for (const [file, expected] of files)
            if (!matchesDisk(cwd, file, expected)) throw Error("File moved before integration.");
          guard();
          await git(cwd, [...args, patch]);
          if ((await snapshot(cwd)) !== combined)
            throw Error("Checkout changed during integration. Inspect the task branch.");
        }
      } else {
        await checkParent();
        guard();
      }
      const label = "Parallel steps · " + steps.map((s) => s.id).join(" + ");
      const summary = lanes
        .map(
          (l) => l.step.label + " · " + ([...new Set(l.edits.map((e) => e.path))].join(", ") || "No changes"),
        )
        .join("\n");
      const mergedFiles = shared.map(([file]) => file).join(", ");
      await parent.recordBatch(
        label,
        edits,
        summary +
          (mergedFiles ? "\nCombined shared edits · " + mergedFiles : "") +
          (reviewed ? "\nReviewed " + reviewed + " conflicting " + (reviewed === 1 ? "hunk" : "hunks") : ""),
      );
      merged = true;
      return combined;
    });
  } finally {
    const retained: string[] = [];
    for (const lane of lanes) {
      if (!lane.added) continue;
      try {
        const actual = await snapshot(lane.cwd);
        // Keep conflicting, interrupted or subsequently changed work for inspection.
        if (
          (!merged && actual !== revision) ||
          (merged && actual !== lane.verified) ||
          (await hasStaged(lane.cwd)) ||
          (await git(lane.cwd, ["branch", "--show-current"]))
        )
          throw Error("Preserve worktree.");
        await git(cwd, ["worktree", "remove", "--force", lane.cwd]);
      } catch {
        retained.push(lane.cwd);
      }
    }
    for (const file of patches) fs.rmSync(file, { force: true });
    batch.retained(retained);
    try {
      fs.rmdirSync(dir);
    } catch {
      /* Worktrees retained for manual review. */
    }
  }
}
