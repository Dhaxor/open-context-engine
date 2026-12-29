import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import { parseProfile, type Skill } from "./profile";
import { privateLine } from "./private-line";
import { marketFeed } from "./market-feed";

const identity = z.string().regex(/^[a-z][a-z0-9-]{1,40}$/);
const bundle = z.strictObject({
  id: identity,
  version: z.number().int().min(1).max(999999),
  description: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .refine((s) => !privateLine(s)),
  skill: z.unknown(),
});
type SkillManifest = Omit<z.infer<typeof bundle>, "skill"> & { skill: Skill };
export type LibraryItem = SkillManifest & { digest: string; source: "bundled" | "local" };
export type InstalledSkill = LibraryItem & { enabled: boolean };
export type Library = { installed: InstalledSkill[]; revision: string };
export type SkillMarket = Library & { catalog: LibraryItem[]; warning?: string };
const change = z.strictObject({
  id: identity,
  op: z.enum(["install", "update", "enable", "disable", "remove"]),
  revision: z.string().max(64),
  digest: z.string().length(64),
  reviewed: z.boolean(),
});
export type SkillChange = z.infer<typeof change>;
const bundled: SkillManifest[] = [
  {
    id: "red-green",
    version: 1,
    description: "Prove a failure on the original revision and identify the smallest regression test.",
    skill: {
      name: "Reproduce a bug",
      stages: ["implementation", "tests", "repair"],
      text: "State the reported symptom and one minimal failing input. Before editing production code, identify the failure on the unchanged baseline. Add a focused test for the symptom and a control for the nearest valid case. Use the same test on the candidate. If the failure cannot be reproduced, distinguish that from a passing fix. Report the exact observations and any checks still needed.",
    },
  },
  {
    id: "offline",
    version: 1,
    description: "Check data durability when connectivity disappears and returns.",
    skill: {
      name: "Offline recovery",
      stages: ["plan", "implementation", "tests"],
      text: "Map the local write, the acknowledgement and the retry boundary. Include a process restart between saving and reconnecting. Preserve unsynced edits and define a deterministic conflict rule. Check reconnect twice for duplicate work. Use fakes or an isolated local test environment, and record which device checks still need a real device.",
    },
  },
  {
    id: "ui-review",
    version: 1,
    description: "Connect a visible change to its source and record the responsive and keyboard checks.",
    skill: {
      name: "Interface review",
      stages: ["implementation", "tests"],
      text: "Find the existing design tokens and component used for the target interaction. Preserve the accessible name, keyboard focus and cancellation behavior. Compare the same route and seeded state on a narrow screen and a desktop. Check overflow, text scaling, reduced motion, contrast and focus return. Separate visual observations from automated results.",
    },
  },
  {
    id: "migration",
    version: 1,
    description: "Plan a reversible storage change with explicit compatibility and recovery checks.",
    skill: {
      name: "Safe migration",
      stages: ["plan", "implementation", "tests", "repair"],
      text: "Describe the old and new persisted representations and how older readers will behave. Use disposable fixtures for migration checks. Exercise a fresh install, upgrade from realistic data, an interruption, a retry and rollback. Never modify the user's database during verification. Report which invariants were verified.",
    },
  },
  {
    id: "release-notes",
    version: 1,
    description: "Draft a release summary from verified changes, with adoption and rollback guidance.",
    skill: {
      name: "Release notes",
      stages: ["docs", "implementation"],
      text: "Use the requested Git range to identify user-visible changes. Group fixes, behavior changes and migrations. Include installation requirements and a rollback path. Cite the revision or test evidence for each claim. Keep distribution status separate from successful local builds. Do not publish or tag.",
    },
  },
];
const hash = (data: string) => createHash("sha256").update(data).digest("hex");

