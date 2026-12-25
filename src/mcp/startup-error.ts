import * as readline from "readline";

/**
 * Answer the client's `initialize` with an error, for a server that cannot
 * start. An MCP client shows its user that answer. When the process only
 * exits, it shows "connection closed", and the reason on stderr goes to a log
 * file at best.
 */
export async function failInitialize(
  message: string,
  io: { stdin: NodeJS.ReadableStream & { isTTY?: boolean }; stdout: NodeJS.WritableStream } = process,
): Promise<void> {
  if (io.stdin.isTTY) return; // Someone ran it by hand and reads stderr.
  const lines = readline.createInterface({ input: io.stdin });
  const giveUp = setTimeout(() => lines.close(), 5_000);
  try {
    for await (const line of lines) {
      let id: unknown;
      try { id = JSON.parse(line)?.id; } catch {}
      if (id === undefined || id === null) continue;
      const reply = JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message } });
      await new Promise<void>(resolve => io.stdout.write(`${reply}\n`, () => resolve()));
      return;
    }
  } finally {
    clearTimeout(giveUp);
    lines.close();
  }
}
