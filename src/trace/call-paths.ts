import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { ParserPool } from "../core/ast-graph-shared";
import { moduleResolver } from "../core/code-graph";
import { computeBlobName } from "../core/utils";
import { bindingResolver } from "./call-bindings";
import { callSites, type CallSite, type SourceCalls } from "./call-sites";
import type { WorkspaceTools } from "./intelligence";

const extensions = /\.(?:[cm]?[jt]s|[jt]sx|py)$/;
const changed = "Caller evidence changed. Refresh the index and trace again.";
const id = (file: string, name: string) => JSON.stringify([file, name]);

// The graph ranks competing files. For evidence, require a unique indexed
// candidate instead of trusting a preferred extension or package root.
export function callerResolver(files: string[]) {
  const resolve = moduleResolver(files);
  const names = new Map<string, number>();
  for (const file of files) {
    const stem = file.replace(extensions, "");
    if (stem === file) continue;
    const key = (file.endsWith(".py") ? "py:" : "js:") + stem;
    const parent = key.replace(file.endsWith(".py") ? /\/__init__$/ : /\/index$/, "");
    for (const k of new Set([key, parent])) names.set(k, (names.get(k) ?? 0) + 1);
  }
  return (target: string, from: string) => {
    const found = resolve(target, from);
    if (!found || !extensions.test(found) || /\.d\.[cm]?ts$/.test(found)) return;
    const py = from.endsWith(".py");
    if (py !== found.endsWith(".py")) return;
    if (!py && target === found && /\.[cm]?tsx?$/.test(target)) return found;
    const stem = found.replace(extensions, "");
    const key =
      (py ? "py:" : "js:") +
      (target.endsWith("/") ||
      target.endsWith("/index") ||
      target.endsWith("/__init__") ||
      (!py && target.replace(/\.[cm]?jsx?$/, "") === stem)
        ? stem
        : stem.replace(py ? /\/__init__$/ : /\/index$/, ""));
    return names.get(key) === 1 ? found : undefined;
  };
}

export type CallerReport = Awaited<ReturnType<typeof callerPaths>>;
const standardScan = { files: 160, mib: 4, paths: 100, calls: 250000 };
const wideScan = { files: 480, mib: 16, paths: 250, calls: 500000 };

// Parse facts are reusable within one workspace. Bindings and reports are
// request-local. Even on a hit the caller checks policy, reads the current
// document and verifies it against the index. Adding/removing *any* path can
// change an import's uniqueness, so replace the cache when that list changes.
type SyntaxCache = {
  paths: string[];
  entries: Map<string, { hash: string; source: SourceCalls; size: number }>;
  size: number;
};
const syntax = new WeakMap<WorkspaceTools, SyntaxCache>();
function workspaceSyntax(tools: WorkspaceTools, paths: string[]) {
  const previous = syntax.get(tools);
  if (previous && previous.paths.length === paths.length && paths.every((p, i) => previous.paths[i] === p))
    return previous;
  const next: SyntaxCache = { paths: paths.slice(), entries: new Map(), size: 0 };
  syntax.set(tools, next);
  return next;
}
function remember(cache: SyntaxCache, path: string, hash: string, source: SourceCalls, size: number) {
  const previous = cache.entries.get(path);
  if (previous) {
    cache.size -= previous.size;
    cache.entries.delete(path);
  }
  cache.entries.set(path, { hash, source, size });
  cache.size += size;
  // Limit by both input bytes and number of modules. Do not retain the
  // parser or source buffers between scans.
  while (cache.entries.size > wideScan.files || cache.size > 8 * 1024 * 1024) {
    const oldest = cache.entries.keys().next().value!;
    cache.size -= cache.entries.get(oldest)!.size;
    cache.entries.delete(oldest);
  }
}

