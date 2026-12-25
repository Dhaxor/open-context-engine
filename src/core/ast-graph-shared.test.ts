import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { setFlagsFromString } from "v8";
import { largestFunctionBytes } from "./ast-graph-shared";

/**
 * V8's optimizing compiler needs seconds to minutes, and gigabytes on Node 24,
 * for the lexers of some grammars. The CLI keeps it away from them with V8
 * flags, which apply to the whole process. The mock keeps these tests from
 * changing the flags of the test process itself.
 */
vi.mock("v8", async (original) => ({ ...(await original<typeof import("v8")>()), setFlagsFromString: vi.fn() }));
const setFlags = vi.mocked(setFlagsFromString);

const TS_SOURCE = Array.from({ length: 60 }, (_, i) =>
  `export class Store${i} {\n  private items = new Map<string, number>();\n  add(key: string): void { this.items.set(key, ${i}); }\n}\n`).join("\n");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-v8-flags-"));
  fs.writeFileSync(path.join(dir, "store.ts"), TS_SOURCE);
  setFlags.mockClear();
  vi.resetModules(); // grammars and the permission are kept per module instance
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("V8 flags for grammars with a huge lexer", () => {
  it("are never touched when the library indexes TypeScript", async () => {
    const { OpenContext } = await import("../index");
    const ctx = await OpenContext.create({
      workspaceRoot: dir, storePath: path.join(dir, ".store"), policy: false,
      embedding: { provider: "none", model: "none", dimension: 4, batchSize: 32 },
      embedder: { embed: async (texts: string[]) => texts.map(() => [1, 0, 0, 0]), getDimension: () => 4, getModel: () => "mock" },
    });
    try {
      await ctx.indexWorkspace();
      expect((await ctx.listFiles())).toEqual(["store.ts"]);
    } finally {
      ctx.close();
    }
    expect(setFlags).not.toHaveBeenCalled();
  });

  it("are never touched by CLI commands run inside another process", async () => {
    const { buildProgram } = await import("../cli/index");
    const { createCliIo } = await import("../cli/io");
    let out = "";
    await buildProgram(createCliIo({ out: (s) => { out += s; }, err: () => {} }))
      .parseAsync(["index", "-w", dir, "-p", "none"], { from: "user" });
    expect(out).toMatch(/New: 1/);
    expect(setFlags).not.toHaveBeenCalled();
  });

  it("change before the first such grammar loads, and not for other grammars", async () => {
    const { ParserPool, allowV8Flags } = await import("./ast-graph-shared");
    const { Language } = await import("web-tree-sitter");
    const load = vi.spyOn(Language, "load");
    allowV8Flags();
    const pool = new ParserPool();
    try {
      (await pool.parseFile("a.py", "def a():\n    return 1\n"))!.dispose();
      expect(load).toHaveBeenCalled();
      expect(setFlags).not.toHaveBeenCalled();

      (await pool.parseFile("a.ts", TS_SOURCE))!.dispose();
      expect(setFlags.mock.calls.flat()).toEqual(["--no-wasm-tier-up", "--no-wasm-dynamic-tiering"]);
      expect(Math.max(...setFlags.mock.invocationCallOrder)).toBeLessThan(load.mock.invocationCallOrder.at(-1)!);

      (await pool.parseFile("a.js", "function a() { return 1; }\n"))!.dispose();
      expect(setFlags).toHaveBeenCalledTimes(2); // they stay changed
    } finally {
      pool.disposeAll();
    }
  });

  // The flags only help if this Node version still obeys them once it is
  // running, so ask V8 what it compiled. Needs a build, like the worker pool
  // tests: a worker cannot run TypeScript.
  const dist = path.join(__dirname, "../../dist");
  const built = fs.existsSync(path.join(dist, "core/chunk-worker.js"));

  /** Compilers V8 used for functions as big as those lexers. */
  function lexerCompilers(...args: string[]): Set<string> {
    const run = spawnSync(process.execPath, ["--trace-wasm-compilation-times", ...args], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    const compiled = [...run.stdout.matchAll(/using (\w+), took .* bodysize (\d+)/g)];
    return new Set(compiled.filter(m => Number(m[2]) > 64 * 1024).map(m => m[1]));
  }

  it.runIf(built)("keep the TypeScript lexer out of the optimizing compiler in the CLI", () => {
    expect(lexerCompilers(path.join(dist, "cli/index.js"), "bench", "-w", dir, "--json")).toEqual(new Set(["Liftoff"]));
  }, 120_000);

  it.runIf(built)("reach a worker that is the first to load the grammar", () => {
    const script = `
      const { allowV8Flags } = require(${JSON.stringify(path.join(dist, "core/ast-graph-shared.js"))});
      const { ChunkWorkerPool } = require(${JSON.stringify(path.join(dist, "core/chunk-pool.js"))});
      allowV8Flags();
      const pool = new ChunkWorkerPool({ maxChunkChars: 20000, size: 1 });
      const contents = require("fs").readFileSync(${JSON.stringify(path.join(dir, "store.ts"))}, "utf8");
      const keepAlive = setInterval(() => {}, 1000); // the pool's workers are unref'd
      pool.run([{ path: "store.ts", contents }]).then(() => pool.destroy()).finally(() => clearInterval(keepAlive));`;
    expect(lexerCompilers("-e", script)).toEqual(new Set(["Liftoff"]));
  }, 120_000);
});

describe("largestFunctionBytes", () => {
  it("reads the biggest body from the code section", () => {
    const section = (id: number, ...body: number[]) => [id, body.length & 0x7f | 0x80, body.length >> 7, ...body];
    const small = [2, 0, 0x0b];
    const big = [0xc8, 0x01, ...new Array(200).fill(0x01)]; // 200 bytes: a two-byte size
    const header = [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
    expect(largestFunctionBytes(Uint8Array.from([...header, ...section(0, 9, 9, 9), ...section(10, 3, ...small, ...big, ...small)]))).toBe(200);
    expect(largestFunctionBytes(Uint8Array.from([...header, ...section(0, 9, 9, 9)]))).toBe(0);
  });
});
