import * as fs from "node:fs";
import type { TaskFeedback } from "./task-feedback";
import { compileEvidence, predictImpact, questionHits, sourceFocus, type Candidate } from "./task-context";
import { parseSyncItem } from "./sync-items";
import { memoryControl, queryTerms, type MemoryControl } from "./task-kind";
import ignore from "ignore";
import { sandboxRequested } from "../agent/sandbox";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileConventions } from "./conventions";
import {
  choices,
  decideRule,
  family,
  indexedManifest,
  nearestPackage,
  packageLookup,
  projectRules,
  ruleGroup,
} from "./project-rules";
import { packageMetadata, type ProjectGraph } from "./architecture";
import { computeBlobName, isBinaryBuffer, isKeyishPath, resolveWorkspacePath } from "../core/utils";
import { policyAllowsEdits } from "../core/policy";
import {sourcesForTarget} from "./visual-source";
import type {VisualTarget} from "./visual-review";
import { rankTests } from "./test-selection";
import type { OpenContext } from "../core/context";
import type { GraphEdge } from "../core/code-graph";
import { extractMentions, rankPaths } from "./composer";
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
  control?: MemoryControl;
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
export function impactOf(
  file: string,
  files: string[],
  incoming: GraphEdge[],
  outgoing: GraphEdge[],
): Impact {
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
  tests: ReturnType<typeof rankTests>;
}

export interface LearnedCheck {
  file: string;
  check: string;
  fingerprint: string;
  recovered: boolean;
  timestamp: number;
}

