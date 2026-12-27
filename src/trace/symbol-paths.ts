import type { Link } from "./architecture";

export type Reference = Pick<Link, "target" | "to"> & { symbol: string };

// Module IDs are unique across the combined map. Never join by path alone:
// two projects can contain the same filename and the same exported symbol.
function key(id: number, file: string) {
  return JSON.stringify([id, file]);
}

export function references(links: Link[], id: number) {
  const choices = new Map<string, Reference>();
  for (const { to, target, symbol, kind } of links) {
    if (to !== id || !symbol || kind === "package" || kind === "called_by") continue;
    choices.set(JSON.stringify([target, symbol]), { to, target, symbol });
  }
  return [...choices.values()].sort(
    (a, b) => a.symbol.localeCompare(b.symbol) || a.target.localeCompare(b.target),
  );
}

// Shortest indexed path per dependent file. Only the innermost reference
// is symbol-specific. Further hops represent possible file-level impact.
export function symbolPaths(links: Link[], ref: Reference) {
  const incoming = new Map<string, Link[]>();
  for (const link of links) {
    if (link.kind === "package" || link.kind === "called_by") continue;
    const id = key(link.to, link.target);
    const list = incoming.get(id) ?? [];
    list.push(link);
    incoming.set(id, list);
  }
  const root = key(ref.to, ref.target);
  const seen = new Set([root]);
  const paths: Link[][] = [];
  const queue: { id: string; path: Link[] }[] = [{ id: root, path: [] }];
  for (const { id, path } of queue) {
    for (const edge of incoming.get(id) ?? []) {
      if (!path.length && edge.symbol !== ref.symbol) continue;
      const next = key(edge.from, edge.source);
      if (seen.has(next)) continue;
      if (paths.length >= 100) return { paths, partial: true };
      seen.add(next);
      const chain = [edge, ...path];
      paths.push(chain);
      if (chain.length < 3) queue.push({ id: next, path: chain });
    }
  }
  return { paths, partial: false };
}
