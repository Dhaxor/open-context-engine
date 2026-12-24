import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { buildProgram } from "../index";
import { createCliIo } from "../io";
import { SqliteStore } from "../../core/sqlite-store";
import { OllamaEmbeddingProvider } from "../../core/embedder";
import { pathToFileURL } from "url";

/**
 * push-index and pull-index, in-process against real stores. Everything here
 * is keyword-only or refused before it would embed, so nothing calls out.
 */

// The license gate has its own tests; these are about what the commands do.
vi.mock("../../core/license", async (original) => ({ ...(await original<typeof import("../../core/license")>()), isEntitled: () => true }));

/** Whether the package for local embeddings is there, which decides what no provider means. */
const local = vi.hoisted(() => ({ installed: true }));
vi.mock("../../core/embedder", async (original) => ({ ...(await original<typeof import("../../core/embedder")>()), localEmbeddingsInstalled: () => local.installed }));

let root: string;
let output: string;
const exitCode = process.exitCode;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-cli-team-"));
  output = "";
});
afterEach(() => {
  vi.restoreAllMocks();
  local.installed = true;
  process.exitCode = exitCode;
  fs.rmSync(root, { recursive: true, force: true });
});

function workspace(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "util.ts"), "export function kappaCounter(start: number) {\n  return start + 1;\n}\n");
  return dir;
}

function run(...args: string[]): Promise<unknown> {
  output = "";
  const sink = (s: string) => { output += s; };
  return buildProgram(createCliIo({ out: sink, err: sink })).parseAsync(args, { from: "user" });
}

