import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import type { SyntaxEvidence } from "./syntax-evidence";

// Catalogs provide data, never JavaScript, regular expressions or commands.
// Compute access from the actual rules, independently of the description.
const text = (n: number) =>
  z
    .string()
    .min(1)
    .max(n)
    .regex(/^[^\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufffd]+$/)
    .refine((v) => !!v.trim());
const suffixes = z
  .array(z.string().regex(/^\.[a-zA-Z0-9_.-]{1,32}$/))
  .min(1)
  .max(16);
const rule = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("limit"),
      metric: z.enum(["files", "added", "deleted", "churn"]),
      max: z.number().int().min(0).max(1000000),
    })
    .strict(),
  z.object({ type: z.literal("companion"), when: suffixes, require: suffixes }).strict(),
  z.object({ type: z.literal("syntax") }).strict(),
  z.object({ type: z.literal("avoid"), literals: z.array(text(96)).min(1).max(10) }).strict(),
]);
const manifest = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{1,24}$/),
    version: z.number().int().min(1).max(999999),
    title: text(56),
    description: text(240),
    rules: z.array(rule).min(1).max(6),
  })
  .strict();
const feed = z.object({ format: z.literal("trace.checks/1"), plugins: z.array(manifest).max(64) }).strict();
export type CheckPlugin = z.infer<typeof manifest>;
export type Access = "summary" | "paths" | "additions" | "syntax";
export type Package = {
  manifest: CheckPlugin;
  source: "bundled" | "local";
  digest: string;
  permissions: Access[];
};
export type Installed = Package & { enabled: boolean };
export type PluginSet = { revision: string; installed: Installed[] };
export type Marketplace = PluginSet & { catalog: Package[]; warning?: string };
export type PluginChange = {
  op: "install" | "update" | "enable" | "disable" | "remove";
  id: string;
  digest: string;
  revision: string;
  grants: Access[];
};

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
const requiredAccess: Record<CheckPlugin["rules"][number]["type"], Access> = {
  limit: "summary",
  companion: "paths",
  syntax: "syntax",
  avoid: "additions",
};
function pack(plugin: CheckPlugin, source: Package["source"]): Package {
  const permissions = [...new Set(plugin.rules.map((r) => requiredAccess[r.type]))].sort();
  return { manifest: plugin, source, digest: hash([source, plugin]), permissions };
}

const builtins: CheckPlugin[] = [
  {
    id: "change-size",
    version: 1,
    title: "Change size",
    description: "Keep each review within 20 files and 600 lines of text churn.",
    rules: [
      { type: "limit", metric: "files", max: 20 },
      { type: "limit", metric: "churn", max: 600 },
    ],
  },
  {
    id: "test-companion",
    version: 1,
    title: "Test companion",
    description: "Require a test or spec change alongside JavaScript or TypeScript code.",
    rules: [
      {
        type: "companion",
        when: [".ts", ".tsx", ".js", ".jsx"],
        require: [
          ".test.ts",
          ".test.tsx",
          ".test.js",
          ".test.jsx",
          ".spec.ts",
          ".spec.tsx",
          ".spec.js",
          ".spec.jsx",
        ],
      },
    ],
  },
  {
    id: "debug-lines",
    version: 1,
    title: "Debug leftovers",
    description: "Catch newly added debugger statements and focused tests before review.",
    rules: [{ type: "avoid", literals: ["debugger;", "it.only(", "test.only(", "describe.only("] }],
  },
  {
    id: "schema-notes",
    version: 1,
    title: "Schema notes",
    description: "Require a Markdown update when SQL, GraphQL or Protobuf files change.",
    rules: [{ type: "companion", when: [".sql", ".graphql", ".proto"], require: [".md", ".mdx"] }],
  },
  {
    id: "source-syntax",
    version: 1,
    title: "Source syntax",
    description: "Catch parse errors in changed JavaScript, TypeScript and Python files before landing.",
    rules: [{ type: "syntax" }],
  },
];
const bundled = builtins.map((p) => pack(manifest.parse(p), "bundled"));
export function catalog(file?: string): Pick<Marketplace, "catalog" | "warning"> {
  const catalog = bundled.slice();
  if (!file) return { catalog };
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) throw Error();
    const raw = readFileSync(file);
    if (raw.length > 256 * 1024) throw Error();
    const { plugins } = feed.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
    const ids = new Set(bundled.map((p) => p.manifest.id));
    for (const p of plugins) {
      if (ids.has(p.id)) throw Error();
      ids.add(p.id);
    }
    return { catalog: [...catalog, ...plugins.map((p) => pack(p, "local"))] };
  } catch {
    return {
      catalog,
      warning:
        "Local catalog unavailable. Check the file, size, format and duplicate IDs. Installed checks are unchanged.",
    };
  }
}

