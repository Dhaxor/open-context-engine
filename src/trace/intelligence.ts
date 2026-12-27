import * as fs from "node:fs";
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
    return JSON.parse(fs.readFileSync(this.noteFile, "utf8"));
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
  changeNote(file: string, text?: string, remove?: string, replace?: string, version?: string) {
    const all = this.notes();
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
        id: replace || randomUUID(),
        path: file,
        text: text.trim(),
        revision,
        created: previous ? previous.created : Date.now(),
      });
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
    for (const file of rankPaths(paths, term, 10)) add(file, 1, "file", path.posix.basename(file));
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
  forecast(goal: string) {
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
      likely,
      history: this.outcomes()
        .filter((r) => files.includes(r.file))
        .slice(0, 8),
      coverage,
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
