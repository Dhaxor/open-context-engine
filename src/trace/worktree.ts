/**
 * Git worktrees — the isolation behind parallel sessions.
 *
 * Two agents editing one checkout is a race with no winner: each sees the
 * other's half-finished edits as the current state of the file. A worktree
 * gives each session its own directory and its own branch off the same object
 * store, so they can run at the same time and be reviewed and merged
 * separately.
 *
 * Everything here shells out to git rather than reimplementing it. Failures are
 * returned, never thrown: a workspace that is not a git repository is a normal
 * situation — it just means one session instead of several — and it must not
 * stop the harness starting.
 */

import { execFile } from "child_process";
import type { Access, PluginEvidence } from "./check-plugins";
import { protectedPath, readCommit } from "./local-git";
import { syntaxEvidence } from "./syntax-evidence";
import { randomUUID } from "node:crypto";
import { GITIGNORE } from "../core/store-dir";
import { WorktreeRecoveryError } from "./recovery-issue";
import { launch } from "../core/program";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";

const run = promisify(execFile);
const storeIgnore = ".open-context/.gitignore";

function pristineIgnore(cwd: string, contents = GITIGNORE): boolean {
  const file = path.join(cwd, storeIgnore);
  if (!fs.existsSync(file) || !fs.lstatSync(path.dirname(file)).isDirectory()) return false;
  const stat = fs.lstatSync(file);
  return stat.isFile() && stat.nlink === 1 && fs.readFileSync(file, "utf8") === contents;
}

export interface Worktree {
  /** Absolute path of the checkout. */
  path: string;
  branch?: string;
  head?: string;
  /** True for the directory the repository was opened from. */
  main: boolean;
}

export interface WorktreeResult {
  ok: boolean;
  worktree?: Worktree;
  error?: string;
}

export interface WorktreeManagerOptions {
  repoRoot: string;
  /** Where new worktrees are created. Default: <os.tmpdir>/oce-worktrees/<repo>. */
  baseDir?: string;
  /** Injected for tests. */
  exec?: (args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;
}

/** Branch names are ours to choose, but a session title is not — sanitize it. */
export function branchNameFor(label: string, existing: string[] = []): string {
  const base = "trace/" + (label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "session");
  if (!existing.includes(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!existing.includes(candidate)) return candidate;
  }
}

export class WorktreeManager {
  private exec: NonNullable<WorktreeManagerOptions["exec"]>;

  constructor(private opts: WorktreeManagerOptions) {
    this.exec = opts.exec ?? (async (args, cwd) => {
      const git = launch("git", args);
      return run(git.file, git.args, { ...git.options, cwd, maxBuffer: 8 * 1024 * 1024 });
    });
  }

  get baseDir(): string {
    return this.opts.baseDir ?? path.join(os.tmpdir(), "oce-worktrees", path.basename(this.opts.repoRoot));
  }

  /**
   * Git can retain a listing after a linked checkout disappears. Even the same
   * commit and branch in a replacement clone do not prove it is our checkout.
   * Check both directions before starting a session, indexing or running tools.
   * Only ask the owning project for its Git directory.
   */
  async assertLinked(cwd: string, branch: string): Promise<void> {
    const unavailable = () => new WorktreeRecoveryError("registration");
    let directory: fs.Stats;
    try {
      directory = fs.lstatSync(cwd);
    } catch {
      throw new WorktreeRecoveryError("missing");
    }
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw unavailable();
    const pointer = (file: string) => {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 8192) throw unavailable();
      const line = fs.readFileSync(file, "utf8").replace(/\r?\n$/, "");
      if (!line || /[\r\n\0]/.test(line)) throw unavailable();
      return line;
    };
    const canonical = (file: string) => fs.realpathSync.native(file);
    try {
      const marker = path.join(cwd, ".git");
      const gitdir = pointer(marker);
      if (!gitdir.startsWith("gitdir: ")) throw unavailable();
      const { stdout } = await this.exec(["rev-parse", "--git-common-dir"], this.opts.repoRoot);
      const common = stdout.replace(/\r?\n$/, "");
      if (!common || /[\r\n\0]/.test(common)) throw unavailable();
      const registrations = path.join(canonical(path.resolve(this.opts.repoRoot, common)), "worktrees");
      const admin = canonical(path.resolve(cwd, gitdir.slice(8)));
      if (path.relative(registrations, path.dirname(admin)) !== "") throw unavailable();
      const shared = canonical(path.resolve(admin, pointer(path.join(admin, "commondir"))));
      if (path.relative(shared, path.dirname(registrations)) !== "") throw unavailable();
      const back = pointer(path.join(admin, "gitdir"));
      if (path.relative(canonical(marker), canonical(path.resolve(admin, back))) !== "") throw unavailable();
      if (pointer(path.join(admin, "HEAD")) !== "ref: refs/heads/" + branch)
        throw new WorktreeRecoveryError("branch");
    } catch (error) {
      if (error instanceof WorktreeRecoveryError) throw error;
      throw unavailable();
    }
  }

