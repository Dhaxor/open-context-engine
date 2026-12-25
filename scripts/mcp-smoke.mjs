/**
 * Talk to an MCP server the way a client does: start the command from the
 * project config that `oce mcp install` wrote, list the tools and ask it one
 * question about the code. Used by release-check.sh; on its own:
 *
 *   node scripts/mcp-smoke.mjs <workspace> <query> <text the answer must contain>
 *
 * The first index runs after the handshake, so an answer that says the index
 * is not ready is asked for again until the time is up.
 */
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";

const TIME_LIMIT_MS = Number(process.env.MCP_SMOKE_TIMEOUT_MS) || 180_000;
const [workspace, query, expected] = process.argv.slice(2);
const { mcpServers } = JSON.parse(fs.readFileSync(path.join(workspace, ".mcp.json"), "utf8"));
const { command, args } = mcpServers["open-context"];

// A shell finds npm's oce.cmd on Windows, which spawn alone does not.
const server = spawn(command, args, { cwd: workspace, shell: process.platform === "win32" });
let log = "";
server.stderr.on("data", (d) => { log += d; });

function finish(problem) {
  server.kill();
  if (problem) console.log(`${problem}\n--- server log ---\n${log}`);
  process.exit(problem ? 1 : 0);
}
let lastAnswer = "(none)";
let leaving = false;
server.on("error", (e) => finish(`could not start '${command}': ${e.message}`));
server.on("exit", (code) => finish(leaving && code === 0 ? "" : `the server stopped with exit code ${code}`));
setTimeout(() => finish(`no usable answer within ${TIME_LIMIT_MS / 1000} s. Last answer:\n${lastAnswer}`), TIME_LIMIT_MS);

const waiting = new Map();
readline.createInterface({ input: server.stdout }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return finish(`stdout is the protocol channel, but the server wrote: ${line}`); }
  waiting.get(message.id)?.(message);
  waiting.delete(message.id);
});
let id = 0;
const send = (message) => server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
async function request(method, params) {
  const reply = await new Promise((resolve) => { waiting.set(++id, resolve); send({ id, method, params }); });
  if (reply.error) finish(`${method} failed: ${JSON.stringify(reply.error)}`);
  return reply.result;
}
const callTool = async (name, args = {}) => (await request("tools/call", { name, arguments: args })).content[0].text;

await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "release-check", version: "0" } });
send({ method: "notifications/initialized" });
const tools = (await request("tools/list", {})).tools.map((t) => t.name);
if (!tools.includes("codebase-retrieval")) finish(`tools/list has no codebase-retrieval: ${tools.join(", ")}`);

for (;;) {
  lastAnswer = await callTool("codebase-retrieval", { information_request: query });
  if (lastAnswer.includes(expected)) break;
  await new Promise((resolve) => setTimeout(resolve, 500));
}
const status = JSON.parse(await callTool("index-status"));
if (status.failedFiles !== 0) finish(`index-status reports failed files: ${JSON.stringify(status)}`);
console.log(`${tools.length} tools; codebase-retrieval finds ${expected}; ${status.searchMode}, no failed files`);

// A client stops a stdio server by closing its input.
leaving = true;
server.stdin.end();
setTimeout(() => finish("the server kept running after its client had gone"), 15_000);
