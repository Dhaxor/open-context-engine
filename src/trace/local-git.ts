import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { launch } from "../core/program";
import { isBinaryBuffer, isKeyishPath } from "../core/utils";
import { GITIGNORE } from "../core/store-dir";
import type { WorkspaceTools } from "./intelligence";

const run = promisify(execFile);
const stale = "The branch, index or working files changed. Refresh source control.";
const maxPreview = 512 * 1024;
export interface Change {
  file: string;
  staged: string;
  working: string;
  conflict: boolean;
  protected: boolean;
}
export type Branch = { name: string; head: string; occupied: boolean; session?: string };
export interface GitStatus {
  branch: string;
  head: string;
  revision: string;
  changes: Change[];
  branches: Branch[];
  undo?: string;
  merging: boolean;
}
export interface GitPatch {
  text: string;
  hunks: number[];
  conflicts: { current: string; incoming: string; base?: string }[];
}

async function git(cwd: string, args: string[], patch?: string) {
  const bin = launch("git", ["--literal-pathspecs", "--no-optional-locks", ...args]);
  const call = run(bin.file, bin.args, {
    ...bin.options,
    cwd,
    maxBuffer: 24 * 1024 * 1024,
    timeout: 45000,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_PAGER: "cat" },
  });
  call.child.stdin?.on("error", () => {});
  call.child.stdin?.end(patch);
  try {
    return (await call).stdout;
  } catch {
    throw Error(
      "Git could not " + args[0] + ". Check branch state, hooks and local permissions in a terminal.",
    );
  }
}

/** Read only object identities, never commit messages, notes or signature output. */
export async function readCommit(runGit: (args: string[]) => Promise<string>) {
  const line = await runGit([
    "show",
    "-s",
    "--no-notes",
    "--no-show-signature",
    "--format=%H %T %P",
    "HEAD",
    "--",
  ]);
  const [head, tree, ...parents] = line.trim().split(" ");
  if (!head || !tree || ![head, tree, ...parents].every((id) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)))
    throw Error("Could not confirm the Git revision.");
  return { head, tree, parents: parents.join(" ") };
}

export function conflictBlocks(text: string) {
  const markers = /^(<{7,}|={7,}|\|{7,}|>{7,})(?: [^\r\n]*)?\r?(?:\n|$)/gm;
  const blocks: Array<{ start: number; end: number; current: string; incoming: string; base?: string }> = [];
  let first: RegExpExecArray | undefined,
    base: RegExpExecArray | undefined,
    split: RegExpExecArray | undefined;
  const after = (m: RegExpExecArray) => m.index + m[0].length;
  for (let m = markers.exec(text); m; m = markers.exec(text)) {
    const kind = m[1][0];
    if (kind === "<") {
      if (first) return [];
      first = m;
    } else if (first && first[1].length === m[1].length) {
      if (kind === "|" && !base && !split) base = m;
      else if (kind === "=" && !split) split = m;
      else if (kind === ">" && split) {
        blocks.push({
          start: first.index,
          end: after(m),
          current: text.slice(after(first), (base ?? split).index),
          incoming: text.slice(after(split), m.index),
          ...(base ? { base: text.slice(after(base), split.index) } : {}),
        });
        first = base = split = undefined;
      } else return [];
    }
  }
  return first ? [] : blocks;
}
export function protectedPath(file: string) {
  return (
    isKeyishPath(file) ||
    /[\u0000-\u001f\\\ufffd]/.test(file) ||
    file.split("/").some((v) => !v || v === ".." || v === "." || /^\.git$|^\.open-context$/i.test(v))
  );
}
const plainDiff = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];
function hunkOffsets(diff: string) {
  if (
    !diff.startsWith("diff --git ") ||
    /\n(?:diff --git |old mode |new mode |new file mode |deleted file mode )/.test(diff)
  )
    return [];
  return [...diff.matchAll(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm)].map((m) => m.index!);
}