  /** False for a plain directory — the caller then runs a single session. */
  async isRepo(): Promise<boolean> {
    try {
      const { stdout } = await this.exec(["rev-parse", "--is-inside-work-tree"], this.opts.repoRoot);
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  /**
   * Existing worktrees, parsed from `git worktree list --porcelain`. The
   * porcelain form is the stable one; the human-readable columns are not.
   */
  async list(): Promise<Worktree[]> {
    let stdout: string;
    try {
      ({ stdout } = await this.exec(["worktree", "list", "--porcelain"], this.opts.repoRoot));
    } catch {
      return [];
    }
    const worktrees: Worktree[] = [];
    let current: Partial<Worktree> | null = null;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("worktree ")) {
        if (current?.path) worktrees.push(finish(current, worktrees.length === 0));
        current = { path: line.slice("worktree ".length).trim() };
      } else if (line.startsWith("HEAD ")) {
        if (current) current.head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        if (current) current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
      }
    }
    if (current?.path) worktrees.push(finish(current, worktrees.length === 0));
    return worktrees;
  }

  /**
   * Add a worktree on a new branch. Reuses an existing one for the same branch
   * rather than failing — reconnecting to a session must not error just because
   * its checkout is already there.
   */
  async hasCommit(head:string){
    if(!/^[0-9a-f]{40}$/.test(head)) return false;
    try {return (await this.exec(["cat-file","-t",head],this.opts.repoRoot)).stdout.trim()==="commit";}
    catch{return false;}
  }
  async create(branch: string, pinnedHead?:string): Promise<WorktreeResult> {
    if(pinnedHead!==undefined && !(await this.hasCommit(pinnedHead))) return {ok:false,error:"PR commit unavailable."};
    const existing = (await this.list()).find(w => w.branch === branch);
    if (existing) return pinnedHead ? {ok:false,error:"CI checkout already exists."} : { ok: true, worktree: existing };

    const target = path.join(this.baseDir, branch.replace(/[/\\]/g, "-"));
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      await this.exec(["worktree", "add", "-b", branch, target,...(pinnedHead?[pinnedHead]:[])], this.opts.repoRoot);
      // Report the path as GIT records it, not as we spelled it. They differ on
      // Windows (separators) and macOS (/var vs /private/var via symlink), and
      // a later lookup that compares the two would miss the worktree it just
      // made. One source of truth for paths: git.
      const recorded = (await this.list()).find(w => w.branch === branch);
      return { ok: true, worktree: recorded ?? { path: target, branch, main: false } };
    } catch (err: any) {
      return { ok: false, error: cleanGitError(err) };
    }
  }

  /** Switch by opening a separate checkout. Never move the original working files. */
  async openBranch(branch: string, head: string) {
    if (!branch || branch.startsWith("-") || /[\x00-\x20]/.test(branch) || !/^[0-9a-f]{40,64}$/.test(head))
      throw Error("Choose a local branch.");
    const ref = (await this.exec(["show-ref","--verify","--hash","refs/heads/"+branch],this.opts.repoRoot)).stdout.trim();
    if(ref!==head)throw Error("The selected branch changed. Refresh source control.");
    const target=path.join(this.baseDir,"branch-"+randomUUID());
    fs.mkdirSync(this.baseDir,{recursive:true,mode:0o700});
    try {
      await this.exec(["worktree","add","--",target,branch],this.opts.repoRoot);
    } catch { throw Error("Cannot open this branch. Check other worktrees."); }
    const actual=(await this.list()).find(row=>row.branch===branch && !row.main && path.basename(row.path)===path.basename(target));
    if(!actual || actual.head!==head)
      throw Error("Branch moved during checkout. Inspect git worktree list before continuing.");
    return actual;
  }

  /**
   * Remove a worktree and its branch. `force` discards uncommitted work, so it
   * is opt-in: closing a session must not silently destroy edits the user has
   * not looked at yet.
   */
  async remove(target: string, opts: { force?: boolean; deleteBranch?: string } = {}): Promise<WorktreeResult> {
    const file = path.join(target, storeIgnore);
    let adjusted = false;
    try {
      // Git checks for untracked files itself. Let only the untracked,
      // generated file ignore itself during removal. Keep Git's check for
      // late edits, including shared config and policy in the same folder.
      if (!opts.force && fs.existsSync(file) &&
          (await this.exec(["status", "--porcelain", "-uall"], target)).stdout.trim() === "?? " + storeIgnore &&
          pristineIgnore(target)) {
        fs.appendFileSync(file, "/.gitignore\n");
        adjusted = true;
      }
      await this.exec(["worktree", "remove", ...(opts.force ? ["--force"] : []), target], this.opts.repoRoot);
      if (opts.deleteBranch) {
        // Best-effort: an unmerged branch is worth keeping, not worth failing on.
        try { await this.exec(["branch", "-d", opts.deleteBranch], this.opts.repoRoot); } catch {}
      }
      return { ok: true };
    } catch (err: any) {
      if (adjusted && pristineIgnore(target, GITIGNORE + "/.gitignore\n")) {
        fs.truncateSync(file, Buffer.byteLength(GITIGNORE));
      }
      return { ok: false, error: cleanGitError(err) };
    }
  }

  /** Drop administrative records for worktrees whose directories are gone. */
  async prune(): Promise<void> {
    try { await this.exec(["worktree", "prune"], this.opts.repoRoot); } catch {}
  }

  /** Files changed in a worktree, for a "what did this session do" summary. */
  async changedFiles(worktreePath: string): Promise<string[]> {
    try {
      const { stdout } = await this.exec(["status", "--porcelain", "-uall"], worktreePath);
      return stdout.split("\n")
        .filter(l => l !== "?? " + storeIgnore || !pristineIgnore(worktreePath))
        .map(l => l.slice(3).trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * Everything a session changed relative to where it branched from.
   *
   * Both committed work and the working tree are included: an agent's edits
   * usually sit uncommitted, and a review that only showed commits would show
   * nothing at all for a typical session.
   */
  async review(worktreePath: string, base = "HEAD"): Promise<SessionDiff> {
    const files = await this.changedFiles(worktreePath);
    let diff = "";
    try {
      // `--no-index`-free: comparing the worktree against the merge base picks
      // up staged, unstaged, and committed changes in one pass.
      const { stdout } = await this.exec(["diff", base, "--"], worktreePath);
      diff = stdout;
    } catch { /* a fresh branch with no base diff still lists files */ }

    let untracked: string[] = [];
    try {
      const { stdout } = await this.exec(["ls-files", "--others", "--exclude-standard"], worktreePath);
      untracked = stdout.split("\n").map(l => l.trim()).filter(Boolean);
    } catch { /* best effort */ }

    return { files, untracked, diff, stat: summarize(diff) };
  }

  // A first run writes the same untracked ignore file in both checkouts.
  // Landing that generated file would overwrite its twin in the target.
  private async addArgs(cwd: string): Promise<string[]> {
    const name = storeIgnore;
    if (pristineIgnore(cwd) &&
        !(await this.exec(["ls-files", "--", name], cwd)).stdout &&
        !(await this.exec(["ls-tree", "HEAD", "--", name], cwd)).stdout) {
      // Git 2.25 treats even an exclusion with a literal parent as a
      // request to add that ignored directory. Match the same dot via a glob.
      return ["add", "-A", "--", ":(exclude,top,glob)[.]" + name.slice(1)];
    }
    return ["add", "-A"];
  }

  /** A temporary Git index includes new files without disturbing staged
   * hunks. The tree id covers file modes, binary contents and deletions too. */
  async snapshot(cwd: string, primary = false) {
    const git = async (args: string[]) => (await this.exec(args, cwd)).stdout.trim();
    // Independent reads, then serial writes to the temporary index. On Windows
    // starting each Git process costs more than reading a small working tree.
    const [head, target, conflicts, add] = await Promise.all([
      git(["rev-parse", "HEAD"]),
      this.exec(["rev-parse", "HEAD"], this.opts.repoRoot).then(result=>result.stdout.trim()),
      git(["ls-files", "-u"]),
      this.addArgs(cwd),
    ]);
    if (conflicts) throw new Error("Resolve Git conflicts before reviewing.");
    const base = primary || head === target ? head : await git(["merge-base", head, target]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-review-"));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
      const temporary = async (...args: string[]) => {
        const program = launch("git", args);
        return (await run(program.file, program.args, { ...program.options, cwd, env })).stdout.trim();
      };
      await temporary("read-tree", head);
      await temporary(...add);
      const tree = await temporary("write-tree");
      return { head, tree, base, target, revision: [head, tree, target].join(":") };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // Compare the two verified trees rather than a mutable checkout. A rename
  // out of the test suite must still report the deletion under its old name.
  async existingEdits(cwd: string, original: string, candidate: string): Promise<string[]> {
    const tree = (revision: string) => {
      const parts = revision.split(":");
      if (parts.length !== 3 || !parts.every(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)))
        throw Error("Cannot compare the verification revisions.");
      return parts[1];
    };
    const { stdout } = await this.exec([
      "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--diff-filter=MDT",
      "--name-only", "-z", tree(original), tree(candidate), "--",
    ], cwd);
    return stdout.split("\0").filter(Boolean);
  }

  /** Git can write a committed LF blob as CRLF in a new checkout, even if
   * the original author edited an LF file. Only trust a conversion if Git
   * reports both the expected direction and a clean file at the pinned HEAD. */
  async checkoutCRLF(cwd: string, head: string, paths: string[]) {
    const converted = new Set<string>();
    // Literal pathspecs, bounded below the Windows command-line limit.
    for (let i = 0; i < paths.length; i += 16) {
      const group = paths.slice(i, i + 16);
      const { stdout } = await this.exec(["--literal-pathspecs", "ls-files", "--eol", "-z", "--", ...group], cwd);
      const files = stdout.split("\0").filter(row => /^i\/lf +w\/crlf +attr\//.test(row))
        .map(row => row.slice(row.indexOf("\t") + 1)).filter(file => group.includes(file));
      if (!files.length) continue;
      try {
        await this.exec(["--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-textconv", head, "--", ...files], cwd);
      } catch {
        throw Error("The checkout changed. Review the checkpoint again.");
      }
      for (const file of files) converted.add(file);
    }
    return converted;
  }

  async inspectChanges(cwd: string, primary: boolean) {
    const snapshot = await this.snapshot(cwd, primary);
    const { base, tree, revision, target } = snapshot;
    const names = async (args: string[]) => (await this.exec(args, cwd)).stdout.split("\0").filter(Boolean);
    const [diff, files, others] = await Promise.all([
      this.exec(["diff", "--no-ext-diff", "--no-textconv", base, tree, "--"], cwd).then(r=>r.stdout),
      names(["diff", "--name-only", "-z", base, tree, "--"]),
      names(["ls-files", "-z", "--others", "--exclude-standard"]),
    ]);
    const changed = new Set(files);
    const untracked = others.filter(name => changed.has(name));
    return { files, untracked, diff, stat: { ...summarize(diff), files: files.length },
      revision, canLand: !primary && base === target, behind: !primary && base !== target };
  }

  async pluginEvidence(cwd: string, base: string, tree: string, access: Set<Access>, allowed: (file: string) => boolean, signal?: AbortSignal) {
    const data: PluginEvidence = {};
    const diff = async (...opts: string[]) => {
      const { stdout } = await this.exec(["diff", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
        "--ignore-submodules=none", "--submodule=short", ...opts, base, tree, "--"], cwd);
      return stdout;
    };
    if (access.has("summary")) {
      const summary = data.summary = { files: 0, added: 0, deleted: 0 };
      for (const row of (await diff("--numstat", "-z")).split("\0")) {
        if (!row) continue;
        const match = /^(\d+|-)\t(\d+|-)\t/.exec(row);
        if (!match) throw Error("Cannot read the plugin summary.");
        summary.files++;
        summary.added += Number(match[1]) || 0;
        summary.deleted += Number(match[2]) || 0;
      }
    }
    if (access.has("paths") || access.has("additions")) {
      const fields = (await diff("--name-status", "-z")).split("\0");
      const paths = [];
      for (let i = 0; i < fields.length - 1; i += 2) {
        const file = fields[i+1];
        if (!file || !/^[AMDT]$/.test(fields[i]) || protectedPath(file) || !allowed(file))
          throw Error("Plugin check stopped. The change includes a protected or excluded path.");
        paths.push({ file, removed: fields[i] === "D" });
      }
      if (access.has("paths")) data.paths = paths;
    }
    if (access.has("syntax")) {
      data.syntax = await syntaxEvidence(await diff("--raw", "--no-abbrev", "-z"), async args => {
        try { return (await this.exec(args, cwd)).stdout; }
        catch { throw Error("Cannot read a source file from the review snapshot."); }
      }, allowed, signal);
    }
    if (access.has("additions")) {
      const patch = await diff("-U0", "--output-indicator-new=+", "--output-indicator-old=-", "--output-indicator-context= ");
      if (patch.includes("\ufffd")) throw Error("Cannot read non-UTF-8 plugin evidence.");
      let hunk = false;
      const additions: string[] = [];
      for (const line of patch.split("\n")) {
        if (line.startsWith("diff --git ")) hunk = false;
        else if (line.startsWith("@@ ")) hunk = true;
        else if (hunk && line.startsWith("+")) {
          if (additions.length >= 100000) throw Error("Too many added lines for plugin checks.");
          additions.push(line.slice(1));
        }
      }
      data.additions = additions;
    }
    return data;
  }

  /** Replay a single new test, using its immutable Git object. Never swap a
   * live checkout, follow a symlink or run any candidate setup on the original. */
  async withRegressionTest<T>(source: string, revision:string, file:string, signal:AbortSignal,
    prepare:(cwd:string)=>Promise<void>, runTest:(cwd:string, blob:string)=>Promise<T>) {
    const {testPath}=await import("./acceptance");
    const {isKeyishPath}=await import("../core/utils");
    const [head,tree]=revision.split(":");
    const valid=(hash:string)=>/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash);
    if(!testPath(file)||isKeyishPath(file)||!valid(head)||!valid(tree)||
      (await this.snapshot(source)).revision!==revision)throw Error("Regression test source changed or is unavailable.");
    const entry=async(ref:string)=>(await this.exec(["--literal-pathspecs","ls-tree","-z",ref,"--",file],source)).stdout;
    const info=await entry(tree);
    const blob=info.split("\t")[0].split(" ")[2];
    if(!valid(blob)||!info.startsWith("100644 blob ")||!info.endsWith("\t"+file+"\0")||await entry(head))
      throw Error("Choose one new regular test file. Existing or executable files cannot be replayed.");
    const size=Number((await this.exec(["cat-file","-s",blob],source)).stdout);
    if(!Number.isSafeInteger(size)||size<=0||size>128*1024)throw Error("Regression test must be at most 128 KiB.");
    const contents=(await this.exec(["cat-file","blob",blob],source)).stdout;
    if(contents.includes("\0")||contents.includes("\uFFFD")||Buffer.byteLength(contents)!==size)
      throw Error("Choose a UTF-8 regression test.");
    signal.throwIfAborted();
    const parent=fs.mkdtempSync(path.join(os.tmpdir(),"trace-red-"));
    const cwd=path.join(parent,"baseline");
    let added=false;
    try{
      await this.exec(["worktree","add","--quiet","--detach",cwd,head],this.opts.repoRoot);
      added=true;
      signal.throwIfAborted();
      await prepare(cwd);
      signal.throwIfAborted();
      const before=await this.inspectChanges(cwd,false);
      if(before.files.length||before.behind||before.revision.split(":")[0]!==head)
        throw Error("Replay needs an unchanged original checkout.");
      let dir=cwd;
      for(const segment of file.split("/").slice(0,-1)){
        dir=path.join(dir,segment);
        if(!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});
        if(!fs.lstatSync(dir).isDirectory())throw Error("Test folders must be ordinary directories.");
      }
      fs.writeFileSync(path.join(cwd,file),contents,{flag:"wx",mode:0o600});
      const fresh=async()=>{
        const sample=await this.inspectChanges(cwd,false);
        if(sample.files.length!==1||sample.files[0]!==file||sample.behind||
           sample.revision.split(":")[0]!==head||await entry(sample.revision.split(":")[1])!==info)
          throw Error("Test replay changed the baseline or test file.");
      };
      await fresh(); signal.throwIfAborted();
      const value=await runTest(cwd,blob);
      signal.throwIfAborted(); await fresh();
      if((await this.snapshot(source)).revision!==revision)throw Error("Candidate changed during test replay.");
      return value;
    } finally{
      if(added && !(await this.remove(cwd,{force:true})).ok)
        throw Error("Could not clean up the temporary regression checkout at "+cwd);
      try{fs.rmdirSync(parent);}catch{/* Never delete an unexpected entry. */}
    }
  }

  async checkDiff(cwd: string, base: string, tree: string) {
    try {
      await this.exec(["diff", "--check", base, tree, "--"], cwd);
      return { passed: true, output: "No whitespace errors or new conflict markers." };
    } catch (err: any) {
      return { passed: false, output: String(err.stdout || cleanGitError(err)).slice(0, 8000) };
    }
  }

  // Keep unrelated untracked files in the main checkout. Compare complete
  // NUL-separated records so a name containing a newline cannot hide an edit.
  private async landingStatus(cwd: string): Promise<string[]> {
    const { stdout } = await this.exec([
      "status", "--porcelain=v1", "--no-renames", "--ignore-submodules=none", "-uall", "-z",
    ], cwd);
    return stdout.split("\0").filter(line => line && (line !== "?? " + storeIgnore || !pristineIgnore(cwd)));
  }

  /**
   * Fold a session's branch into `target`.
   *
   * Committing first is deliberate: an agent's work is normally uncommitted,
   * and a merge would silently ignore it. The merge is `--no-ff` so the
   * session stays visible in history as one reviewable unit rather than
   * dissolving into the target branch.
   */
  async land(input: { worktreePath: string; branch: string; target: string; message: string; revision?: string }): Promise<WorktreeResult> {
    try {
      const cwd = input.worktreePath;
      const git = async (args: string[], dir = cwd) => (await this.exec(args, dir)).stdout.trim();
      const stale = { ok: false, error: "Changes or target moved. Review and run checks again." };
      const expected = input.revision ? await this.snapshot(cwd) : undefined;
      const root = this.opts.repoRoot;
      const main = (args: string[]) => git(args, root);
      let committed = false;
      let originalStatus: string[] = [];
      if (expected) {
        if (expected.revision !== input.revision || expected.target !== expected.base ||
            await git(["branch", "--show-current"]) !== input.branch ||
            await this.currentBranch() !== input.target) return stale;
        originalStatus = await this.landingStatus(root);
        if (originalStatus.some(line => !line.startsWith("?? "))) {
          return { ok: false, error: "Commit or stash changes in the target checkout first." };
        }
      }
      const dirty = expected ? await this.landingStatus(cwd) : await this.changedFiles(cwd);
      if (dirty.length) {
        // A verified working tree need not contain the staged version of a
        // file. Never let add -A erase an independently staged patch.
        if (expected && await git(["diff","--cached","--name-only","-z","HEAD","--"]) &&
            await git(["write-tree"]) !== expected.tree) {
          return { ok:false, error:"Commit or unstage the separate staged changes before landing." };
        }
        await this.exec(expected ? await this.addArgs(cwd) : ["add", "-A"], cwd);
        if (expected && await git(["write-tree"]) !== expected.tree) return stale;
        if (!expected || await git(["rev-parse", "HEAD^{tree}"]) !== expected.tree) {
          await this.exec(["commit", "-m", input.message], cwd);
          committed = true;
        }
      }
      // The merge happens in the MAIN checkout: a worktree cannot check out a
      // branch another worktree already holds.
      let ref = input.branch;
      if (expected) {
        const [session, branch, edits, target, targetBranch, status] = await Promise.all([
          readCommit(git), git(["branch", "--show-current"]), this.landingStatus(cwd),
          main(["rev-parse", "HEAD"]), this.currentBranch(), this.landingStatus(root),
        ]);
        ref = session.head;
        if (session.tree !== expected.tree || branch !== input.branch || edits.length ||
            (committed ? session.parents !== expected.head : ref !== expected.head))
          return { ok: false, error: "Session changed during landing. Merge stopped. Inspect the session commit and working files before reviewing again." };
        if (ref === target || target !== expected.target || targetBranch !== input.target ||
            status.join("\0") !== originalStatus.join("\0")) return stale;
      } else await this.exec(["checkout", input.target], this.opts.repoRoot);
      await this.exec(["merge", "--no-ff", "--no-overwrite-ignore", "-m", input.message, ref], root);
      if (expected) {
        // A successful exit also covers --no-commit and hooks that rewrite
        // files. Preserve both checkouts on uncertainty. Never reset the user.
        const inspect = (reason: string) => ({
          ok: false, error: reason + " Keep the session open. Inspect git log and git status before any further merge.",
        });
        try {
          const [merge, branch, status, session, sessionBranch, edits] = await Promise.all([
            readCommit(main), this.currentBranch(), this.landingStatus(root),
            git(["rev-parse", "HEAD"]), git(["branch", "--show-current"]), this.landingStatus(cwd),
          ]);
          if (branch !== input.target || merge.parents !== expected.target + " " + ref)
            return inspect("Git finished, but the expected merge commit could not be confirmed.");
          if (merge.tree !== expected.tree)
            return inspect("Merge " + merge.head.slice(0, 8) + " differs from the verified files.");
          if (status.join("\0") !== originalStatus.join("\0"))
            return inspect("Merged " + merge.head.slice(0, 8) + ". The target checkout has additional changes.");
          if (session !== ref || sessionBranch !== input.branch || edits.length)
            return inspect("Merged " + merge.head.slice(0, 8) + ". The session changed during the merge.");
        } catch {
          return inspect("Git finished, but Trace could not verify the merge result.");
        }
      }
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: cleanGitError(err) };
    }
  }

  /** The branch the main checkout is on, for a default merge target. */
  async currentBranch(): Promise<string | undefined> {
    try {
      const { stdout } = await this.exec(["rev-parse", "--abbrev-ref", "HEAD"], this.opts.repoRoot);
      const branch = stdout.trim();
      return branch && branch !== "HEAD" ? branch : undefined;
    } catch {
      return undefined;
    }
  }
}

export interface DiffStat { files: number; added: number; removed: number; }

export interface SessionDiff {
  /** Tracked files with changes. */
  files: string[];
  /** New files git is not tracking yet — invisible to `git diff`. */
  untracked: string[];
  diff: string;
  stat: DiffStat;
}

function summarize(diff: string): DiffStat {
  let added = 0;
  let removed = 0;
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      const path = line.slice(4).replace(/^[ab]\//, "").trim();
      if (path && path !== "/dev/null") files.add(path);
    } else if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { files: files.size, added, removed };
}

function finish(partial: Partial<Worktree>, main: boolean): Worktree {
  // git prints forward slashes even on Windows; normalise to native separators
  // so these paths compare equal to anything built with path.join.
  return { path: path.resolve(partial.path!), branch: partial.branch, head: partial.head, main };
}

/** git writes the useful part to stderr; the exec wrapper's message is noise. */
function cleanGitError(err: any): string {
  const stderr = String(err?.stderr ?? "").trim();
  const message = stderr || String(err?.message ?? err);
  return message.split("\n").filter(Boolean).slice(0, 2).join(" ").trim();
}