const entry = z.object({ source: z.enum(["bundled", "local"]), manifest, enabled: z.boolean() }).strict();
const stored = z.object({ nonce: z.string().uuid(), items: z.array(entry).max(16) }).strict();
function read(db: Database): PluginSet {
  const row = db.prepare("SELECT data,revision FROM trace_plugins WHERE id=1").get() as
    | { data: string; revision: string }
    | undefined;
  if (!row) return { revision: "empty", installed: [] };
  try {
    if (hash(row.data) !== row.revision) throw Error();
    const { items } = stored.parse(JSON.parse(row.data));
    if (new Set(items.map((p) => p.manifest.id)).size !== items.length) throw Error();
    return {
      revision: row.revision,
      installed: items.map((p) => ({ ...pack(p.manifest, p.source), enabled: p.enabled })),
    };
  } catch {
    throw Error(
      "Cannot verify the installed plugin records. Restore the project task database before checking changes.",
    );
  }
}
export function readPlugins(dir?: string): PluginSet {
  if (!dir || !existsSync(join(dir, "schedules.sqlite"))) return { revision: "empty", installed: [] };
  const SQLite = require("better-sqlite3") as typeof import("better-sqlite3");
  const db = new SQLite(join(dir, "schedules.sqlite"), { readonly: true, fileMustExist: true });
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_plugins'").get()
      ? read(db)
      : { revision: "empty", installed: [] };
  } finally {
    db.close();
  }
}

export class PluginBook {
  constructor(private db: Database) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS trace_plugins(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL,revision TEXT NOT NULL)",
    );
  }
  list() {
    return read(this.db);
  }
  change(input: PluginChange, file?: string): PluginSet {
    const { installed, revision } = this.list();
    if (!input || input.revision !== revision)
      throw Error("Installed plugins changed. Refresh the marketplace.");
    const { id, digest, op, grants } = input;
    const current = installed.find((p) => p.manifest.id === id);
    const proposed =
      op === "install" || op === "update" ? catalog(file).catalog.find((p) => p.manifest.id === id) : current;
    if (!proposed || proposed.digest !== digest)
      throw Error("The package changed. Refresh and review it again.");
    if (op === "install") {
      if (current) throw Error("Already installed.");
      if (installed.length >= 16) throw Error("Remove a plugin before installing more than 16.");
    } else if (!current) throw Error("Plugin not installed.");
    else if (op === "update") {
      if (proposed.source !== current.source || proposed.manifest.version <= current.manifest.version)
        throw Error("Choose a newer version from the same source.");
    } else if (op !== "enable" && op !== "disable" && op !== "remove")
      throw Error("Unknown plugin operation.");
    if ((op === "enable" && current?.enabled) || (op === "disable" && !current?.enabled))
      throw Error("Plugin state changed.");
    const enabled = op !== "remove" && op !== "disable";
    if (
      !Array.isArray(grants) ||
      JSON.stringify([...grants].sort()) !== JSON.stringify(enabled ? proposed.permissions : [])
    )
      throw Error("Review and grant exactly the required permissions.");
    const items = installed.filter((p) => p.manifest.id !== id);
    if (op !== "remove") items.push({ ...proposed, enabled });
    const data = JSON.stringify({
      nonce: randomUUID(),
      items: items.map(({ manifest, source, enabled }) => ({ manifest, source, enabled })),
    });
    this.db.prepare("INSERT OR REPLACE INTO trace_plugins VALUES(1,?,?)").run(data, hash(data));
    return this.list();
  }
}

export interface PluginEvidence {
  summary?: { files: number; added: number; deleted: number };
  paths?: { file: string; removed: boolean }[];
  additions?: string[];
  syntax?: SyntaxEvidence;
}
export function checkLabel(p: CheckPlugin) {
  return "plugin." + p.id + ".v" + p.version;
}
export function evaluatePlugin(pkg: Installed, data: PluginEvidence) {
  if (!pkg.enabled) throw Error("Plugin disabled.");
  const start = Date.now();
  const lines = pkg.manifest.rules.map((r) => {
    if (r.type === "limit") {
      if (!data.summary) throw Error("Missing change summary.");
      const value = r.metric === "churn" ? data.summary.added + data.summary.deleted : data.summary[r.metric];
      return { ok: value <= r.max, detail: r.metric + " · " + value + " / " + r.max };
    }
    if (r.type === "companion") {
      if (!data.paths) throw Error("Missing file list.");
      const matches = (file: string, suffixes: string[]) => suffixes.some((v) => file.endsWith(v));
      const triggers = data.paths.filter(
        (p) => matches(p.file, r.when) && !matches(p.file, r.require),
      ).length;
      const found = data.paths.filter((p) => !p.removed && matches(p.file, r.require)).length;
      return {
        ok: !triggers || found > 0,
        detail:
          triggers +
          (triggers === 1 ? " triggering path · " : " triggering paths · ") +
          found +
          (found === 1 ? " companion update" : " companion updates") +
          (triggers && !found ? ". Add or edit a companion file." : ""),
      };
    }
    if (r.type === "syntax") {
      if (!data.syntax) throw Error("Missing syntax diagnostics.");
      const { checked, errors } = data.syntax;
      const summary = checked + (checked === 1 ? " source file parsed" : " source files parsed");
      const locations = errors
        .slice(0, 8)
        .map(({ file, line }) => JSON.stringify(file) + " near line " + line);
      if (errors.length > locations.length)
        locations.push("and " + (errors.length - locations.length) + " more");
      return {
        ok: !errors.length,
        detail: errors.length ? summary + " · Parse errors\n" + locations.join("\n") : summary,
      };
    }
    if (!data.additions) throw Error("Missing added lines.");
    const count = data.additions.filter((line) => r.literals.some((s) => line.includes(s))).length;
    return { ok: !count, detail: count + (count === 1 ? " matching added line" : " matching added lines") };
  });
  return {
    plugin: pkg.digest,
    name: checkLabel(pkg.manifest),
    passed: lines.every((r) => r.ok),
    output: lines.map((r) => (r.ok ? "Pass" : "Blocked") + " · " + r.detail).join("\n"),
    duration: Date.now() - start,
  };
}
