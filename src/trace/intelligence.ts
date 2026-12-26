import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isBinaryBuffer, isKeyishPath, resolveWorkspacePath } from "../core/utils";
import { policyAllowsEdits } from "../core/policy";
import type { OpenContext } from "../core/context";
import type { GraphEdge } from "../core/code-graph";
import { extractMentions } from "./composer";
import { queryLanguageServer, type LensHit } from "./language";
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
export interface Note {
  id: string;
  path: string;
  text: string;
  revision: string;
  created: number;
}
export interface DocumentView {
  path: string;
  text: string;
  revision: string;
  editable: boolean;
}
const testPath = /(^|\/)(__tests__|tests?|specs?)\/|(?:[._-](?:test|spec)|^test_|\/test_)[._\w-]*$/i;

// Distinguish graph edges from test candidates inferred by filename.
export function impactOf(file: string, files: string[], incoming: GraphEdge[], outgoing: GraphEdge[]): Impact {
  const paths = new Set(files);
  const groups = {
    incoming: new Map<string, Connection>(),
    outgoing: new Map<string, Connection>(),
    tests: new Map<string, Connection>(),
  };
  for (const [edges, side] of [
    [incoming, "incoming"],
    [outgoing, "outgoing"],
  ] as const) {
    for (const edge of edges) {
      const p = side === "incoming" ? edge.sourcePath : edge.targetPath;
      if (p === file || !paths.has(p)) continue;
      const group = testPath.test(p) ? groups.tests : groups[side];
      if (!group.has(p) || edge.kind === "calls")
        group.set(p, {
          path: p,
          via:
            side === "incoming"
              ? (({ calls: "calls", imports: "imports" } as Record<string, string>)[edge.kind] ?? edge.kind)
              : edge.kind,
          symbol: edge.targetSymbol,
        });
    }
  }
  const stem = path.posix.parse(file).name.toLowerCase();
  for (const p of files) {
    if (p === file || !testPath.test(p) || groups.tests.has(p)) continue;
    const name = path.posix
      .parse(p)
      .name.toLowerCase()
      .replace(/^test_/, "")
      .replace(/[._-](test|spec)$/, "");
    if (stem === name && stem !== "index") groups.tests.set(p, { path: p, via: "name match" });
  }
  const rows = (m: Map<string, Connection>) => [...m.values()].slice(0, 40);
  return {
    path: file,
    incoming: rows(groups.incoming),
    outgoing: rows(groups.outgoing),
    tests: rows(groups.tests),
    symbols: [],
    truncated: Object.values(groups).some((m) => m.size > 40),
  };
}

export function impactBrief(map: Impact): string {
  const group = (rows: Connection[]) =>
    rows
      .slice(0, 8)
      .map((e) => e.path)
      .join(", ") || "none found";
  return [
    map.path,
    "Referenced by: " + group(map.incoming),
    "Depends on: " + group(map.outgoing),
    "Candidate tests (coverage unconfirmed): " + group(map.tests),
  ].join("\n");
}

export interface ChangeImpact {
  analyzed: number;
  callers: string[];
  dependencies: string[];
  tests: Connection[];
}

export interface LearnedCheck {
  file: string;
  check: string;
  fingerprint: string;
  recovered: boolean;
  timestamp: number;
}

export class WorkspaceTools {
  languageServer?: string;
  constructor(
    private ctx: OpenContext,
    private history: SessionStore,
    readonly storage: string,
  ) {}

