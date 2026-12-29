import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseCi } from "./ci";
import { parseIssue } from "./issue-intake";
import { staleIssue, type CommentChannel, type CommentTarget } from "./issue-comments";
import { createHash, randomUUID } from "node:crypto";
import { reviewLines, validateReview, type PullReview, type ReviewFile } from "./pull-review";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { launch } from "../core/program";
import { isKeyishPath } from "../core/utils";
import type { WorktreeManager } from "./worktree";

type Run = (bin: string, args: string[], cwd: string, input?: string, objects?: string) => Promise<string>;
const runTool: Run = async (bin, args, cwd, input, objects) => {
  const p = launch(bin, args);
  try {
    const execution = promisify(execFile)(p.file, p.args, {
      ...p.options,
      cwd,
      timeout: 45000,
      maxBuffer: 2_000_000,
      windowsHide: true,
      env: { ...process.env, ...(objects ? { GIT_OBJECT_DIRECTORY: objects } : {}), GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    execution.child.stdin?.on("error", () => {});
    execution.child.stdin?.end(input);
    return (await execution).stdout.trim();
  } catch {
    throw Error(bin + " failed. Check authentication, connectivity and branch permissions in a terminal.");
  }
};

export class GitHub {
  constructor(
    readonly repo: string,
    private run: Run = runTool,
  ) {
    if (!/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/.test(repo)) throw Error("Invalid GitHub repository.");
  }
  private async gh(cwd: string, ...args: string[]) {
    return this.run("gh", [...args, "--repo", this.repo], cwd);
  }
  commentChannel(cwd:string): CommentChannel {
    const root="repos/"+this.repo+"/issues";
    const api=(name:string,input?:string)=>this.run("gh",["api","--hostname","github.com",name,...(input?["--method","POST","--input","-"]:[])],cwd,input);
    const target=(row:any):CommentTarget[]=>{
      const issue=parseIssue(row);
      if(!issue||issue.tracker!=="GitHub"||issue.ref.toLowerCase()!==(this.repo+"#"+row.number).toLowerCase()||row.state!=="open"||row.locked!==false||!Number.isSafeInteger(row.id)||!Number.isFinite(Date.parse(row.updated_at)))return [];
      return [{ref:issue.ref,title:issue.title,version:createHash("sha256").update(JSON.stringify([row.id,row.updated_at,issue])).digest("hex"),updated:new Date(row.updated_at).toISOString()}];
    }
    return {
      source:{tracker:"GitHub",id:randomUUID(),label:this.repo},
      list:async signal=>{
        signal.throwIfAborted();
        const rows=JSON.parse(await api(root+"?state=open&per_page=40&sort=updated"));
        if(!Array.isArray(rows)||rows.length>40)throw Error("Could not read GitHub issues.");
        return rows.flatMap(target);
      },
      prepare:async(review,signal)=>{
        signal.throwIfAborted();
        const number=review.ref.split("#")[1];
        if(!/^[1-9]\d{0,15}$/.test(number))throw Error(staleIssue);
        const endpoint=root+"/"+number;
        const [live]=target(JSON.parse(await api(endpoint)));
        if(live?.version!==review.version||live.ref!==review.ref)throw Error(staleIssue);
        return async text=>{
          const result=JSON.parse(await api(endpoint+"/comments",JSON.stringify({body:text})));
          if(!Number.isSafeInteger(result?.id))throw Error("Unconfirmed comment.");
        }
      }
    };
  }
  async list(cwd: string) {
    const [issues, prs] = await Promise.all([
      this.gh(cwd, "issue", "list", "--limit", "20", "--json", "number,title"),
      this.gh(
        cwd,
        "pr",
        "list",
        "--limit",
        "20",
        "--json",
        "number,title,headRefName,headRefOid,reviewDecision,statusCheckRollup,mergeable",
      ),
    ]);
    return {
      issues: JSON.parse(issues),
      pulls: JSON.parse(prs).map((p: any) => ({
        number: p.number,
        title: p.title,
        branch: p.headRefName,
        revision: p.headRefOid,
        decision: p.reviewDecision,
        mergeable:p.mergeable,
        checks: (p.statusCheckRollup ?? []).map((c: any) => ({
          name: c.name || c.context,
          status: c.conclusion || c.state || c.status,
        })),
      })),
    };
  }
  async ci(cwd:string,number:number){
    if(!Number.isSafeInteger(number)||number<1)throw Error("Invalid pull request.");
    const data=await this.gh(cwd,"pr","view",String(number),"--json","number,state,headRefOid,baseRefOid,headRefName,baseRefName,isCrossRepository,statusCheckRollup");
    try {return parseCi(number,JSON.parse(data));}
    catch {throw Error("Pull request is closed or its checks are unavailable.");}
  }
  async fetchCommit(cwd:string,head:string) {
    if(!/^[0-9a-f]{40}$/.test(head)) throw Error("Invalid PR commit.");
    // Older Git always writes FETCH_HEAD. Only share the object store,
    // keeping all fetch bookkeeping and refs outside the user's checkout.
    const objects = path.resolve(cwd, await this.run("git", ["rev-parse", "--git-path", "objects"], cwd));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "trace-fetch-"));
    try {
      await this.run("git", ["init", "--bare", "-q", "."], scratch);
      await this.run("git", [
        "-c", "gc.auto=0", "-c", "maintenance.auto=false",
        "-c", "credential.https://github.com.helper=",
        "-c", "credential.https://github.com.helper=!gh auth git-credential",
        "fetch", "--no-tags", "--no-recurse-submodules", "https://github.com/" + this.repo + ".git", head,
      ], scratch, undefined, objects);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  async feedback(cwd: string, number: number) {
    if (!Number.isSafeInteger(number) || number <= 0) throw Error("Invalid PR number.");
    const data = JSON.parse(
      await this.gh(cwd, "pr", "view", String(number), "--json", "reviews,comments,statusCheckRollup"),
    );
    const failed = (data.statusCheckRollup ?? []).filter((c: any) =>
      ["FAILURE", "ERROR", "TIMED_OUT"].includes(c.conclusion || c.state),
    );
    return {
      failed: failed.map((c: any) => String(c.name || c.context)),
      notes: [...data.reviews, ...data.comments]
        .filter((c) => c.body)
        .slice(-6)
        .map((c) => String(c.body).slice(0, 1200)),
    };
  }
  private reviews = new Map<string, { review: PullReview; until: number }>();
  private async pullInfo(cwd: string, number: number) {
    if (!Number.isSafeInteger(number) || number < 1) throw Error("Invalid pull request.");
    const info = JSON.parse(
      await this.run(
        "gh",
        ["api", "--hostname", "github.com", "repos/" + this.repo + "/pulls/" + number],
        cwd,
      ),
    );
    if (
      info.number !== number ||
      info.state !== "open" ||
      !Number.isSafeInteger(info.changed_files) ||
      info.changed_files < 1 ||
      ![info.head?.sha, info.base?.sha].every((s) => typeof s === "string" && /^[a-f0-9]{40,64}$/.test(s))
    )
      throw Error("Pull request is closed or unavailable.");
    return {
      number,
      title: String(info.title),
      head: String(info.head.sha),
      base: String(info.base.sha),
      target: String(info.base.ref),
      branch: String(info.head.ref),
      draft: !!info.draft,
      count: Number(info.changed_files),
    };
  }
  async review(cwd: string, number: number): Promise<PullReview> {
    const info = await this.pullInfo(cwd, number);
    const files: ReviewFile[] = [];
    let bytes = 0;
    const limit = Math.min(300, info.count);
    for (let page = 1; page <= Math.ceil(limit / 30); page++) {
      const rows = JSON.parse(
        await this.run(
          "gh",
          [
            "api",
            "--hostname",
            "github.com",
            "repos/" + this.repo + "/pulls/" + number + "/files?per_page=30&page=" + page,
          ],
          cwd,
        ),
      );
      if (!Array.isArray(rows) || rows.length > 30) throw Error("GitHub did not return a file list.");
      for (const row of rows) {
        const name = String(row.filename);
        const hidden =
          isKeyishPath(name) || (!!row.previous_filename && isKeyishPath(String(row.previous_filename)));
        const raw = typeof row.patch === "string" ? row.patch : undefined;
        const size = raw && Buffer.byteLength(raw);
        const patch =
          !hidden && size && size <= 256 * 1024 && bytes + size <= 2 * 1024 * 1024 ? raw : undefined;
        if (patch) bytes += Buffer.byteLength(patch);
        const lines = reviewLines(patch ?? "");
        const complete =
          !!patch &&
          lines.some((l) => l.kind === "hunk") &&
          lines.filter((l) => l.kind === "add").length === row.additions &&
          lines.filter((l) => l.kind === "rem").length === row.deletions;
        files.push({
          path: name,
          previous: row.previous_filename,
          status: String(row.status),
          protected: hidden,
          patch,
          complete,
          additions: Number(row.additions),
          deletions: Number(row.deletions),
        });
      }
      if (rows.length < 30) break;
    }
    const current = await this.pullInfo(cwd, number);
    if (
      info.head !== current.head ||
      info.base !== current.base ||
      info.target !== current.target ||
      info.count !== current.count
    )
      throw Error("The pull request changed while loading. Refresh before reviewing.");
    const ticket = randomUUID();
    const review = {
      ...current,
      files,
      complete:
        files.length === info.count &&
        new Set(files.map((f) => f.path)).size === info.count &&
        files.every((f) => f.complete),
      ticket,
    };
    for (const [key, row] of this.reviews) if (row.until < Date.now()) this.reviews.delete(key);
    while (this.reviews.size >= 10) this.reviews.delete(this.reviews.keys().next().value!);
    this.reviews.set(ticket, { review, until: Date.now() + 30 * 60 * 1000 });
    return review;
  }
  async sendReview(cwd: string, input: Record<string, unknown>) {
    const ticket = String(input.ticket),
      record = this.reviews.get(ticket);
    if (!record || Date.now() >= record.until)
      throw Error("Review expired or already sent. Reload the pull request.");
    const pull = record.review;
    const body = validateReview(pull, input, this.repo);
    // Consume before awaiting I/O. A lost response must not trigger a duplicate post.
    this.reviews.delete(ticket);
    const current = await this.pullInfo(cwd, pull.number);
    if (
      current.head !== pull.head ||
      current.base !== pull.base ||
      current.target !== pull.target ||
      current.draft !== pull.draft
    )
      throw Error("The pull request changed. Reopen and review the current diff.");
    try {
      const response = JSON.parse(
        await this.run(
          "gh",
          [
            "api",
            "--hostname",
            "github.com",
            "--method",
            "POST",
            "repos/" + this.repo + "/pulls/" + pull.number + "/reviews",
            "--input",
            "-",
          ],
          cwd,
          JSON.stringify(body),
        ),
      );
      if (response.commit_id !== pull.head || !Number.isSafeInteger(response.id)) throw Error();
      return { id: response.id, head: response.commit_id };
    } catch {
      throw Error("Could not confirm submission. Check GitHub before starting another review.");
    }
  }
  async draft(manager: WorktreeManager, cwd: string, revision: string, branch: string, title: string) {
    const diff = await manager.inspectChanges(cwd, false);
    const base = await manager.currentBranch();
    if (
      !base ||
      !diff.canLand ||
      diff.revision !== revision ||
      !diff.files.length ||
      diff.files.some(isKeyishPath) ||
      !/^trace\/[\w./-]+$/.test(branch)
    )
      throw Error("Refresh the branch, remove sensitive files and verify the patch again.");
    const [, tree, parent] = revision.split(":");
    // A single immutable commit. Neither a dirty Git index nor unrelated
    // intermediate commits are in the pushed tree. Never force-push.
    const commit = await this.run("git", ["commit-tree", tree, "-p", parent, "-m", title], cwd);
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw Error("Could not create a snapshot commit.");
    const head = branch + "-" + tree.slice(0, 10);
    // Use the same account as gh pr create. Scope the helper to this one
    // GitHub push, without saving configuration or reading any credentials.
    await this.run(
      "git",
      [
        "-c",
        "credential.https://github.com.helper=",
        "-c",
        "credential.https://github.com.helper=!gh auth git-credential",
        "push",
        "https://github.com/" + this.repo + ".git",
        commit + ":refs/heads/" + head,
      ],
      cwd,
    );
    try {
      const url = await this.gh(
        cwd,
        "pr",
        "create",
        "--draft",
        "--head",
        head,
        "--base",
        base,
        "--title",
        title,
        "--body",
        "Verified in Trace. Snapshot: " + tree + ". Review required.",
      );
      if (!url.startsWith("https://github.com/" + this.repo + "/pull/")) throw Error();
      return { url };
    } catch {
      throw Error("Pushed " + head + ". Draft creation failed. Check GitHub before retrying.");
    }
  }
}
