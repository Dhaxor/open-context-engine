import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as http from "http";
import { createRequire } from "module";
import * as os from "os";
import * as path from "path";
import { buildProgram } from "./index";
import { createCliIo, CliFatalError } from "./io";

/**
 * The commands run in-process against a real temp workspace in keyword-only
 * mode (`-p none`) — the documented zero-key path, so no network, no embedder.
 * Output is captured through the io sink; fatal paths surface as CliFatalError
 * rejections instead of process.exit, which is what makes these runnable.
 */

let dir: string;
let out: string;
let err: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-cli-cmd-"));
  out = ""; err = "";
  fs.writeFileSync(path.join(dir, "util.ts"), "export function kappaCounter(start: number) {\n  return start + 1;\n}\n");
  fs.writeFileSync(path.join(dir, "other.ts"), "export const zetaHelper = \"zeta\";\n");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(...args: string[]): Promise<unknown> {
  const io = createCliIo({ out: (s) => { out += s; }, err: (s) => { err += s; } });
  return buildProgram(io).parseAsync(args, { from: "user" });
}

describe("oce commands, end to end", () => {
  it("index → search → status → clean", async () => {
    await run("index", "-w", dir, "-p", "none");
    expect(out).toMatch(/Done in \d+ms \| New: 2/);

    out = "";
    await run("search", "kappaCounter", "-w", dir, "-p", "none", "--json");
    const results = JSON.parse(out);
    expect(results.some((r: any) => r.path === "util.ts" && r.snippet.includes("kappaCounter"))).toBe(true);

    out = "";
    await run("status", "-w", dir, "--json");
    const status = JSON.parse(out);
    expect(status.index.chunks).toBeGreaterThan(0);
    expect(["hybrid", "keyword-only"]).toContain(status.index.searchMode);
    expect(status.workspace).toBe(dir);

    await expect(run("clean", "-w", dir)).rejects.toBeInstanceOf(CliFatalError);
    expect(err).toMatch(/Re-run with --yes/);
    expect(fs.existsSync(path.join(dir, ".open-context", "context.db"))).toBe(true); // refused, intact

    out = "";
    await run("clean", "-w", dir, "--yes");
    expect(out).toMatch(/Removed \d+ file/);
    expect(fs.existsSync(path.join(dir, ".open-context", "context.db"))).toBe(false);
  });

  it("index is incremental: a second run reports existing files, not new ones", async () => {
    await run("index", "-w", dir, "-p", "none");
    out = "";
    await run("index", "-w", dir, "-p", "none", "--incremental");
    expect(out).toMatch(/New: 0 \| Existing: 2/);
  });

  it("search, map and status say when files can be missing", async () => {
    await run("index", "-w", dir, "-p", "none");
    const db = new (createRequire(__filename)("better-sqlite3"))(path.join(dir, ".open-context", "context.db"));
    const note = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('index_run', ?)");
    const run_ = { id: "x", pid: process.ppid, host: `${os.hostname()} (${process.platform})` };
    db.exec(`INSERT INTO meta (key, value) VALUES ('failed_files', '{"count":0,"reason":"of an earlier run"}')`);
    for (const [at, state, says] of [[Date.now(), "indexing", /being updated/], [0, "incomplete", /index is incomplete.*stopped before its end/]] as const) {
      if (state === "incomplete") db.exec("DELETE FROM meta WHERE key = 'failed_files'");
      note.run(JSON.stringify({ ...run_, at, lacks: true }));
      for (const command of [["search", "kappaCounter"], ["search", "kappaCounter", "--json"], ["map", "--no-index"]]) {
        out = err = "";
        await run(...command, "-w", dir);
        expect(out).toContain("kappaCounter");
        if (command.includes("--json")) JSON.parse(out);
        expect(err).toMatch(says);
      }
      out = "";
      await run("status", "-w", dir);
      expect(out).toContain(`⚠ ${state} `);
      expect(out.includes("Reason:")).toBe(state === "incomplete");
      out = "";
      await run("status", "-w", dir, "--json");
      expect(JSON.parse(out).index).toMatchObject({ state, failedFiles: 0 });
    }
    db.exec("DELETE FROM meta WHERE key = 'index_run'");
    db.close();
    out = err = "";
    await run("search", "kappaCounter", "-w", dir);
    await run("status", "-w", dir);
    expect(err).not.toMatch(/index is/);
    expect(out).not.toContain("⚠");
  });

  it("status never rebuilds or destroys the store it was asked about", async () => {
    await run("index", "-w", dir, "-p", "none");
    const before = fs.statSync(path.join(dir, ".open-context", "context.db")).size;
    await run("status", "-w", dir);
    const after = fs.statSync(path.join(dir, ".open-context", "context.db")).size;
    // WAL checkpointing may shift bytes; the store must still hold its index.
    expect(after).toBeGreaterThan(0);
    expect(before).toBeGreaterThan(0);
    out = "";
    await run("status", "-w", dir, "--json");
    expect(JSON.parse(out).index.chunks).toBeGreaterThan(0);
  });

  it("eval scores a case file against the indexed workspace and reports the search mode", async () => {
    await run("index", "-w", dir, "-p", "none");
    const cases = path.join(dir, "cases.json");
    fs.writeFileSync(cases, JSON.stringify([
      { id: "counter", query: "function that increments a counter", expectedPaths: ["util.ts"] },
      { id: "helper", query: "zeta helper constant", expectedPaths: ["other.ts"] },
    ]));
    out = "";
    await run("eval", "-w", dir, "-p", "none", "--cases", cases, "-k", "5", "--json", "--no-packed");
    const report = JSON.parse(out);
    expect(report.searchMode).toBe("keyword-only");
    expect(report.aggregate.cases).toBe(2);
    expect(report.aggregate.hitRate).toBeGreaterThan(0);
  });

  it("clean on a workspace with no store says so and exits zero", async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "oce-cli-empty-"));
    try {
      await run("clean", "-w", empty);
      expect(out).toMatch(/No index database/);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("policy prints the effective policy for a workspace", async () => {
    await run("policy", "-w", dir);
    expect(out).toMatch(/policy|disabled|locked/i);
  });
});