const maxEditableBytes = 512 * 1024;
const maxReadableBytes = 1024 * 1024;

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
  checkPolicy() {
    return this.ctx.getPolicy();
  }
  gitAllowed() {
    const policy = this.ctx.getPolicy();
    return !policy?.agent?.shell && policyAllowsEdits(policy ?? undefined) && !sandboxRequested(undefined);
  }
  gitPathAllowed(file: string) {
    const rules = this.ctx.getPolicy()?.ignore;
    return !rules?.length || !ignore().add(rules).ignores(file);
  }
  callCandidates(file: string, symbol?: string) {
    return this.ctx.getStore().getCallerSources(file, symbol);
  }
  indexedHashes() {
    return this.ctx.getStore().getFileHashes();
  }
  serviceLocation(file: string, line: unknown, revision: unknown) {
    if (!this.gitPathAllowed(file)) throw Error("Path excluded from this project.");
    const source = this.document(file);
    if (source.revision !== revision || computeBlobName(file, source.text) !== this.indexedHashes().get(file))
      throw Error("Service evidence changed. Refresh the index and scan again.");
    if (
      typeof line !== "number" ||
      !Number.isInteger(line) ||
      line < 1 ||
      line > source.text.split("\n").length
    )
      throw Error("Invalid evidence line.");
    return { line };
  }
  projectGraph(index: number, workspace: string): ProjectGraph {
    const paths = this.paths().sort();
    const files = paths.slice(0, 5000);
    const db = this.ctx.getStore();
    const edges = db.graphSample(5001);
    const manifests = files.filter((file) => path.posix.basename(file) === "package.json");
    const packages: ProjectGraph["packages"] = [];
    const hashes = manifests.length ? db.getFileHashes() : undefined;
    let partial = paths.length > files.length || edges.length > 5000 || manifests.length > 32;
    let bytes = 0;
    for (const file of manifests.slice(0, 32)) {
      try {
        const { text } = this.document(file, files);
        bytes += Buffer.byteLength(text);
        if (bytes > 1024 * 1024) {
          partial = true;
          break;
        }
        if (computeBlobName(file, text) !== hashes!.get(file)) {
          partial = true;
          continue;
        }
        packages.push(packageMetadata(file, text));
      } catch {
        partial = true;
      }
    }
    return { index, workspace, files, packages, edges: edges.slice(0, 5000), partial };
  }
  architectureLocation(file: string, symbol: string) {
    const { text } = this.document(file);
    const db = this.ctx.getStore();
    if (computeBlobName(file, text) !== db.getFileHashes().get(file))
      throw Error("This file changed since indexing. Refresh the index before opening this evidence.");
    const chunk = symbol && db.getChunksByPath(file, 100).find((c) => c.symbolName === symbol);
    return { line: chunk ? chunk.startLine : 1 };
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
  changes(files: string[], coverage = this.coverage(files)): ChangeImpact {
    const paths = this.paths();
    const changed = new Set(files);
    const callers = new Set<string>(),
      dependencies = new Set<string>();
    const maps: Impact[] = [];
    const selected = files.filter((f) => paths.includes(f)).slice(0, 12);
    for (const file of selected) {
      const map = this.impact(file, paths);
      for (const row of map.incoming) if (!changed.has(row.path)) callers.add(row.path);
      for (const row of map.outgoing) if (!changed.has(row.path)) dependencies.add(row.path);
      maps.push(map);
    }
    return {
      analyzed: selected.length,
      callers: [...callers],
      dependencies: [...dependencies],
      tests: rankTests(maps, coverage, this.outcomes()),
    };
  }
  targetSources(target:Partial<VisualTarget>){
    const hashes=this.indexedHashes();
    const files=this.paths();
    return sourcesForTarget(target,files,file=>{
      try{
        if(!this.gitPathAllowed(file))return;
        const doc=this.document(file,files);
        if(computeBlobName(file,doc.text)===hashes.get(file))return doc;
      }catch{}
      return;
    });
  }
  document(file: string, paths = this.paths()): DocumentView {
    if (!paths.includes(file)) throw Error("Choose an indexed file.");
    const full = resolveWorkspacePath(this.ctx.getWorkspaceRoot(), file);
    const resolved = path
      .relative(fs.realpathSync(this.ctx.getWorkspaceRoot()), fs.realpathSync(full))
      .split(path.sep)
      .join("/");
    if (resolved !== file || isKeyishPath(resolved)) throw Error("Open the original indexed path.");
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.size > maxReadableBytes) throw Error("Open a text file up to 1 MiB.");
    const bytes = fs.readFileSync(full);
    if (
      bytes.length > maxReadableBytes ||
      isBinaryBuffer(bytes) ||
      !Buffer.from(bytes.toString()).equals(bytes)
    )
      throw Error("Only UTF-8 text is editable.");
    return {
      path: file,
      text: bytes.toString(),
      revision: createHash("sha256").update(bytes).digest("hex"),
      editable:
        bytes.length <= maxEditableBytes &&
        stat.nlink === 1 &&
        policyAllowsEdits(this.ctx.getPolicy() ?? undefined),
    };
  }
  async save(file: string, revision: string, text: string) {
    if (typeof text !== "string" || text.includes("\0") || Buffer.byteLength(text) > maxEditableBytes)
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
  private get rulesFile() {
    return path.join(this.storage, "project-rules.json");
  }
  private savedRules() {
    return this.storage && fs.existsSync(this.rulesFile)
      ? choices(JSON.parse(fs.readFileSync(this.rulesFile, "utf8")))
      : [];
  }
  // Check the selected file and the sampled paths independently of the
  // index. A new nested package can appear before the watcher catches up.
  private checkRuleBoundary(file: string, scope: string, manifest: string) {
    const root = this.ctx.getWorkspaceRoot();
    const boundary = nearestPackage(file, (candidate) => {
      const full = resolveWorkspacePath(root, candidate);
      return !!fs.lstatSync(full, { throwIfNoEntry: false });
    });
    if (boundary?.scope !== scope || boundary.manifest !== manifest)
      throw Error("Package boundary changed. Refresh the index.");
  }
  private sampleRules(extension: string, paths: string[], saved: ReturnType<typeof choices>, scope?: string) {
    const manifest = scope ? indexedManifest(paths, scope, extension) : undefined;
    if (scope) {
      if (!manifest) throw Error("Package boundary changed. Refresh the index.");
      const marker = scope + "/" + manifest;
      if (!this.gitPathAllowed(marker)) throw Error("Package excluded by project policy.");
      try {
        const full = resolveWorkspacePath(this.ctx.getWorkspaceRoot(), marker);
        if (fs.lstatSync(full).nlink !== 1) throw Error();
        this.document(marker, paths);
      } catch {
        throw Error("Package boundary changed. Refresh the index.");
      }
    }
    return projectRules(
      extension,
      paths,
      (file) => {
        const full = resolveWorkspacePath(this.ctx.getWorkspaceRoot(), file);
        const stat = fs.lstatSync(full);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw Error("Skip this sample.");
        if (!this.gitPathAllowed(file)) throw Error("Skip excluded sample.");
        if (scope && manifest) this.checkRuleBoundary(file, scope, manifest);
        return this.document(file, paths).text;
      },
      saved,
      scope,
    );
  }
  rulesFor(file: string, change?: { version: string; key: string; accept: boolean }, local = false) {
    const paths = this.paths();
    const extension = family(file);
    if (!extension || !paths.includes(file) || !this.gitPathAllowed(file))
      throw Error("Choose an indexed source file.");
    const saved = this.savedRules();
    const boundary = packageLookup(paths)(file);
    const packagePath = boundary?.scope;
    if (local && boundary) this.checkRuleBoundary(file, boundary.scope, boundary.manifest);
    const scope = local ? packagePath : undefined;
    if (local && !scope) throw Error("Package boundary changed. Refresh the index.");
    const view = this.sampleRules(extension, paths, saved, scope);
    if (!change) return { ...view, packagePath };
    if (!this.storage) throw Error("Project memory unavailable.");
    const updated = decideRule(view, saved, change.version, change.key, change.accept);
    writeLocal(this.rulesFile, updated);
    return { ...this.sampleRules(extension, paths, updated, scope), packagePath };
  }
  private approvedRules(files: string[], paths: string[]) {
    try {
      const saved = this.savedRules();
      if (!saved.length) return [];
      const lookup = packageLookup(paths);
      const selected = files.filter((p) => paths.includes(p)).slice(0, 5);
      const hints: string[] = [];
      for (const ext of [...new Set(saved.map((s) => s.extension))]
        .filter((e) => selected.some((p) => family(p) === e))
        .slice(0, 3)) {
        const scopes = new Set(
          selected
            .filter((p) => family(p) === ext)
            .map((file) => {
              const boundary = lookup(file);
              if (boundary) this.checkRuleBoundary(file, boundary.scope, boundary.manifest);
              return boundary?.scope;
            }),
        );
        const rules = saved.filter((s) => s.extension === ext);
        const overrides = rules.filter((s) => s.scope && scopes.has(s.scope));
        // An approved local override shadows only its own signal. Weak local
        // evidence pauses it rather than silently changing back to a default.
        if (rules.some((s) => !s.scope)) {
          for (const rule of this.sampleRules(ext, paths, saved).rules) {
            if (!rule.accepted || !rule.strong) continue;
            const except = overrides
              .filter((s) => ruleGroup(s.key) === ruleGroup(rule.key))
              .map((s) => s.scope);
            if ([...scopes].every((scope) => except.includes(scope))) continue;
            const qualifier = except.length ? " unless the nearest package is " + except.join(" or ") : "";
            hints.push("Approved project convention for " + ext + " files" + qualifier + ": " + rule.text);
          }
        }
        for (const scope of new Set(overrides.map((s) => s.scope))) {
          for (const rule of this.sampleRules(ext, paths, saved, scope).rules) {
            if (rule.accepted && rule.strong && !rule.changedPackage)
              hints.push(
                "Approved package convention for " +
                  ext +
                  " files whose nearest package is " +
                  scope +
                  ": " +
                  rule.text,
              );
          }
        }
      }
      return hints;
    } catch {
      return [];
    }
  }
  private get noteFile() {
    return path.join(this.storage, "notes.json");
  }
  notes(): Note[] {
    if (!fs.existsSync(this.noteFile)) return [];
    const stat=fs.lstatSync(this.noteFile);
    if(!stat.isFile()||stat.size>4*1024*1024)throw Error("Cannot read the project memory file.");
    const saved:unknown=JSON.parse(fs.readFileSync(this.noteFile, "utf8"));
    if(!Array.isArray(saved))throw Error("Cannot read project memory.");
    return saved.map(n=>{
      if(!n||typeof n.path!=="string"||typeof n.id!=="string"||typeof n.text!=="string"||
      typeof n.revision!=="string"||!Number.isSafeInteger(n.created)||n.text.length>1600)
        throw Error("Malformed project memory. Review notes.json.");
      const {id,path,text,revision,created}=n;
      return {id,path,text,revision,created,...(n.control===undefined?{}:{control:memoryControl(n.control)})};
    });
  }

  memoryExport() {
    return {format:"trace.memory/1",notes:this.notes().filter(n=>!isKeyishPath(n.path)&&this.gitPathAllowed(n.path))};
  }
  private noteVersion(revision: string, notes: Note[]) {
    return createHash("sha256")
      .update(JSON.stringify([revision, notes]))
      .digest("hex");
  }
  decisions(file: string) {
    const { text, revision } = this.document(file);
    const notes = this.notes().filter((n) => n.path === file);
    return {
      revision,
      notes,
      projectExtension: family(file),
      suggestions: fileConventions(text),
      version: this.noteVersion(revision, notes),
    };
  }
  // Incoming memory must still be backed by exactly the same local document.
  // Keep a stable id for round trips without allowing a remote copy to undo a
  // local privacy choice, overwrite a correction or resurrect stale evidence.
  syncMemory(raw: unknown, expected?: unknown) {
    const note = parseSyncItem(raw);
    if (note.kind !== "memory" || !this.gitPathAllowed(note.path))
      throw Error("Choose a memory with a permitted source.");
    const view = this.decisions(note.path);
    if (view.revision !== note.revision)
      throw Error("Source changed. Review the matching file before syncing this memory.");
    const existing = this.notes().filter(x=>x.id===note.id);
    const previous=existing[0];
    if (previous) {
      if (existing.length!==1 || previous.path!==note.path || !previous.control?.approved ||
          previous.revision!==view.revision || !expected || JSON.stringify(parseSyncItem(expected)) !==
            JSON.stringify(parseSyncItem({kind:"memory", id:previous.id, text:previous.text,
              path:previous.path, revision:previous.revision,control:previous.control})))
        throw Error("Local memory changed or is private. Reopen sync and review the original.");
    } else if (expected !== undefined) {
      throw Error("Local memory was removed. Reopen sync.");
    }
    if (view.notes.some(x=>x.id!==note.id&&x.text===note.text))
      throw Error("This decision already exists. Review the local copy.");
    this.writeNote(note.path, note.text, undefined, previous?.id, view.version, note.control, note.id);
  }

  changeNote(file: string, text?: string, remove?: string, replace?: string, version?: string, control?: MemoryControl) {
    return this.writeNote(file, text, remove, replace, version, control);
  }

  private writeNote(file: string, text?: string, remove?: string, replace?: string, version?: string, control?: MemoryControl, imported?:string) {
    const all = this.notes();
    if (imported && !replace && all.some(n=>n.id===imported)) throw Error("Memory already exists.");
    const revision = this.document(file).revision;
    if (
      version !== undefined &&
      this.noteVersion(
        revision,
        all.filter((n) => n.path === file),
      ) !== version
    )
      throw Error("Source or notes changed. Refresh and review before saving.");
    if (replace && !version) throw Error("Refresh the notes before editing.");
    const id = remove ?? replace;
    const previous = id && all.find((n) => n.id === id && n.path === file);
    if (id && !previous) throw Error("Note no longer available for this file.");
    const notes = all.filter((n) => n.id !== id || n.path !== file);
    if (!remove) {
      if (typeof text !== "string" || !text.trim() || text.length > 1600)
        throw Error("Notes must be 1–1600 characters.");
      notes.unshift({
        id: replace || imported || randomUUID(),
        control: control === undefined ? previous ? previous.control : undefined : memoryControl(control),
        path: file,
        text: text.trim(),
        revision,
        created: previous ? previous.created : Date.now(),
      });
    }
    if (Buffer.byteLength(JSON.stringify(notes)) > 4*1024*1024)
      throw Error("Project memory is full. Export and remove a note first.");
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
    for (const file of rankPaths(paths, term, 10)) add(file, 1, "file", path.posix.basename(file));
    if (/^[\w$]+$/.test(term)) {
      for (const c of this.ctx.findSymbolReferences(term, undefined, 25)) {
        const i = c.contents.split("\n").findIndex((line) => line.includes(term));
        if (i >= 0)
          add(c.path, c.startLine + i, testPath.test(c.path) ? "test" : "reference", c.symbolName ?? term);
      }
    }
    const words=queryTerms(term);
    for (const c of this.matchGoal(term))
      add(c.path,c.startLine,words.length>1?"question match":"text",c.symbolName??term);
    return [...hits.values()];
  }
  async references(file: string, line: number, symbol: string) {
    if (!this.languageServer)
      throw Error("Start Trace with --lsp and an absolute path to a language server.");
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
    const rows: {
      path: string;
      hit: number;
      total: number;
      missed: number[];
      namedTests: string[];
      generated: number;
      stale: boolean;
    }[] = [];
    try {
      const root = this.ctx.getWorkspaceRoot();
      const report = resolveWorkspacePath(root, "coverage/lcov.info");
      const stat = fs.statSync(report);
      if (!stat.isFile() || stat.size > 12 * 1024 * 1024) return rows;
      const paths = new Set(this.paths());
      const lines = new Map<string, Map<number, boolean>>();
      const traced = new Map<string, Set<string>>();
      const testFresh = new Map<string, boolean>();
      let named = "",
        source = "";
      let current: Map<number, boolean> | undefined;
      for (const line of fs.readFileSync(report, "utf8").split(/\r?\n/)) {
        if (line.startsWith("TN:")) {
          const candidate = line.slice(3).trim().replace(/\\/g, "/");
          named = paths.has(candidate) && testPath.test(candidate) ? candidate : "";
          current = undefined;
        } else if (line === "end_of_record") {
          current = undefined;
        } else if (line.startsWith("SF:")) {
          const p = path
            .relative(root, path.resolve(root, line.slice(3)))
            .split(path.sep)
            .join("/");
          current = undefined;
          if (paths.has(p) && files.includes(p)) {
            source = p;
            current = lines.get(p) ?? new Map();
            lines.set(p, current);
          }
        } else if (current && line.startsWith("DA:")) {
          const [n, count] = line.slice(3).split(",").map(Number);
          if (Number.isSafeInteger(n) && n > 0 && Number.isSafeInteger(count) && count >= 0) {
            current.set(n, count > 0 || !!current.get(n));
            if (count > 0 && named && named !== source) {
              if (!testFresh.has(named) && testFresh.size < 256) {
                try {
                  testFresh.set(
                    named,
                    fs.statSync(resolveWorkspacePath(root, named)).mtimeMs <= stat.mtimeMs,
                  );
                } catch {
                  testFresh.set(named, false);
                }
              }
              if (testFresh.get(named)) {
                const seen = traced.get(source) ?? new Set<string>();
                if (seen.size < 40) seen.add(named);
                traced.set(source, seen);
              }
            }
          }
        }
      }
      for (const [file, entries] of lines) {
        const missed = [...entries.keys()].filter((n) => !entries.get(n));
        const stale = fs.statSync(resolveWorkspacePath(root, file)).mtimeMs > stat.mtimeMs;
        rows.push({
          path: file,
          namedTests: stale ? [] : [...(traced.get(file) ?? [])],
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
    return this.memoryExport().notes
      .slice(0, 100)
      .map((n) => {
        try {
          return { ...n, current: this.gitPathAllowed(n.path) && this.document(n.path).revision === n.revision };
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
    try {
      const rows: unknown = JSON.parse(fs.readFileSync(this.outcomesFile, "utf8"));
      if (!Array.isArray(rows)) return [];
      return rows.slice(0, 200).flatMap((row) => {
        if (
          !row ||
          typeof row.file !== "string" ||
          !row.file ||
          /[\\:\x00-\x1f\x7f]/.test(row.file) ||
          row.file
            .split("/")
            .some((part: string) => !part || /^([.]{1,2}|\.git|\.open-context)$/i.test(part)) ||
          isKeyishPath(row.file) ||
          !this.gitPathAllowed(row.file) ||
          typeof row.check !== "string" ||
          !/^[\w.-]{1,40}$/.test(row.check) ||
          typeof row.fingerprint !== "string" ||
          !/^[a-f0-9]{1,64}$/.test(row.fingerprint) ||
          typeof row.recovered !== "boolean" ||
          !Number.isSafeInteger(row.timestamp)
        )
          return [];
        const { file, check, fingerprint, recovered, timestamp } = row;
        return [{ file, check, fingerprint, recovered, timestamp }];
      });
    } catch {
      return [];
    }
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
  async previewScope(goal:string, window?:number, includeSource=false, signal?:AbortSignal){
    const {taskLinks}=await import("./task-links");
    const files=this.related(goal);
    const links=await taskLinks(this,goal,files,signal);
    return this.forecast(goal,window,includeSource,links);
  }
  async planContext(goal:string, files:string[], options:{window?:number;includeSource?:boolean;limit?:number;feedback?:TaskFeedback},signal:AbortSignal){
    const {taskLinks}=await import("./task-links");
    const links=await taskLinks(this,goal,files,signal);
    return this.compile(goal,files,{...options,links});
  }
  forecast(goal: string, window?: number, includeSource=false,links?:import("./task-links").TaskLinks) {
    const files = this.related(goal);
    const coverage = this.coverage(files);
    const impact = this.changes(files, coverage);
    const likely = [
      ...new Set([...impact.tests.map((t) => t.path), ...impact.callers, ...impact.dependencies]),
    ]
      .filter((p) => !files.includes(p))
      .slice(0, 8);
    return {
      files,
      ...impact,
      ...this.contextPreview(goal, files, window, includeSource,links),
      likely,
      history: this.outcomes()
        .filter((r) => files.includes(r.file))
        .slice(0, 8),
      coverage,
      memory: this.memory().filter((n) => n.current && n.control?.approved!==false && files.includes(n.path)),
    };
  }
  private matchGoal(goal:string) {
    const db=this.ctx.getStore();
    const terms=queryTerms(goal);
    const query=goal.slice(0,512);
    const raw=(db.bm25Search?.(query,terms.length>1?36:12)??[]).map(r=>r.chunk);
    const focused=terms.join(" ");
    const more=terms.length>1 && focused!==query.toLowerCase()?(db.bm25Search?.(focused,32)??[]).map(r=>r.chunk):[];
    return questionHits(goal,raw,more);
  }
  related(goal: string) {
    const known = new Set(this.paths());
    const matches = this.matchGoal(goal).map(c=>c.path);
    const explicit = extractMentions(goal);
    const selected = new Set(explicit.filter(p => known.has(p)).slice(0, 5));
    const db = this.ctx.getStore();
    for (const file of matches) {
      if (selected.size === 5) break;
      if (!known.has(file) || selected.has(file)) continue;
      selected.add(file);
      // A question can match only the test's description. Follow its
      // adjacent implementation when the graph confirms the import.
      // Keep the test, respect literal mentions and stay at five files.
      if (selected.size === 5) break;
      const source = file.replace(/\.(?:test|spec)(\.[\w]+)$/i, "$1");
      if (source === file || !known.has(source)) continue;
      const edges = db.getGraphEdgesFrom?.(file) ?? [];
      if (edges.some(edge => edge.kind === "imports" && edge.targetPath === source)) selected.add(source);
    }
    return [...selected];
  }
  private contextPreview(goal: string, files: string[], window?: number, includeSource=false,links?:import("./task-links").TaskLinks) {
    const {summary:context,prediction}=this.compile(goal,files,{window,includeSource,links});
    return {context,prediction};
  }

  // Compile fresh evidence at the start of each actual agent step. Keep raw
  // snippets in memory only. The task record stores coordinates and estimates.
  compile(goal:string, files:string[], options:{window?:number; includeSource?:boolean;limit?:number;feedback?:TaskFeedback;links?:import("./task-links").TaskLinks}={}) {
    const db=this.ctx.getStore();
    const rules=this.ctx.getPolicy()?.ignore;
    const filter=rules?.length?ignore().add(rules):undefined;
    const feedback=options.feedback;
    const paths=this.paths().filter(p=>!filter?.ignores(p)&&!feedback?.suppressed.has(p));
    const known=new Set(paths);
    const indexed=db.getFileHashes?.();
    const selected=[...new Set(files)].filter(p=>known.has(p)).slice(0,5);
    const docs=new Map<string,DocumentView>();
    const stale=new Set<string>();
    const current=(p:string)=>{
      if(docs.has(p))return docs.get(p);
      if(!known.has(p)||stale.has(p)||docs.size+stale.size>=48)return;
      try {
        const doc=this.document(p,paths);
        if(indexed&&indexed.get(p)!==computeBlobName(p,doc.text))throw Error("stale");
        docs.set(p,doc);return doc;
      } catch { stale.add(p);return; }
    };
    const maps=selected.filter(p=>!indexed || current(p)).map(p=>this.impact(p,paths));
    const prediction=predictImpact(maps,paths,p=>db.getCallerSources?.(p)??[]);
    const pool:Candidate[]=[];
    const put=(kind:Candidate["kind"],weight:number,reason:string,text:string,path?:string,line?:number)=>{
      const doc=path&&indexed?current(path):undefined;
      if(path&&(!known.has(path)||(indexed&&!doc)))return;
      pool.push({kind,weight,reason,text,path,line,revision:doc?.revision.slice(0,12)});
    };
    // Validate the most important test candidates before high fan-out callers
    // and transitive dependencies consume the bounded document-read allowance.
    const outcomes=this.outcomes();
    const coverage=this.coverage(selected);
    for(const test of rankTests(maps,coverage,outcomes).slice(0,8))
      put("test",83,test.via,"For "+test.sources.join(", ")+(test.reasons.length?" · "+test.reasons.join(", "):""),test.path);
    const words=queryTerms(goal);
    const matches=this.matchGoal(goal);
    for(const [index,map] of maps.entries()) {
      const doc=docs.get(map.path);
      const {line,names:symbols}=sourceFocus(map.symbols,words,matches.filter(c=>c.path===map.path));
      const learned=feedback?.failures.includes(map.path);
      const lead=feedback?.pinned.includes(map.path)?"Pinned in this session":learned?"Referenced by a failed check":
        feedback?.read.has(map.path)?"Already read in this session":feedback?.observed.includes(map.path)?"Recently investigated":
        files[0]===map.path?"Leading task match":"Related implementation";
      // Already-visible reads and new paths from untrusted diagnostic text do
      // not need another copy of their contents in a repair/plan prompt.
      const snippet=doc&&options.includeSource&&!learned&&!feedback?.read.has(map.path)?doc.text.split(/\r?\n/).slice(line-1,line+7).join("\n").slice(0,800):"";
      put("source",100-index,lead,symbols||"Inspect implementation",map.path,line);
      if(snippet)put("source",88-index,"Source excerpt",snippet,map.path,line);
      for(const edge of map.outgoing.slice(0,5))put("dependency",57,"Indexed "+edge.via,"Used by "+map.path,edge.path);
    }
    if(options.links){
      for (const row of options.links.routes){
        if (!current(row.path)||!current(row.from))continue;
        prediction.routes.push(row);
        if(row.via==="consumer"&&!prediction.consumers.includes(row.path))prediction.consumers.push(row.path);
        if(row.via==="contract"&&!prediction.contracts.includes(row.path))prediction.contracts.push(row.path);
        put(row.via==="call"?(row.depth>1?"upstream":"caller"):"contract",row.depth===1?89:70,
          row.label,row.label+" linked to "+row.from+". Verify this path.",row.path,row.line);
      }
      if(options.links.partial){
        prediction.truncated=true;
        prediction.risks.push("Partial call or service analysis. Check unresolved paths before changing a public interface.");
      }
      if(prediction.routes.some(r=>r.via!=="call"))
        prediction.risks.push("Static service matches can cross runtime environments. Validate the endpoint with its client and handler.");
    }
    for(const edge of [...prediction.direct,...prediction.indirect]){
      if(indexed&&!current(edge.from))continue;
      put(edge.depth===1?"caller":"upstream",edge.depth===1?72:49,edge.via,
        "→ "+edge.from+(edge.symbol?" · "+edge.symbol:""),edge.path);
    }
    for(const p of prediction.contracts) put("contract",80,"Connected contract path","Check API compatibility and consuming clients.",p);
    for(const p of prediction.migrations) put("migration",84,"Schema or migration path","Review migration and rollback behavior.",p);
    for(const p of prediction.constraints)put("constraint",75,"Project guidance","Check architecture constraints before editing.",p);
    for(const row of coverage)if(!row.stale && row.missed.length)put("coverage",74,"Local LCOV","Uncovered lines "+row.missed.slice(0,12).join(", "),row.path);
    const relevant=new Set([...selected,...prediction.contracts,...prediction.consumers,...prediction.constraints,...prediction.direct.map(e=>e.path)]);
    for(const r of outcomes.filter(r=>relevant.has(r.file)).slice(0,5))
      put("failure",76,"Previous check",r.check+" · "+r.fingerprint.slice(0,10)+(r.recovered?" repaired":" unresolved"),r.file);
    for(const rule of this.approvedRules(selected,paths))put("convention",88,"Approved convention",rule);
    for(const n of this.notes().filter(n=>relevant.has(n.path)&&n.control?.approved!==false).slice(0,12)){
      const doc=current(n.path);
      if(!doc||doc.revision!==n.revision)continue;
      put("decision",n.control?.confidence==="observed"?71:92,n.control?.category??"Approved project note",n.text,n.path);
    }
    // Git dates survive worktree creation, unlike filesystem mtimes.
    for (const file of relevant) {
      const recency = this.ctx.recentFileScore?.(file);
      if (recency>0) put("recent",44+Math.round(recency*12),"Git history at index time",
        "Changed within the last 30 days. Check for overlapping edits.",file);
    }
    return {...compileEvidence(goal,pool,{...options,stale:stale.size}),prediction};
  }

  brief(files: string[]) {
    const paths = this.paths();
    const maps = files
      .filter((p) => paths.includes(p))
      .slice(0, 5)
      .map((p) => this.impact(p, paths));
    const notes = this.notes()
      .filter((n) => files.includes(n.path) && n.control?.approved !== false)
      .slice(0, 4)
      .flatMap((n) => {
        try {
          return this.document(n.path).revision === n.revision ? [n.path + " · " + n.text] : [];
        } catch {
          return [];
        }
      });
    const coverage = this.coverage(files);
    const ranked = rankTests(maps, coverage, this.outcomes())
      .slice(0, 6)
      .map((t) => "Suggested test " + t.path + " · " + [t.via, ...t.reasons].join(", "));
    const gaps = coverage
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
    return [
      ...this.approvedRules(files, paths),
      ...gaps,
      ...prior,
      ...ranked,
      ...maps.map(impactBrief),
      ...notes,
    ]
      .join("\n")
      .slice(0, 4500);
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