describe("oce push-index / pull-index", () => {
  it("shares a keyword-only index between keyword-only teammates and says what it is", async () => {
    const artifact = path.join(root, "index.db.gz");
    await run("push-index", artifact, "-w", workspace("lead"), "-p", "none");
    expect(output).toMatch(/Published index artifact.*keyword-only \(no embeddings\)/);
    expect(output).not.toMatch(/sqlite-vec is unavailable/); // chosen, so nothing to warn about

    const mate = workspace("mate");
    await run("pull-index", artifact, "-w", mate, "-p", "none");
    expect(output).toMatch(/Reconciled: 0 file\(s\) re-embedded locally, 1 reused/);
    await run("search", "kappaCounter", "-w", mate, "-p", "none");
    expect(output).toContain("util.ts");
  }, 30_000);

  describe("on a machine that cannot make embeddings", () => {
    const noBuild = () => { vi.spyOn(SqliteStore, "sqliteVecResolvable").mockReturnValue(false); };
    // Alpine, for example: there is a file, and it does not load.
    const doesNotLoad = () => { vi.spyOn(SqliteStore.prototype, "isVectorAvailable").mockReturnValue(false); };

    it.each<[string, () => void, string[]]>([
      ["has no sqlite-vec", noBuild, []],
      ["has no sqlite-vec, with --no-index", noBuild, ["--no-index"]],
      ["cannot load sqlite-vec", doesNotLoad, []],
    ])("keeps the team's artifact when the machine %s", async (_what, broken, flags) => {
      broken();
      const dir = workspace("ci");
      if (flags.length) await run("index", "-w", dir, "-p", "ollama");
      const artifact = path.join(root, "index.db.gz");
      fs.writeFileSync(artifact, "the last good one");
      await expect(run("push-index", artifact, "-w", dir, "-p", "ollama", ...flags)).rejects.toThrow(/Nothing was published.*no embeddings.*ollama:nomic-embed-text could not install it/s);
      expect(fs.readFileSync(artifact, "utf8")).toBe("the last good one");
      expect(output).not.toContain("Published");
    }, 30_000);

    it("keeps the team's artifact when no provider is set, however the index was made", async () => {
      local.installed = false;
      const artifact = path.join(root, "index.db.gz");
      fs.writeFileSync(artifact, "the last good one");
      const dir = workspace("ci");
      const refused = /Nothing was published.*no embedding provider is set.*Name the team's provider.*--provider none/s;
      await expect(run("push-index", artifact, "-w", dir)).rejects.toThrow(refused);
      await run("index", "-w", dir);
      await expect(run("push-index", artifact, "-w", dir)).rejects.toThrow(refused);
      await expect(run("push-index", artifact, "-w", dir, "--no-index")).rejects.toThrow(refused);
      expect(fs.readFileSync(artifact, "utf8")).toBe("the last good one");

      await run("push-index", artifact, "-w", dir, "--no-index", "-p", "none");
      expect(output).toMatch(/keyword-only \(no embeddings\)/);
    }, 30_000);

    it("takes the word of whoever built the index with --provider none", async () => {
      local.installed = false;
      const artifact = path.join(root, "index.db.gz"), dir = workspace("lead");
      await run("index", "-w", dir, "-p", "none");
      for (const flags of [[], ["--no-index"]]) {
        await run("push-index", artifact, "-w", dir, ...flags);
        expect(output).toMatch(/Published index artifact.*keyword-only \(no embeddings\)/);
      }
    }, 30_000);

    it("sends nothing to a URL either", async () => {
      noBuild();
      let requests = 0;
      const server = http.createServer((_req, res) => { requests++; res.end(); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      try {
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/index.db.gz`;
        await expect(run("push-index", url, "-w", workspace("ci"), "-p", "ollama")).rejects.toThrow(/Nothing was published/);
        expect(requests).toBe(0);
        await run("push-index", url, "-w", path.join(root, "ci"), "-p", "none");
        expect(requests).toBe(1);
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    }, 30_000);

    it("publishes a keyword-only index when told to, which such machines can install whatever they are set to", async () => {
      noBuild();
      const artifact = path.join(root, "index.db.gz");
      await run("push-index", artifact, "-w", workspace("lead"), "-p", "none");
      expect(output).toMatch(/Published index artifact.*keyword-only \(no embeddings\)/);
      await run("pull-index", artifact, "-w", workspace("mate"), "-p", "voyage");
      expect(output).toMatch(/1 reused from the artifact/);
    }, 30_000);
  });

  it("push-index --no-index refuses a provider the index was not built with, and keeps the index", async () => {
    const dir = workspace("lead");
    await run("index", "-w", dir, "-p", "none");
    const artifact = path.join(root, "index.db.gz");
    await expect(run("push-index", artifact, "-w", dir, "--no-index", "-p", "ollama")).rejects.toThrow(/cannot be used with the configured embeddings/);
    expect(fs.existsSync(artifact)).toBe(false);

    await run("push-index", artifact, "-w", dir, "--no-index", "-p", "none");
    expect(output).toMatch(/Published index artifact.*1 files/);
  }, 30_000);

  it("refuses cloud storage addresses instead of making a folder called s3:", async () => {
    const dir = workspace("lead");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    for (const address of ["s3://team/main.db.gz", "gs://team/main.db.gz", "S3://team/main.db.gz"]) {
      await expect(run("push-index", address, "-w", dir, "-p", "none")).rejects.toThrow(/:\/\/ is not supported\. Create a presigned https URL/);
      await expect(run("pull-index", address, "-w", dir, "-p", "none")).rejects.toThrow(/presigned https URL/);
    }
    expect(fs.existsSync(path.join(dir, ".open-context"))).toBe(false); // refused before indexing
    expect(fs.existsSync("s3:")).toBe(false);
  });

  it("takes file:// addresses, and does not mistake a Windows drive for a scheme", async () => {
    const artifact = path.join(root, "index.db.gz");
    await run("push-index", pathToFileURL(artifact).href, "-w", workspace("lead"), "-p", "none");
    expect(fs.existsSync(artifact)).toBe(true);
    await run("pull-index", pathToFileURL(artifact).href, "-w", workspace("mate"), "-p", "none");
    expect(output).toMatch(/1 reused/);

    // No such file here, but looked for as a file.
    for (const drive of ["C:\\team\\main.db.gz", "C:/team/main.db.gz", "C://team/main.db.gz"]) {
      await expect(run("pull-index", drive, "-w", path.join(root, "mate"), "-p", "none")).rejects.toThrow(/ENOENT/);
    }
  }, 30_000);

  it("refuses a folder as the destination before doing the work", async () => {
    const dir = workspace("lead");
    await expect(run("push-index", root, "-w", dir, "-p", "none")).rejects.toThrow(/is a folder\. Add a file name/);
    expect(fs.existsSync(path.join(dir, ".open-context"))).toBe(false);
  });

  it("says when files failed to embed, and exits non-zero like oce index", async () => {
    const dir = workspace("lead");
    // Files are embedded 48 at a time, and one failure fails its whole group:
    // enough files that the other group succeeds.
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, `a${i}.ts`), `export const a${i} = ${i};\n`);
    vi.spyOn(OllamaEmbeddingProvider.prototype, "embed").mockImplementation(async (texts) => {
      if (texts.some(t => t.includes("kappaCounter"))) throw new Error("model crashed");
      return texts.map(() => new Array(768).fill(0.1));
    });
    const artifact = path.join(root, "index.db.gz");
    await run("push-index", artifact, "-w", dir, "-p", "ollama", "--no-embed-cache");
    expect(output).toMatch(/⚠ \d+ file\(s\) failed to embed, so the artifact is incomplete/);
    expect(output).toMatch(/Reason: .*model crashed/);
    expect(output.indexOf("failed to embed")).toBeLessThan(output.indexOf("Published index artifact"));
    expect(process.exitCode).toBe(1);
  }, 30_000);
});
