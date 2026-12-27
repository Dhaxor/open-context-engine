import * as http from "http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
// A v3 schema carries its own descriptions. v4 keeps them in a registry, which
// the MCP SDK reads as empty when a project makes npm install a second zod.
import { z } from "zod/v3";
import { answerFromIndex, indexGap } from "../core/index-gap";
import { OpenContext, defaultStorePath } from "../core/context";
import { OpenContextConfig } from "../core/types";
import { EmbeddingProvider, createEmbeddingProvider, semanticSearchHint, testEmbedding } from "../core/embedder";
import { IndexMismatchError, SqliteStore, readStoreIdentity } from "../core/sqlite-store";
import { IndexRun, describeRun } from "../core/index-run";
import { checkEmbeddingPolicy, loadPolicy } from "../core/policy";
import { errText } from "../core/log";
import { liveIndex } from "../core/live-index";
import { FileWatcher } from "../core/file-watcher";
import { AuditLogger } from "../core/audit";
import { renderDefinition, renderReference } from "../agent/agent";
import { createMcpStderrDiagnostics, Diagnostics } from "../core/diagnostics";
import { buildRepoMap } from "../core/repo-map";
import { createLspFinder, type LspFinder } from "../core/lsp";
import { packageVersion } from "../version";
import { SessionMemory, looksLikeSecret, memoryTags, type MemoryKind } from "../agent/session-memory";

export interface CreateMCPServerOptions {
  /** Set by a server that also builds the index: see indexGap(). */
  willIndex?: boolean;
  /** When set, every MCP tool invocation is appended to the audit log. */
  audit?: AuditLogger;
  /** Durable session memory backing the memory_* tools. When absent, one is
   *  created beside the index store (lexical recall only — no embedder). */
  memory?: SessionMemory;
  /** Why search is keyword-only and what would change that, for index-status. */
  searchModeNote?: () => string | undefined;
  /** Told about every call that reads from an index, for a caller that closes
   *  one: the call may still wait for its query to be embedded. */
  onRead?: (context: OpenContext, call: Promise<unknown>) => void;
}

/** LSP symbol lookup, best-effort. Returns null whenever no language server
 *  is installed or it misbehaves — callers then use the AST index untouched.
 *  OCE_LSP=off disables the layer entirely (same fallback). */
async function withLsp<T>(context: OpenContext, fn: (finder: LspFinder) => Promise<T | null>): Promise<T | null> {
  if (process.env.OCE_LSP === "off") return null;
  try {
    const finder = createLspFinder(context.getWorkspaceRoot(), context.getStore());
    return await fn(finder);
  } catch {
    return null;
  }
}

/** Render an LSP hit with real source when the index has a chunk covering it,
 *  as a bare location otherwise. Tagged "LSP" so callers can see the grade of
 *  the evidence. */
function renderLspHit(context: OpenContext, hit: { path: string; startLine: number; endLine: number }, symbol: string, kind: "definition" | "reference"): string {
  const chunks = context.getStore().getChunksByPath(hit.path, 200);
  const covering = chunks.find(c => c.startLine <= hit.startLine && c.endLine >= hit.endLine)
    ?? chunks.find(c => c.path === hit.path && c.symbolName === symbol);
  const chunk = covering ?? {
    id: `${hit.path}:${hit.startLine}-${hit.endLine}`,
    path: hit.path,
    startLine: hit.startLine,
    endLine: hit.endLine,
    contents: "",
  };
  const tag = kind === "definition" ? renderDefinition(chunk) : renderReference(chunk, symbol);
  return `${tag}\n  [LSP-verified]`;
}

/** `source` is a function when the index can be reopened while the server runs
 *  (see runMCPServer); every call then answers from the current one. */
