import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
export type CompanionConfig = { port: number; origin: string };
export function companionConfig(kind: "phone" | "review", port: unknown, origin?: unknown): CompanionConfig {
  const n = Number(port);
  if (!/^\d+$/.test(String(port)) || !Number.isInteger(n) || n < 1024 || n > 65535)
    throw Error("Choose --" + kind + "-port from 1024 to 65535.");
  if (origin === undefined) return { port: n, origin: "http://127.0.0.1:" + n };
  if (typeof origin === "string" && origin.length < 200) {
    try {
      const u = new URL(origin);
      if (u.protocol === "https:" && (origin === u.origin || origin === u.origin + "/"))
        return { port: n, origin: u.origin };
    } catch {}
  }
  throw Error(
    "Use an HTTPS origin without a path for --" + kind + "-origin, or omit it for loopback forwarding.",
  );
}

// Never route a companion request through Studio. One fixed page and
// explicit JSON-only POST routes per listener. No cookies or CORS.
export async function listenCompanion(
  config: CompanionConfig,
  dir: string,
  file: string,
  routes: string[],
  limit: number,
  reset: () => void,
  dispatch: (path: string, key: string, body: any) => Promise<[number, unknown]>,
) {
  const page = readFileSync(join(dir, file));
  const authority = new URL(config.origin).host;
  function reply(res: ServerResponse, status: number, value: unknown) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { ...(value as object), serverTime: Date.now() } : value));
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (![authority, "127.0.0.1:" + config.port, "localhost:" + config.port].includes(req.headers.host ?? ""))
      return reply(res, 403, {});
    if (req.url === "/" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(page);
      return;
    }
    if (req.method !== "POST" || !routes.includes(req.url ?? "")) return reply(res, 404, {});
    if (req.headers.origin !== config.origin || req.headers["content-type"] !== "application/json")
      return reply(res, 403, {});
    req.setEncoding("utf8");
    let text = "";
    for await (const chunk of req) {
      text += chunk.toString();
      if (Buffer.byteLength(text) > limit) return reply(res, 413, {});
    }
    const body = JSON.parse(text);

    const key = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1] ?? "";
    const [status, value] = await dispatch(req.url!, key, body);
    reply(res, status, value);
  }
  const server: Server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 400, {});
      else res.end();
    });
  });
  server.maxConnections = 24;
  server.setTimeout(5000, (s) => s.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, "127.0.0.1", resolve);
  });
  return {
    close: () =>
      new Promise<void>((resolve) => {
        reset();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
