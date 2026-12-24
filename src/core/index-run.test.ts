import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChildProcess, spawn } from "child_process";
import { once } from "events";
import { createRequire } from "module";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { OpenContext } from "./context";
import { IndexRun } from "./index-run";
import { IndexBusyError, SqliteStore, readStoreIdentity } from "./sqlite-store";
import { OpenContextConfig } from "./types";

const DIM = 4;
const FILES = 12;
const ROOT = path.resolve(__dirname, "../..");
/** The second process runs the compiled engine, so it needs a build. */
const built = fs.existsSync(path.join(ROOT, "dist/core/index-run.js"));

let dir: string;
let open: { close(): void }[];
beforeEach(async () => {
  open = [];
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oce-run-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of open) c.close();
  await fs.promises.rm(dir, { recursive: true, force: true });
});

describe("a run noted in the index", () => {
  async function store(opts = {}): Promise<SqliteStore> {
    const s = new SqliteStore(path.join(dir, "store"), DIM, { embeddingModel: "ollama:mock", ...opts });
    await s.initialize();
    open.push(s);
    return s;
  }
  /** As another process would have left it. */
  const note = (s: SqliteStore, run: Partial<IndexRun>) => s.setMetaValue("index_run", JSON.stringify({ id: "x", pid: process.ppid, host: `${os.hostname()} (${process.platform})`, at: Date.now(), ...run }));

  it("is the only one, until it ends or its store is closed", async () => {
    const one = await store(), two = await store();
    one.startRun();
    expect(() => two.startRun()).toThrow(IndexBusyError);
    expect(() => two.startRun()).toThrow(`process ${process.pid}`);
    one.endRun();
    two.startRun();
    expect(() => one.startRun()).toThrow(IndexBusyError);
    two.close();
    one.startRun();
  });

  it("says at the second try what the index lacks when it was locked at the first", async () => {
    const s = await store();
    s.startRun();
    (s as any).db.pragma("busy_timeout = 1");
    const other = new (createRequire(__filename)("better-sqlite3"))(s.getDbPath());
    other.exec("BEGIN IMMEDIATE");
    expect(() => s.setLacking(true)).toThrow();
    other.close();
    s.setLacking(true);
    expect(JSON.parse(s.getMetaValue("index_run")!)).toMatchObject({ lacks: true });
  });

  it("is over when its process is gone, or has not been heard of for a while", async () => {
    const s = await store();
    note(s, {});
    expect(() => s.startRun()).toThrow(IndexBusyError);
    const gone = spawn(process.execPath, ["-e", ""]);
    await once(gone, "exit");
    for (const run of [
      { pid: gone.pid },
      { pid: process.pid }, // the number of a process that was killed, given to this one
      { at: Date.now() - 10 * 60_000 },
      { at: Date.now() + 10 * 60_000 }, // the clock was set back
      { host: "elsewhere", at: Date.now() - 10 * 60_000 },
    ]) {
      note(s, run);
      expect(s.otherRun(), JSON.stringify(run)).toBeNull();
      s.startRun();
      s.endRun();
    }
    note(s, { host: "elsewhere", pid: gone.pid });
    expect(() => s.startRun()).toThrow(/process \d+ on elsewhere/);
    for (const broken of ["", "{", "null", "[]", "{\"id\":1}"]) {
      s.setMetaValue("index_run", broken);
      expect(s.otherRun()).toBeNull();
    }
  });

  it("keeps an index from being rebuilt for something else, by whoever asks", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    note(await store(), {});
    await expect(store({ embeddingModel: "ollama:other" })).rejects.toThrow(IndexBusyError);
    await expect(store({ embeddingModel: "ollama:other", onMismatch: "verify" })).rejects.toThrow(/being built with ollama:mock embeddings by process/);
    await expect(store({ embeddingModel: "ollama:other", onMismatch: "refuse" })).rejects.toThrow(/being built for ollama:mock/);
    await expect(store({ keywordOnly: "fallback" })).rejects.toThrow(/is being built with ollama:mock embeddings by process/);
    expect(readStoreIdentity(path.join(dir, "store"))).toMatchObject({ provider: "ollama", model: "mock", run: { pid: process.ppid } });
  });

  it("does not undo what another process has stored since it began", async () => {
    const file = (name: string, version: string) => ({ path: name, hash: version, chunks: [{ id: name + version, path: name, startLine: 1, endLine: 1, contents: version, vector: [1, 2, 3, 4] }], edges: [] });
    const mine = await store(), other = await store();
    // The clock of the machine that built an installed index may be ahead.
    mine.replaceFiles([file("installed", "old")]);
    (mine as any).db.prepare("UPDATE files SET last_indexed = ?").run(Date.now() + 60_000);
    mine.replaceFiles([file("saved", "old"), file("deleted", "old")]);
    await new Promise(r => setTimeout(r, 5));
    mine.startRun();
    other.replaceFiles([file("saved", "new")]);
    other.removeByPath("deleted");
    mine.replaceFiles([file("installed", "read"), file("saved", "read"), file("deleted", "read")]);
    mine.removeByPath("saved");
    mine.endRun();
    expect(mine.getFileHashes()).toEqual(new Map([["installed", "read"], ["saved", "new"]]));
    expect([...mine.getIndexedPaths()].sort()).toEqual(["installed", "saved"]);
  });

  it("stays when somebody else opens the index it has not put anything into yet", async () => {
    const one = await store({ onMismatch: "verify" });
    one.startRun();
    const two = await store({ onMismatch: "verify" });
    expect(() => two.startRun()).toThrow(IndexBusyError);
    two.close();
    expect((await store()).otherRun()).not.toBeNull();
  });

  // Windows does not let anybody do that while the index is open.
  it.skipIf(process.platform === "win32")("stops when its index is deleted or replaced, instead of finishing for nobody", async () => {
    const s = await store();
    s.startRun();
    s.assertInPlace();
    fs.renameSync(path.join(dir, "store/context.db"), path.join(dir, "store/elsewhere.db"));
    expect(() => s.assertInPlace()).toThrow(/deleted or replaced the index/);
  });
});