  paths() {
    return this.ctx.getIndexedPaths().filter((p) => !isKeyishPath(p) && !p.split("/").includes(".git"));
  }
  impact(file: string, paths = this.paths()): Impact {
    if (!paths.includes(file)) throw Error("Choose an indexed file.");
    const db = this.ctx.getStore();
    const map = impactOf(file, paths, db.getGraphEdgesTo(file), db.getGraphEdgesFrom(file));
    map.symbols = db
      .getChunksByPath(file, 100)
      .flatMap((c) => (c.symbolName ? [{ name: c.symbolName, line: c.startLine }] : []));
    return map;
  }
  changes(files: string[]): ChangeImpact {
    const paths = this.paths();
    const changed = new Set(files);
    const callers = new Set<string>(),
      dependencies = new Set<string>();
    const tests = new Map<string, Connection>();
    const selected = files.filter((f) => paths.includes(f)).slice(0, 12);
    for (const file of selected) {
      const map = this.impact(file, paths);
      for (const row of map.incoming) if (!changed.has(row.path)) callers.add(row.path);
      for (const row of map.outgoing) if (!changed.has(row.path)) dependencies.add(row.path);
      for (const row of map.tests) {
        if (!tests.has(row.path) || row.via !== "name match") tests.set(row.path, row);
      }
    }
    return {
      analyzed: selected.length,
      callers: [...callers],
      dependencies: [...dependencies],
      tests: [...tests.values()],
    };
  }
  document(file: string): DocumentView {
    if (!this.paths().includes(file)) throw Error("Choose an indexed file.");
    const full = resolveWorkspacePath(this.ctx.getWorkspaceRoot(), file);
    const resolved = path
      .relative(fs.realpathSync(this.ctx.getWorkspaceRoot()), fs.realpathSync(full))
      .split(path.sep)
      .join("/");
    if (resolved !== file || isKeyishPath(resolved)) throw Error("Open the original indexed path.");
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.size > 512 * 1024) throw Error("Open a text file under 512 KB.");
    const bytes = fs.readFileSync(full);
    if (isBinaryBuffer(bytes) || !Buffer.from(bytes.toString()).equals(bytes))
      throw Error("Only UTF-8 text is editable.");
    return {
      path: file,
      text: bytes.toString(),
      revision: createHash("sha256").update(bytes).digest("hex"),
      editable: stat.nlink === 1 && policyAllowsEdits(this.ctx.getPolicy() ?? undefined),
    };
  }
  async save(file: string, revision: string, text: string) {
    if (typeof text !== "string" || text.includes("\0") || Buffer.byteLength(text) > 512 * 1024)
      throw Error("Invalid text or over 512 KB.");
    const before = this.document(file);
    if (!before.editable) throw Error("Editing is disabled for this file.");
    if (before.revision !== revision)
      throw Error("File changed on disk. Copy your edits and reopen before saving.");
    const full = resolveWorkspacePath(this.ctx.getWorkspaceRoot(), file);
    const tmp = full + "." + randomUUID() + ".tmp";
    fs.writeFileSync(tmp, text, { flag: "wx", mode: fs.statSync(full).mode });
    try {
      fs.renameSync(tmp, full);
    } catch (err) {
      fs.unlinkSync(tmp);
      throw err;
    }
    const updated = this.document(file);
    try {
      const result = await this.ctx.addFiles([{ path: file, contents: text }]);
      if (result?.failed?.length) throw Error("Index refresh failed.");
      this.ctx.getStore().resolveGraphTargets();
      return updated;
    } catch {
      return { ...updated, warning: "Saved. Index refresh failed, run oce index." };
    }
  }
  private get noteFile() {
    return path.join(this.storage, "notes.json");
  }
  notes(): Note[] {
    if (!fs.existsSync(this.noteFile)) return [];
    return JSON.parse(fs.readFileSync(this.noteFile, "utf8"));
  }
  changeNote(file: string, text?: string, remove?: string) {
    const notes = this.notes().filter((n) => n.id !== remove);
    if (!remove) {
      const revision = this.document(file).revision;
      if (!text?.trim() || text.length > 1600) throw Error("Notes must be 1–1600 characters.");
      notes.unshift({ id: randomUUID(), path: file, text: text.trim(), revision, created: Date.now() });
    }
    writeLocal(this.noteFile, notes);
    return notes;
  }
  lookup(raw: string): LensHit[] {
    const term = raw.trim().slice(0, 160);
    if (!term) return [];
    const paths = this.paths();
    const db = this.ctx.getStore();
    const hits = new Map<string, LensHit>();
    const add = (p: string, line: number, kind: string, label: string) => {
      if (paths.includes(p) && hits.size < 48 && !hits.has(p + ":" + line))
        hits.set(p + ":" + line, { path: p, line, kind, label });
    };
    for (const c of db.getChunksBySymbol(term, 10)) add(c.path, c.startLine, "symbol", c.symbolName ?? term);
    for (const file of paths.filter((p) => p.toLowerCase().includes(term.toLowerCase())).slice(0, 10))
      add(file, 1, "file", path.posix.basename(file));
    if (/^[\w$]+$/.test(term)) {
      for (const c of this.ctx.findSymbolReferences(term, undefined, 25)) {
        const i = c.contents.split("\n").findIndex((line) => line.includes(term));
        if (i >= 0)
          add(c.path, c.startLine + i, testPath.test(c.path) ? "test" : "reference", c.symbolName ?? term);
      }
    }
    for (const row of db.bm25Search(term, 12))
      add(row.chunk.path, row.chunk.startLine, "text", row.chunk.symbolName ?? term);
    return [...hits.values()];
  }
  async references(file: string, line: number, symbol: string) {
    if (!this.languageServer) throw Error("Start Trace with --lsp and an absolute path to a language server.");
    const { text } = this.document(file);
    const column = text.split("\n")[line - 1]?.indexOf(symbol) ?? -1;
    if (!symbol || column < 0) throw Error("Symbol moved. Refresh the index.");
    return queryLanguageServer(
      this.languageServer,
      this.ctx.getWorkspaceRoot(),
      file,
      text,
      line,
      column,
      new Set(this.paths()),
    );
  }
  // LCOV is optional evidence. Never attribute covered lines to an inferred test.
  coverage(files: string[]) {
    const root = this.ctx.getWorkspaceRoot();
    const rows: {
      path: string;
      hit: number;
      total: number;
      missed: number[];
      generated: number;
      stale: boolean;
    }[] = [];
    try {
      const report = resolveWorkspacePath(root, "coverage/lcov.info");
      const stat = fs.statSync(report);
      if (!stat.isFile() || stat.size > 12 * 1024 * 1024) return rows;
      const paths = new Set(this.paths());
      const lines = new Map<string, Map<number, boolean>>();
      let current: Map<number, boolean> | undefined;
      for (const line of fs.readFileSync(report, "utf8").split(/\r?\n/)) {
        if (line.startsWith("SF:")) {
          const p = path
            .relative(root, path.resolve(root, line.slice(3)))
            .split(path.sep)
            .join("/");
          current = undefined;
          if (paths.has(p) && files.includes(p)) {
            current = lines.get(p) ?? new Map();
            lines.set(p, current);
          }
        } else if (current && line.startsWith("DA:")) {
          const [n, count] = line.slice(3).split(",").map(Number);
          if (n > 0 && Number.isInteger(n) && Number.isFinite(count))
            current.set(n, count > 0 || !!current.get(n));
        }
      }
      for (const [file, entries] of lines) {
        const missed = [...entries.keys()].filter((n) => !entries.get(n));
        const stale = fs.statSync(resolveWorkspacePath(root, file)).mtimeMs > stat.mtimeMs;
        rows.push({
          path: file,
          hit: entries.size - missed.length,
          total: entries.size,
          missed: missed.slice(0, 20),
          generated: stat.mtimeMs,
          stale,
        });
      }
    } catch {
      /* Optional, missing, inaccessible or stale report. */
    }
    return rows;
  }
  memory() {
    return this.notes()
      .slice(0, 100)
      .map((n) => {
        try {
          return { ...n, current: this.document(n.path).revision === n.revision };
        } catch {
          return { ...n, current: false };
        }
      });
  }
  private get outcomesFile() {
    return path.join(this.storage, "outcomes.json");
  }
  outcomes(): LearnedCheck[] {
    if (!this.storage || !fs.existsSync(this.outcomesFile)) return [];
    return (JSON.parse(fs.readFileSync(this.outcomesFile, "utf8")) as LearnedCheck[]).slice(0, 200);
  }
  rememberCheck(files: string[], failures: { check: string; fingerprint: string }[], recovered: boolean) {
    if (!this.storage || !failures.length) return;
    const existing = this.outcomes();
    for (const file of files.filter((f) => !isKeyishPath(f)).slice(0, 20)) {
      for (const failure of failures.slice(0, 10)) {
        existing.unshift({ file, ...failure, recovered, timestamp: Date.now() });
      }
    }
    const unique = new Map<string, LearnedCheck>();
    for (const row of existing) {
      const key = row.file + "|" + row.fingerprint;
      if (!unique.has(key)) unique.set(key, row);
    }
    writeLocal(this.outcomesFile, [...unique.values()].slice(0, 200));
  }
  forgetOutcomes() {
    if (this.storage) fs.rmSync(this.outcomesFile, { force: true });
  }
  forecast(goal: string) {
    const files = this.related(goal);
    const impact = this.changes(files);
    const likely = [...new Set([...impact.tests.map((t) => t.path), ...impact.callers, ...impact.dependencies])]
      .filter((p) => !files.includes(p))
      .slice(0, 8);
    return {
      files,
      ...impact,
      likely,
      history: this.outcomes()
        .filter((r) => files.includes(r.file))
        .slice(0, 8),
      coverage: this.coverage(files),
      memory: this.memory().filter((n) => n.current && files.includes(n.path)),
    };
  }
  related(goal: string) {
    const known = new Set(this.paths());
    const matches = this.ctx
      .getStore()
      .bm25Search(goal.slice(0, 512), 12)
      .map((r) => r.chunk.path);
    const explicit = extractMentions(goal);
    return [...new Set([...explicit, ...matches])].filter((p) => known.has(p)).slice(0, 5);
  }
  brief(files: string[]) {
    const paths = this.paths();
    const maps = files
      .filter((p) => paths.includes(p))
      .slice(0, 5)
      .map((p) => this.impact(p, paths));
    const notes = this.notes()
      .filter((n) => files.includes(n.path))
      .slice(0, 4)
      .flatMap((n) => {
        try {
          return this.document(n.path).revision === n.revision ? [n.path + " · " + n.text] : [];
        } catch {
          return [];
        }
      });
    const gaps = this.coverage(files)
      .filter((row) => !row.stale && row.missed.length)
      .map((row) => row.path + " · uncovered lines in local LCOV: " + row.missed.join(", "));
    const prior = this.outcomes()
      .filter((r) => files.includes(r.file))
      .slice(0, 4)
      .map(
        (row) =>
          row.file +
          " · prior " +
          row.check +
          " failure " +
          row.fingerprint +
          (row.recovered ? " resolved after repair" : " unresolved") +
          ". Check for regressions.",
      );
    return [...gaps, ...prior, ...maps.map(impactBrief), ...notes].join("\n").slice(0, 4500);
  }
  sessions() {
    return this.history
      .list()
      .filter((s) => typeof s.id === "string" && /^[\w-]+$/.test(s.id))
      .slice(0, 150);
  }
}

export function writeLocal(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}