function checked(value: unknown): SkillManifest {
  const m = bundle.parse(value);
  // Reuse exactly the same parser and limits the task runner uses. No
  // executables, model identifiers or permissions can ride inside a skill.
  const skill = parseProfile({
    format: "trace.profile/1",
    agent: "trace",
    budget: 20000,
    limit: 1,
    planning: { review: true },
    name: "library",
    skills: [m.skill],
  }).skills[0];
  for (const value of [
    skill.name,
    skill.text,
    ...(skill.references ?? []).flatMap((r) => [r.name, r.text]),
  ]) {
    if (value.split("\n").some((line) => privateLine(line)))
      throw Error("Review private text before sharing a skill.");
  }
  return { id: m.id, version: m.version, description: m.description, skill };
}
function pack(value: unknown, source: LibraryItem["source"]): LibraryItem {
  const m = checked(value);
  return { ...m, source, digest: hash(JSON.stringify([source, m])) };
}
export function skillCatalog(file?: string): Pick<SkillMarket, "catalog" | "warning"> {
  const catalog = bundled.map((b) => pack(b, "bundled"));
  if (!file) return { catalog };
  try {
    const data = marketFeed(file);
    const fromFile = data.skills.map((v) => pack(v, "local"));
    const all = catalog.concat(fromFile);
    if (new Set(all.map((p) => p.id)).size !== all.length) throw Error();
    return { catalog: all };
  } catch {
    return {
      catalog,
      warning:
        "Local skills unavailable. Check the catalog format, IDs, limits and text. Installed skills are unchanged.",
    };
  }
}

const record = z.strictObject({
  nonce: z.string().uuid(),
  items: z
    .array(z.strictObject({ source: z.enum(["local", "bundled"]), enabled: z.boolean(), manifest: bundle }))
    .max(24),
});
function read(db: Database): Library {
  const row = db.prepare("SELECT data,revision FROM trace_skills WHERE id=1").get() as
    | { data: string; revision: string }
    | undefined;
  if (!row) return { installed: [], revision: "empty" };
  try {
    if (hash(row.data) !== row.revision) throw Error();
    const { items } = record.parse(JSON.parse(row.data));
    if (new Set(items.map((i) => i.manifest.id)).size !== items.length) throw Error();
    return {
      revision: row.revision,
      installed: items.map((i) => ({ ...pack(i.manifest, i.source), enabled: i.enabled })),
    };
  } catch {
    throw Error("Cannot verify the project skill library. Restore the project task database.");
  }
}
export function readSkills(dir: string): Library {
  const file = join(dir, "schedules.sqlite");
  if (!existsSync(file)) return { revision: "empty", installed: [] };
  const SQLite = require("better-sqlite3") as typeof import("better-sqlite3");
  const db = new SQLite(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_skills'").get()
      ? read(db)
      : { revision: "empty", installed: [] };
  } finally {
    db.close();
  }
}

/** Installing makes a skill available to the editor. It never adds one to
 * a task or mutates an approved profile. Profiles keep independent copies. */
export class SkillBook {
  constructor(private db: Database) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS trace_skills(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL,revision TEXT NOT NULL)",
    );
  }
  list() {
    return read(this.db);
  }
  change(input: unknown, file?: string) {
    const parsed = change.safeParse(input);
    if (!parsed.success) throw Error("Review a skill and its version before changing the library.");
    const { id, revision, digest, op, reviewed } = parsed.data;
    const { installed, revision: current } = this.list();
    if (revision !== current) throw Error("The skill library changed. Refresh it first.");
    const old = installed.find((row) => row.id === id);
    const proposed =
      op === "install" || op === "update" ? skillCatalog(file).catalog.find((row) => row.id === id) : old;
    if (!proposed || proposed.digest !== digest)
      throw Error("The package changed. Review the current contents first.");
    if (op === "install") {
      if (old || installed.length >= 24) throw Error("Already installed or the skill library is full.");
    } else if (!old) throw Error("This skill is no longer installed.");
    else if (op === "update" && (proposed.version <= old.version || proposed.source !== old.source))
      throw Error("Choose a newer version from the same source.");
    else if ((op === "enable" && old.enabled) || (op === "disable" && !old.enabled))
      throw Error("Check the current skill state.");
    if ((op === "install" || op === "update" || op === "enable") && !reviewed)
      throw Error("Review the instructions and references before enabling.");
    const next = installed.filter((row) => row.id !== id);
    if (op !== "remove")
      next.push({ ...proposed, enabled: op === "update" ? old!.enabled : op !== "disable" });
    const items = next.map(({ digest: _digest, source, enabled, ...manifest }) => ({
      source,
      enabled,
      manifest,
    }));
    const data = JSON.stringify({ nonce: randomUUID(), items });
    this.db.prepare("INSERT OR REPLACE INTO trace_skills VALUES(1,?,?)").run(data, hash(data));
    return this.list();
  }
}
