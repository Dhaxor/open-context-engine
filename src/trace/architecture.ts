import { posix } from "node:path";
import type { GraphEdge } from "../core/code-graph";

type Package = { file: string; name: string; requires: string[] };
export type ProjectGraph = {
  index: number;
  workspace: string;
  files: string[];
  edges: GraphEdge[];
  packages: Package[];
  partial: boolean;
};
type Group = { id: number; project: number; folder: string; files: string[]; degree: number };
export type Link = {
  from: number;
  to: number;
  source: string;
  target: string;
  kind: GraphEdge["kind"] | "package";
  symbol?: string;
};
export type Architecture = ReturnType<typeof architecture>;

// Package dependencies describe potential links. Never infer code-level edges
// from shared file names or treat two clones as a unique package provider.
export function packageMetadata(file: string, text: string): Package {
  const data = JSON.parse(text);
  const valid = (s: unknown): s is string =>
    typeof s === "string" && s.length <= 214 && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(s);
  const requires = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const list = data?.[field];
    if (list && typeof list === "object" && !Array.isArray(list))
      for (const key of Object.keys(list)) if (valid(key)) requires.add(key);
  }
  return { file, name: valid(data?.name) ? data.name : "", requires: [...requires] };
}

export function architecture(projects: ProjectGraph[]) {
  const modules: Group[] = [],
    links: Link[] = [];
  const packages = new Map<string, { group: Group; file: string }[]>();
  const needs: { group: Group; file: string; name: string }[] = [];
  const seen = new Set<string>();
  let partial = false;
  function add(link: Link) {
    if (links.length >= 12000) {
      partial = true;
      return;
    }
    const key = JSON.stringify(link);
    if (seen.has(key)) return;
    seen.add(key);
    links.push(link);
    modules[link.from].degree++;
    if (link.to !== link.from) modules[link.to].degree++;
  }
  for (const project of projects) {
    partial ||= project.partial;
    const folders = new Map<string, Group>(),
      files = new Map<string, Group>();
    for (const file of project.files) {
      const folder = posix.dirname(file);
      let group = folders.get(folder);
      if (!group) {
        group = { id: modules.length, project: project.index, folder, files: [], degree: 0 };
        modules.push(group);
        folders.set(folder, group);
      }
      group.files.push(file);
      files.set(file, group);
    }
    for (const edge of project.edges) {
      const from = files.get(edge.sourcePath),
        to = files.get(edge.targetPath);
      if (!from || !to || edge.sourcePath === edge.targetPath || edge.kind === "called_by") continue;
      add({
        from: from.id,
        to: to.id,
        source: edge.sourcePath,
        target: edge.targetPath,
        kind: edge.kind,
        symbol: edge.targetSymbol?.slice(0, 180),
      });
    }
    for (const pkg of project.packages) {
      const group = files.get(pkg.file);
      if (!group) continue;
      if (pkg.name) {
        const list = packages.get(pkg.name) ?? [];
        list.push({ group, file: pkg.file });
        packages.set(pkg.name, list);
      }
      for (const name of pkg.requires) needs.push({ group, file: pkg.file, name });
    }
  }
  for (const { group, file, name } of needs) {
    const owners = packages.get(name);
    if (owners?.length !== 1 || owners[0].group === group) continue;
    add({
      from: group.id,
      to: owners[0].group.id,
      source: file,
      target: owners[0].file,
      kind: "package",
      symbol: name,
    });
  }
  return {
    projects: projects.map(({ index, workspace }) => ({ index, workspace })),
    modules,
    links,
    partial,
  };
}
