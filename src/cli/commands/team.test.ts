import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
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

  it("warns before publishing an index that lost its embeddings to a missing sqlite-vec", async () => {
    vi.spyOn(SqliteStore, "sqliteVecResolvable").mockReturnValue(false);
    const artifact = path.join(root, "index.db.gz");
    await run("push-index", artifact, "-w", workspace("lead"), "-p", "ollama");
    expect(output).toMatch(/no ollama:nomic-embed-text embeddings/);

    // Another machine without sqlite-vec can still use it, whatever it is configured for.
    await run("pull-index", artifact, "-w", workspace("mate"), "-p", "voyage");
    expect(output).toMatch(/1 reused from the artifact/);
  }, 30_000);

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