export class LocalGit {
  private last?: { branch: string; head: string; parent: string };
  constructor(
    private cwd: string,
    private branch: string,
    private tools: WorkspaceTools,
  ) {}
  async status(): Promise<GitStatus> {
    const [branch, head, raw, index, refs, dir, root, top] = await Promise.all([
      git(this.cwd, ["branch", "--show-current"]),
      git(this.cwd, ["rev-parse", "HEAD"]),
      git(this.cwd, ["status", "--porcelain=v1", "--no-renames", "-z", "-uall"]),
      git(this.cwd, ["ls-files", "--stage", "-z"]),
      git(this.cwd, [
        "for-each-ref",
        "--format=%(refname:strip=2)%09%(objectname)%09%(worktreepath)",
        "refs/heads/",
      ]),
      git(this.cwd, ["rev-parse", "--absolute-git-dir"]),
      realpath(this.cwd),
      git(this.cwd, ["rev-parse", "--show-toplevel"]),
    ]);
    if (branch.trim() !== this.branch || !this.branch || (await realpath(top.trim())) !== root)
      throw Error("Open the original branch from its repository root.");
    const digest = createHash("sha256").update(JSON.stringify([branch, head, raw, index]));
    const admin = dir.trim();
    const exists = async (name: string) =>
      lstat(resolve(admin, name)).then(
        () => true,
        (e) => {
          if (e.code === "ENOENT") return false;
          throw e;
        },
      );
    if (
      (
        await Promise.all(
          ["rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"].map(exists),
        )
      ).some(Boolean)
    )
      throw Error("Complete the ongoing Git operation in a terminal first.");
    const merging = await exists("MERGE_HEAD");
    if (merging) digest.update(await readFile(resolve(admin, "MERGE_HEAD")));
    const branches: Branch[] = refs
      .trimEnd()
      .split("\n")
      .map((row) => {
        const [name, oid, worktree] = row.split("\t");
        return { name, head: oid, occupied: !!worktree };
      });
    const changes: Change[] = [];
    const entries = raw.split("\0").filter(Boolean);
    if (entries.length > 2000) throw Error("Review this large change in a terminal first.");
    let total = 0;
    for (const entry of entries) {
      const file = entry.slice(3),
        code = entry.slice(0, 2);
      const conflict = /^(?:DD|AU|UD|UA|DU|AA|UU)$/.test(code);
      let hidden = protectedPath(file) || !this.tools.gitPathAllowed(file);
      if (!hidden || (file === ".open-context/.gitignore" && code === "??")) {
        const full = resolve(root, file);
        const stat = await lstat(full).catch((e) => {
          if (e.code === "ENOENT") return undefined;
          throw e;
        });
        if (stat) {
          if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            relative(root, await realpath(full))
              .split(sep)
              .join("/") !== file ||
            stat.size > 8 * 1024 * 1024
          )
            hidden = true;
          else {
            if ((total += stat.size) > 64 * 1024 * 1024)
              throw Error("Review this large change in a terminal first.");
            const bytes = await readFile(full);
            if (file === ".open-context/.gitignore" && code === "??" && bytes.toString() === GITIGNORE)
              continue;
            digest.update(JSON.stringify([file, stat.mode, bytes.length])).update(bytes);
          }
        }
      }
      changes.push({
        file,
        staged: conflict || code === "??" ? "" : code[0].trim(),
        working: conflict ? "U" : code[1].trim(),
        conflict,
        protected: hidden,
      });
    }
    const id = head.trim();
    return {
      branch: this.branch,
      head: id,
      changes,
      revision: digest.digest("hex"),
      branches,
      merging,
      undo: !merging && this.last?.head === id && this.last.branch === this.branch ? id : undefined,
    };
  }
  private async checked(revision: unknown) {
    const state = await this.status();
    if (state.revision !== revision) throw Error(stale);
    return state;
  }
  private async patch(change: Change, staged: boolean): Promise<GitPatch> {
    if (change.protected || !(staged ? change.staged : change.working))
      throw Error("Choose a visible change.");
    const { file } = change;
    if (change.conflict || change.working === "?") {
      const data = await readFile(resolve(this.cwd, file)).catch(() => undefined);
      if (!data || data.byteLength > maxPreview || isBinaryBuffer(data))
        return { text: "Open this change locally.", hunks: [], conflicts: [] };
      const text = data.toString();
      const blocks = change.conflict ? conflictBlocks(text) : [];
      return {
        text,
        hunks: [],
        conflicts: blocks.map(({ current, incoming, base }) => ({ current, incoming, base })),
      };
    }
    const text = await git(this.cwd, [...plainDiff, ...(staged ? ["--cached"] : []), "--", file]);
    if (Buffer.byteLength(text) > maxPreview)
      return { text: "Diff over 512 KiB. Inspect in a terminal.", hunks: [], conflicts: [] };
    return { text, hunks: !text.includes("\ufffd") ? hunkOffsets(text) : [], conflicts: [] };
  }
  async perform(action: string, input: Record<string, unknown>) {
    const state = await this.checked(input.revision);
    if (action === "commit") {
      const message = typeof input.message === "string" ? input.message.trim() : "";
      if (!message || message.length > 4000 || message.includes("\0") || input.confirm !== state.branch)
        throw Error("Confirm this branch and provide a commit message.");
      if (
        !state.changes.some((c) => c.staged) ||
        state.changes.some((c) => c.conflict || (c.staged && c.protected))
      )
        throw Error("Stage changes and resolve conflicts. Protected files require local review.");
      await git(this.cwd, ["diff", "--cached", "--check", "--"]);
      const runGit = (args: string[]) => git(this.cwd, args);
      const staged = (await runGit(["write-tree"])).trim();
      const parents = [state.head];
      if (state.merging) {
        const dir = (await runGit(["rev-parse", "--absolute-git-dir"])).trim();
        parents.push(...(await readFile(resolve(dir, "MERGE_HEAD"), "utf8")).trim().split(/\s+/));
      }
      await this.checked(state.revision);
      await runGit(["commit", "-m", message]);
      // Hooks can stage additional content or even move the branch. Never
      // offer Undo on a commit we cannot attribute to the approved operation.
      this.last = undefined;
      try {
        const [commit, branch, index] = await Promise.all([
          readCommit(runGit),
          runGit(["branch", "--show-current"]),
          runGit(["write-tree"]),
        ]);
        const { head, tree } = commit;
        if (branch.trim() !== state.branch || commit.parents !== parents.join(" "))
          return {
            warning:
              "Git completed the commit, but the branch or history changed. Inspect git log before continuing.",
          };
        if (tree !== staged)
          return {
            head,
            warning:
              "Commit " + head.slice(0, 8) + " differs from the staged files. Run git show to review it.",
          };
        if (index.trim() !== tree)
          return {
            head,
            warning:
              "Committed " +
              head.slice(0, 8) +
              ". Additional changes are staged. Review them before committing again.",
          };
        if (!state.merging) this.last = { branch: state.branch, head, parent: state.head };
        return { head };
      } catch {
        return {
          warning:
            "Git completed the commit, but verification failed. Inspect git log and git status before continuing.",
        };
      }
    }
    if (action === "undo") {
      if (!this.last || !state.undo || input.confirm !== state.head)
        throw Error("Only the latest local Trace commit can be undone.");
      if (
        (
          await git(this.cwd, [
            "for-each-ref",
            "--contains=" + state.head,
            "--format=%(refname)",
            "refs/remotes/",
          ])
        ).trim()
      )
        throw Error("A remote tracking branch contains this commit. Use a revert instead.");
      if (
        (await git(this.cwd, ["rev-list", "--parents", "-n", "1", state.head])).trim() !==
        state.head + " " + this.last.parent
      )
        throw Error(stale);
      await this.checked(state.revision);
      await git(this.cwd, [
        "update-ref",
        "-m",
        "Trace: undo local commit",
        "refs/heads/" + state.branch,
        this.last.parent,
        state.head,
      ]);
      this.last = undefined;
      return { ok: true };
    }
    const row = state.changes.find((c) => c.file === input.file);
    if (!row || row.protected) throw Error("Choose an available file.");
    if (action === "patch") {
      const patch = await this.patch(row, input.staged === true);
      await this.checked(state.revision);
      return patch;
    }
    if (action === "resolve") {
      const doc = this.tools.document(row.file);
      const block = conflictBlocks(doc.text)[Number(input.block)];
      if (
        !row.conflict ||
        !block ||
        !Number.isSafeInteger(input.block) ||
        !["current", "incoming", "both"].includes(String(input.side))
      )
        throw Error("Choose a conflict and resolution.");
      const replacement =
        input.side === "both"
          ? block.current + block.incoming
          : input.side === "incoming"
            ? block.incoming
            : block.current;
      await this.checked(state.revision);
      return this.tools.save(
        row.file,
        doc.revision,
        doc.text.slice(0, block.start) + replacement + doc.text.slice(block.end),
      );
    }
    if (action !== "stage" && action !== "unstage") throw Error("Unknown Git operation.");
    const unstage = action === "unstage";
    if (!(unstage ? row.staged : row.working)) throw Error(stale);
    if (input.hunk !== undefined) {
      const patch = await this.patch(row, unstage);
      const i = Number(input.hunk);
      if (!Number.isSafeInteger(input.hunk) || patch.hunks[i] === undefined)
        throw Error("Choose a text hunk.");
      const part = patch.text.slice(0, patch.hunks[0]) + patch.text.slice(patch.hunks[i], patch.hunks[i + 1]);
      await this.checked(state.revision);
      await git(
        this.cwd,
        ["apply", "--cached", "--whitespace=nowarn", ...(unstage ? ["--reverse"] : []), "-"],
        part,
      );
    } else {
      if (row.conflict) {
        const data = await readFile(resolve(this.cwd, row.file)).catch(() => undefined);
        if (!data || isBinaryBuffer(data) || /^(?:<{7,}|={7,}|>{7,})(?: |$)/m.test(data.toString()))
          throw Error(
            "Resolve all conflict markers before staging. Use a terminal for deletions or binary conflicts.",
          );
      }
      await this.checked(state.revision);
      await git(this.cwd, unstage ? ["reset", "-q", "HEAD", "--", row.file] : ["add", "-A", "--", row.file]);
    }
    return { ok: true };
  }
}
