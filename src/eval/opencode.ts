// A local OpenCode adapter for the same per-attempt JSON protocol as --adapter.
// No global install, project plugins, provider credentials, or user session store.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { externalAgent, type benchmarkRates } from "./adapter";
import type { AgentTask, EvalAgent } from "./agent-runner";

export const cliVersion = "1.19.6";
export function localEndpoint(base: string) {
  const url = /^http:\/\/127\.0\.0\.1:(\d{1,5})(?:\/v1)?\/?$/.exec(base);
  if (!url || Number(url[1]) < 1 || Number(url[1]) > 65535)
    throw Error("Use a loopback HTTP model server at http://127.0.0.1:PORT.");
  return "http://127.0.0.1:" + Number(url[1]) + "/v1";
}
function validModel(model: string) {
  return typeof model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(model);
}
export function openCodeConfig(model: string, base: string, shell: boolean) {
  if (!validModel(model) || typeof shell !== "boolean")
    throw Error("Specify a local model name and explicit shell policy.");
  return {
    enabled_providers: ["localbench"],
    provider: {
      localbench: {
        npm: "@ai-sdk/openai-compatible",
        name: "Local benchmark",
        options: { baseURL: localEndpoint(base), includeUsage: true },
        models: { [model]: { name: model } },
      },
    },
    permission: {
      "*": "deny",
      read: "allow",
      edit: "allow",
      glob: "allow",
      grep: "allow",
      bash: shell ? "allow" : "deny",
      external_directory: "deny",
    },
    formatter: false,
    lsp: false,
    snapshot: false,
    share: "disabled",
  };
}

function environment(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_DISABLE_INSTALL: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
  };
}

export function openCodeBinary(input: string) {
  if (process.platform === "win32")
    throw Error("Run the OpenCode benchmark on Linux, macOS or WSL to enable process group cancellation.");
  const home = mkdtempSync(join(tmpdir(), "trace-opencode-version-"));
  try {
    const bin = realpathSync(input);
    const version = execFileSync(bin, ["--version"], {
      cwd: home,
      env: environment(home),
      // A cold start can take longer than a warm task launch under CPU pressure.
      timeout: 45000,
      killSignal: "SIGKILL",
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (version === cliVersion) return bin;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT")
      throw Error("OpenCode version check timed out after 45s. Retry on an idle host.");
    throw Error("Could not run the selected OpenCode executable.");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  throw Error("Use OpenCode " + cliVersion + " for the verified tool permission and usage format.");
}

export function openCodeAgent(
  binary: string,
  base: string,
  model: string,
  task: AgentTask,
  workspace: string,
  rates?: ReturnType<typeof benchmarkRates>,
): EvalAgent {
  const config = openCodeConfig(model, base, !!task.allowShell);
  const home = mkdtempSync(join(tmpdir(), "trace-opencode-task-"));
  const env = {
    ...environment(home),
    TRACE_OPEN_CODE_BIN: binary,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  };
  const agent = externalAgent(__filename, model, task, workspace, rates, env);
  return {
    ...agent,
    async close() {
      await agent.close?.();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const count = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 1e10;
// Count the final usage for each model call exactly once. If a provider
// disagrees about cached or reasoning tokens, leave spend unreported.
export function readOpenCode(text: string, shell: boolean) {
  let steps = 0,
    tools = 0,
    started = 0,
    inputTokens = 0,
    outputTokens = 0,
    unknown = false,
    finished = false;
  const seen = new Set<string>();
  let session: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (
      row.type === "error" ||
      typeof row.sessionID !== "string" ||
      !/^ses_[a-zA-Z0-9_-]+$/.test(row.sessionID) ||
      (session && session !== row.sessionID)
    )
      throw Error("Invalid OpenCode run.");
    session = row.sessionID;
    const part = row.part;
    if (row.type === "step_start") {
      if (started !== steps || finished) throw Error("Unexpected OpenCode step.");
      started++;
      finished = false;
    }
    if (row.type === "tool_use") {
      if (started !== steps + 1) throw Error("Tool outside an OpenCode step.");
      if (!["read", "edit", "glob", "grep", "write", ...(shell ? ["bash"] : [])].includes(part?.tool))
        throw Error("Unexpected tool in benchmark.");
      tools++;
    }
    if (row.type !== "step_finish") continue;
    if (started !== steps + 1 || typeof part?.id !== "string" || !part.id || seen.has(part.id))
      throw Error("Duplicate or invalid model response.");
    seen.add(part.id);
    steps++;
    finished = ["stop", "length"].includes(part.reason);
    const t = part.tokens;
    if (!t || ![t.input, t.output, t.reasoning, t.cache?.read, t.cache?.write].every(count)) {
      unknown = true;
      continue;
    }
    const input = t.input + t.cache.read + t.cache.write,
      output = t.output + t.reasoning;
    if (input === 0 || output === 0 || (t.total !== undefined && t.total !== input + output)) {
      unknown = true;
      continue;
    }
    inputTokens += input;
    outputTokens += output;
  }
  if (!steps || !session || started !== steps || !finished) throw Error("Incomplete OpenCode run.");
  return { session, steps, toolCalls: tools, usage: unknown ? undefined : { inputTokens, outputTokens } };
}

async function worker() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  const { instruction, attempt, model, allowShell } = JSON.parse(raw);
  const binary = process.env.TRACE_OPEN_CODE_BIN;
  if (
    !binary ||
    !validModel(model) ||
    typeof allowShell !== "boolean" ||
    typeof instruction !== "string" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 0
  )
    throw Error();
  if ([".opencode", "opencode.json", "opencode.jsonc", "opencode.json5"].some((name) => existsSync(name)))
    throw Error();
  const args = [
    "run",
    "--pure",
    "--format",
    "json",
    "--model",
    "localbench/" + model,
    ...(attempt ? ["--continue"] : ["--title", "Trace evaluation"]),
  ];
  const child = spawn(binary, args, { detached: true, stdio: ["pipe", "pipe", "ignore"], env: process.env });
  const stop = () => {
    if (child.pid)
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    let data = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (s) => {
      if (data.length <= 4 * 1024 * 1024) data += s;
      if (data.length > 4 * 1024 * 1024) stop();
    });
    child.stdin.on("error", stop);
    const done = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdin.end(instruction);
    if ((await done) !== 0) throw Error();
    const { steps, toolCalls, usage } = readOpenCode(data, allowShell);
    process.stdout.write(JSON.stringify({ model, allowShell, usage, steps, toolCalls }));
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    stop();
  }
}
if (require.main === module)
  worker().catch(() => {
    process.exitCode = 1;
  });