export async function callerPaths(
  tools: WorkspaceTools,
  file: string,
  symbol: string,
  signal?: AbortSignal,
  wide = false,
) {
  const limits = wide ? wideScan : standardScan;
  const byteLimit = limits.mib * 1024 * 1024;
  const reached = new Set<keyof typeof limits>();
  function limit(reason: keyof typeof limits) {
    reached.add(reason);
  }
  // Count only the facts we observed. An unresolved call in a scanned file
  // may be unrelated to the selected symbol. Neither path names nor parser
  // errors from rejected sources should enter a report.
  const gaps = { changed: 0, unavailable: 0, syntax: 0, imports: 0, calls: 0, fanout: 0, depth: 0 };
  const unresolved = new WeakSet<object>();
  const capped = new Set<string>();
  const paths = tools.paths().sort();
  const permitted = new Set(paths);
  if (!permitted.has(file) || !tools.gitPathAllowed(file) || !symbol || symbol.length > 200)
    throw Error("Choose an indexed symbol.");
  if (!extensions.test(file)) throw Error("Trace callers supports JavaScript, TypeScript and Python.");
  const hashes = tools.indexedHashes();
  const cache = workspaceSyntax(tools, paths);
  const resolve = callerResolver(paths);
  const pool = new ParserPool();
  const scanned = new Map<string, SourceCalls | undefined>();
  const used = new Set([file]);
  let bytes = 0,
    skipped = 0;
  async function scan(path: string) {
    signal?.throwIfAborted();
    if (scanned.has(path)) return scanned.get(path);
    if (scanned.size >= limits.files || bytes >= byteLimit) {
      limit(scanned.size >= limits.files ? "files" : "mib");
      return;
    }
    scanned.set(path, undefined);
    if (scanned.size % 4 === 0) await setImmediate();
    signal?.throwIfAborted();
    let failure: "unavailable" | "syntax" = "unavailable";
    try {
      if (!extensions.test(path) || !permitted.has(path) || !tools.gitPathAllowed(path)) throw Error();
      const { text } = tools.document(path, paths);
      const size = Buffer.byteLength(text);
      bytes += size;
      if (bytes > byteLimit) {
        limit("mib");
        skipped++;
        return;
      }
      const hash = computeBlobName(path, text);
      if (hash !== hashes.get(path)) {
        gaps.changed++;
        skipped++;
        return;
      }
      failure = "syntax";
      const hit = cache.entries.get(path);
      const source = hit?.hash === hash ? hit.source : await callSites(pool, path, text, resolve);
      remember(cache, path, hash, source, size);
      scanned.set(path, source);
      if (source.ambiguous) gaps.imports++;
      return source;
    } catch {
      skipped++;
      gaps[failure]++;
      return undefined;
    }
  }
  try {
    const root = await scan(file);
    if (!root) throw Error("Cannot read current syntax. Check the file and refresh the index.");
    const bind = bindingResolver(scan);
    const pieces = symbol.split(".");
    const address =
      pieces.length === 2
        ? { file, name: pieces[0], member: pieces[1], dispatch: "static" as const }
        : pieces.length === 3 && pieces[1] === "prototype"
          ? { file, name: pieces[0], member: pieces[2], dispatch: "instance" as const }
          : { file, name: symbol };
    const entry = await bind(address, false, pieces.length === 1);
    if (!entry)
      throw Error(
        "Choose a named, exported function or class method. Ambiguous and dynamic bindings are skipped.",
      );
    const { target } = entry;
    for (const path of entry.evidence) used.add(path);
    const queue = target.methods ? [] : [{ ...target, sites: [] as CallSite[] }];
    const chains: CallSite[][] = [];
    const expanded = new Set([id(target.file, target.name)]);
    let remaining = limits.calls;
    const adjacency = new Map<string, Map<string, CallSite[]>>();
    const localAdjacency = new Map<string, Map<string, CallSite[]>>();
    async function incoming(dest: string, name: string) {
      const existing = adjacency.get(dest);
      if (existing) return existing;
      // A private helper can only be called inside its own module. Save
      // the file budget for deeper paths. A later public sibling still
      // needs the full importer scan, including aliases and re-exports.
      const source = scanned.get(dest)!;
      const exported = source.definitions.get(name)?.method?.owner ?? name;
      const localOnly =
        !source.opaqueExports &&
        !Array.from(source.exposed.values()).includes(exported) &&
        !Array.from(source.instances.values()).some((site) => site.name === exported);
      if (localOnly && localAdjacency.has(dest)) return localAdjacency.get(dest)!;
      const edges = new Map<string, CallSite[]>();
      (localOnly ? localAdjacency : adjacency).set(dest, edges);
      // Walk backwards only through files that forward the current module.
      // Then prove each site forwards to the selected definition, including
      // the absence of conflicting names in the other wildcard branches.
      const routes = new Set([dest]);
      const candidates = new Set([dest]);
      for (const current of routes) {
        if (localOnly) break;
        const sources = tools.callCandidates(current, current === dest ? exported : undefined);
        if (sources.length >= 500 && !capped.has(current)) {
          capped.add(current);
          gaps.fanout++;
        }
        for (const path of new Set(sources.slice(0, 500))) {
          const module = await scan(path);
          if (!module) continue;
          candidates.add(path);
          if (routes.has(path)) continue;
          if (
            Array.from(module.fields.values()).some((field) => field?.address.file === current) ||
            Array.from(module.bases.values()).some(
              (base) => base.address.file === current || base.argument?.address.file === current,
            ) ||
            module.stars.some((item) => item?.file === current) ||
            Array.from(module.forwards.values()).some((item) => item?.file === current)
          )
            routes.add(path);
        }
      }
      // When a generated client has hundreds of calls in a single file,
      // retain one example per source before filling the remaining slots.
      const repeats = new Map<string, number[]>();
      for (const candidate of candidates) {
        const represented = new Set<string>();
        signal?.throwIfAborted();
        const data = scanned.get(candidate)!;
        for (const { destination, local, ...site } of data.calls) {
          if (--remaining < 0) {
            limit("calls");
            return edges;
          }
          if (!routes.has(destination.file) && !destination.spreads?.some((s) => routes.has(s.source)))
            continue;
          const match = await bind(destination, local);
          // The same call can be encountered through several target files.
          if (match === null && !unresolved.has(destination)) {
            unresolved.add(destination);
            gaps.calls++;
          }
          if (!match || match.target.file !== dest) continue;
          const binding = match.target.name;
          const list = edges.get(binding) ?? [];
          let slot = list.length;
          if (slot >= limits.paths) {
            limit("paths");
            if (represented.has(binding)) continue;
            const replace = repeats.get(binding)?.pop();
            if (replace === undefined) continue;
            slot = replace;
          } else if (represented.has(binding)) {
            const extra = repeats.get(binding) ?? [];
            extra.push(slot);
            repeats.set(binding, extra);
          }
          represented.add(binding);
          for (const path of match.evidence) used.add(path);
          list[slot] = match.via.length ? { ...site, via: [...(site.via ?? []), ...match.via] } : site;
          edges.set(binding, list);
        }
      }
      return edges;
    }
    // Show every distinct call site. Where routes converge, expand the shortest
    // route once to avoid path explosion in recursive or diamond-shaped graphs.
    walk: for (const next of queue) {
      const sites = (await incoming(next.file, next.name)).get(next.name) ?? [];
      sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
      for (const site of sites) {
        const key = id(site.file, site.name);
        if (key === id(target.file, target.name) || next.sites.some((s) => id(s.file, s.name) === key))
          continue;
        if (chains.length >= limits.paths) {
          limit("paths");
          break walk;
        }
        const chain = [site, ...next.sites];
        chains.push(chain);
        used.add(site.file);
        if (expanded.has(key)) continue;
        expanded.add(key);
        if (chain.length < 5) queue.push({ ...site, sites: chain });
        else gaps.depth++;
      }
    }
    signal?.throwIfAborted();
    // Parsing yielded to other work. Recheck the entire evidence set before
    // returning a report, including intermediate files that are not being opened.
    const now = tools.indexedHashes();
    const digest = createHash("sha256").update(JSON.stringify([wide, target, entry.via, chains]));
    const revisions = new Map<string, string>();
    for (const path of used) {
      const hash = hashes.get(path);
      if (hash !== now.get(path) || !tools.gitPathAllowed(path)) throw Error(changed);
      const source = tools.document(path, paths);
      if (hash !== computeBlobName(path, source.text)) throw Error(changed);
      revisions.set(path, source.revision);
      digest.update(hash);
    }
    return {
      ...structuredClone({ target, via: entry.via, chains }),
      wide,
      limits,
      reached: Array.from(reached),
      partial: reached.size > 0 || Object.values(gaps).some(Boolean),
      gaps,
      skipped,
      scanned: scanned.size - skipped,
      revision: digest.digest("hex"),
      sources: Object.fromEntries(revisions),
    };
  } finally {
    pool.disposeAll();
  }
}

// A fresh report derives the location server-side. No file or line supplied
// by the client is trusted as a jump destination.
export function callLocation(
  data: CallerReport,
  revision: unknown,
  chain: unknown,
  hop: unknown,
  forward?: unknown,
) {
  if (data.revision !== revision) throw Error(changed);
  if (
    typeof chain !== "number" ||
    !Number.isSafeInteger(chain) ||
    typeof hop !== "number" ||
    !Number.isSafeInteger(hop)
  )
    throw Error("Invalid caller location.");
  const definition = chain === -1 && hop === 0;
  const call = data.chains[chain]?.[hop];
  if (forward !== undefined && (typeof forward !== "number" || !Number.isSafeInteger(forward)))
    throw Error("Invalid caller location.");
  const site =
    forward === undefined
      ? definition
        ? data.target
        : call
      : (definition ? data.via : call?.via)?.[forward];
  if (!site) throw Error("Invalid caller location.");
  return {
    file: site.file,
    line: site.line,
    column: site.column ?? 1,
    revision: data.sources[site.file],
  };
}
