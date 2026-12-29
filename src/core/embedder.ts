import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRequire } from "module";
import OpenAI from "openai";
import { ollamaServer } from "./ollama";
import { EmbeddingConfig } from "./types";
import { errText } from "./log";

export type EmbeddingInputType = "document" | "query";

export interface EmbeddingProvider {
  embed(texts: string[], inputType?: EmbeddingInputType): Promise<number[][]>;
  getDimension(): number;
  getModel(): string;
}

interface RetryOptions { maxAttempts: number; baseDelayMs: number; maxDelayMs: number; giveUp?: (err: unknown) => boolean; }
const DEFAULT_RETRY: RetryOptions = { maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 15000 };
const VOYAGE_MAX_BATCH_CHARS = 100_000;
/** Hard ceiling on any single embedding HTTP round-trip — a hung socket must
 *  not stall an index run forever. */
const HTTP_TIMEOUT_MS = 60_000;

function shouldRetryStatus(status: number | undefined): boolean {
  return status === 408 || status === 425 || status === 429 || (status !== undefined && status >= 500);
}

async function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

/** Parse a Retry-After header (delta-seconds or HTTP-date) into ms, capped. */
export function parseRetryAfterMs(value: string | null | undefined, capMs = 60_000): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.min(capMs, Math.max(0, secs * 1000));
  const at = Date.parse(value);
  if (!Number.isNaN(at)) return Math.min(capMs, Math.max(0, at - Date.now()));
  return undefined;
}

