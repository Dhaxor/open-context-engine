import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isBinaryBuffer, isKeyishPath, resolveWorkspacePath } from "../core/utils";
import { policyAllowsEdits } from "../core/policy";
import type { OpenContext } from "../core/context";
import type { GraphEdge } from "../core/code-graph";
import { extractMentions } from "./composer";
import type { SessionStore } from "../agent/session-store";

export type Connection = { path: string; via: string; symbol?: string };
export interface Impact {
  path: string;
  incoming: Connection[];
  outgoing: Connection[];
  tests: Connection[];
  symbols: { name: string; line: number }[];
  truncated: boolean;
}
export interface Note { id: string; path: string; text: string; revision: string; created: number }
export interface DocumentView { path: string; text: string; revision: string; editable: boolean }
const testPath = /(^|\/)(__tests__|tests?|specs?)\/|(?:[._-](?:test|spec)|^test_|\/test_)[._\w-]*$/i;

// Distinguish graph edges from test candidates inferred by filename.
export function impactOf(file: string, files: string[], incoming: GraphEdge[], outgoing: GraphEdge[]): Impact {
  const paths = new Set(files);
  const groups = { incoming: new Map<string, Connection>(), outgoing: new Map<string, Connection>(), tests: new Map<string, Connection>() };
  for (const [edges, side] of [[incoming, "incoming"], [outgoing, "outgoing"]] as const) {
    for (const edge of edges) {
      const p = side === "incoming" ? edge.sourcePath : edge.targetPath;
      if (p === file || !paths.has(p)) continue;
      const group = testPath.test(p) ? groups.tests : groups[side];
      if (!group.has(p) || edge.kind === "calls") group.set(p, {
        path: p, via: side === "incoming" ? ({ calls: "calls", imports: "imports" } as Record<string,string>)[edge.kind] ?? edge.kind : edge.kind,
        symbol: edge.targetSymbol,
      });
    }
  }
  const stem = path.posix.parse(file).name.toLowerCase();
  for (const p of files) {
    if (p === file || !testPath.test(p) || groups.tests.has(p)) continue;
    const name = path.posix.parse(p).name.toLowerCase().replace(/^test_/, "").replace(/[._-](test|spec)$/, "");
    if (stem === name && stem !== "index") groups.tests.set(p, { path: p, via: "name match" });
  }
  const rows = (m: Map<string, Connection>) => [...m.values()].slice(0, 40);
  return { path: file, incoming: rows(groups.incoming), outgoing: rows(groups.outgoing), tests: rows(groups.tests),
    symbols: [], truncated: Object.values(groups).some(m => m.size > 40) };
}

export function impactBrief(map: Impact): string {
  const group = (rows: Connection[]) => rows.slice(0, 8).map(e => e.path).join(", ") || "none found";
  return [map.path, "Referenced by: " + group(map.incoming), "Depends on: " + group(map.outgoing),
    "Candidate tests (coverage unconfirmed): " + group(map.tests)].join("\n");
}

export interface ChangeImpact {
  analyzed: number;
  callers: string[];
  dependencies: string[];
  tests: Connection[];
}

export class WorkspaceTools {
  constructor(private ctx: OpenContext, private history: SessionStore, readonly storage: string) {}

