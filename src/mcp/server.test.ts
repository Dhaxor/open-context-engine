import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { AddressInfo } from "net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMCPServer, startHttpServer } from "./server";
import { OpenContext } from "../core/context";
import { EmbeddingProvider } from "../core/embedder";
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

async function connectedClient(audit?: AuditLogger): Promise<Client> {
  const server = await createMCPServer(ctx, { audit });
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