export async function createMCPServer(source: OpenContext | (() => OpenContext | Promise<OpenContext>), opts: CreateMCPServerOptions = {}): Promise<McpServer> {
  const current = async (): Promise<OpenContext> => (typeof source === "function" ? source() : source);
  const read = async <T>(from: (context: OpenContext) => T | Promise<T>): Promise<T> => {
    const context = await current();
    const call = (async () => from(context))();
    opts.onRead?.(context, call);
    try {
      return await call;
    } catch (err) {
      // Where both processes keep one file, as on Windows, the index can turn
      // into another one while a call reads it.
      const now = await current();
      if (now === context) throw err;
      return from(now);
    }
  };
  const server = new McpServer({ name: "open-context-engine", version: packageVersion() });
  const audit = (tool: string, args: Record<string, unknown>) =>
    opts.audit?.log("mcp", { tool, arguments: JSON.stringify(args) });
  /** Run a tool that answers from the index, and say so when the index cannot. */
  const fromIndex = async (tool: string, args: Record<string, unknown>, answer: (context: OpenContext) => string | Promise<string>) => {
    try {
      audit(tool, args);
      const { text, empty } = await read((context) => answerFromIndex(context, () => answer(context), opts.willIndex));
      return { content: [{ type: "text" as const, text }], ...(empty ? { isError: true } : {}) };
    } catch (e: any) { return { content: [{ type: "text" as const, text: `Error: ${e.message}` }], isError: true }; }
  };
  const memory = opts.memory ?? new SessionMemory({ storePath: (await current()).getStorePath() });

  server.registerTool("codebase-retrieval", {
    description: "Search the codebase using natural language. Returns code snippets with file paths and line numbers.",
    inputSchema: {
      information_request: z.string().describe("What code you're looking for"),
      max_output_length: z.number().optional().describe("Max output length"),
    },
  } as any, (p: any) => fromIndex("codebase-retrieval", { information_request: p.information_request },
    (context) => context.search(p.information_request, p.max_output_length)));

  server.registerTool("list-files", {
    description: "List indexed files",
    inputSchema: {
      directory: z.string().optional().describe("Directory prefix"),
      pattern: z.string().optional().describe("Glob pattern"),
    },
  } as any, (p: any) => fromIndex("list-files", { directory: p.directory, pattern: p.pattern },
    async (context) => (await context.listFiles(p.directory, p.pattern)).join("\n") || "No files"));

  server.registerTool("read-file", {
    description: "Read file contents",
    inputSchema: {
      path: z.string().describe("Relative file path"),
      start_line: z.number().optional().describe("Start line"),
      end_line: z.number().optional().describe("End line"),
    },
  } as any, async (p: any) => {
    try {
      audit("read-file", { path: p.path, start_line: p.start_line, end_line: p.end_line });
      const c = await read((context) => context.readFile(p.path, p.start_line, p.end_line));
      if (c === null) return { content: [{ type: "text" as const, text: `Not found: ${p.path}` }], isError: true };
      const isPathOutsideWorkspace = c.includes("path is outside the workspace");
      return {
        content: [{ type: "text" as const, text: c }],
        ...(isPathOutsideWorkspace ? { isError: true } : {}),
      };
    } catch (e: any) { return { content: [{ type: "text" as const, text: `Error: ${e.message}` }], isError: true }; }
  });

  server.registerTool("find-symbol-definition", {
    description: "Find where a symbol (function, class, method, type) is DEFINED, by exact name. Precise and instant — prefer over codebase-retrieval when the exact identifier is known. Returns defining chunk(s) with path, line range, and source. Uses a language server when one is installed (marked LSP); otherwise the AST index.",
    inputSchema: {
      symbol: z.string().describe("Exact symbol name, e.g. 'HybridRetriever'. Case-sensitive."),
    },
  } as any, async (p: any) => {
    const symbol = String(p.symbol ?? "").trim();
    return fromIndex("find-symbol-definition", { symbol }, async (context) => {
      if (!symbol) throw new Error("no symbol given.");
      const lspHits = await withLsp(context, f => f.definition(symbol));
      if (lspHits) {
        return lspHits.length
          ? lspHits.map(h => renderLspHit(context, h, symbol, "definition")).join("\n\n")
          : `No definition found for '${symbol}' (language server).`;
      }
      const defs = context.findSymbolDefinitions(symbol, 5);
      return defs.length
        ? defs.map(c => renderDefinition(c)).join("\n\n")
        : `No definition found for '${symbol}'. The name must match the declared identifier exactly (case-sensitive) — try codebase-retrieval for fuzzy lookup.`;
    });
  });

  server.registerTool("find-symbol-references", {
    description: "Find every place a symbol/identifier is USED (exact word-boundary match, case-sensitive). Use to trace callers, check impact of a change, or find usage examples. Uses a language server when one is installed (compiler-accurate, marked LSP); otherwise the AST index.",
    inputSchema: {
      symbol: z.string().describe("Exact identifier to look up, e.g. 'vectorSearch'."),
      path: z.string().optional().describe("Optional: restrict to one indexed file path."),
    },
  } as any, async (p: any) => {
    const symbol = String(p.symbol ?? "").trim();
    return fromIndex("find-symbol-references", { symbol, path: p.path }, async (context) => {
      if (!symbol) throw new Error("no symbol given.");
      // Path-filtered lookups stay on the index: LSP results are workspace-wide.
      if (!p.path) {
        const lspHits = await withLsp(context, f => f.references(symbol, 12));
        if (lspHits) {
          return lspHits.length
            ? lspHits.map(h => renderLspHit(context, h, symbol, "reference")).join("\n")
            : `No references to '${symbol}' found (language server).`;
        }
      }
      const refs = context.findSymbolReferences(symbol, p.path ? String(p.path) : undefined, 12);
      return refs.length
        ? refs.map(c => renderReference(c, symbol)).join("\n")
        : `No references to '${symbol}' found${p.path ? ` in ${p.path}` : ""} (exact, case-sensitive match).`;
    });
  });

  server.registerTool("repo-map", {
    description: "Get a compact structural map of the indexed codebase: files with their declared symbols (classes, functions, types) and line ranges, ranked by structure density. Use this FIRST for broad questions (architecture, overview, 'how is this organized') — it costs a few thousand tokens instead of dozens of retrieval calls, and tells you exactly which files and symbols to read or search next. Supports an optional path prefix to scope the map to a subtree.",
    inputSchema: {
      pathPrefix: z.string().optional().describe("Optional: restrict the map to files under this path prefix (e.g. 'src/core/')."),
      maxChars: z.number().optional().describe("Optional character budget for the map (default 4000)."),
    },
  } as any, (p: any) => {
    const prefix = p.pathPrefix ? String(p.pathPrefix) : undefined;
    const maxChars = p.maxChars ? Math.max(200, Math.min(20000, Number(p.maxChars))) : undefined;
    return fromIndex("repo-map", { pathPrefix: prefix, maxChars }, (context) =>
      buildRepoMap(context.getStore(), { pathPrefix: prefix, maxChars })
        || (prefix ? `No indexed files under '${prefix}'.` : "No declared symbols in the indexed files."));
  });

  server.registerTool("index-status", {
    description: "Report index health: whether the index is complete (state, failedFiles and why), chunk count, indexed file count, search mode (hybrid vs keyword-only), and embedding model.",
    inputSchema: {},
  } as any, async () => {
    try {
      audit("index-status", {});
      const report = await read((context) => {
        const status = context.getStatus();
        const { state, failedFiles, reason, progress } = context.getIndexHealth();
        const message = indexGap(context, opts.willIndex);
        // Keyword search somebody chose needs no way out of it.
        const searchModeNote = opts.searchModeNote?.()
          ?? (context.getStore().isKeywordFallback() && SqliteStore.sqliteVecResolvable() ? semanticSearchHint() : undefined);
        return {
          ...status, ...(searchModeNote ? { searchModeNote } : {}), chunks: context.getChunkCount(),
          state, failedFiles, ...(reason ? { failedReason: reason } : {}), ...(progress ? { progress } : {}),
          ...(message ? { message } : {}),
        };
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(report, null, 2) }] };
    } catch (e: any) { return { content: [{ type: "text" as const, text: `Error: ${e.message}` }], isError: true }; }
  });

  // ─── session memory ────────────────────────────────────────────────────────
  // Durable cross-session memory, stored locally beside the index. These tools
  // make the memory layer available to ANY MCP client — Claude Code, Cursor,
  // CI bots — not just the built-in agent.

  server.registerTool("memory_remember", {
    description: "Persist a durable memory for future sessions (e.g. 'auth middleware lives in src/auth/jwt.ts', 'the team prefers pnpm'). Kind: codebase_insight (default for learned facts), preference (user-stated), fact, conversation_summary. Pass supersedes (a memory id) when this memory REPLACES an older one — the old memory stops being recalled.",
    inputSchema: {
      content: z.string().describe("The memory, one self-contained sentence."),
      kind: z.enum(["fact", "preference", "codebase_insight", "conversation_summary"]).optional().describe("Memory kind (default: codebase_insight)"),
      tags: z.array(z.string()).optional().describe("Optional lookup tags"),
      supersedes: z.string().optional().describe("Id (or exact content) of an older memory this one replaces"),
    },
  } as any, async (p: any) => {
    try {
      const content = String(p.content ?? "").trim();
      if (!memory) return { content: [{ type: "text" as const, text: "Error: memory store unavailable." }], isError: true };
      if (content.length < 5 || content.length > 500) {
        return { content: [{ type: "text" as const, text: "Error: memory must be one sentence between 5 and 500 characters." }], isError: true };
      }
      if (looksLikeSecret(content)) {
        return { content: [{ type: "text" as const, text: "Error: this looks like a secret (API key, token, credential) — memories never store secrets." }], isError: true };
      }
      const kind = (p.kind ?? "codebase_insight") as MemoryKind;
      audit("memory_remember", { kind, supersedes: p.supersedes ?? undefined });
      const entry = memory.add({
        kind,
        content,
        source: "mcp",
        tags: Array.isArray(p.tags) ? p.tags.slice(0, 5).map(String) : memoryTags(content),
        ...(p.supersedes ? { supersedes: String(p.supersedes) } : {}),
      });
      const replaced = entry.supersedes ? ` (supersedes ${entry.supersedes})` : "";
      return { content: [{ type: "text" as const, text: `Remembered ${entry.id}${replaced}: [${entry.kind}] ${entry.content}` }] };
    } catch (e: any) { return { content: [{ type: "text" as const, text: `Error: ${e.message}` }], isError: true }; }
  });

  server.registerTool("memory_recall", {
    description: "Recall durable memories relevant to a query — hybrid lexical + semantic retrieval over what was remembered in prior sessions. Memories may be stale: verify against the current code before relying on them.",
    inputSchema: {
      query: z.string().describe("What to recall, e.g. 'how is auth done'"),
      top_k: z.number().optional().describe("Max memories to return (default 5)"),
    },
  } as any, async (p: any) => {
    try {
      if (!memory) return { content: [{ type: "text" as const, text: "Error: memory store unavailable." }], isError: true };
      const query = String(p.query ?? "").trim();
      if (!query) return { content: [{ type: "text" as const, text: "No query given." }], isError: true };
      audit("memory_recall", { query });
      const topK = Math.max(1, Math.min(20, Number(p.top_k) || 5));
      const hits = await memory.recall(query, topK);
      if (!hits.length) return { content: [{ type: "text" as const, text: "No relevant memories." }] };
      const lines = hits.map(e => {
        const date = new Date(e.createdAt).toISOString().slice(0, 10);
        return `- [${e.kind}] ${e.content} (remembered ${date}, id ${e.id})`;
      });
      return { content: [{ type: "text" as const, text: `## Remembered (may be stale — verify against current code)\n${lines.join("\n")}` }] };
    } catch (e: any) { return { content: [{ type: "text" as const, text: `Error: ${e.message}` }], isError: true }; }
  });

  server.registerTool("memory_forget", {
    description: "Delete a durable memory by id (ids come from memory_recall or memory_remember). Use when a memory is wrong or no longer relevant.",
    inputSchema: {
      id: z.string().describe("Memory id, e.g. 'mem_abc123_x9'"),
    },
  } as any, async (p: any) => {
    try {
      if (!memory) return { content: [{ type: "text" as const, text: "Error: memory store unavailable." }], isError: true };
      const id = String(p.id ?? "").trim();
      audit("memory_forget", { id });
      const ok = memory.forget(id);
      return { content: [{ type: "text" as const, text: ok ? `Forgot ${id}.` : `No memory with id ${id}.` }], ...(ok ? {} : { isError: true }) };
    } catch (e: any) { return { content: [{ type: "text" as const, text: `Error: ${e.message}` }], isError: true }; }
  });

  return server;
}

