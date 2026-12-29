import * as path from "node:path";
import * as fs from "node:fs";
import { isKeyishPath, resolveAgentFile } from "../core/utils";
import { unifiedDiff } from "../core/diff";
import type { CheckpointRecord } from "./checkpoints";

export type CheckpointDelta = {
  path: string;
  before: string | null;
  after: string | null;
};
export type TimelineDiff = {
  from?: string;
  to: string;
  files: Array<{ path: string; kind: "create" | "modify" | "remove"; diff: string }>;
};
export type BranchPreview = TimelineDiff & { head: string; turn: number; revision: string };

// A checkpoint only records agent edits. Never import the current working tree,
// the source's .git metadata, or a file edited between two proposals.
export function checkpointChanges(
  records: CheckpointRecord[],
  to: string,
  allowed: (file: string) => boolean,
  from?: string,
) {
  const end = records.findIndex((c) => c.hash === to);
  const start = from === undefined ? -1 : records.findIndex((c) => c.hash === from);
  if (end < 0 || (from !== undefined && start < 0) || start >= end)
    throw Error("Choose a retained checkpoint later than the starting point.");
  const files = new Map<string, CheckpointDelta>();
  const names = new Set<string>();
  let bytes = 0;
  let previous = records[start]?.turn ?? 0;
  for (const record of records.slice(start + 1, end + 1)) {
    if (record.turn !== previous + 1)
      throw Error("Some earlier edits are no longer available. Compare two retained checkpoints.");
    previous = record.turn;
    for (const edit of record.edits) {
      const file = edit.path;
      if (
        !file ||
        typeof file !== "string" ||
        file.length > 500 ||
        /[\\:\0-\x1f]/.test(file) ||
        file
          .split("/")
          .some(
            (p) => !p || p === "." || p === ".." || /^(\.git|\.open-context)$/i.test(p) || /[. ]$/.test(p),
          ) ||
        isKeyishPath(file.toLowerCase()) ||
        !allowed(file)
      )
        throw Error("A checkpoint contains an excluded path.");
      const before = edit.kind === "create" ? null : edit.oldContents;
      const after = edit.kind === "remove" ? null : edit.newContents;
      if (
        !["create", "remove", "str-replace"].includes(edit.kind) ||
        (before !== null && typeof before !== "string") ||
        (after !== null && typeof after !== "string") ||
        before?.includes("\0") ||
        after?.includes("\0")
      )
        throw Error("Missing text for a recorded edit.");
      bytes += Buffer.byteLength(before ?? "") + Buffer.byteLength(after ?? "");
      if (bytes > 8 * 1024 * 1024 || files.size >= 200)
        throw Error("This range is too large. Choose closer checkpoints.");
      const delta = files.get(file);
      if (delta) {
        if (delta.after !== before)
          throw Error(
            "An unrecorded change to " + file + " interrupts this timeline. Choose a shorter range.",
          );
        delta.after = after;
      } else {
        const key = file.normalize("NFC").toLowerCase();
        if (names.has(key)) throw Error("Two edited paths differ only by case.");
        names.add(key);
        files.set(file, { path: file, before, after });
      }
    }
  }
  return [...files.values()].filter((f) => f.before !== f.after);
}
export function describeChanges(changes: CheckpointDelta[], to: string, from?: string): TimelineDiff {
  let quota = 450000;
  return {
    from,
    to,
    files: changes.map((f) => {
      const a = f.before ?? "",
        b = f.after ?? "";
      const left = a.split("\n"),
        right = b.split("\n");
      // Bound LCS work for long files. Entire file replacement stays exact.
      const diff =
        left.length * right.length < 500000
          ? unifiedDiff(a, b, { fromLabel: "a/" + f.path, toLabel: "b/" + f.path })
          : [...left.map((s) => "-" + s), ...right.map((s) => "+" + s)].join("\n");
      quota -= diff.length;
      if (quota < 0) throw Error("The diff is too long for one review. Choose closer checkpoints.");
      return {
        path: f.path,
        kind: f.before === null ? "create" : f.after === null ? "remove" : "modify",
        diff: diff || "(empty file)",
      };
    }),
  };
}

function current(root: string, change: CheckpointDelta) {
  const resolved = resolveAgentFile(root, change.path);
  let dir = root;
  for (const part of change.path.split("/")) {
    dir = path.join(dir, part);
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (
      st &&
      (st.isSymbolicLink() ||
        (dir !== resolved && !st.isDirectory()) ||
        (dir === resolved && (!st.isFile() || st.nlink !== 1 || st.size > 8 * 1024 * 1024)))
    )
      throw Error("Cannot replay onto a linked or unsupported path.");
  }
  const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
  const same = st
    ? change.before !== null && fs.readFileSync(resolved).equals(Buffer.from(change.before))
    : change.before === null;
  if (!same)
    throw Error(
      change.path + " differs from the recorded base. No changes can be replayed on this revision.",
    );
  return resolved;
}
/** Only called on a new, locked checkout. Preflight every path before writing. */
export function replayChanges(root: string, recorded: CheckpointDelta[], checkoutCRLF?: ReadonlySet<string>) {
  // Adjust only the expected original bytes. Recheck those bytes before
  // writing and retain them for rollback. The reviewed output stays exact.
  const changes = recorded.map((file) =>
    checkoutCRLF?.has(file.path) && file.before != null && !file.before.includes("\r")
      ? { ...file, before: file.before.replace(/\n/g, "\r\n") }
      : file,
  );
  for (const change of changes) current(root, change);
  const written: CheckpointDelta[] = [];
  const apply = (file: CheckpointDelta) => {
    const target = current(root, file);
    if (file.after === null) fs.unlinkSync(target);
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.after, { flag: file.before === null ? "wx" : "w" });
    }
  };
  try {
    for (const change of changes) {
      apply(change);
      written.push(change);
    }
  } catch (error) {
    // Never roll back over concurrent user edits.
    for (const item of written.reverse())
      try {
        apply({ ...item, before: item.after, after: item.before });
      } catch {}
    throw error;
  }
}
