import { randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import * as net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { launch } from "../core/program";
import { isKeyishPath } from "../core/utils";
import { inspectApp, type Inspection } from "./browser";
import { MAX_PREVIEW_STEPS, readStep, type PreviewStep } from "./preview-steps";

export interface ServerPreview {
  command: string;
  build?: string;
  route: string;
}
export interface LaunchReview extends ServerPreview {
  keep?: boolean;
  reuse?: boolean;
  steps?: PreviewStep[];
  tree: string;
  ticket: string;
  branch?: string;
  files: number;
  bytes: number;
  excluded: number;
}

export function previewCommands(command: string, build?: string, route = "/"): ServerPreview {
  for (const value of build === undefined ? [command] : [command, build]) {
    if (!value?.trim() || value.length > 2048 || /[\x00-\x1f]/.test(value))
      throw Error("Use a single trusted preview command per flag.");
  }
  if (!/^\/(?!\/)[^\\?#\x00-\x20]*$/.test(route) || route.length > 512)
    throw Error("Use a local page path such as /dashboard, without query parameters.");
  return { command, build, route };
}

const exec = promisify(execFile);
type BlobEntry = { file: string; oid: string; size: number; mode: number };
export type PreviewCopy = {
  cwd: string;
  tree: string;
  entries: BlobEntry[];
  bytes: number;
  excluded: number;
};
const MB = 1024 * 1024;

// Read immutable objects, never the mutable worktree or a checkout filter.
export async function previewCopy(
  cwd: string,
  tree: string,
  allowed: (file: string) => boolean,
): Promise<PreviewCopy> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw Error("Invalid preview tree.");
  const git = launch("git", ["--no-replace-objects", "ls-tree", "-rlz", tree]);
  const listing = await exec(git.file, git.args, {
    ...git.options,
    cwd,
    encoding: "buffer",
    maxBuffer: 8 * MB,
    timeout: 12000,
  });
  const text = listing.stdout.toString();
  if (!Buffer.from(text).equals(listing.stdout)) throw Error("Use UTF-8 filenames for server preview.");
  const entries: BlobEntry[] = [];
  let bytes = 0,
    excluded = 0;
  for (const line of text.split("\0")) {
    if (!line) continue;
    const match = /^100(644|755) blob ([a-f0-9]+) +([0-9]+)\t([\s\S]+)$/.exec(line);
    if (!match) {
      excluded++;
      continue;
    }
    const file = match[4];
    if (
      /[\\:\x00-\x1f\x7f]/.test(file) ||
      file.split("/").some((s) => !s || /^(?:\.{1,2}|\.git|\.open-context|node_modules)$/i.test(s)) ||
      isKeyishPath(file) ||
      !allowed(file)
    ) {
      excluded++;
      continue;
    }
    const size = Number(match[3]);
    if (size > 16 * MB || (bytes += size) > 128 * MB || entries.length >= 15000)
      throw Error("Preview exceeds 15,000 files, 16 MiB per file or 128 MiB total.");
    entries.push({ file, oid: match[2], size, mode: match[1] === "755" ? 0o700 : 0o600 });
  }
  if (!entries.length) throw Error("No project files available for preview.");
  return { cwd, tree, entries, bytes, excluded };
}

export async function materialize(copy: PreviewCopy, root: string, signal: AbortSignal) {
  let next = 0;
  while (next < copy.entries.length) {
    signal.throwIfAborted();
    let total = 0;
    const batch: BlobEntry[] = [];
    while (next < copy.entries.length && total < 4 * MB && batch.length < 256) {
      const item = copy.entries[next++];
      batch.push(item);
      total += item.size;
    }
    const git = launch("git", ["--no-replace-objects", "cat-file", "--batch"]);
    const read = exec(git.file, git.args, {
      ...git.options,
      cwd: copy.cwd,
      encoding: "buffer",
      maxBuffer: total + 65536,
      timeout: 15000,
      signal,
    });
    read.child.stdin?.on("error", () => {}).end(batch.map((b) => b.oid + "\n").join(""));
    const { stdout } = await read;
    let cursor = 0;
    for (const item of batch) {
      signal.throwIfAborted();
      const header = item.oid + " blob " + item.size + "\n";
      if (stdout.toString("ascii", cursor, cursor + header.length) !== header)
        throw Error("Cannot read preview tree.");
      cursor += header.length;
      const end = cursor + item.size;
      if (stdout[end] !== 10) throw Error("Incomplete Git blob.");
      const dest = path.join(root, item.file);
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await fs.writeFile(dest, stdout.subarray(cursor, end), { flag: "wx", mode: item.mode });
      cursor = end + 1;
    }
  }
}

async function portNumber() {
  const socket = net.createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (socket.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

function childEnv(dir: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "LANG",
    "LC_ALL",
    "SYSTEMDRIVE",
    "ProgramFiles",
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return {
    ...env,
    HOME: dir,
    USERPROFILE: dir,
    TMPDIR: dir,
    TMP: dir,
    TEMP: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    HOST: "127.0.0.1",
    HOSTNAME: "127.0.0.1",
    PORT: String(port),
    BROWSER: "none",
    CI: "1",
    NO_COLOR: "1",
  };
}

function start(command: string, cwd: string, env: NodeJS.ProcessEnv) {
  const win = process.platform === "win32";
  const child = spawn(command, { cwd, env, shell: true, windowsHide: true, detached: !win, stdio: "ignore" });
  const ended = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("exit", resolve);
  });
  return { child, ended };
}

async function stop(child: ChildProcess) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const kill = launch("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"]);
    await exec(kill.file, kill.args, { ...kill.options, timeout: 5000, windowsHide: true }).catch(() =>
      child.kill(),
    );
  } else {
    // Only our own detached process group. A shell may exit before its children.
    const send = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
        return true;
      } catch (e: any) {
        if (e.code !== "ESRCH") throw e;
        return false;
      }
    };
    if (send("SIGTERM")) {
      await delay(160);
      send("SIGKILL");
    }
  }
}

