/**
 * Disposable, user-requested project copies. No host working tree, .git
 * directory, environment, agent sockets or Docker socket is mounted.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch } from "../core/program";
import { loadPolicy } from "../core/policy";
import { materialize, previewCopy, type PreviewCopy } from "../trace/server-preview";

const exec = promisify(execFile);
export type SandboxInput = { image: string; name: string; modelContainer?: string };
export type Snapshot = { copy: PreviewCopy; spec: SandboxInput; approval: string };
const name = /^[a-z0-9][a-z0-9_.-]{0,62}$/i;
const image = /^sha256:[a-f0-9]{64}$/;
const ignore = (p: string) =>
  !/(^|\/)(?:\.npmrc|\.pypirc|\.yarnrc.*|\.gitmodules|\.netrc|\.ssh|\.env(?:\..*)?|\.aws|\.gnupg|\.docker|\.gitconfig|\.claude|\.codex)(?:\/|$)/i.test(
    p,
  );
export function sandboxOptions(spec: SandboxInput) {
  if (
    !name.test(spec.name) ||
    !image.test(spec.image) ||
    (spec.modelContainer !== undefined && !name.test(spec.modelContainer))
  )
    throw Error(
      "Choose a container name and an immutable local image ID (sha256: followed by 64 lowercase hex digits).",
    );
  return [
    "run",
    "--detach",
    "--init",
    "--rm",
    "--name",
    spec.name,
    "--pull=never",
    "--network",
    spec.modelContainer ? "container:" + spec.modelContainer : "none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--pids-limit=256",
    "--memory=4g",
    "--cpus=2",
    "--user=1000:1000",
    "--env",
    "HOME=/work/home",
    "--tmpfs",
    "/work:rw,exec,nosuid,nodev,uid=1000,gid=1000,mode=0700,size=2g",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,mode=1777,size=512m",
    "--workdir",
    "/work",
    "--entrypoint",
    "node",
    spec.image,
    "-e",
    "setInterval(()=>{},3600000)",
  ];
}
function assertPortable(cwd: string) {
  const policy = loadPolicy(cwd);
  if (policy.sources.length || policy.warnings.length || policy.locked || process.env.OCE_POLICY_LOCK)
    throw Error("This project has policy controls. Provision a managed worker with those controls instead.");
}
export async function planSandbox(cwd: string, spec: SandboxInput): Promise<Snapshot> {
  assertPortable(cwd);
  const args = sandboxOptions(spec);
  const git = launch("git", ["--no-replace-objects", "rev-parse", "--verify", "HEAD^{tree}"]);
  const tree = (
    await exec(git.file, git.args, { ...git.options, cwd, encoding: "utf8", timeout: 10000 })
  ).stdout.trim();
  const copy = await previewCopy(cwd, tree, ignore);
  const approval = createHash("sha256")
    .update(JSON.stringify([args, tree, copy.entries]))
    .digest("hex");
  return { copy, spec, approval };
}
type Call = (args: string[], input?: Buffer) => Promise<string>;
// The default socket is explicit. An ambient Docker context must never receive
// repository data. A remote worker can provision its own local sandbox.
export function localDaemon(platform = process.platform) {
  return platform === "win32" ? "npipe:////./pipe/docker_engine" : "unix:///var/run/docker.sock";
}
const callDocker: Call = async (args, input) => {
  const cmd = launch("docker", ["--host", localDaemon(), ...args]);
  try {
    const pending = exec(cmd.file, cmd.args, {
      ...cmd.options,
      windowsHide: true,
      encoding: "utf8",
      timeout: 90000,
      maxBuffer: 65536,
    });
    pending.child.stdin?.on("error", () => {}).end(input);
    return (await pending).stdout.trim();
  } catch {
    throw Error("Docker operation failed. Check the local daemon, image ID, resources and container name.");
  }
};
export async function provisionSandbox(plan: Snapshot, approval: string, run: Call = callDocker) {
  if (approval !== plan.approval)
    throw Error("Review this exact tree, image and network before creating the sandbox.");
  const { copy, spec } = await planSandbox(plan.copy.cwd, plan.spec);
  const options = sandboxOptions(spec);
  if (
    createHash("sha256")
      .update(JSON.stringify([options, copy.tree, copy.entries]))
      .digest("hex") !== approval
  )
    throw Error("Sandbox inputs changed. Review the plan again.");
  const root = await mkdtemp(join(tmpdir(), "trace-sandbox-"));
  let created = "";
  try {
    await materialize(copy, root, new AbortController().signal);
    const tar = launch("tar", ["-cf", "-", "-C", root, "."]);
    const archive = await exec(tar.file, tar.args, {
      ...tar.options,
      timeout: 60000,
      maxBuffer: 176 * 1024 * 1024,
      encoding: "buffer",
    });
    const id = await run(options);
    if (!/^[0-9a-f]{64}$/.test(id))
      throw Error("Docker did not return a container ID. Check the requested name.");
    created = id;
    const inside = (...args: string[]) => run(["exec", "-w", "/work", id, ...args]);
    await inside("mkdir", "-m", "700", "/work/home", "/work/repo");
    await run(["exec", "-i", "-w", "/work/repo", id, "tar", "--no-same-owner", "-xf", "-"], archive.stdout);
    const git = (...args: string[]) =>
      inside(
        "git",
        "-C",
        "/work/repo",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Trace Snapshot",
        "-c",
        "user.email=trace@example.invalid",
        ...args,
      );
    await git("init", "-q");
    await git("symbolic-ref", "HEAD", "refs/heads/main");
    await git("add", "-f", "--", ".");
    await git("commit", "--no-gpg-sign", "-qm", "Reviewed snapshot " + copy.tree);
    const base = await git("rev-parse", "HEAD");
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw Error("Invalid initial sandbox commit.");
    await inside("oce", "--version");
    return { id, name: spec.name, base, workspace: "/work/repo", tree: copy.tree };
  } catch (err) {
    if (created)
      await run(["stop", "--time", "5", created]).catch(() => {
        throw Error(
          "Provisioning failed. Check the sandbox " + spec.name + " and stop it if it is still running.",
        );
      });
    throw err;
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
