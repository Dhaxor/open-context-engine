import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { launch } from "../core/program";
import { isKeyishPath, resolveWorkspacePath } from "../core/utils";
import type { EditProposal } from "../agent/types";

const run = promisify(execFile);
const maxBlob = 16 * 1024 * 1024;
type Delta = { before: string | null; after: string | null };
export type RestoreFile = { file: string; action: "restore" | "remove" | "recreate" };

// No model text, paths from the browser or journalled instructions are used to
// write files. Git supplies the patch, and the agent must account for every byte.
function checkPath(file: string) {
  if (
    !file ||
    /[\\:\x00-\x1f\x7f]/.test(file) ||
    isKeyishPath(file) ||
    file.split("/").some((p) => !p || /^([.]{1,2}|\.git|\.open-context)$/i.test(p))
  )
    throw Error("Review protected or unusual paths manually.");
}
function changes(edits: readonly EditProposal[]) {
  const delta = new Map<string, Delta>();
  for (const edit of edits) {
    const file = edit.path;
    checkPath(file);
    const before = edit.kind === "create" ? null : edit.oldContents;
    const after = edit.kind === "remove" ? null : edit.newContents;
    const last = delta.get(file);
    if (
      before === undefined ||
      after === undefined ||
      (before !== null && Buffer.byteLength(before) > maxBlob) ||
      (after !== null && Buffer.byteLength(after) > maxBlob) ||
      before?.includes("\0") ||
      after?.includes("\0") ||
      (last && last.after !== before)
    )
      throw Error("The recorded edits do not form a continuous text history.");
    delta.set(file, { before: last ? last.before : before, after });
  }
  for (const [file, d] of delta) if (d.before === d.after) delta.delete(file);
  if (!delta.size || delta.size > 50) throw Error("Review these changes manually.");
  return delta;
}

export function restoreFiles(edits: readonly EditProposal[], files: string[]): RestoreFile[] {
  const delta = changes(edits);
  if (files.length !== delta.size || new Set(files).size !== files.length)
    throw Error("The task includes unrecorded changes.");
  return files.map((file) => {
    const d = delta.get(file);
    if (!d) throw Error("Missing edit history for " + file);
    return { file, action: d.before === null ? "remove" : d.after === null ? "recreate" : "restore" };
  });
}

export function blob(text: string | Buffer | null, width: number) {
  if (text === null) return "0".repeat(width);
  return createHash(width === 64 ? "sha256" : "sha1")
    .update("blob " + Buffer.byteLength(text) + "\0")
    .update(text)
    .digest("hex");
}

export function matchesDisk(cwd: string, file: string, oid: string) {
  const target = resolveWorkspacePath(cwd, file);
  let parent = path.dirname(target);
  while (parent !== path.resolve(cwd)) {
    const dir = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (dir && !dir.isDirectory()) return false;
    if (parent === path.dirname(parent)) return false;
    parent = path.dirname(parent);
  }
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (/^0+$/.test(oid)) return !stat;
  return (
    stat?.isFile() &&
    stat.nlink === 1 &&
    stat.size <= maxBlob &&
    blob(fs.readFileSync(target), oid.length) === oid
  );
}

// Canonicalise net edits, including absence vs an empty blob. The durable
// journal needs just the digest. Reconstruct the preview from Git on demand.
type Evidence = [file: string, before: string, after: string][];
function digest(original: string, rows: Evidence) {
  const sorted = rows.slice().sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify([original, sorted]))
    .digest("hex");
}

export function restoreDigest(original: string, edits: readonly EditProposal[]) {
  const width = original.split(":")[0].length;
  return digest(
    original,
    Array.from(changes(edits), ([file, d]) => [file, blob(d.before, width), blob(d.after, width)]),
  );
}

async function inspect(cwd: string, verified: string, current: () => Promise<string>, fromTree?: string) {
  if ((await current()) !== verified)
    throw Error("Checkout changed since verification. Nothing was restored.");
  return inspectTrees(cwd, verified, fromTree);
}

function gitAt(cwd: string) {
  return async (...args: string[]) => {
    const program = launch("git", args);
    return (await run(program.file, program.args, { ...program.options, cwd, maxBuffer: 1024 * 1024 }))
      .stdout;
  };
}

export function repairBlobDiff(cwd: string, before: string, after: string, width: number) {
  return gitAt(cwd)(
    "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--text",
    "--unified=0", "--inter-hunk-context=0", blob(before, width), blob(after, width), "--",
  );
}

