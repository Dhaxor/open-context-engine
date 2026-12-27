import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { AddressInfo } from "net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMCPServer, runMCPServer, type RunMCPServerOptions, startHttpServer } from "./server";
import { OpenContext } from "../core/context";
import { OpenContextConfig } from "../core/types";
import { EmbeddingProvider, __setTransformersInstalledForTests } from "../core/embedder";
import { readStoreIdentity } from "../core/sqlite-store";
import { AuditLogger, readAuditEvents } from "../core/audit";

const DIM = 4;
const embedder: EmbeddingProvider = {
  embed: async (texts: string[]) => texts.map(t => [t.length % 5, 0.2, 0.3, 0.4]),
  getDimension: () => DIM,
  getModel: () => "mock",
};

let dir: string;
let ctx: OpenContext;

beforeAll(async () => {
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oce-mcp-"));
  ctx = await OpenContext.create({
    workspaceRoot: dir,
    storePath: path.join(dir, ".store"),
    embedding: { provider: "ollama", model: "mock", dimension: DIM, batchSize: 32 },
    embedder,
    policy: false,
  });
  const files = [
    { path: "src/auth.ts", contents: "export function authenticate(user: string) {\n  return user.length > 0;\n}\n" },
    { path: "src/main.ts", contents: "import { authenticate } from './auth';\nauthenticate('admin');\n" },
  ];
  // read-file serves from disk, the rest from the index — materialize both.
  for (const f of files) {
    await fs.promises.mkdir(path.join(dir, path.dirname(f.path)), { recursive: true });
    await fs.promises.writeFile(path.join(dir, f.path), f.contents);
  }
  await ctx.addFiles(files);
});

afterAll(async () => {
  ctx.close();
  await fs.promises.rm(dir, { recursive: true, force: true });
});

async function connectedClient(audit?: AuditLogger, context = ctx): Promise<Client> {
  const server = await createMCPServer(context, { audit });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

describe("MCP server tools", () => {
  it("exposes the full retrieval + symbol toolset", async () => {
    const client = await connectedClient();
    const tools = (await client.listTools()).tools.map(t => t.name).sort();
    expect(tools).toEqual([
      "codebase-retrieval",
      "find-symbol-definition",
      "find-symbol-references",
      "index-status",
      "list-files",
      "memory_forget",
      "memory_recall",
      "memory_remember",
      "read-file",
      "repo-map",
    ]);
  });

  it("describes its arguments as plain JSON Schema", async () => {
    const client = await connectedClient();
    const tools = (await client.listTools()).tools;
    expect(tools.find(t => t.name === "read-file")!.inputSchema).toEqual({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path" },
        start_line: { type: "number", description: "Start line" },
        end_line: { type: "number", description: "End line" },
      },
      required: ["path"],
      additionalProperties: false,
    });
    const open = tools.filter(t => Object.keys(t.inputSchema.properties ?? {}).length && t.inputSchema.additionalProperties !== false);
    expect(open.map(t => t.name)).toEqual([]);
  });

  it("drops an argument it does not know, and refuses a wrong type", async () => {
    const client = await connectedClient();
    const extra: any = await client.callTool({ name: "read-file", arguments: { path: "src/auth.ts", bogus: 1 } });
    expect(extra.isError).toBeFalsy();
    expect(extra.content[0].text).toContain("function authenticate");
    const wrong: any = await client.callTool({ name: "read-file", arguments: { path: "src/auth.ts", start_line: "one" } });
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0].text).toMatch(/start_line/);
  });

  it("find-symbol-definition returns the defining chunk", async () => {
    const client = await connectedClient();
    const res: any = await client.callTool({ name: "find-symbol-definition", arguments: { symbol: "authenticate" } });
    const text = res.content[0].text as string;
    expect(text).toContain("src/auth.ts");
    expect(text).toContain("function authenticate");
  });

  it("find-symbol-references lists usage sites", async () => {
    const client = await connectedClient();
    const res: any = await client.callTool({ name: "find-symbol-references", arguments: { symbol: "authenticate" } });
    const text = res.content[0].text as string;
    expect(text).toContain("src/main.ts");
  });


  it("marks path escapes as read-file errors", async () => {
    const client = await connectedClient();
    const res: any = await client.callTool({ name: "read-file", arguments: { path: "../outside" } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/path is outside the workspace/);
  });

  it("index-status reports mode and chunk count", async () => {
    const client = await connectedClient();
    const res: any = await client.callTool({ name: "index-status", arguments: {} });
    const parsed = JSON.parse(res.content[0].text as string);
    expect(parsed.chunks).toBeGreaterThan(0);
    expect(["hybrid", "keyword-only"]).toContain(parsed.searchMode);
  });

  it("audits tool invocations when a logger is provided", async () => {
    const auditDir = path.join(dir, "audit-mcp");
    const client = await connectedClient(new AuditLogger({ dir: auditDir }));
    await client.callTool({ name: "list-files", arguments: {} });
    const events = readAuditEvents(auditDir, { type: "mcp" });
    expect(events).toHaveLength(1);
    expect(events[0].data.tool).toBe("list-files");
  });
});