function connect(port: number, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port, signal });
    socket.setTimeout(500);
    const done = (ready: boolean) => {
      socket.destroy();
      resolve(ready);
    };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.once("close", () => resolve(false));
  });
}

async function during<T>(
  command: string,
  root: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  phase: string,
  ms: number,
  operation: (exit: Promise<number | null>, signal: AbortSignal) => Promise<T>,
) {
  signal.throwIfAborted();
  const { child, ended } = start(command, root, env);
  const local = new AbortController();
  const running = AbortSignal.any([local.signal, signal]);
  const timer = setTimeout(() => local.abort(Error(phase + " timed out.")), ms);
  const cancelled = new Promise<never>((_, reject) =>
    running.addEventListener("abort", () => reject(running.reason), { once: true }),
  );
  try {
    return await Promise.race([operation(ended, running), cancelled]);
  } finally {
    clearTimeout(timer);
    local.abort();
    await stop(child);
  }
}

export type CaptureInput = {
  keep?: boolean;
  reuse?: string;
  viewport: boolean | "tablet";
  click?: string;
  expect?: string;
  steps?: PreviewStep[];
};
export type DevServerState =
  | { running: false }
  | { running: true; tree: string; expires: number; owner: boolean };
type RunningServer = {
  owner: object;
  revision: string;
  tree: string;
  dir: string;
  port: number;
  child: ChildProcess;
  ended: Promise<number | null>;
  expires: number;
  timer: NodeJS.Timeout;
  generation: string;
  paths: string;
};
const lifetime = 30 * 60 * 1000;
async function prepare(
  copy: PreviewCopy,
  config: ServerPreview,
  cwd: string,
  home: string,
  signal: AbortSignal,
) {
  await fs.mkdir(home, { mode: 0o700 });
  await fs.mkdir(cwd, { mode: 0o700 });
  await materialize(copy, cwd, signal);
  if (config.build)
    await during(config.build, cwd, childEnv(home, 0), signal, "Preview build", 120000, async (exit) => {
      const code = await exit;
      if (code !== 0)
        throw Error(
          "Preview build failed" +
            (code === null ? "." : " (exit " + code + ").") +
            " Check the command and dependencies.",
        );
    });
}
const cleanCopy = (dir: string) =>
  fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

