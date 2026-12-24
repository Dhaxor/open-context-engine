import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Command } from "commander";
import { buildProgram } from "./index";
import { createCliIo, CliFatalError } from "./io";

/** Which folder a command works on, and what it does with arguments it did not
 *  ask for. In-process and keyword-only, like commands.test.ts. */

let root: string;
let here: string;
let output: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-cli-ws-"));
  here = project("here", "hereOnly");
  output = "";
  // The default workspace is the current folder. Make that a folder of ours, so
  // a command that falls back to it shows up here and never touches the repo.
  vi.spyOn(process, "cwd").mockReturnValue(here);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function project(name: string, symbol: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "util.ts"), `export function ${symbol}(start: number) {\n  return start + 1;\n}\n`);
  return dir;
}

const indexed = (dir: string) => fs.existsSync(path.join(dir, ".open-context", "context.db"));

/** Commander's own errors exit the process; make them throw instead. */
function run(...args: string[]): Promise<unknown> {
  output = "";
  const sink = (s: string) => { output += s; };
  const program = buildProgram(createCliIo({ out: sink, err: sink }));
  const each = (cmd: Command) => {
    cmd.exitOverride().configureOutput({ writeOut: sink, writeErr: sink });
    cmd.commands.forEach(c => each(c as Command));
  };
  each(program);
  return program.parseAsync(args, { from: "user" });
}

describe("the [workspace] argument", () => {
  it("indexes the folder it names, not the current one", async () => {
    const other = project("other", "otherOnly");
    await run("index", other, "-p", "none");
    expect(output).toMatch(/New: 1/);
    expect(indexed(other)).toBe(true);
    expect(indexed(here)).toBe(false);
  });

  it("refuses an empty -w, which is an unset variable and not the current folder", async () => {
    await expect(run("index", "-w", "", "-p", "none")).rejects.toThrow(/workspace is empty/);
    expect(indexed(here)).toBe(false);
  });

  it("still means the current folder when left out", async () => {
    await run("index", "-p", "none");
    expect(indexed(here)).toBe(true);
  });

  it("may repeat -w but not contradict it", async () => {
    const other = project("other", "otherOnly");
    await expect(run("index", other, "-w", here, "-p", "none")).rejects.toBeInstanceOf(CliFatalError);
    expect(output).toContain(`"${other}" and -w "${here}"`);
    expect(indexed(other) || indexed(here)).toBe(false);

    await run("index", other, "-w", other + path.sep, "-p", "none");
    expect(indexed(other)).toBe(true);
  });

  it("refuses an empty one, which is an unset shell variable", async () => {
    await expect(run("index", "", "-p", "none")).rejects.toThrow(/argument is empty/);
    expect(indexed(here)).toBe(false);
  });

  it("is accepted by watch and checked the same way", async () => {
    await expect(run("watch", path.join(root, "nope"), "-p", "none")).rejects.toThrow(/does not exist/);
  });
});

describe("a workspace that is not there", () => {
  const commands: string[][] = [
    ["index", "-p", "none"], ["watch", "-p", "none"], ["status"], ["clean"], ["search", "x", "-p", "none"], ["map", "-p", "none"],
    ["eval", "--cases", "x.json", "-p", "none"], ["bench"], ["agent", "-p", "ollama"], ["trace", "-p", "ollama"],
    ["mcp", "-p", "none"], ["mcp", "install", "cursor"], ["push-index", "x.gz"], ["pull-index", "x.gz"], ["setup", "--embeddings", "none"],
    ["audit"], ["policy"], ["review"], ["memory", "list"], ["memory", "add", "x"], ["memory", "search", "x"],
  ];
  it.each(commands.map(c => [c.join(" "), c] as const))("%s stops before writing anything", async (_name, args) => {
    const nope = path.join(root, "nope");
    await expect(run(...args, "-w", nope)).rejects.toThrow(`Workspace does not exist: ${nope}`);
    expect(fs.existsSync(nope)).toBe(false);
  });

  it("shows a relative path as given and where it was looked for", async () => {
    await expect(run("index", "./no-such-folder", "-p", "none")).rejects.toThrow(`./no-such-folder (${path.resolve("./no-such-folder")})`);
  });

  it("refuses a file", async () => {
    await expect(run("index", path.join(here, "util.ts"), "-p", "none")).rejects.toThrow(/is not a folder: .*util\.ts/);
  });

  it("names the variable an MCP client left unexpanded, even when an old run made that folder", async () => {
    const raw = path.join(root, "${workspaceFolder}");
    fs.mkdirSync(raw);
    await expect(run("mcp", "-w", raw, "-p", "none")).rejects.toThrow(/did not fill in the variable/);
    expect(fs.readdirSync(raw)).toEqual([]);
  });
});

describe("extra arguments", () => {
  it.each([["status", "extra"], ["index", ".", "extra"], ["mcp", "extra"], ["policy", "extra"], ["memory", "list", "extra"], ["push-index", "a", "extra"]])("are refused: oce %s %s", async (...args) => {
    await expect(run(...args)).rejects.toThrow(/too many arguments/);
    expect(output).toContain("--help");
    expect(indexed(here)).toBe(false);
  });

  it("are part of the query when a search is not quoted", async () => {
    await run("index", "-p", "none");
    await run("search", "zzzNothing", "hereOnly", "-p", "none");
    expect(output).toContain("util.ts");
  });

  it("are part of the text of a memory", async () => {
    await run("memory", "add", "the", "team", "prefers", "pnpm");
    await run("memory", "list");
    expect(output).toContain("the team prefers pnpm");
  });

  it("do not start an agent session when a command is mistyped", async () => {
    await expect(run("serach", "login code")).rejects.toThrow(/Did not understand "serach login code".*oce --print/);
    await expect(run("fix the login bug")).rejects.toThrow(/Did not understand/);
    expect(indexed(here)).toBe(false);
  });
});
