import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { buildProgram } from "../index";
import { createCliIo } from "../io";
import { SqliteStore } from "../../core/sqlite-store";

/**
 * push-index and pull-index, in-process against real stores. Everything here
 * is keyword-only or refused before it would embed, so nothing calls out.
 */

// The license gate has its own tests; these are about what the commands do.
vi.mock("../../core/license", async (original) => ({ ...(await original<typeof import("../../core/license")>()), isEntitled: () => true }));

let root: string;
let output: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-cli-team-"));
  output = "";
});
afterEach(() => {
  vi.restoreAllMocks();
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
});