describe("MCP over Streamable HTTP", () => {
  it("serves tools over HTTP and enforces bearer auth", async () => {
    const httpServer = await startHttpServer(() => createMCPServer(ctx), { port: 0, authToken: "sekrit" }, () => {});
    const port = (httpServer.address() as AddressInfo).port;
    const url = new URL(`http://127.0.0.1:${port}/mcp`);
    try {
      // Wrong token → the transport surfaces a 401 as a connect/request error.
      const badClient = new Client({ name: "bad", version: "0.0.0" });
      await expect(
        badClient.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: "Bearer wrong" } } })),
      ).rejects.toThrow();

      const client = new Client({ name: "good", version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: "Bearer sekrit" } } }));
      const tools = (await client.listTools()).tools.map(t => t.name);
      expect(tools).toContain("codebase-retrieval");
      const res: any = await client.callTool({ name: "read-file", arguments: { path: "src/auth.ts" } });
      expect(res.content[0].text).toContain("authenticate");
      await client.close();
    } finally {
      httpServer.close();
    }
  });

  it("refuses a website's request, and a body too large to be a tool call", async () => {
    const httpServer = await startHttpServer(() => createMCPServer(ctx), { port: 0 }, () => {});
    const post = (body: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`, {
      method: "POST", body, headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    }).then(async r => { await r.text(); return r.status; });
    const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    try {
      expect(await post(list)).toBe(200);
      expect(await post(list, { Origin: "http://localhost:6274" })).toBe(200);
      expect(await post(list, { Origin: "http://rebound.example:7331" })).toBe(403);
      expect(await post(list, { Origin: "null" })).toBe(403);
      expect(await post(JSON.stringify({ pad: "x".repeat(1024 * 1024) }))).toBe(413);
    } finally {
      httpServer.close();
    }
  });

  it("answers /health without auth", async () => {
    const httpServer = await startHttpServer(() => createMCPServer(ctx), { port: 0, authToken: "sekrit" }, () => {});
    const port = (httpServer.address() as AddressInfo).port;
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/health`);
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ ok: true });
    } finally {
      httpServer.close();
    }
  });
});

describe("repo-map tool over the MCP server", () => {
  it("renders the seeded files as a structural map", async () => {
    const client = await connectedClient();
    const res: any = await client.callTool({ name: "repo-map", arguments: {} });
    const text = res.content[0].text;
    expect(res.isError).toBeUndefined();
    expect(text).toContain("src/auth.ts");
    expect(text).toContain("authenticate");
    await client.close();
  });

  it("scopes to a path prefix", async () => {
    const client = await connectedClient();
    const res: any = await client.callTool({ name: "repo-map", arguments: { pathPrefix: "src/" } });
    const text = res.content[0].text;
    expect(text).toContain("src/");
    await client.close();
  });
});