async function retry<T>(label: string, fn: () => Promise<T>, opts: RetryOptions = DEFAULT_RETRY): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    try { return await fn(); }
    catch (err: any) {
      lastErr = err;
      const status: number | undefined = err?.status ?? err?.response?.status;
      const retryable = (status === undefined || shouldRetryStatus(status)) && !opts.giveUp?.(err);
      if (!retryable || attempt === opts.maxAttempts) break;
      const jitter = Math.random() * 0.3 + 0.85;
      let delay = Math.min(opts.maxDelayMs, opts.baseDelayMs * Math.pow(2, attempt - 1)) * jitter;
      // A server-provided Retry-After overrides our backoff — it knows.
      const retryAfter: number | undefined = err?.retryAfterMs;
      if (retryAfter !== undefined) delay = Math.max(delay, retryAfter);
      await sleep(delay);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${label}: ${String(lastErr)}`);
}

export function chunkTextsByBatchBudget(texts: string[], maxItems: number, maxBatchChars: number): string[][] {
  const batches: string[][] = [];
  const itemLimit = Math.max(1, maxItems);
  const charLimit = Math.max(1, maxBatchChars);
  let current: string[] = [];
  let currentChars = 0;

  for (const text of texts) {
    const chars = text.length;
    if (current.length > 0 && (current.length >= itemLimit || currentChars + chars > charLimit)) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(text);
    currentChars += chars;
    if (current.length >= itemLimit) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
  }
  if (current.length) batches.push(current);
  return batches;
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  private _client: OpenAI | null = null;
  private _apiKey: string;
  private _baseUrl: string | undefined;
  private model: string;
  private dimension: number;
  private batchSize: number;

  constructor(config: EmbeddingConfig) {
    this._apiKey = config.apiKey || process.env.OPENAI_API_KEY || "";
    this._baseUrl = config.baseUrl;
    this.model = config.model || "text-embedding-3-small";
    this.dimension = config.dimension || 1536;
    this.batchSize = config.batchSize || 100;
  }

  private getClient(): OpenAI {
    if (!this._client) {
      if (!this._apiKey) throw new Error("OPENAI_API_KEY is required. Set it via environment variable or config.");
      this._client = new OpenAI({ apiKey: this._apiKey, baseURL: this._baseUrl, maxRetries: 0, timeout: HTTP_TIMEOUT_MS });
    }
    return this._client;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if(savedInference())requireLocalEmbeddings("openai",this.model);
    const client = this.getClient();
    const out: number[][] = [];
    // text-embedding-3 rejects inputs over 8192 tokens (~32k chars); the
    // chunker's 80k-char window exceeds that on dense files, and one oversized
    // chunk failed its whole file out of the index. Embed the head of the
    // chunk — full contents stay stored and searchable; only the vector is
    // bounded. Code files front-load their signal (imports, signatures).
    // Code runs ~2.5-3 chars/token (not prose's 4), so 16k chars stays under
    // the 8192-token ceiling even for symbol-dense files.
    const MAX_EMBED_CHARS = 16_000;
    const bounded = texts.map(t => (t.length > MAX_EMBED_CHARS ? t.slice(0, MAX_EMBED_CHARS) : t));
    for (let i = 0; i < bounded.length; i += this.batchSize) {
      const batch = bounded.slice(i, i + this.batchSize);
      const resp = await retry("openai.embeddings", () => client.embeddings.create({ model: this.model, input: batch, dimensions: this.dimension }));
      const sorted = [...resp.data].sort((a, b) => a.index - b.index).map(d => d.embedding);
      out.push(...sorted);
    }
    return out;
  }

  getDimension(): number { return this.dimension; }
  getModel(): string { return this.model; }
}

class HTTPError extends Error {
  constructor(public status: number, public body: string, msg: string) { super(msg); }
}

/**
 * True when an embedding failure is an authentication/authorization problem
 * (bad or missing API key). These are config errors: every subsequent batch
 * would fail identically, so indexing should abort immediately with a clear
 * message instead of "resiliently" burning through hundreds of doomed batches.
 */
export function isAuthError(err: unknown): boolean {
  const status = (err as any)?.status ?? (err as any)?.response?.status;
  // A present numeric status is authoritative: a 500 whose body happens to
  // echo "HTTP 401" (gateway error pages do this) must NOT classify as auth.
  if (typeof status === "number") return status === 401 || status === 403;
  const msg = err instanceof Error ? err.message : String(err);
  // Matches the providers' real missing-key messages: "VOYAGE_API_KEY is
  // required...", "OPENAI_API_KEY is required..." (underscore), and any
  // future "API key is required" phrasing (space).
  return /HTTP 40[13]\b/.test(msg) || /API[_ ]?KEY is required/i.test(msg);
}

import { requireLocalEmbeddings, savedInference } from "./inference-policy";
async function postJSON(url: string, headers: Record<string, string>, body: unknown): Promise<any> {
  const resp = await fetch(url, {
    redirect: "error",
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const text = await resp.text();
    const err: any = new HTTPError(resp.status, text, `HTTP ${resp.status}: ${text.slice(0, 500)}`);
    err.retryAfterMs = parseRetryAfterMs(resp.headers.get("retry-after"));
    throw err;
  }
  return resp.json();
}

export class VoyageEmbeddingProvider implements EmbeddingProvider {
  private apiKey: string; private model: string; private dimension: number; private batchSize: number; private baseUrl: string;

  constructor(config: EmbeddingConfig) {
    this.apiKey = config.apiKey || process.env.VOYAGE_API_KEY || "";
    this.model = config.model || "voyage-code-3";
    this.dimension = config.dimension || 1024;
    this.batchSize = config.batchSize || 32;
    this.baseUrl = (config.baseUrl || "https://api.voyageai.com/v1").replace(/\/$/, "");
  }

  async embed(texts: string[], inputType: EmbeddingInputType = "document"): Promise<number[][]> {
    if(savedInference())requireLocalEmbeddings("voyage",this.model);
    if (!this.apiKey) throw new Error("VOYAGE_API_KEY is required. Set it via environment variable or config.");
    const out: number[][] = [];
    for (const batch of chunkTextsByBatchBudget(texts, this.batchSize, VOYAGE_MAX_BATCH_CHARS)) {
      const json: any = await retry("voyage.embeddings", () => postJSON(
        `${this.baseUrl}/embeddings`,
        { Authorization: `Bearer ${this.apiKey}` },
        { model: this.model, input: batch, input_type: inputType },
      ));
      const sorted = [...json.data].sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding);
      out.push(...sorted);
    }
    return out;
  }

  getDimension(): number { return this.dimension; }
  getModel(): string { return this.model; }
}

/** Nothing listens at the address. fetch() hides the reason in `cause`. */
function isRefused(err: any): boolean {
  return (err?.cause?.code ?? err?.code) === "ECONNREFUSED";
}

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  private baseUrl: string; private model: string; private dimension: number; private batchSize: number;

  constructor(config: EmbeddingConfig) {
    this.baseUrl = ollamaServer(config.baseUrl);
    this.model = config.model || "nomic-embed-text";
    this.dimension = config.dimension ?? 768;
    this.batchSize = config.batchSize || 64;
  }

  async embed(texts: string[], inputType: EmbeddingInputType = "document"): Promise<number[][]> {
    if(savedInference())requireLocalEmbeddings("ollama",this.model,this.baseUrl);
    // An index run can wait for Ollama to restart. A search has its keyword
    // results ready, so it should not wait for a server that is not running.
    const retries = inputType === "query" ? { ...DEFAULT_RETRY, giveUp: isRefused } : DEFAULT_RETRY;
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const json: any = await retry("ollama.embed", () => postJSON(
        `${this.baseUrl}/api/embed`,
        {},
        { model: this.model, input: batch },
      ), retries).catch(err => {
        if (isRefused(err)) throw new Error(`Ollama is not running at ${this.baseUrl}`, { cause: err });
        if (err instanceof HTTPError && err.status === 404 && /model/i.test(err.message)) throw new Error(`Ollama does not have the model ${this.model}. Run "ollama pull ${this.model}"`, { cause: err });
        throw err;
      });
      if (!Array.isArray(json.embeddings)) throw new Error("Ollama: unexpected response shape (missing embeddings[])");
      out.push(...json.embeddings);
      if (!this.dimension) this.dimension = out[0]?.length ?? 0;
    }
    return out;
  }

  getDimension(): number { return this.dimension; }
  getModel(): string { return this.model; }
}

// --- Fully-local, in-process embeddings (zero API key, zero server) ---

/** Built via `.join` so bundlers (esbuild in the extension) treat it as a
 *  dynamic, unresolved specifier — the dependency is optional and absent in
 *  most installs, and a literal string fails the bundle at build time. */
const TRANSFORMERS_PKG = ["@huggingface", "transformers"].join("/");

/** Loader seam so tests can stub the optional dependency. */
let transformersLoader: () => Promise<any> = () => import(TRANSFORMERS_PKG);
export function __setTransformersLoaderForTests(loader: (() => Promise<any>) | null): void {
  transformersLoader = loader ?? (() => import(TRANSFORMERS_PKG));
}

/** Seam so tests can run with and without the optional dependency. */
let installedForTests: boolean | null = null;
export function __setTransformersInstalledForTests(installed: boolean | null): void {
  installedForTests = installed;
}

/** Whether the optional package resolves from where this code runs, which is
 *  what loading it will do. Resolution only: loading takes a second. */
export function localEmbeddingsInstalled(): boolean {
  if (installedForTests !== null) return installedForTests;
  try { createRequire(__filename).resolve(TRANSFORMERS_PKG); return true; } catch { return false; }
}

/**
 * The commands that put @huggingface/transformers where this copy of oce can
 * resolve it, and that run oce afterwards. Node looks in the node_modules
 * folders above this file, so the answer depends on how oce was installed, not
 * on where the user is.
 */
export function transformersInstall(packageRoot = path.resolve(__dirname, "..", "..")): { command: string; oce: string } {
  const at = packageRoot.lastIndexOf(path.join("node_modules", "@dhaxor", "open-context"));
  // Not installed from npm: a checkout, or the VS Code extension's bundle.
  if (at < 0) return { command: `npm install ${TRANSFORMERS_PKG}`, oce: "oce" };
  const root = path.resolve(packageRoot.slice(0, at));
  // npx, bunx and pnpm dlx keep the packages of each command line in a folder of
  // their own, so nothing installed later reaches this one. A global install lasts.
  if (/[\\/](?:_npx|bunx-[^\\/]+|dlx)[\\/]/.test(root + path.sep)) return { command: `npm install -g @dhaxor/open-context ${TRANSFORMERS_PKG}`, oce: "oce" };
  // pnpm 11 does the same with each global package, in its store. A comma puts
  // two together. PowerShell needs the quotes.
  if (/[\\/]links[\\/]@dhaxor[\\/]open-context[\\/]/.test(root)) return { command: `pnpm add -g "@dhaxor/open-context,${TRANSFORMERS_PKG}"`, oce: "oce" };
  // pnpm keeps packages in node_modules/.pnpm of a project or of its global
  // folder, and what npm installs elsewhere cannot be reached from there.
  const pnpm = /^(.*?)[\\/](?:node_modules[\\/])?\.pnpm(?:[\\/]|$)/.exec(root)?.[1];
  if (pnpm) {
    if (/[\\/]global[\\/]\d+$/.test(pnpm)) return { command: `pnpm add -g ${TRANSFORMERS_PKG}`, oce: "oce" };
    return { command: pnpm === process.cwd() ? `pnpm add ${TRANSFORMERS_PKG}` : `pnpm add --dir "${pnpm}" ${TRANSFORMERS_PKG}`, oce: "pnpm exec oce" };
  }
  if (/[\\/]\.bun[\\/]install[\\/]global$/.test(root)) return { command: `bun add -g ${TRANSFORMERS_PKG}`, oce: "oce" };
  if (/[\\/]yarn[\\/](data[\\/])?global$/i.test(root)) return { command: `yarn global add ${TRANSFORMERS_PKG}`, oce: "oce" };
  // A project has a package.json beside node_modules; npm's global folder has none.
  if (!fs.existsSync(path.join(root, "package.json"))) return { command: `npm install -g ${TRANSFORMERS_PKG}`, oce: "oce" };
  const here = root === process.cwd();
  const has = (lock: string) => fs.existsSync(path.join(root, lock));
  if (has("bun.lock") || has("bun.lockb")) return { command: `bun add ${here ? "" : `--cwd "${root}" `}${TRANSFORMERS_PKG}`, oce: "npx oce" };
  if (has("yarn.lock")) return { command: `yarn ${here ? "" : `--cwd "${root}" `}add ${TRANSFORMERS_PKG}`, oce: "npx oce" };
  return { command: `npm install ${here ? "" : `--prefix "${root}" `}${TRANSFORMERS_PKG}`, oce: "npx oce" };
}

/** Room the package takes with its dependencies. onnxruntime-node adds CUDA
 *  libraries on x64 Linux. Measured with version 4.3.1. */
export function transformersInstallSize(): string {
  return process.platform === "linux" && process.arch === "x64" ? "740 MB" : "500 MB";
}

/** How to go from keyword search to semantic search, as one sentence. */
export function semanticSearchHint(): string {
  const { command, oce } = transformersInstall();
  if (localEmbeddingsInstalled()) return `Semantic search is installed. To use it here, run '${oce} index'.`;
  return `To add semantic search (a ${transformersInstallSize()} install), run '${command}', then '${oce} index'.`;
}

/** Shared entry to the optional @huggingface/transformers module (embeddings
 *  AND the local reranker use it) with one actionable error message. */
export async function loadTransformersModule(feature: string): Promise<any> {
  try {
    return await transformersLoader();
  } catch (err) {
    if (localEmbeddingsInstalled()) {
      // Telling someone to install what they already have sends them in circles.
      throw new Error(`${feature} could not load '@huggingface/transformers': ${errText(err)}. Reinstall it with: ${transformersInstall().command}`);
    }
    throw new Error(
      `${feature} needs the optional dependency '@huggingface/transformers'. ` +
      `Install it with: ${transformersInstall().command} ` +
      `(about ${transformersInstallSize()}; the first run downloads the model to ${localModelCacheDir()}, offline afterwards).`,
    );
  }
}

/** Where downloaded ONNX models live. Override with OCE_MODEL_DIR. */
export function localModelCacheDir(): string {
  return process.env.OCE_MODEL_DIR || path.join(os.homedir(), ".open-context", "models");
}

/**
 * In-process embeddings via @huggingface/transformers (ONNX Runtime).
 * The model downloads once into localModelCacheDir() and runs offline after
 * that — "no code leaves your machine" with no Ollama install required.
 *
 * The dependency is an optional peer (hundreds of MB with onnxruntime), so it is
 * imported lazily and a missing install produces one actionable error instead
 * of a resolve crash at require time.
 */
export class LocalEmbeddingProvider implements EmbeddingProvider {
  private pipePromise: Promise<any> | null = null;
  private offline:boolean;
  private model: string;
  private dimension: number;
  private batchSize: number;

  constructor(config: EmbeddingConfig) {
    this.offline = !!config.offline || !!savedInference();
    this.model = config.model || "Xenova/all-MiniLM-L6-v2";
    this.dimension = config.dimension ?? 384;
    this.batchSize = config.batchSize || 16;
  }

  private getPipe(): Promise<any> {
    if (!this.pipePromise) {
      this.pipePromise = (async () => {
        const transformers = await loadTransformersModule("The local embedding provider");
        if (transformers.env) transformers.env.cacheDir = localModelCacheDir();
        // q8 quantization: ~4x smaller download, near-identical retrieval quality.
        try {
          return await transformers.pipeline("feature-extraction", this.model, { dtype: "q8", ...(this.offline ? {local_files_only:true} : {}) });
        } catch (err) {
          const msg = String((err as any)?.message ?? err);
          if (/\b401\b|unauthorized|gated|access/i.test(msg)) {
            throw new Error(
              `Model '${this.model}' refused the download (gated on Hugging Face). ` +
              "Request access at huggingface.co/" + this.model + ", or switch to the " +
              "ungated default: oce setup --embeddings local (all-MiniLM-L6-v2).",
            );
          }
          throw err;
        }
      })();
      // A failed load must be retryable (e.g. user installs the package mid-session).
      this.pipePromise.catch(() => { this.pipePromise = null; });
    }
    return this.pipePromise;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const pipe = await this.getPipe();
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const res = await pipe(batch, { pooling: "mean", normalize: true });
      const vectors: number[][] = typeof res.tolist === "function" ? res.tolist() : res;
      out.push(...vectors);
      if (!this.dimension) this.dimension = out[0]?.length ?? 0;
    }
    return out;
  }

  getDimension(): number { return this.dimension; }
  getModel(): string { return this.model; }
}

/**
 * Keyword-only mode's embedder. The store never loads sqlite-vec in this mode,
 * so indexing and retrieval never reach embed(); if something does, that is a
 * bug worth a loud error rather than a silent zero vector.
 */
export class NullEmbeddingProvider implements EmbeddingProvider {
  constructor(private config: EmbeddingConfig) {}
  async embed(): Promise<number[][]> {
    throw new Error("Keyword-only mode has no embedding provider — this call should not happen.");
  }
  getDimension(): number { return this.config.dimension; }
  getModel(): string { return "none"; }
}

/** Fails when the provider does not work, or not at the size the index gets. */
export async function testEmbedding(embedder: EmbeddingProvider): Promise<void> {
  // As a query, which does not wait for an Ollama that is not running.
  const [vector] = await embedder.embed(["open context"], "query");
  if (vector?.length !== embedder.getDimension()) {
    throw new Error(`${embedder.getModel()} returned ${vector?.length ?? 0} numbers per text where ${embedder.getDimension()} were expected.`);
  }
}

export function createEmbeddingProvider(config: EmbeddingConfig): EmbeddingProvider {
  switch (config.provider) {
    case "openai": return new OpenAIEmbeddingProvider(config);
    case "voyage": return new VoyageEmbeddingProvider(config);
    case "ollama": return new OllamaEmbeddingProvider(config);
    case "local": return new LocalEmbeddingProvider(config);
    case "none": return new NullEmbeddingProvider(config);
    default: throw new Error(`Unknown embedding provider: ${(config as any).provider}`);
  }
}