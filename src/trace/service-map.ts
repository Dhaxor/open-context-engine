import type { Node } from "web-tree-sitter";
import { ParserPool } from "../core/ast-graph-shared";
import { computeBlobName } from "../core/utils";
import type { WorkspaceTools } from "./intelligence";
import { setImmediate } from "node:timers/promises";

import { contractReferences } from "./openapi-map";
import { pythonHandlers } from "./python-routes";
import { resourceReader } from "./resource-map";

import type { RootDocument, Spread } from "./graphql-fragments";

type Role = "client" | "handler" | "contract";
export interface Reference {
  role: Role;
  method: string;
  route: string;
  line: number;
  operation?: string;
  /** Source locations of root spreads, from the operation to the selected field. */
  via?: Spread[];
  /** Generated document binding or client constructor and method. */
  symbol?: string;
  input?: string;
  output?: string;
  codes?: string[];
}
export type ServiceSite = Reference & { project: number; file: string; revision: string };
export type ServiceProtocol = "http" | "graphql" | "grpc";
export type ServiceMap = Awaited<ReturnType<typeof serviceMap>>;
const verbs = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);

function localRoute(s: string) {
  if (s.length > 200 || !/^\/(?!\/)[a-zA-Z0-9_/.{}:-]*$/.test(s) || s.includes("//")) return;
  const parts = s.split("/");
  for (const part of parts) {
    if (part === "." || part === "..") return;
    if (/[{}:]/.test(part) && !/^(:\w+|\{\w+\})$/.test(part)) return;
  }
  return parts.map((part) => (part.startsWith(":") ? "{" + part.slice(1) + "}" : part)).join("/");
}
function literal(n?: Node | null) {
  if (!n || !["string", "template_string"].includes(n.type)) return;
  const text = n.text;
  if (!/^(['"\x60])[^\r\n\\]*\1$/.test(text) || text.includes("${")) return;
  return text.slice(1, -1);
}
function fetchMethod(options?: Node | null) {
  if (!options) return "GET";
  if (options.type !== "object") return;
  let method: string | undefined;
  for (const opt of options.namedChildren) {
    if (!opt || opt.type === "comment") continue;
    if (opt.type !== "pair") return;
    const key = opt.childForFieldName("key");
    if (!key || !["property_identifier", "string"].includes(key.type)) return;
    const property = key.type === "string" ? literal(key) : key.text;
    if (!property || property.includes("\\")) return;
    if (property !== "method") continue;
    if (method !== undefined) return;
    method = literal(opt.childForFieldName("value"))?.toUpperCase();
    if (!method) return;
  }
  return method ?? "GET";
}

export async function routeReferences(pool: ParserPool, file: string, text: string): Promise<Reference[]> {
  if (/\.(?:json|ya?ml)$/i.test(file))
    return contractReferences(text, /\.json$/i.test(file), localRoute, verbs);
  if (!/\b(?:axios|fetch|app|router|server|fastify|requests|httpx|flask|fastapi|APIResource)\b/.test(text))
    return [];
  const parsed = await pool.parseFile(file, text);
  if (!parsed) throw Error("Cannot parse service evidence.");
  try {
    const py = parsed.language === "python";
    const result: Reference[] = [];
    const reader = !py && text.includes("APIResource") ? resourceReader(parsed.tree.rootNode) : undefined;
    const calls = parsed.tree.rootNode.descendantsOfType(py ? "call" : "call_expression");
    for (const node of calls) {
      if (!node || node.hasError) continue;
      const callee = node.childForFieldName("function");
      if (!callee || callee.endIndex - callee.startIndex > 64) continue;
      const args = node.childForFieldName("arguments")?.namedChildren.filter((n) => n?.type !== "comment");
      const value = literal(args?.[0]);
      const sdk = reader?.(node, callee.text, args?.[0], value);
      if (sdk) {
        const route = localRoute(sdk.route.split(/[?#]/, 1)[0]);
        if (route) result.push({ ...sdk, route, role: "client", line: node.startPosition.row + 1 });
        if (result.length > 100) break;
        continue;
      }
      if (!value) continue;
      let method: string | undefined, role: Role;
      if (!py && callee.text === "fetch") {
        method = fetchMethod(args?.[1]);
        role = "client";
      } else {
        const match = /^(\w+)\.(get|post|put|delete|patch|head|options)$/.exec(callee.text);
        if (!match) continue;
        method = match[2].toUpperCase();
        if (py ? ["requests", "httpx"].includes(match[1]) : match[1] === "axios") role = "client";
        else if (["app", "router", "fastify", "server"].includes(match[1]) && !py && (args?.length ?? 0) > 1)
          role = "handler";
        else continue;
      }
      const route = localRoute(role === "client" ? value.split(/[?#]/, 1)[0] : value);
      if (method && verbs.has(method) && route)
        result.push({ method, route, role, line: node.startPosition.row + 1 });
      if (result.length > 100) break;
    }
    if (py) {
      const handlers = pythonHandlers(parsed.tree.rootNode, literal, localRoute, verbs);
      return result
        .concat(handlers)
        .sort((a, b) => a.line - b.line)
        .slice(0, 101);
    }
    return result;
  } finally {
    parsed.dispose();
  }
}

export async function serviceMap(
  projects: { tools: WorkspaceTools; index: number }[],
  signal?: AbortSignal,
  protocol: ServiceProtocol = "http",
  wide = false,
  focus?: ReadonlySet<string>,
) {
  const limits = focus ? {files:64,bytes:1024*1024,sites:120} : wide
    ? { files: 1024, bytes: 16 * 1024 * 1024, sites: 1000 }
    : { files: 256, bytes: 4 * 1024 * 1024, sites: 500 };
  const reached = new Set<keyof typeof limits>();
  const graphql = protocol === "graphql";
  const grpc = protocol === "grpc";
  const FragmentIndex = graphql ? (await import("./graphql-fragments")).FragmentIndex : undefined;
  let fragmentGaps = 0;
  const references = grpc
    ? (await import("./grpc-map")).grpcReferences
    : graphql
      ? (await import("./graphql-map")).graphqlReferences
      : routeReferences;
  const eligible = grpc
    ? /\.(?:[mc]?[jt]sx?|py|proto)$/i
    : graphql
      ? /\.(?:[mc]?[jt]sx?|graphql|gql)$/i
      : /\.(?:[mc]?[jt]sx?|py|json|ya?ml)$/i;
  const groups = new Map<string, ServiceSite[]>();
  function record(site: ServiceSite) {
    const key = site.method + " " + site.route.replace(/\{\w+\}/g, "{}");
    const sites = groups.get(key) ?? [];
    sites.push(site);
    groups.set(key, sites);
  }
  const pool = new ParserPool();
  let scanned = 0,
    skipped = 0,
    stale = 0;
  try {
    for (const { tools, index } of projects) {
      const fragments = FragmentIndex && new FragmentIndex();
      const fileCounts = new Map<string, number>();
      const limited = new Set<string>();
      const files = tools.paths();
      const candidates = files.filter(
        (file) =>
          eligible.test(file) &&
          !/(^|\/)(?:package(?:-lock)?|tsconfig)\.json$/.test(file) &&
          tools.gitPathAllowed(file),
      );
      const weight = (s: string) =>
        /(^|[./_-])(?:api|openapi|swagger|routes?|app|server|client|handlers?|graphql|gql|resolvers|schema|grpc|proto)[./_-]/i.test(
          s,
        )
          ? 0
          : 1;
      candidates.sort((a, b) => Number(!!focus?.has(b))-Number(!!focus?.has(a)) || weight(a) - weight(b) || a.localeCompare(b));
      const hashes = tools.indexedHashes();
      let bytes = 0,
        hits = 0;
      for (let i = 0; i < candidates.length; i++) {
        if (i % 8 === 0) await setImmediate();
        signal?.throwIfAborted();
        if (i >= limits.files || bytes >= limits.bytes || hits >= limits.sites) {
          if (i >= limits.files) reached.add("files");
          if (bytes >= limits.bytes) reached.add("bytes");
          if (hits >= limits.sites) reached.add("sites");
          skipped += candidates.length - i;
          break;
        }
        const file = candidates[i];
        try {
          const { text, revision } = tools.document(file, files);
          bytes += Buffer.byteLength(text);
          if (bytes > limits.bytes) {
            reached.add("bytes");
            skipped += candidates.length - i;
            break;
          }
          if (computeBlobName(file, text) !== hashes.get(file)) {
            stale++;
            continue;
          }
          const documents: RootDocument[] = [];
          const refs = await references(pool, file, text, documents);
          fragments?.add({ file, revision }, documents);
          scanned++;
          if (refs.length > 100 || hits + refs.length > limits.sites) limited.add(file);
          if (fragments) fileCounts.set(file, Math.min(100, refs.length));
          if (hits + Math.min(refs.length, 100) > limits.sites) reached.add("sites");
          for (const ref of refs.slice(0, Math.min(100, limits.sites - hits))) {
            record({ ...ref, project: index, file, revision });
            hits++;
          }
        } catch {
          skipped++;
        }
      }
      if (fragments) {
        fragmentGaps += fragments.expand((site, origin) => {
          if (hits >= limits.sites) {
            reached.add("sites");
            limited.add(origin);
            return false;
          }
          // A shared fragment counts toward both the caller and field file.
          for (const file of [origin, site.file]) {
            if ((fileCounts.get(file) ?? 0) >= 100) {
              limited.add(file);
              return true;
            }
          }
          for (const file of new Set([origin, site.file]))
            fileCounts.set(file, (fileCounts.get(file) ?? 0) + 1);
          record({ ...site, project: index });
          hits++;
          return true;
        }, signal);
      }
      skipped += limited.size;
    }
  } finally {
    pool.disposeAll();
  }
  const endpoints = [...groups.values()]
    .map((sites) => {
      const { method, route } = sites.find((r) => r.role === "contract") ?? sites[0];
      const handlers = sites.filter((r) => r.role === "handler").length;
      const schemas = sites.filter((r) => r.role === "contract").length;
      const roles = new Set(sites.map((r) => r.role)).size;
      const mismatch = grpc && new Set(sites.map((s) => s.operation)).size > 1;
      return { method, route, sites, roles, ambiguous: handlers > 1 || schemas > 1, mismatch };
    })
    .sort((a, b) => b.roles - a.roles || a.route.localeCompare(b.route) || a.method.localeCompare(b.method));
  return {
    scanned,
    skipped,
    stale,
    endpoints,
    wide,
    limits,
    reached: [...reached],
    ...(graphql && { fragmentGaps }),
  };
}
