import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findProgram, launch } from "./program";

let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oce program "))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function put(...parts: string[]): string {
  const file = path.join(dir, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "", { mode: 0o755 });
  return file;
}

describe("findProgram", () => {
  it("finds a Windows program by its extensions, in PATH order", () => {
    put("b", "tool.exe");
    const cmd = put("a", "tool.cmd");
    const env = { Path: `"${path.join(dir, "a")}";${path.join(dir, "b")}`, PATHEXT: ".EXE;.CMD" };
    expect(findProgram("tool", env, "win32")).toBe(cmd);
    expect(findProgram("tool.cmd", env, "win32")).toBe(cmd);
    expect(findProgram("other", env, "win32")).toBeNull();
  });

  it("never looks in the current folder", () => {
    put("git.exe");
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(findProgram("git", { PATH: ".;;" }, "win32")).toBeNull();
      expect(() => launch("git", [], { PATH: ".;;" }, "win32")).toThrow(/not on PATH/);
    } finally {
      process.chdir(cwd);
    }
  });

  it("accepts a path as it is", () => {
    const file = put("tools", "server.cmd");
    expect(findProgram(file, { PATH: "" }, "win32")).toBe(file);
    expect(findProgram(path.join(dir, "tools", "server"), { PATH: "" }, "win32")).toBe(file);
    expect(findProgram(path.join(dir, "nope"), { PATH: "" }, "win32")).toBeNull();
  });

  it("finds node", () => {
    expect(findProgram("node")).not.toBeNull();
  });
});

describe.runIf(process.platform === "win32")("launch on Windows", () => {
  const run = (name: string, args: string[], cwd?: string) => {
    const { file, args: argv, options } = launch(name, args, { ...process.env, PATH: `${path.join(dir, "bin")};${process.env.PATH}` });
    return execFileSync(file, argv, { ...options, cwd, encoding: "utf8" });
  };

  it("does not run a git.exe planted in the repository", () => {
    fs.copyFileSync("C:\\Windows\\System32\\whoami.exe", path.join(dir, "git.exe"));
    expect(run("git", ["--version"], dir)).toMatch(/^git version/);
  });

  it("starts a .cmd tool and hands over its arguments unchanged", () => {
    put("bin", "echo-args.js");
    fs.writeFileSync(path.join(dir, "bin", "echo-args.js"), "console.log(JSON.stringify(process.argv.slice(2)))");
    fs.writeFileSync(path.join(dir, "bin", "echo-args.cmd"), `@"${process.execPath}" "%~dp0echo-args.js" %*\r\n`);
    const args = ["--stdio", "two words", '{"name":"x","args":["mcp","${workspaceFolder}"]}', "C:\\dir\\", ""];
    expect(JSON.parse(run("echo-args", args))).toEqual(args);
  });
});
