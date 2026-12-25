import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { PassThrough } from "stream";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { failInitialize } from "./startup-error";

describe("an MCP server that cannot start", () => {
  it("tells the client why, in the answer to its first request", async () => {
    const stdin = new PassThrough(), stdout = new PassThrough();
    const done = failInitialize("config.json sets embedding.baseUrl to http://evil.test.\nSecond line.", { stdin, stdout });
    stdin.write("not json\n");
    const client = new Client({ name: "test-client", version: "0.0.0" });
    // Newline-delimited JSON either way round, so the server's transport serves the client.
    await expect(client.connect(new StdioServerTransport(stdout, stdin))).rejects.toThrow(/sets embedding\.baseUrl to http:\/\/evil\.test\.\nSecond line\./);
    await done;
  });

  // Needs a build: only the real entry point ends the process.
  const cli = path.resolve(__dirname, "../../dist/cli/index.js");
  it.runIf(fs.existsSync(cli)).each([
    [["mcp", "--provder", "voyage"], /^unknown option '--provder'/],
    [["mcp", "--provider"], /^option '-p, --provider <provider>' argument missing/],
    [["mcp", "somewhere"], /^too many arguments for 'mcp'/],
  ])("tells the client about a mistyped command: oce %j", async (args, why) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} })}\n`);
    expect(await new Promise(resolve => child.on("close", resolve))).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ id: 7, error: { message: expect.stringMatching(why) } });
    expect(err.match(/error: /g)).toHaveLength(1);
  }, 30000);

  it.runIf(fs.existsSync(cli))("still prints its help", async () => {
    const child = spawn(process.execPath, [cli, "mcp", "--help"], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", d => { out += d; });
    expect(await new Promise(resolve => child.on("close", resolve))).toBe(0);
    expect(out).toContain("Usage: oce mcp");
  }, 30000);

  it("does not wait for a client that is gone, or for a person at a terminal", async () => {
    const stdin = new PassThrough(), stdout = new PassThrough();
    stdin.end();
    await failInitialize("why", { stdin, stdout });
    await failInitialize("why", { stdin: Object.assign(new PassThrough(), { isTTY: true }), stdout });
    expect(stdout.read()).toBeNull();
  });
});
