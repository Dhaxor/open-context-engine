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

  it("does not wait for a client that is gone, or for a person at a terminal", async () => {
    const stdin = new PassThrough(), stdout = new PassThrough();
    stdin.end();
    await failInitialize("why", { stdin, stdout });
    await failInitialize("why", { stdin: Object.assign(new PassThrough(), { isTTY: true }), stdout });
    expect(stdout.read()).toBeNull();
  });
});