async function inspectTrees(cwd: string, verified: string, fromTree?: string) {
  const git = gitAt(cwd);
  const valid = (s: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s);
  const [head, tree, target] = verified.split(":");
  const base = fromTree ?? (await git("rev-parse", "HEAD^{tree}")).trim();
  const original = [head, base, target].join(":");
  if (
    ![head, tree, target, base].every(valid) ||
    tree === base ||
    verified !== [head, tree, target].join(":")
  )
    throw Error("The branch or its target moved. Review the checkout manually.");
  const entries = (
    await git(
      "diff-tree",
      "--no-commit-id",
      "--no-renames",
      "--no-abbrev",
      "-r",
      "--raw",
      "-z",
      base,
      tree,
      "--",
    )
  ).split("\0");
  const rows: Evidence = [];
  const paths = new Set<string>();
  for (let i = 0; i < entries.length - 1; i += 2) {
    const match = /^:(100644|100755|000000) (100644|100755|000000) ([a-f0-9]+) ([a-f0-9]+) [AMD]$/.exec(
      entries[i],
    );

    const file = entries[i + 1];
    checkPath(file);
    if (
      !match ||
      paths.has(file) ||
      (match[1] !== "000000" && match[2] !== "000000" && match[1] !== match[2])
    )
      throw Error("File history or permissions differ from the task edits.");
    paths.add(file);
    rows.push([file, match[3], match[4]]);
  }
  if (!paths.size || paths.size > 50) throw Error("Incomplete checkpoint history.");
  const checkDisk = async () => {
    if ((await git("diff", "--cached", "--name-only", "-z", "HEAD", "--")).length)
      throw Error("Unstage changes before restoring this task.");
    for (const [file, , after] of rows)
      if (!matchesDisk(cwd, file, after))
        throw Error("File changed since verification. Nothing was restored.");
  };
  return { git, base, tree, original, rows, checkDisk };
}

// The proposed combined tree exists only in a private Git index. Compare
// its entire delta with the checkpoint before writing any parent files.
export async function verifyBatchTree(
  cwd: string, before: string, combined: string, edits: readonly EditProposal[],
) {
  const { original, rows } = await inspectTrees(cwd, combined, before.split(":")[1]);
  if (original !== before || digest(original, rows) !== restoreDigest(before, edits))
    throw Error("Combined tree does not match worker edits. No batch edits applied.");
}

// Prove that the repair turn alone explains the entire failed → passing
// transition. A repair can begin on a dirty tree, unlike a full rollback.
export async function verifiedRepairEdits(
  cwd: string,
  failed: string,
  passed: string,
  edits: readonly EditProposal[],
  current: () => Promise<string>,
) {
  const delta = changes(edits);
  const { original, rows, checkDisk } = await inspect(cwd, passed, current, failed.split(":")[1]);
  if (original !== failed || digest(original, rows) !== restoreDigest(failed, edits))
    throw Error("Repair history does not match the verified Git trees.");
  await checkDisk();
  return delta;
}

export async function recoverRestore(
  cwd: string,
  verified: string,
  current: () => Promise<string>,
  expected: string,
) {
  const { original, rows, checkDisk } = await inspect(cwd, verified, current);
  if (digest(original, rows) !== expected) throw Error("The checkout no longer matches the recorded edits.");
  await checkDisk();
  const files: RestoreFile[] = rows.map(([file, before, after]) => ({
    file,
    action: /^0+$/.test(before) ? "remove" : /^0+$/.test(after) ? "recreate" : "restore",
  }));
  return { original, files, digest: expected };
}

export async function rollbackTask(
  input: {
    cwd: string;
    original: string;
    verified: string;
    current: () => Promise<string>;
    beforeWrite: () => void;
  } & ({ edits: EditProposal[] } | { digest: string }),
) {
  const { cwd, original, verified } = input;
  const { git, base, tree, original: actual, rows, checkDisk } = await inspect(cwd, verified, input.current);
  const expected = "edits" in input ? restoreDigest(original, input.edits) : input.digest;
  if (original !== actual || digest(original, rows) !== expected)
    throw Error("File history or permissions differ from the task edits.");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-rollback-"));
  try {
    const patch = path.join(dir, "changes.patch");
    await git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--no-color",
      "--binary",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--output=" + patch,
      base,
      tree,
      "--",
    );
    const apply = ["apply", "--reverse", "--whitespace=nowarn", "-p1"];
    await git(...apply, "--check", patch);
    if ((await input.current()) !== verified) throw Error("Checkout changed during rollback review.");
    await checkDisk();
    input.beforeWrite();
    await git(...apply, patch);
    if (
      (await input.current()) !== original ||
      rows.some(([file, before]) => !matchesDisk(cwd, file, before))
    )
      throw Error("Could not verify the restored checkout. Inspect the worktree before continuing.");
    return rows.map(([file]) => file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
