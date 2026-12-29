import type { WorkspaceTools } from "./intelligence";
import { privateLine } from "./private-line";
import type { ServiceProtocol } from "./service-map";
import { computeBlobName } from "../core/utils";

export type TaskLink = {
  path: string;
  line: number;
  from: string;
  via: "call" | "consumer" | "contract" | "handler";
  label: string;
  depth: number;
};
export type TaskLinks = { routes: TaskLink[]; partial: boolean };

// Scope is local to this checkout. No inferred edges from a sibling project
// or uncommitted URL literals get copied into another project's prompts.
export async function taskLinks(
  tools: WorkspaceTools,
  goal: string,
  files: string[],
  stop?: AbortSignal,
): Promise<TaskLinks> {
  stop?.throwIfAborted();
  const result: TaskLinks = { routes: [], partial: false };
  if (!files.length) return result;
  const paths = tools.paths(),
    known = new Set(paths),
    hashes = tools.indexedHashes();
  const deadline = AbortSignal.timeout(4000);
  const signal = stop ? AbortSignal.any([stop, deadline]) : deadline;
  const roots = new Set<string>();
  const protocols = new Set<ServiceProtocol>();
  let query: { file: string; symbol: string } | undefined;
  for (const file of files.slice(0, 5)) {
    if (!known.has(file) || !tools.gitPathAllowed(file) || privateLine(file)) continue;
    try {
      const doc = tools.document(file, paths);
      if (computeBlobName(file, doc.text) !== hashes.get(file)) {
        result.partial = true;
        continue;
      }
      roots.add(file);
      const sample = file + " " + doc.text.slice(0, 16384);
      if (/\.proto\b|\b(?:grpc|rpc)\b/i.test(sample)) protocols.add("grpc");
      if (/\b(?:graphql|gql|resolvers?|mutation|type query)\b/i.test(sample)) protocols.add("graphql");
      if (/\b(?:fetch|axios|app|router|api|openapi|swagger|fastapi|routes?)\b/i.test(sample))
        protocols.add("http");
      if (!query && /\.(?:[cm]?[jt]sx?|py)$/i.test(file)) {
        const symbols = tools.impact(file, paths).symbols;
        const symbol = symbols
          .filter((x) => x.name.length > 2 && goal.toLowerCase().includes(x.name.toLowerCase()))
          .sort((a, b) => b.name.length - a.name.length)[0]?.name;
        if (symbol && !privateLine(symbol)) query = { file, symbol };
      }
    } catch {
      result.partial = true;
    }
  }
  if (!roots.size) return result;
  const seen = new Set<string>(),
    used = new Set<string>(roots);
  function add(link: TaskLink) {
    if (
      !known.has(link.path) ||
      !tools.gitPathAllowed(link.path) ||
      privateLine(link.path) ||
      privateLine(link.label) ||
      privateLine(link.from)
    )
      return;
    const key = [link.path, link.line, link.from, link.via].join("\0");
    if (seen.has(key)) return;
    if (result.routes.length >= 20) {
      result.partial = true;
      return;
    }
    seen.add(key);
    used.add(link.path);
    used.add(link.from);
    result.routes.push(link);
  }
  try {
    if (query) {
      try {
        const { callerPaths } = await import("./call-paths");
        const report = await callerPaths(tools, query.file, query.symbol, signal);
        result.partial ||= report.partial;
        for (const source of Object.keys(report.sources)) used.add(source);
        for (const chain of report.chains.slice(0, 16)) {
          const [site, caller] = chain;
          add({
            path: site.file,
            line: site.line,
            from: caller?.file ?? query.file,
            via: "call",
            depth: chain.length,
            label: chain.length === 1 ? "Direct call" : "Caller at depth " + chain.length,
          });
        }
        if (report.chains.length > 16) result.partial = true;
      } catch {
        result.partial = true;
      }
    }
    for (const protocol of protocols) {
      signal.throwIfAborted();
      const { serviceMap } = await import("./service-map");
      const report = await serviceMap([{ tools, index: 0 }], signal, protocol, false, roots);
      result.partial ||= !!(report.skipped || report.stale || report.reached.length || report.fragmentGaps);
      for (const endpoint of report.endpoints) {
        if (endpoint.roles < 2) continue;
        const first = endpoint.sites.find((s) => roots.has(s.file));
        if (!first) continue;
        if (endpoint.ambiguous || endpoint.mismatch) {
          result.partial = true;
          continue;
        }
        for (const site of endpoint.sites) {
          const from = endpoint.sites.find(
            (other) => roots.has(other.file) && other.file !== site.file && other.role !== site.role,
          );
          if (!from) continue;
          add({
            path: site.file,
            line: site.line,
            from: from.file,
            via: site.role === "client" ? "consumer" : site.role,
            label: protocol.toUpperCase() + " " + site.role + " · " + endpoint.method.slice(0, 48),
            depth: 1,
          });
        }
      }
    }
  } catch {
    result.partial = true;
  }
  stop?.throwIfAborted();
  // The parsers yield to other requests. Invalidate the whole chain if an
  // import, a declaration or the target moved during analysis.
  if (result.routes.length) {
    const live = tools.indexedHashes();
    for (const file of used) {
      try {
        if (
          tools.gitPathAllowed(file) &&
          live.get(file) === hashes.get(file) &&
          computeBlobName(file, tools.document(file, paths).text) === live.get(file)
        )
          continue;
      } catch {
        /* no evidence from unavailable sources */
      }
      return { routes: [], partial: true };
    }
  }
  return result;
}
