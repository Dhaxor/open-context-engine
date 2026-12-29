import type { Link } from "./architecture";

export interface Location {
  id: number;
  file?: string;
}
export interface Neighbor extends Location {
  count: number;
  kinds: string[];
}

export function viewAt(links: Link[], center: Location) {
  const into = new Map<string, Neighbor>(),
    out = new Map<string, Neighbor>();
  const related: Link[] = [];
  function record(map: Map<string, Neighbor>, id: number, file: string, kind: string) {
    if (!center.file && center.id === id) return;
    const path = center.file ? file : undefined;
    const key = JSON.stringify([id, path]);
    const row = map.get(key) ?? { id, file: path, count: 0, kinds: [] as string[] };
    row.count++;
    if (!row.kinds.includes(kind)) row.kinds.push(kind);
    map.set(key, row);
  }
  for (const link of links) {
    const from = link.from === center.id && (!center.file || link.source === center.file);
    const to = link.to === center.id && (!center.file || link.target === center.file);
    if (!from && !to) continue;
    related.push(link);
    if (from) record(out, link.to, link.target, link.kind);
    if (to) record(into, link.from, link.source, link.kind);
  }
  const sort = (map: Map<string, Neighbor>) =>
    [...map.values()].sort(
      (a, b) => b.count - a.count || a.id - b.id || (a.file ?? "").localeCompare(b.file ?? ""),
    );
  return { related, inbound: sort(into), outbound: sort(out) };
}

/** Keep equal file names distinguishable before hover, even in a narrow column.
 * Start with the parent folder. Expand colliding folder/file pairs to full paths. */
export function folderLabels(rows: Neighbor[]): Map<string, string> {
  const labels = new Map<string, string>();
  const first = new Map<string, string>();
  for (const { file } of rows) {
    if (!file || labels.has(file)) continue;
    const slash = file.lastIndexOf("/");
    const start = slash < 0 ? 0 : file.lastIndexOf("/", slash - 1) + 1;
    const pair = file.slice(start);
    const other = first.get(pair);
    if (other !== undefined) {
      labels.set(other, other.slice(0, other.lastIndexOf("/") + 1));
      labels.set(file, file.slice(0, slash + 1));
    } else {
      first.set(pair, file);
      labels.set(file, slash < 0 ? "./" : (start ? "…/" : "") + file.slice(start, slash + 1));
    }
  }
  return labels;
}

export function leadFile(links: Link[], id: number) {
  const counts = new Map<string, number>();
  for (const link of links) {
    for (const file of [link.from === id ? link.source : null, link.to === id ? link.target : null]) {
      if (file) counts.set(file, (counts.get(file) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
}