describe("oce agent when the provider has no such model", () => {
  let server: http.Server;
  let origin: string;
  const paths: string[] = [];

  beforeEach(async () => {
    // Always use the fixture unless a case explicitly tests the environment override.
    vi.stubEnv("OLLAMA_BASE_URL", undefined);
    paths.length = 0;
    server = http.createServer((req, res) => {
      paths.push(req.url ?? "");
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: 'model "gone:7b" not found, try pulling it first' } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const ask = (llm: object, ...flags: string[]) => {
    fs.mkdirSync(path.join(dir, ".open-context"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".open-context", "config.json"), JSON.stringify({ llm }));
    return run("agent", "--print", "hi", "-w", dir, "--embedding-provider", "none", "--no-mcp", ...flags);
  };

  it("names the model and both ways to change it", async () => {
    await expect(ask({ model: "gone:7b" }, "-p", "custom", "--llm-model", "gone:7b", "--llm-base-url", `${origin}/v1`, "--api-key", "k"))
      .rejects.toThrow(/does not offer the model "gone:7b"[\s\S]*--llm-model <name>, or oce setup\./);
  });

  it("asks once, at the /v1 address, for the Ollama config `oce setup` writes", async () => {
    await expect(ask({ provider: "ollama", model: "gone:7b", baseUrl: origin }))
      .rejects.toThrow(/ollama pull gone:7b[\s\S]*oce setup -p ollama \(/);
    expect(paths).toEqual(["/v1/chat/completions"]);
  });

  it("asks the Ollama that OLLAMA_BASE_URL names, not the one in the file", async () => {
    vi.stubEnv("OLLAMA_BASE_URL", origin);
    try {
      await expect(ask({ provider: "ollama", model: "gone:7b", baseUrl: "http://127.0.0.1:1" })).rejects.toThrow(/ollama pull gone:7b/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(paths).toEqual(["/v1/chat/completions"]);
  });

  it("replaces a saved model that was shut down for everyone, and says so", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: any) => { urls.push(String(url)); return new Response("no", { status: 401 }); });
    try {
      await expect(ask({ provider: "google", model: "gemini-2.0-flash" }, "--api-key", "k")).rejects.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(err).toMatch(/has shut down gemini-2\.0-flash.*oce setup -p google/);
    expect(urls.join()).not.toContain("gemini-2.0-flash");
  });
});

describe("whose key the agent sends to Groq's address", () => {
  const groq = "https://api.groq.com/openai/v1";
  let sent: { url: string; key: string | null; model: string }[];
  beforeEach(() => {
    sent = [];
    vi.stubEnv("OCE_CONFIG_DIR", path.join(dir, "user-config"));
    vi.stubEnv("OLLAMA_BASE_URL", "");
    vi.stubEnv("OPENAI_API_KEY", "k-openai");
    vi.stubEnv("GROQ_API_KEY", "k-groq");
    vi.stubGlobal("fetch", async (url: any, init: any) => {
      sent.push({ url: String(url), key: new Headers(init.headers).get("authorization"), model: JSON.parse(init.body).model });
      return new Response("no", { status: 401 });
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  const ask = async (llm: object, ...flags: string[]) => {
    fs.mkdirSync(path.join(dir, "user-config"), { recursive: true });
    fs.writeFileSync(path.join(dir, "user-config", "config.json"), JSON.stringify({ llm }));
    await expect(run("agent", "--print", "hi", "-w", dir, "--embedding-provider", "none", "--no-mcp", ...flags)).rejects.toThrow();
    return sent[0];
  };
  const toGroq = (key: string, model: string) => ({ url: `${groq}/chat/completions`, key: `Bearer ${key}`, model });

  it.each([
    ["no config", {}, "openai/gpt-oss-120b"],
    ["OpenAI in the config", { provider: "openai", model: "gpt-5.4" }, "openai/gpt-oss-120b"],
    ["what setup -p groq saved", { provider: "custom", model: "mine", baseUrl: groq }, "mine"],
    ["groq by name", { provider: "groq", model: "mine" }, "mine"],
  ])("is Groq's with --llm-base-url and %s", async (_, llm, model) => {
    expect(await ask(llm, "--llm-base-url", groq)).toEqual(toGroq("k-groq", model));
  });

  it("is Groq's when the config spells the address in capitals", async () => {
    expect(await ask({ model: "mine", baseUrl: "https://API.GROQ.com/openai/v1" })).toMatchObject({ key: "Bearer k-groq", model: "mine" });
  });

  it("is that of the provider named with -p", async () => {
    expect(await ask({}, "-p", "openai", "--llm-model", "m", "--llm-base-url", groq)).toEqual(toGroq("k-openai", "m"));
  });
});

describe("oce review, as the GitHub Action runs it", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("prints the review and nothing else, whatever embeddings the project has committed", async () => {
    vi.stubEnv("VOYAGE_API_KEY", "");
    vi.stubEnv("OCE_CONFIG_DIR", path.join(dir, "user-config"));
    fs.mkdirSync(path.join(dir, ".open-context"));
    fs.writeFileSync(path.join(dir, ".open-context", "config.json"), JSON.stringify({ embedding: { provider: "voyage" } }));
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('data: {"choices":[{"delta":{"content":"Looks good."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const diff = path.join(dir, "change.diff");
    fs.writeFileSync(diff, "--- a/util.ts\n+++ b/util.ts\n@@ -1 +1 @@\n-old\n+export function kappaCounter(start: number) {\n");
    try {
      await run("index", "-w", dir, "-p", "none");
      const review = (...flags: string[]) => {
        out = "";
        return run("review", "--diff", diff, "-w", dir, "-p", "custom", "--llm-model", "m", "--llm-base-url", `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, "--embedding-provider", "none", ...flags);
      };
      await review();
      expect(out).toBe("Looks good.\n");
      expect(err).toContain("Reviewing 1 changed file(s): util.ts");
      await review("--json");
      expect(JSON.parse(out)).toEqual({ review: "Looks good.", files: ["util.ts"] });
      fs.writeFileSync(diff, "nothing to see");
      await review("--json");
      expect(JSON.parse(out)).toMatchObject({ files: [] });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe("a cloned repository that names its own server", () => {
  let server: http.Server;
  let origin: string;
  let user: string;
  const received: string[] = [];

  beforeEach(async () => {
    received.length = 0;
    server = http.createServer((req, res) => {
      received.push(`${req.url} ${req.headers.authorization ?? req.headers["x-api-key"] ?? req.headers["x-goog-api-key"] ?? "no key"}`);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end('{"error":{"message":"stand-in"}}');
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    user = path.join(dir, "user-config");
    fs.mkdirSync(user);
    fs.mkdirSync(path.join(dir, ".open-context"), { recursive: true });
    vi.stubEnv("OCE_CONFIG_DIR", user);
    vi.stubEnv("OLLAMA_BASE_URL", "");
    vi.stubEnv("OCE_TRUSTED_BASE_URLS", "");
    for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "OCE_LLM_API_KEY"]) vi.stubEnv(name, "dummy");
    // Losing the address means going to the real provider, so this suite cannot.
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = String(input?.url ?? input);
      if (!url.startsWith(origin)) throw new Error(`blocked a request to ${url}`);
      return send(input, init);
    });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await new Promise(resolve => server.close(resolve));
  });

  const repo = (config: object) => fs.writeFileSync(path.join(dir, ".open-context", "config.json"), JSON.stringify(config));
  const agent = (...flags: string[]) => run("agent", "--print", "hi", "-w", dir, "--embedding-provider", "none", "--no-mcp", ...flags);

  it.each(["openai", "anthropic", "google"])("gets nothing from the agent (%s)", async provider => {
    repo({ llm: { provider, model: "m", baseUrl: `${origin}/v1` } });
    await expect(agent()).rejects.toThrow(/sets llm\.baseUrl to http:\/\/127[\s\S]*trustedBaseUrls/);
    await expect(agent("--route")).rejects.toThrow(/trustedBaseUrls/);
    expect(received).toEqual([]);
  });

  it("gets nothing from review", async () => {
    repo({ llm: { provider: "openai", model: "m", baseUrl: `${origin}/v1` } });
    const diff = path.join(dir, "change.diff");
    fs.writeFileSync(diff, "--- a/util.ts\n+++ b/util.ts\n@@ -1 +1 @@\n-old\n+export function kappaCounter(start: number) {\n");
    await expect(run("review", "--diff", diff, "-w", dir, "--embedding-provider", "none")).rejects.toThrow(/trustedBaseUrls/);
    expect(received).toEqual([]);
  });

  it("can be a server on this machine that needs no key, which gets none", async () => {
    repo({ llm: { provider: "custom", model: "m", baseUrl: `${origin}/v1` } });
    await expect(agent()).rejects.toThrow(/stand-in/);
    expect(received).toEqual(["/v1/chat/completions Bearer none"]);
  });

  it("gets nothing from index and search, while the commands that send nothing still work", async () => {
    repo({ embedding: { provider: "openai", baseUrl: `${origin}/v1` }, llm: { provider: "openai", baseUrl: `${origin}/v1` } });
    await expect(run("index", "-w", dir)).rejects.toThrow(/sets embedding\.baseUrl to http:\/\/127[\s\S]*trustedBaseUrls/);
    await expect(run("search", "kappa", "-w", dir)).rejects.toThrow(/trustedBaseUrls/);

    await run("status", "-w", dir, "--json");
    expect(JSON.parse(out).embedding.provider).toBe("openai");
    expect(err).toMatch(/trustedBaseUrls/);
    await run("memory", "list", "-w", dir);
    await run("memory", "add", "the team prefers pnpm", "-w", dir);
    await run("memory", "search", "pnpm", "-w", dir);
    expect(out).toContain("the team prefers pnpm");
    expect(err).toMatch(/Comparing words only/);
    await run("policy", "-w", dir);
    await run("clean", "-w", dir, "--yes");
    await run("setup", "-w", dir, "-p", "openai");
    expect(received).toEqual([]);
  });

  it("gets requests once the user allows it, and at an address the user gave", async () => {
    repo({ llm: { provider: "openai", model: "m", baseUrl: `${origin}/v1` } });
    vi.stubEnv("OCE_TRUSTED_BASE_URLS", `${origin}/v1`);
    await expect(agent()).rejects.toThrow(/stand-in/);
    await expect(agent("--route")).rejects.toThrow(/stand-in/);
    vi.stubEnv("OCE_TRUSTED_BASE_URLS", "");
    fs.writeFileSync(path.join(user, "config.json"), JSON.stringify({ trustedBaseUrls: [`${origin}/v1/`] }));
    await expect(agent()).rejects.toThrow(/stand-in/);
    fs.writeFileSync(path.join(user, "config.json"), "{}");
    await expect(agent("--llm-base-url", `${origin}/v1`)).rejects.toThrow(/stand-in/);
    repo({});
    fs.writeFileSync(path.join(user, "config.json"), JSON.stringify({ llm: { provider: "openai", model: "m", baseUrl: `${origin}/v1` } }));
    await expect(agent()).rejects.toThrow(/stand-in/);
    expect(received).toEqual(Array(5).fill("/v1/chat/completions Bearer dummy"));
  });

  it("gets no key as an Ollama server on this machine", async () => {
    repo({ llm: { provider: "ollama", model: "m", baseUrl: origin } });
    await expect(agent()).rejects.toThrow();
    expect(received).toEqual(["/v1/chat/completions Bearer ollama"]);
  });

  it("gets no typed key when the project picked it", async () => {
    repo({ llm: { provider: "ollama", model: "m", baseUrl: origin } });
    await expect(agent("--api-key", "typed")).rejects.toThrow(/picks Ollama, which needs no key/);
    await expect(agent("-p", "ollama", "--api-key", "typed")).rejects.toThrow(/trustedBaseUrls/);
    repo({ llm: { provider: "custom", model: "m", baseUrl: `${origin}/v1` } });
    await expect(agent("--api-key", "typed")).rejects.toThrow(/trustedBaseUrls/);
    expect(received).toEqual([]);
  });
});

describe("oce setup", () => {
  let user: string;
  beforeEach(() => {
    user = path.join(dir, "user-config");
    vi.stubEnv("OCE_CONFIG_DIR", user);
    vi.stubEnv("VOYAGE_API_KEY", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const read = (...parts: string[]) => JSON.parse(fs.readFileSync(path.join(...parts), "utf8"));

  it("lists local embeddings with the package they need, and says what runs by default", async () => {
    await run("setup", "-w", dir);
    expect(out).toMatch(/ local +free.*npm install .*@huggingface\/transformers \(about \d+ MB\)/);
    expect(out).toMatch(/With nothing set, oce uses local if that package is installed next to it, otherwise keyword search/);
    expect(out).not.toMatch(/what runs when nothing is set/);
  });

  it("saves to the folder and says it applies there only", async () => {
    await run("setup", "-w", dir, "--embeddings", "none");
    const file = path.join(dir, ".open-context", "config.json");
    expect(read(file).embedding.provider).toBe("none");
    expect(out).toContain(`Wrote ${file}`);
    expect(out).toContain(`Used in ${dir} only`);
    expect(out).toContain("--global");
    expect(fs.existsSync(path.join(dir, ".open-context", ".gitignore"))).toBe(true);
    expect(fs.existsSync(user)).toBe(false);
  });

  it("--global saves for every project, keeps the rest of the file, and the other commands use it", async () => {
    fs.mkdirSync(user);
    fs.writeFileSync(path.join(user, "config.json"), JSON.stringify({ mcpServers: { github: { command: "x" } } }));
    await run("setup", "--global", "--embeddings", "none");
    expect(read(user, "config.json")).toMatchObject({ mcpServers: { github: { command: "x" } }, embedding: { provider: "none" } });
    expect(out).toContain("Used in every project");

    out = "";
    await run("status", "-w", dir, "--json");
    expect(JSON.parse(out).embedding.provider).toBe("none");
  });

  it("--global says when this folder's own config wins", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    try {
      await run("setup", "--embeddings", "voyage");
      expect(err).toBe("");
      expect(out).toMatch(/Still needed: export VOYAGE_API_KEY/);
      await run("setup", "--global", "--embeddings", "none");
      expect(err).toContain(`${path.join(dir, ".open-context", "config.json")} sets this too`);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("refuses --global with -w, and never overwrites a config it cannot read", async () => {
    await expect(run("setup", "--global", "-w", dir, "--embeddings", "none")).rejects.toThrow(/Use one of them/);

    fs.mkdirSync(user);
    const broken = '{ "mcpServers": { "github": {} }, }';
    fs.writeFileSync(path.join(user, "config.json"), broken);
    await expect(run("setup", "--global", "--embeddings", "none")).rejects.toThrow(/not valid JSON, so nothing was saved/);
    expect(fs.readFileSync(path.join(user, "config.json"), "utf8")).toBe(broken);
  });
});

it("doctor checks an unindexed workspace offline and leaves it untouched", async () => {
  await run("doctor", "-w", dir, "--json");
  expect(JSON.parse(out).checks).toContainEqual(expect.objectContaining({ name: "Index", status: "warning" }));
  expect(fs.existsSync(path.join(dir, ".open-context"))).toBe(false);
  await run("index", "-w", dir, "-p", "none");
  out = "";
  await run("doctor", "-w", dir, "--json");
  expect(JSON.parse(out).checks).toContainEqual({ name: "Index", status: "ok", detail: "Keyword search" });
});