  paths() { return this.ctx.getIndexedPaths().filter(p => !isKeyishPath(p)); }
  impact(file: string, paths = this.paths()): Impact {
    if (!paths.includes(file)) throw Error("Choose an indexed file.");
    const db = this.ctx.getStore();
    const map = impactOf(file, paths, db.getGraphEdgesTo(file), db.getGraphEdgesFrom(file));
    map.symbols = db.getChunksByPath(file, 100).flatMap(c => c.symbolName ? [{ name: c.symbolName, line: c.startLine }] : []);
    return map;
  }
  changes(files: string[]): ChangeImpact {
    const paths = this.paths();
    const changed = new Set(files);
    const callers = new Set<string>(), dependencies = new Set<string>();
    const tests = new Map<string, Connection>();
    const selected = files.filter(f => paths.includes(f)).slice(0, 12);
    for (const file of selected) {
      const map = this.impact(file, paths);
      for (const row of map.incoming) if (!changed.has(row.path)) callers.add(row.path);
      for (const row of map.outgoing) if (!changed.has(row.path)) dependencies.add(row.path);
      for (const row of map.tests) {
        if (!tests.has(row.path) || row.via !== "name match") tests.set(row.path, row);
      }
    }
    return { analyzed: selected.length, callers: [...callers], dependencies: [...dependencies], tests: [...tests.values()] };
  }
  document(file: string): DocumentView {
    if (!this.paths().includes(file)) throw Error("Choose an indexed file.");
    const full = resolveWorkspacePath(this.ctx.getWorkspaceRoot(), file);
    const resolved = path.relative(fs.realpathSync(this.ctx.getWorkspaceRoot()), fs.realpathSync(full)).split(path.sep).join("/");
    if (resolved !== file || isKeyishPath(resolved)) throw Error("Open the original indexed path.");
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.size > 512 * 1024) throw Error("Open a text file under 512 KB.");
    const bytes = fs.readFileSync(full);
    if (isBinaryBuffer(bytes) || !Buffer.from(bytes.toString()).equals(bytes)) throw Error("Only UTF-8 text is editable.");
    return { path: file, text: bytes.toString(), revision: createHash("sha256").update(bytes).digest("hex"),
      editable: stat.nlink === 1 && policyAllowsEdits(this.ctx.getPolicy() ?? undefined) };
  }
  async save(file: string, revision: string, text: string) {
    if (typeof text !== "string" || text.includes("\0") || Buffer.byteLength(text) > 512 * 1024) throw Error("Invalid text or over 512 KB.");
    const before = this.document(file);
    if (!before.editable) throw Error("Editing is disabled for this file.");
    if (before.revision !== revision) throw Error("File changed on disk. Copy your edits and reopen before saving.");
    const full = resolveWorkspacePath(this.ctx.getWorkspaceRoot(), file);
    const tmp = full + "." + randomUUID() + ".tmp";
    fs.writeFileSync(tmp, text, { flag: "wx", mode: fs.statSync(full).mode });
    try { fs.renameSync(tmp, full); } catch (err) { fs.unlinkSync(tmp); throw err; }
    const updated = this.document(file);
    try {
      const result = await this.ctx.addFiles([{ path: file, contents: text }]);
      if (result?.failed?.length) throw Error("Index refresh failed.");
      this.ctx.getStore().resolveGraphTargets();
      return updated;
    } catch { return { ...updated, warning: "Saved. Index refresh failed, run oce index." }; }
  }
  private get noteFile() { return path.join(this.storage, "notes.json"); }
  notes(): Note[] {
    if (!fs.existsSync(this.noteFile)) return [];
    return JSON.parse(fs.readFileSync(this.noteFile, "utf8"));
  }
  changeNote(file: string, text?: string, remove?: string) {
    const notes = this.notes().filter(n => n.id !== remove);
    if (!remove) {
      const revision = this.document(file).revision;
      if (!text?.trim() || text.length > 1600) throw Error("Notes must be 1–1600 characters.");
      notes.unshift({ id: randomUUID(), path: file, text: text.trim(), revision, created: Date.now() });
    }
    writeLocal(this.noteFile, notes);
    return notes;
  }
  related(goal: string) {
    const known = new Set(this.paths());
    const matches = this.ctx.getStore().bm25Search(goal.slice(0, 512), 12).map(r => r.chunk.path);
    const explicit = extractMentions(goal);
    return [...new Set([...explicit, ...matches])].filter(p => known.has(p)).slice(0, 5);
  }
  brief(files: string[]) {
    const paths = this.paths();
    const maps = files.filter(p => paths.includes(p)).slice(0, 5).map(p => this.impact(p, paths));
    const notes = this.notes().filter(n => files.includes(n.path)).slice(0, 4).flatMap(n => {
      try { return this.document(n.path).revision === n.revision ? [n.path + " · " + n.text] : []; } catch { return []; }
    });
    return [...maps.map(impactBrief), ...notes].join("\n").slice(0, 4500);
  }
  sessions() { return this.history.list().filter(s => typeof s.id === "string" && /^[\w-]+$/.test(s.id)).slice(0, 150); }
}

export function writeLocal(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}