// One approved process per host. A live process may have its own mutable state.
// Ticket the precise instance, even when two copies have the same tree.
export class DevelopmentServer {
  private current?: RunningServer;
  private stopping?: Promise<void>;
  state(owner: object): DevServerState {
    const s = this.current;
    return s
      ? { running: true, tree: s.tree, expires: s.expires, owner: owner === s.owner }
      : { running: false };
  }
  bind(owner: object, revision: string, copy: PreviewCopy, input: CaptureInput) {
    const s = this.current;
    if (!s) return input;
    if (
      s.owner !== owner ||
      s.tree !== copy.tree ||
      s.revision !== revision ||
      s.paths !== evidence(copy, { viewport: false }) ||
      !input.keep
    )
      throw Error(
        "Another server is active or the snapshot changed. Stop the running server before launching a new one.",
      );
    return { ...input, reuse: s.generation };
  }
  async stop() {
    const s = this.current;
    if (!s) return this.stopping;
    this.current = undefined;
    clearTimeout(s.timer);
    this.stopping = (async () => {
      try {
        await stop(s.child);
      } finally {
        await cleanCopy(s.dir);
      }
    })();
    try {
      await this.stopping;
    } finally {
      this.stopping = undefined;
    }
  }
  async capture(
    owner: object,
    revision: string,
    copy: PreviewCopy,
    config: ServerPreview,
    input: CaptureInput,
    signal: AbortSignal,
    capture = inspectApp,
  ): Promise<Inspection> {
    signal.throwIfAborted();
    await this.stopping;
    const started = Date.now();
    let s = this.current;
    if (input.reuse !== s?.generation) throw Error("The preview service changed. Review the launch again.");
    if (!s) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-preview-"));
      try {
        const cwd = path.join(dir, "app"),
          home = path.join(dir, "home");
        await prepare(copy, config, cwd, home, signal);
        const port = await portNumber();
        signal.throwIfAborted();
        if (this.current) throw Error("Another preview started.");
        const { child, ended } = start(config.command, cwd, childEnv(home, port));
        const expire = () => {
          if (this.current === s) void this.stop().catch(() => {});
        };
        const timer = setTimeout(expire, lifetime);
        timer.unref();
        s = this.current = {
          owner,
          tree: copy.tree,
          revision,
          dir,
          port,
          child,
          ended,
          expires: Date.now() + lifetime,
          timer,
          generation: randomUUID(),
          paths: evidence(copy, { viewport: false }),
        };
        ended.then(expire, expire);
      } catch (e) {
        await cleanCopy(dir);
        throw e;
      }
    } else this.bind(owner, revision, copy, input);
    const session = s;
    const local = new AbortController();
    const running = AbortSignal.any([local.signal, signal]);
    const timer = setTimeout(() => local.abort(Error("Preview server timed out.")), 90000);
    const cancelled = new Promise<never>((_, reject) => {
      if (running.aborted) reject(running.reason);
      else running.addEventListener("abort", () => reject(running.reason), { once: true });
    });
    let keep = false;
    try {
      const address = new URL(config.route, "http://127.0.0.1:" + session.port);
      const result = await Promise.race([
        cancelled,
        session.ended.then((code): never => {
          throw Error(
            "Preview server stopped" +
              (code === null ? "." : " (exit " + code + ").") +
              " Listen on HOST and PORT and keep the server in the foreground.",
          );
        }),
        (async () => {
          while (!(await connect(session.port, running))) await delay(120, undefined, { signal: running });
          running.throwIfAborted();
          return capture(
            address.href,
            input.viewport,
            input.expect,
            input.steps ?? (input.click ? [input.click] : []),
            undefined,
            running,
          );
        })(),
      ]);
      if (this.current !== session) throw Error("Preview server stopped.");
      keep = !!input.keep;
      return {
        ...result,
        snapshot: {
          entry: config.route,
          tree: copy.tree,
          ...(input.steps ? { steps: input.steps } : { click: input.click, expected: input.expect }),
          elapsedMs: Date.now() - started,
        },
      };
    } finally {
      clearTimeout(timer);
      local.abort();
      if (!keep) await this.stop();
    }
  }
}
export function runPreview(
  copy: PreviewCopy,
  config: ServerPreview,
  input: CaptureInput,
  signal: AbortSignal,
  capture = inspectApp,
): Promise<Inspection> {
  return new DevelopmentServer().capture(
    {},
    "",
    copy,
    config,
    { ...input, keep: false, reuse: undefined },
    signal,
    capture,
  );
}
// Tickets live in this server process only and cannot be transferred to
// another session. A second review or an attempted launch replaces the first.
function evidence(copy: PreviewCopy, input: CaptureInput, branch?: string) {
  // The tree identifies the blob contents. Policy can also change which
  // paths in that tree get copied between review and launch.
  return JSON.stringify([copy.tree, copy.entries.map((entry) => entry.file), input, branch]);
}
export class PreviewGate {
  private reviews = new WeakMap<
    object,
    { ticket: string; revision: string; request: string; expires: number }
  >();
  constructor(private readonly config: ServerPreview) {}
  review(
    session: object,
    revision: string,
    copy: PreviewCopy,
    input: CaptureInput,
    branch?: string,
  ): LaunchReview {
    const ticket = randomUUID();
    this.reviews.set(session, {
      ticket,
      revision,
      request: evidence(copy, input, branch),
      expires: Date.now() + 300000,
    });
    return {
      ...this.config,
      ...(input.keep ? { keep: true, reuse: !!input.reuse } : {}),
      ...(input.steps ? { steps: input.steps } : {}),
      ticket,
      branch,
      tree: copy.tree,
      files: copy.entries.length,
      bytes: copy.bytes,
      excluded: copy.excluded,
    };
  }
  consume(
    session: object,
    revision: string,
    copy: PreviewCopy,
    input: CaptureInput,
    ticket: unknown,
    branch?: string,
  ) {
    const review = this.reviews.get(session);
    this.reviews.delete(session);
    if (
      !review ||
      review.ticket !== ticket ||
      review.expires <= Date.now() ||
      review.revision !== revision ||
      review.request !== evidence(copy, input, branch)
    )
      throw Error("Preview approval expired or the checkout changed. Review the snapshot again.");
  }
}
export function previewInput(body: {
  keep?: unknown;
  viewport?: unknown;
  click?: unknown;
  expected?: unknown;
  steps?: unknown;
}): CaptureInput {
  if (body.viewport !== "desktop" && body.viewport !== "tablet" && body.viewport !== "mobile")
    throw Error("Select a viewport.");
  const mode = body.keep === true ? { keep: true } : {};
  const viewport = body.viewport === "tablet" ? "tablet" : body.viewport === "mobile";
  if (body.steps !== undefined) {
    if (body.click !== undefined || body.expected !== undefined)
      throw Error("Specify either a sequence or a single interaction.");
    if (!Array.isArray(body.steps) || !body.steps.length || body.steps.length > MAX_PREVIEW_STEPS)
      throw Error("Choose between 1 and " + MAX_PREVIEW_STEPS + " preview steps.");
    const steps = Array.from(body.steps, (value, i) => {
      const step = readStep(value);
      if (!step.click && !step.expected) throw Error("Step " + (i + 1) + " is empty.");
      return step;
    });
    return { viewport, steps, ...mode };
  }
  const step = readStep({ click: body.click, expected: body.expected });
  return { viewport, click: step.click, expect: step.expected, ...mode };
}