describe.runIf(built)("two processes that index one workspace", () => {
  let server: http.Server;
  let baseUrl: string;
  let children: ChildProcess[];
  let texts: string[];
  /** What the embeddings wait for, if anything. */
  let gate: Promise<void> | undefined;
  beforeEach(async () => {
    children = []; texts = []; gate = undefined;
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", d => { body += d; }).on("end", async () => {
        const { input } = JSON.parse(body);
        texts.push(...input);
        await gate;
        res.end(JSON.stringify({ embeddings: input.map((t: string) => [t.length % 7, 0.2, 0.3, 0.4]) }));
      });
    });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
    for (let i = 0; i < FILES; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), `export function first${i}() { return ${i}; }\n`);
  });
  afterEach(async () => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) { c.kill("SIGKILL"); await once(c, "exit"); }
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  });
  const config = (storePath = path.join(dir, ".open-context")): OpenContextConfig => ({
    workspaceRoot: dir, storePath, policy: false, onMismatch: "verify", embedding: { provider: "ollama", model: "mock", baseUrl, dimension: DIM, batchSize: 8 },
  });
  async function context(extra: Partial<OpenContextConfig> = {}): Promise<OpenContext> {
    const c = await OpenContext.create({ ...config(), ...extra });
    open.push(c);
    return c;
  }
  /** Runs the full index in a process of its own; says how it ended. */
  function indexElsewhere(): { child: ChildProcess; done: Promise<string> } {
    const child = spawn(process.execPath, ["-e", `
      const { OpenContext } = require(${JSON.stringify(path.join(ROOT, "dist/core/context.js"))});
      OpenContext.create(${JSON.stringify(config())}).then(async c => { const r = await c.indexWorkspace(); c.close(); console.log(JSON.stringify([r.newlyIndexed.length, r.failed ?? []])); })
        .catch(e => { console.log(String(e)); process.exit(1); });
    `], { stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    let out = "";
    child.stdout!.on("data", d => { out += d; });
    return { child, done: once(child, "close").then(() => out.trim()) };
  }
  const contents = (c: OpenContext) => {
    const db = (c.getStore() as any).db;
    return { files: [...c.getStore().getFileHashes()].sort(), chunks: db.prepare("SELECT id FROM chunks ORDER BY id").all(), vectors: db.prepare("SELECT COUNT(*) AS n FROM chunks_vec").get() };
  };
  const embeds = () => vi.waitFor(() => expect(texts.length).toBeGreaterThan(0), { timeout: 45_000 });

  it("do it one after the other, so no file is embedded twice and none fails", async () => {
    let release = () => {};
    gate = new Promise(r => { release = r; });
    const { child, done } = indexElsewhere();
    await embeds();
    const waitedFor: IndexRun[] = [];
    const mine = await context({ onWait: run => waitedFor.push(run) });
    expect(mine.getIndexHealth()).toEqual({ state: "indexing", failedFiles: 0, ran: false });
    const said: string[] = [];
    const run = mine.incrementalIndex(status => said.push(status));
    await vi.waitFor(() => expect(said).toContain("waiting"), { timeout: 45_000 });
    release();
    expect(await done).toBe(JSON.stringify([FILES, []]));
    const result = await run;
    expect(result.failed ?? []).toEqual([]);
    expect(result.newlyIndexed).toEqual([]);
    expect(waitedFor.map(r => r.pid)).toEqual([child.pid]);
    expect(texts).toHaveLength(FILES);
    expect(mine.getIndexHealth()).toEqual({ state: "ready", failedFiles: 0, ran: true });

    const fresh = await context({ storePath: path.join(dir, ".fresh") });
    await fresh.indexWorkspace();
    expect(contents(mine)).toEqual(contents(fresh));
  }, 60_000); // these start a process each, which takes long on a busy machine

  it("take in a file that is saved meanwhile, and leave out one that is deleted", async () => {
    let release = () => {};
    gate = new Promise(r => { release = r; });
    const { done } = indexElsewhere();
    await embeds();
    // Saving works without embeddings of its own to wait for.
    const mine = await context({ embedder: { embed: async t => t.map(() => [1, 2, 3, 4]), getDimension: () => DIM, getModel: () => "mock" } });
    const saved = "export function second() { return 2; }\n";
    fs.writeFileSync(path.join(dir, "f0.ts"), saved);
    await mine.addFiles([{ path: "f0.ts", contents: saved }]);
    fs.rmSync(path.join(dir, "f1.ts"));
    await mine.removeFromIndex(["f1.ts"]);
    expect(mine.findSymbolDefinitions("second")).toHaveLength(1);
    release();
    await done;
    expect(mine.findSymbolDefinitions("second")).toHaveLength(1);
    expect(mine.findSymbolDefinitions("first0")).toEqual([]);
    expect(mine.findSymbolDefinitions("first1")).toEqual([]);
    expect(mine.findSymbolDefinitions("first2")).toHaveLength(1);
    expect(mine.getStore().getFileHashes().has("f1.ts")).toBe(false);
  }, 60_000);

  it("do not wait for one that was killed", async () => {
    let release = () => {};
    gate = new Promise(r => { release = r; });
    const { child } = indexElsewhere();
    await embeds();
    const mine = await context();
    const run = mine.incrementalIndex();
    await new Promise(r => setTimeout(r, 100));
    child.kill("SIGKILL");
    release();
    expect((await run).newlyIndexed).toHaveLength(FILES);
  }, 60_000);
});