describe("memory tools over the MCP server", () => {
  it("remembers, recalls, and forgets across clients on the same store", async () => {
    const client = await connectedClient();
    const put: any = await client.callTool({
      name: "memory_remember",
      arguments: { content: "auth middleware lives in src/auth/jwt.ts", kind: "codebase_insight", tags: ["auth"] },
    });
    expect(put.isError).toBeUndefined();
    expect(put.content[0].text).toContain("Remembered mem_");

    const res: any = await client.callTool({
      name: "memory_recall",
      arguments: { query: "where is auth middleware" },
    });
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("src/auth/jwt.ts");
    expect(res.content[0].text).toContain("may be stale");

    // Forget, then recall finds nothing.
    const id = /mem_[a-z0-9_]+/.exec(put.content[0].text)![0];
    const del: any = await client.callTool({ name: "memory_forget", arguments: { id } });
    expect(del.content[0].text).toContain("Forgot");
    const empty: any = await client.callTool({ name: "memory_recall", arguments: { query: "auth middleware" } });
    expect(empty.content[0].text).toContain("No relevant memories");
    await client.close();
  });

  it("rejects secret-shaped content", async () => {
    const client = await connectedClient();
    const res: any = await client.callTool({
      name: "memory_remember",
      arguments: { content: "the deploy key is ghp_ABCDEFGHIJKLMNOPQRSTUVWX1234" },
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("secret");
    await client.close();
  });

  it("supersedes an older memory through the tool surface", async () => {
    const client = await connectedClient();
    const first: any = await client.callTool({
      name: "memory_remember", arguments: { content: "builds run through webpack" },
    });
    const id = /mem_[a-z0-9_]+/.exec(first.content[0].text)![0];
    const second: any = await client.callTool({
      name: "memory_remember", arguments: { content: "builds run through vite", supersedes: id },
    });
    expect(second.content[0].text).toContain("supersedes " + id);
    const res: any = await client.callTool({
      name: "memory_recall", arguments: { query: "what do builds run through" },
    });
    expect(res.content[0].text).toContain("vite");
    expect(res.content[0].text).not.toContain("webpack");
    await client.close();
  });
});

describe("an index that does not cover the workspace", () => {
  let ws: string;
  let context: OpenContext | undefined;
  const broken: EmbeddingProvider = { ...embedder, embed: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:11434"); } };
  const INDEX_TOOLS: Array<[string, Record<string, unknown>]> = [
    ["codebase-retrieval", { information_request: "where are tokens validated" }],
    ["list-files", {}],
    ["find-symbol-definition", { symbol: "validateToken" }],
    ["find-symbol-references", { symbol: "validateToken" }],
    ["repo-map", {}],
  ];

  beforeEach(async () => { ws = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oce-mcp-gap-")); });
  afterEach(async () => {
    context?.close();
    context = undefined;
    __setTransformersInstalledForTests(null);
    await fs.promises.rm(ws, { recursive: true, force: true });
  });
  function write(file: string, contents: string): void {
    fs.mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
    fs.writeFileSync(path.join(ws, file), contents);
  }
  async function open(config: Partial<OpenContextConfig> = {}): Promise<OpenContext> {
    context = await OpenContext.create({
      workspaceRoot: ws, embedding: { provider: "ollama", model: "mock", dimension: DIM, batchSize: 32 }, embedder, policy: false, embedCache: false, ...config,
    });
    return context;
  }
  async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
    const client = await connectedClient(undefined, context);
    const res: any = await client.callTool({ name, arguments: args });
    return { text: res.content[0].text, isError: !!res.isError };
  }

  it.each(INDEX_TOOLS)("%s says that nothing has been indexed yet", async (name, args) => {
    write("src/auth.ts", "export function validateToken() {}\n");
    await open();
    const { text, isError } = await call(name, args);
    expect(isError).toBe(true);
    expect(text).toContain("index is empty");
    expect(text).toContain("oce index");
    expect(text).not.toMatch(/No definition|No references|No files/);
  });

  it.each(INDEX_TOOLS)("%s says why indexing failed", async (name, args) => {
    write("src/auth.ts", "export function validateToken() {}\n");
    await (await open({ embedder: broken })).incrementalIndex();
    const { text, isError } = await call(name, args);
    expect(isError).toBe(true);
    expect(text).toMatch(/index is empty because indexing failed for 1 file\..*ECONNREFUSED/);
  });

  it("says when the workspace has nothing to index", async () => {
    await (await open()).incrementalIndex();
    expect((await call("repo-map")).text).toContain(`no files to index were found in ${ws}`);
  });

  it.each(INDEX_TOOLS)("%s answers, and says that files are missing", async (name, args) => {
    write("src/main.ts", "export function main() {}\n");
    let fail = false;
    const flaky: EmbeddingProvider = { ...embedder, embed: async (texts, type) => (fail && type !== "query" ? broken.embed(texts) : embedder.embed(texts)) };
    await (await open({ embedder: flaky })).incrementalIndex();
    write("src/auth.ts", "export function validateToken() {}\n");
    fail = true;
    await context!.incrementalIndex();

    const missing = await call(name, args);
    expect(missing.isError).toBe(false);
    expect(missing.text).toMatch(/index is incomplete, 1 file could not be indexed, so something missing here may still exist\. Reason: .*ECONNREFUSED/);

    fail = false;
    await context!.incrementalIndex();
    expect((await call(name, args)).text).not.toContain("incomplete");
  });

  it("says that the index is still being built", async () => {
    write("src/auth.ts", "export function validateToken() {}\n");
    let release = () => {};
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let started = () => {};
    const embedding = new Promise<void>((resolve) => { started = resolve; });
    await open({ embedder: { ...embedder, embed: async (texts) => { started(); await blocked; return embedder.embed(texts); } } });
    const run = context!.incrementalIndex();
    await embedding;
    const { text, isError } = await call("find-symbol-definition", { symbol: "validateToken" });
    expect(isError).toBe(true);
    expect(text).toMatch(/still being built \(0 of 1 file done\)/);
    expect(JSON.parse((await call("index-status")).text)).toMatchObject({ state: "indexing", chunks: 0, progress: { done: 0, total: 1 } });
    release();
    await run;
    expect((await call("find-symbol-definition", { symbol: "validateToken" })).text).toContain("src/auth.ts");
  });

  it("does not call the index empty when only the path prefix matches nothing", async () => {
    write("src/auth.ts", "export function validateToken() {}\n");
    await (await open()).incrementalIndex();
    expect(await call("repo-map", { pathPrefix: "lib/" })).toEqual({ text: "No indexed files under 'lib/'.", isError: false });
  });

  it("index-status reports the failures and their reason, and none when there are none", async () => {
    write("src/auth.ts", "export function validateToken() {}\n");
    await (await open({ embedder: broken })).incrementalIndex();
    expect(JSON.parse((await call("index-status")).text)).toMatchObject({
      state: "empty", failedFiles: 1, chunks: 0, failedReason: expect.stringContaining("ECONNREFUSED"),
    });
    context!.close();
    await (await open()).incrementalIndex();
    const clean = JSON.parse((await call("index-status")).text);
    expect(clean).toMatchObject({ state: "ready", failedFiles: 0, searchMode: "hybrid" });
    expect(clean.failedReason ?? clean.message ?? clean.searchModeNote).toBeUndefined();
  });

  it("index-status says how to leave a keyword fallback, and leaves a choice alone", async () => {
    write("src/auth.ts", "export function validateToken() {}\n");
    __setTransformersInstalledForTests(false);
    const none = { embedding: { provider: "none" as const, model: "none", dimension: DIM, batchSize: 32 }, embedder: undefined };
    await (await open({ ...none, keywordOnly: "fallback" })).incrementalIndex();
    expect(JSON.parse((await call("index-status")).text)).toMatchObject({
      searchMode: "keyword-only", state: "ready", searchModeNote: expect.stringMatching(/semantic search.*npm install.*@huggingface\/transformers/),
    });
    context!.close();
    await open({ ...none, keywordOnly: "explicit" });
    expect(JSON.parse((await call("index-status")).text).searchModeNote).toBeUndefined();
  });

  describe("runMCPServer", { timeout: 60_000 }, () => {
    let stop: (() => Promise<void>) | undefined;
    let said: string[];
    beforeEach(() => {
      said = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk: any) => { said.push(String(chunk)); return true; });
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    });
    afterEach(async () => {
      await stop?.();
      stop = undefined;
      vi.restoreAllMocks();
    });

    /** Start the real server over HTTP and return a way to call its tools. */
    async function serve(config: Partial<OpenContextConfig>, run: Partial<RunMCPServerOptions> = {}): Promise<(name: string, args?: Record<string, unknown>) => Promise<string>> {
      const probe = await startHttpServer(() => createMCPServer(ctx), { port: 0 }, () => {});
      const { port } = probe.address() as AddressInfo;
      await new Promise((resolve) => probe.close(resolve));
      const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
      await runMCPServer({
        workspaceRoot: ws, embedding: { provider: "ollama", model: "mock", dimension: DIM, batchSize: 32 }, embedder, policy: false, embedCache: false, onMismatch: "verify", ...config,
      }, { http: { port }, watch: false, ...run });
      const own = (signal: "SIGINT" | "SIGTERM") => process.listeners(signal).filter(l => !before[signal].includes(l));
      stop = async () => {
        const shutdown = own("SIGTERM")[0] as any;
        for (const signal of ["SIGINT", "SIGTERM"] as const) for (const l of own(signal)) process.removeListener(signal, l);
        await shutdown?.();
      };
      const client = new Client({ name: "live", version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      return async (name, args = {}) => ((await client.callTool({ name, arguments: args })) as any).content[0].text;
    }
    async function keywordIndex(keywordOnly: "fallback" | "explicit"): Promise<void> {
      write("src/auth.ts", "export function validateToken() {}\n");
      const store = await OpenContext.create({
        workspaceRoot: ws, embedding: { provider: "none", model: "none", dimension: DIM, batchSize: 32 }, keywordOnly, policy: false,
      });
      await store.incrementalIndex();
      store.close();
    }
    const storeDir = () => path.join(ws, ".open-context");

    it("answers from the keyword index at once and moves up when the provider works", async () => {
      await keywordIndex("fallback");
      let release = () => {};
      const loading = new Promise<void>((resolve) => { release = resolve; });
      const call = await serve({ embedder: { ...embedder, embed: async (texts) => { await loading; return embedder.embed(texts); } } });
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("src/auth.ts");
      expect(JSON.parse(await call("index-status")).searchMode).toBe("keyword-only");
      release();
      await vi.waitFor(async () => {
        expect(JSON.parse(await call("index-status"))).toMatchObject({ searchMode: "hybrid", state: "ready", failedFiles: 0 });
      }, { timeout: 30000, interval: 50 });
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("src/auth.ts");
      expect(readStoreIdentity(storeDir())).toMatchObject({ hasVectors: true, provider: "ollama", model: "mock" });
    });

    it("keeps the keyword index when the provider does not work, and says so", async () => {
      await keywordIndex("fallback");
      const call = await serve({ embedder: broken });
      await vi.waitFor(async () => {
        expect(JSON.parse(await call("index-status")).searchModeNote).toMatch(/ollama embeddings are not working.*ECONNREFUSED/);
      }, { timeout: 30000, interval: 50 });
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("src/auth.ts");
      expect(readStoreIdentity(storeDir())).toMatchObject({ populated: true, keywordOnly: "fallback" });
    });

    it("uses the index that another process has built, without a restart", async () => {
      await keywordIndex("fallback");
      const none = { embedding: { provider: "none" as const, model: "none", dimension: DIM, batchSize: 32 }, embedder: undefined };
      const semantic: OpenContextConfig = { workspaceRoot: ws, embedding: { provider: "ollama", model: "mock", dimension: DIM, batchSize: 32 }, embedder, policy: false, embedCache: false };
      const call = await serve({ ...none, keywordOnly: "fallback" }, { reload: () => ({ ...semantic, onMismatch: "refuse" }) });
      await vi.waitFor(() => expect(said.join("")).toMatch(/index ready.*keyword search/), { timeout: 30000 });
      expect(JSON.parse(await call("index-status")).searchMode).toBe("keyword-only");

      write("src/later.ts", "export function addedLater() {}\n");
      const other = await OpenContext.create({ ...semantic, onMismatch: "rebuild" });
      await other.indexWorkspace();
      other.close();

      expect(await call("find-symbol-definition", { symbol: "addedLater" })).toContain("src/later.ts");
      await vi.waitFor(async () => {
        expect(JSON.parse(await call("index-status"))).toMatchObject({ searchMode: "hybrid", state: "ready", failedFiles: 0 });
      }, { timeout: 30000, interval: 50 });
      expect(said.join("")).not.toContain("failed");
    });

    it("says why when it cannot open the new index", async () => {
      await keywordIndex("fallback");
      const none = { embedding: { provider: "none" as const, model: "none", dimension: DIM, batchSize: 32 }, embedder: undefined };
      const call = await serve({ ...none, keywordOnly: "fallback" }, { reload: () => { throw new Error("VOYAGE_API_KEY is required"); } });
      const other = await OpenContext.create({ workspaceRoot: ws, embedding: { provider: "ollama", model: "mock", dimension: DIM, batchSize: 32 }, embedder, policy: false, embedCache: false });
      other.close();
      expect(await call("repo-map")).toContain("VOYAGE_API_KEY is required");
    });

    /** An embedder that answers once it is let go, and says when it was asked.
     *  Texts without `about` do not wait. */
    function gated(about = ""): { embedder: EmbeddingProvider; asked: Promise<string[]>; release: () => void } {
      let release = () => {}, ask: (texts: string[]) => void = () => {};
      const open = new Promise<void>((resolve) => { release = resolve; });
      const asked = new Promise<string[]>((resolve) => { ask = resolve; });
      return { embedder: { ...embedder, embed: async (texts) => { if (texts.some(t => t.includes(about))) { ask(texts); await open; } return embedder.embed(texts); } }, asked, release };
    }
    const semantic = (model: string, more: Partial<OpenContextConfig> = {}): OpenContextConfig =>
      ({ workspaceRoot: ws, embedding: { provider: "ollama", model, dimension: DIM, batchSize: 32 }, policy: false, embedCache: false, ...more, embedder: { ...(more.embedder ?? embedder), getModel: () => model } });
    const status = async (call: (name: string) => Promise<string>) => JSON.parse(await call("index-status"));

    // On Windows the new one is built in the same file, and the server says that it is still being built.
    it.skipIf(process.platform === "win32")("keeps its index until another process has finished the new one, and takes nothing away", async () => {
      write("src/auth.ts", "export function validateToken() {}\n");
      const first = await OpenContext.create(semantic("mock"));
      await first.incrementalIndex();
      first.close();
      const call = await serve({}, { reload: () => semantic("other", { onMismatch: "refuse" }) });
      await vi.waitFor(() => expect(said.join("")).toContain("index ready"), { timeout: 30000 });

      // As `oce index` with another model does it.
      const slow = gated("validateToken");
      const other = await OpenContext.create(semantic("other", { embedder: slow.embedder, onMismatch: "verify" }));
      for (const step of ["opened", "running"]) {
        const run = step === "running" ? other.indexWorkspace() : null;
        if (run) await slow.asked;
        for (let i = 0; i < 3; i++) expect(await call("find-symbol-definition", { symbol: "validateToken" }), step).toContain("src/auth.ts");
        expect(said.join("")).not.toContain("rebuilt by another process");
        expect(readStoreIdentity(storeDir()), step).toMatchObject({ populated: false, model: "other" });
        if (!run) continue;
        slow.release();
        expect((await run).failed).toBeUndefined();
      }
      other.close();
      expect(readStoreIdentity(storeDir())).toMatchObject({ populated: true, model: "other" });

      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("src/auth.ts");
      expect(said.join("")).toContain("rebuilt by another process");
      await vi.waitFor(async () => expect(await status(call)).toMatchObject({ state: "ready", failedFiles: 0 }), { timeout: 30000, interval: 50 });
      expect(readStoreIdentity(storeDir())).toMatchObject({ populated: true, model: "other" });
    });

    it("goes on with a new index whose builder is gone, and finishes it", async () => {
      await keywordIndex("fallback");
      const call = await serve({ embedding: { provider: "none", model: "none", dimension: DIM, batchSize: 32 }, embedder: undefined, keywordOnly: "fallback" }, { reload: () => semantic("other", { onMismatch: "refuse" }) });
      await vi.waitFor(() => expect(said.join("")).toContain("index ready"), { timeout: 30000 });
      const other = await OpenContext.create(semantic("other", { embedder: broken, onMismatch: "rebuild" }));
      await other.indexWorkspace();
      other.close();
      await vi.waitFor(async () => expect(await status(call)).toMatchObject({ searchMode: "hybrid", state: "ready", failedFiles: 0 }), { timeout: 30000, interval: 50 });
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("src/auth.ts");
    });

    it("starts while another process builds the index for something else, and says so", async () => {
      write("src/auth.ts", "export function validateToken() {}\n");
      const slow = gated();
      const other = await OpenContext.create(semantic("other", { embedder: slow.embedder }));
      const run = other.indexWorkspace();
      await slow.asked;
      const waitedFor: number[] = [];
      const call = await serve({ onWait: (r) => waitedFor.push(r.pid) });
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toMatch(/still being built by process \d+[^]*read or search the files directly/);
      expect(waitedFor).toEqual([process.pid]);
      slow.release();
      await run;
      other.close();
      await vi.waitFor(async () => expect(await status(call)).toMatchObject({ state: "ready", failedFiles: 0 }), { timeout: 30000, interval: 50 });
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("src/auth.ts");
      expect(readStoreIdentity(storeDir())).toMatchObject({ populated: true, model: "mock" });
    });

    it.each(["another semantic index", "another semantic index that is in use already", "a keyword index that was asked for"])("does not move up over %s, built while it tried the provider", async (what) => {
      await keywordIndex("fallback");
      const slow = gated(); // the first use of a local model downloads it
      const call = await serve({ embedder: slow.embedder }, { reload: () => semantic("other", { onMismatch: "refuse" }) });
      await slow.asked;
      if (what.startsWith("another")) {
        const other = await OpenContext.create(semantic("other"));
        await other.indexWorkspace();
        other.close();
      } else {
        await keywordIndex("explicit");
      }
      const built = readStoreIdentity(storeDir());
      if (what.endsWith("already")) {
        await call("repo-map");
        expect(said.join("")).toContain("rebuilt by another process");
      }
      slow.release();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(readStoreIdentity(storeDir())).toEqual(built);
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("src/auth.ts");
      expect(readStoreIdentity(storeDir())).toMatchObject(built!);
    });

    it("answers a search that was waiting for its query when the index changed", async () => {
      write("src/auth.ts", "export function validateToken() {}\n");
      const slow = gated("which one");
      const call = await serve({ embedder: slow.embedder }, { reload: () => semantic("other", { onMismatch: "refuse" }) });
      await vi.waitFor(() => expect(said.join("")).toContain("index ready"), { timeout: 30000 });
      const answer = call("codebase-retrieval", { information_request: "which one checks the token" });
      await slow.asked;

      const other = await OpenContext.create(semantic("other"));
      await other.indexWorkspace();
      other.close();
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("src/auth.ts");
      expect(said.join("")).toContain("rebuilt by another process");
      await new Promise((resolve) => setTimeout(resolve, 100));
      slow.release();
      expect(await answer).toContain("src/auth.ts");
    });

    it("puts in what was saved while it brought the index up to date", async () => {
      write("src/auth.ts", "export function validateToken() {}\n");
      const slow = gated();
      const call = await serve({ embedder: slow.embedder }, { watch: true });
      await slow.asked; // the file has been read
      write("src/auth.ts", "export function checkToken() {}\n");
      slow.release();
      // Verify that the watcher processed the save before querying both names.
      // If it fails to attach, include the server diagnostics in the failure.
      await vi.waitFor(() => expect(said.join("")).toContain("reindexed: +1"), { timeout: 30000 });
      expect(await call("find-symbol-definition", { symbol: "checkToken" })).toContain("src/auth.ts:");
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("No definition found");
    });

    it("does not start with a provider the policy forbids, and keeps the index", async () => {
      await keywordIndex("fallback");
      await expect(serve({
        embedding: { provider: "voyage", model: "mock", apiKey: "k", dimension: DIM, batchSize: 32 }, embedder: undefined,
        policy: { embedding: { localOnly: true }, sources: [], locked: false, warnings: [] },
      })).rejects.toThrow(/"voyage" is blocked/);
      expect(readStoreIdentity(storeDir())).toMatchObject({ populated: true, keywordOnly: "fallback" });
    });

    it.each(["fallback", "explicit"] as const)("does not report keyword search as a fault (%s)", async (keywordOnly) => {
      await keywordIndex(keywordOnly);
      const call = await serve({ embedding: { provider: "none", model: "none", dimension: DIM, batchSize: 32 }, embedder: undefined, keywordOnly });
      expect(await call("find-symbol-definition", { symbol: "validateToken" })).toContain("src/auth.ts");
      await vi.waitFor(() => expect(said.join("")).toMatch(/index ready.*keyword search/), { timeout: 30000 });
      expect(said.join("")).not.toContain("sqlite-vec");
    });

    it("still warns when sqlite-vec does not load", async () => {
      write("src/auth.ts", "export function validateToken() {}\n");
      await serve({ resolveVecPath: () => { throw new Error("Could not locate sqlite-vec native extension. (test stub)"); } });
      expect(said.join("")).toContain("sqlite-vec unavailable");
    });
  });
});