export interface HttpTransportOptions {
  port: number;
  /** Bind host. Default 127.0.0.1 — loopback-only unless explicitly widened. */
  host?: string;
  /** When set, requests must carry `Authorization: Bearer <token>`. */
  authToken?: string;
}

export interface RunMCPServerOptions {
  /** Keep the index live by watching the workspace. Defaults to true. */
  watch?: boolean;
  /** Serve over Streamable HTTP instead of stdio (e.g. a shared team endpoint). */
  http?: HttpTransportOptions;
  /** Audit every tool invocation to the workspace audit log. */
  audit?: AuditLogger;
  /** The configuration for an index that another process rebuilt while this
   *  server was running. Default: the one the server started with. */
  reload?: () => OpenContextConfig;
}

/** Browsers send Origin with every POST; MCP clients send none. A website can
 *  point its own hostname at 127.0.0.1 and then talk to a server here, which
 *  without a token would hand it the code. */
function fromThisMachine(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/** Tool arguments are a sentence or a path. Reading a body of any size would let
 *  one client use up the memory of a server that a team shares. */
const MAX_REQUEST_BYTES = 1024 * 1024;

/** Serve MCP over Streamable HTTP. Takes a server FACTORY: in stateless mode
 *  every request gets a fresh transport+server pair (the SDK's documented
 *  pattern — sharing one transport across clients corrupts the handshake).
 *  Tool registration is cheap; the heavy state (the index) lives in the shared
 *  OpenContext the factory closes over. Exported for tests. */
export async function startHttpServer(serverFactory: () => Promise<McpServer>, opts: HttpTransportOptions, diagnosticsOrLog: Diagnostics | ((message: string) => void)): Promise<http.Server> {
  const diagnostics: Diagnostics = typeof diagnosticsOrLog === "function"
    ? { info: diagnosticsOrLog, warn: diagnosticsOrLog, error: diagnosticsOrLog, debug: diagnosticsOrLog, progress: diagnosticsOrLog }
    : diagnosticsOrLog;
  // Lazy import: stdio users never pay for the HTTP transport.
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");

  const httpServer = http.createServer(async (req, res) => {
    try {
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (opts.authToken) {
        const header = req.headers.authorization ?? "";
        if (header !== `Bearer ${opts.authToken}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
      }
      if (!opts.authToken && !fromThisMachine(req.headers.origin)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Origin not allowed" }));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_REQUEST_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify({ error: "Request too large" }));
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      const server = await serverFactory();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e: any) {
      diagnostics.error(`http error: ${e?.message ?? e}`);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal error" }));
      } else {
        res.end();
      }
    }
  });

  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(opts.port, host, () => resolve());
  });
  diagnostics.info(`listening on http://${host}:${opts.port} (Streamable HTTP)${opts.authToken ? " — bearer auth required" : ""}`);
  return httpServer;
}

/**
 * The provider that can move this workspace's keyword index up to semantic
 * search, or null when the index does not need it. Loading a local model for
 * the first time downloads it, which can outlast a client's patience with a
 * server that has not answered yet, so runMCPServer serves the keyword index
 * first and only then finds out whether the provider works.
 */
function semanticUpgrade(config: OpenContextConfig): EmbeddingProvider | null {
  if (config.onMismatch !== "verify" || config.keywordOnly || config.embedding.provider === "none") return null;
  const existing = readStoreIdentity(config.storePath || defaultStorePath(config.workspaceRoot));
  if (!existing || existing.hasVectors || !(existing.populated || existing.run)) return null;
  // A provider the policy forbids must not see anything, memories included.
  // OpenContext.create says so and stops the server.
  const policy = config.policy === false ? undefined : config.policy ?? loadPolicy(config.workspaceRoot);
  if (checkEmbeddingPolicy(policy, config.embedding.provider)) return null;
  return config.embedder ?? createEmbeddingProvider(config.embedding);
}

/**
 * Calls `done` when the client has closed our stdin, which is how it stops a
 * stdio server, and has its answers. Without this every closed editor window
 * leaves a server behind that watches the workspace.
 */
function whenClientLeaves(transport: StdioServerTransport, done: () => void): void {
  const unanswered = new Set<string | number>();
  let left = false;
  const receive = transport.onmessage;
  transport.onmessage = (message) => {
    if ("method" in message && "id" in message) unanswered.add(message.id);
    receive?.(message);
  };
  const send = transport.send.bind(transport);
  transport.send = async (message) => {
    await send(message);
    if (!("method" in message) && message.id !== undefined) unanswered.delete(message.id);
    if (left && !unanswered.size) done();
  };
  process.stdin.once("end", () => {
    left = true;
    if (!unanswered.size) done();
    else setTimeout(done, 10_000).unref(); // a cancelled request gets no answer
  });
}

export async function runMCPServer(config: OpenContextConfig, opts: RunMCPServerOptions = {}): Promise<void> {
  const diagnostics = createMcpStderrDiagnostics();
  const upgrade = semanticUpgrade(config);
  let searchModeNote: string | undefined;
  let live = config;
  let closed = false;
  /** Pending while the index is being reopened. */
  let reopening: Promise<OpenContext> | null = null;
  /** Why there is no index to answer from. */
  let missing: Error | undefined;

  // An index that another process is building for other settings than ours
  // cannot be opened yet. The client must not wait for that: it would give up.
  let opening!: Promise<OpenContext>;
  const blocked = new Promise<undefined>((resolve) => {
    const onWait = (run: IndexRun): void => {
      config.onWait?.(run);
      missing = new Error(
        `The index is still being built by ${describeRun(run)}, for other settings than this server has. It is built again for this server after that. Try again shortly. ` +
        "This does not mean the code does not exist: read or search the files directly.",
      );
      resolve(undefined);
    };
    const embedding: OpenContextConfig["embedding"] = { ...config.embedding, provider: "none", model: "none" };
    opening = OpenContext.create(upgrade
      ? { ...config, embedding, embedder: createEmbeddingProvider(embedding), keywordOnly: "fallback", onMismatch: "refuse" }
      : { ...config, onWait });
  });
  let ctx = await Promise.race([opening, blocked]);

  const current = (): OpenContext | Promise<OpenContext> => {
    if (!ctx) throw missing;
    const store = ctx.getStore();
    if (!reopening && !closed && store.wasReplaced() && !store.isReplacementUnfinished()) {
      reopening = adopt().finally(() => { reopening = null; });
    }
    return reopening ?? ctx;
  };

  // One memory store for the whole server lifecycle — shared across HTTP's
  // stateless per-request servers, so remembered facts survive requests.
  const memory = new SessionMemory({
    storePath: config.storePath || defaultStorePath(config.workspaceRoot),
    embedder: upgrade ?? ctx?.getEmbedder(),
  });

  /** What still reads from an index. */
  const calls = new WeakMap<OpenContext, Set<Promise<unknown>>>();
  const onRead = (context: OpenContext, call: Promise<unknown>): void => {
    const running = calls.get(context) ?? new Set();
    calls.set(context, running.add(call));
    void call.catch(() => {}).finally(() => running.delete(call));
  };
  const closeWhenRead = async (context: OpenContext): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve)); // for a call that has just been given it
    await Promise.allSettled(calls.get(context) ?? []);
    context.close();
  };

  const serverOpts: CreateMCPServerOptions = { audit: opts.audit, memory, searchModeNote: () => searchModeNote, willIndex: true, onRead };

  let httpServer: http.Server | null = null;
  let watcher: FileWatcher | null = null;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    try { await watcher?.stop(); } catch {}
    try { httpServer?.close(); } catch {}
    ctx?.close();
    process.exit(0);
  };

  // Connect before indexing so the MCP initialize handshake isn't blocked by a
  // potentially slow first index. stdout is the protocol channel — all logs go to stderr.
  if (opts.http) {
    httpServer = await startHttpServer(() => createMCPServer(current, serverOpts), opts.http, diagnostics);
  } else {
    const server = await createMCPServer(current, serverOpts);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    whenClientLeaves(transport, () => void shutdown());
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Mode is known as soon as the store opened — warn now, not only after a
  // successful index (the initial index can fail while degraded search keeps
  // serving, and that path used to skip the warning entirely). Keyword search
  // that was chosen, or that runs for want of a provider, is not a fault.
  const warnIfDegraded = (opened: OpenContext): void => {
    const status = opened.getStatus();
    if (status.searchMode === "keyword-only" && status.degradedKind !== "keyword_only") {
      diagnostics.warn(`WARNING: sqlite-vec unavailable — running keyword-only (BM25) search without semantic ranking. ${status.degradedReason ?? ""}`);
    }
  };

  /** Go on with this index instead of the one that is open. */
  const switchTo = (opened: OpenContext, itsConfig: OpenContextConfig): void => {
    const old = ctx, oldWatcher = watcher;
    ctx = opened;
    live = itsConfig;
    watcher = null;
    searchModeNote = undefined;
    if (old) void Promise.resolve(oldWatcher?.stop()).catch(() => {}).then(() => closeWhenRead(old));
  };

  /** Bring the index up to date and keep it live. */
  const goLive = async (): Promise<void> => {
    const mine = ctx!;
    try {
      const { result, watcher: w } = await liveIndex(mine, live, {
        watch: opts.watch ?? true,
        onWatching: (started) => { if (mine === ctx) watcher = started; },
        onReindex: (r) => diagnostics.info(`reindexed: +${r.newlyIndexed.length} ~${r.removed.length} removed (${r.duration}ms)${r.failed?.length ? ` — ${r.failed.length} FAILED to embed (will retry next index): ${r.failedReason ?? ""}` : ""}`),
        onError: (e) => {
          if (closed || mine !== ctx) return;
          diagnostics.error(`watch error: ${e.message}`);
          void Promise.resolve().then(current).catch(() => {}); // the next tool call says why
        },
      });
      if (mine !== ctx) { await w?.stop(); return; }
      const mode = mine.getStatus().searchMode === "hybrid" ? "hybrid search" : "keyword search";
      diagnostics.info(`index ready: ${mine.getChunkCount()} chunks across ${result.newlyIndexed.length + result.alreadyIndexed.length} files, ${mode}${w?.isPolling ? "; polling for changes" : w ? "; watching for changes" : ""}`);
      if (result.failed?.length) diagnostics.warn(`WARNING: ${result.failed.length} file(s) failed to embed — they will be retried on the next index. ${result.failedReason ?? ""}`);
    } catch (e) {
      // Closing an index stops the run on it, which is no failure to report.
      if (!closed && mine === ctx) throw e;
    }
  };
  const report = (e: unknown): void => { if (!closed) diagnostics.error(`initial index failed: ${errText(e)}`); };

  /** Go on with the index that another process, such as `oce index`, has put
   *  in place of ours. Until it opens, tool calls wait and get its error. */
  const adopt = async (): Promise<OpenContext> => {
    const next = opts.reload?.() ?? { ...config, onMismatch: "refuse" as const };
    const opened = await OpenContext.create(next);
    if (closed) { opened.close(); return opened; }
    diagnostics.info("the index was rebuilt by another process; using the new one");
    switchTo(opened, next);
    void goLive().catch(report);
    return opened;
  };

  /** Replace the keyword index with a semantic one, once the provider works. */
  const moveUp = async (from: OpenContext, embedder: EmbeddingProvider): Promise<void> => {
    const { provider } = config.embedding;
    // "explicit" once somebody has asked for keyword search: then it stays.
    const reason = () => from.getStore().getMetaValue("keyword_only");
    const before = reason();
    try {
      await testEmbedding(embedder);
    } catch (e) {
      searchModeNote = `${provider} embeddings are not working, so search stays keyword-only. ${errText(e)}`;
      diagnostics.warn(searchModeNote);
      return;
    }
    // The first test downloads the model, which can take minutes. Whoever has
    // built another index in that time has decided the matter.
    if (closed || ctx !== from || from.getStore().wasReplaced() || reason() !== before) return;
    diagnostics.info(`moving to semantic search with ${provider} embeddings; the index is rebuilt once`);
    // Tool calls keep the old index until this one is open, because it may
    // have to wait for a run of another process.
    const next: OpenContextConfig = { ...config, embedder, onMismatch: "upgrade" };
    let opened: OpenContext;
    try {
      opened = await OpenContext.create(next);
    } catch (e) {
      if (e instanceof IndexMismatchError) return; // somebody was faster
      throw e;
    }
    if (closed || ctx !== from) { opened.close(); return; }
    switchTo(opened, { ...next, onMismatch: "verify" });
    await goLive();
  };

  /** Wait for the other process, now that the client has its answer. */
  const openLate = async (): Promise<void> => {
    try {
      const opened = await opening;
      if (closed) { opened.close(); return; }
      switchTo(opened, config);
    } catch (e) {
      missing = e instanceof Error ? e : new Error(errText(e));
      throw e;
    }
  };

  // Without blocking startup.
  void (async () => {
    if (!ctx) await openLate();
    const first = ctx;
    if (closed || !first) return;
    warnIfDegraded(first);
    await goLive();
    if (upgrade && ctx === first) await moveUp(first, upgrade);
  })().catch(report);
}
