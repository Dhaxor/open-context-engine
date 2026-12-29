import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import SQLite from "better-sqlite3";
import { catalog } from "./check-plugins";
import { skillCatalog, SkillBook, readSkills, type SkillChange, type LibraryItem } from "./skill-market";
import { parseProfile, profileInstructions } from "./profile";

describe("skill marketplace", () => {
  let dir: string, file: string, book: SkillBook, db: SQLite.Database;
  const example = JSON.parse(readFileSync(join(__dirname, "../../examples/trace-market.json"), "utf8"));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trace-skills-"));
    file = join(dir, "team.json");
    db = new SQLite(join(dir, "schedules.sqlite"));
    book = new SkillBook(db);
    writeFileSync(file, JSON.stringify(example));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const local = () => skillCatalog(file).catalog.find((p) => p.source === "local")!;
  const act = (p: LibraryItem, op: SkillChange["op"] = "install", reviewed = true) => ({
    id: p.id,
    digest: p.digest,
    op,
    reviewed,
    revision: book.list().revision,
  });
  it("preserves first-generation project catalogs and loads the packaged example", () => {
    expect(catalog(file).catalog.at(-1)?.manifest.id).toBe("release-notes-guard");
    expect(local().skill.references?.[0].name).toBe("contracts.md");
    writeFileSync(file, JSON.stringify({ format: "trace.checks/1", plugins: example.plugins }));
    expect(catalog(file).warning).toBeUndefined();
    expect(skillCatalog(file)).toEqual(skillCatalog());
  });
  it("holds explicit immutable text scoped to the stages a user approved", () => {
    const installed = book.change(act(local()), file);
    const snapshot = readSkills(dir);
    expect(snapshot).toEqual(installed);
    const skill = snapshot.installed[0].skill;
    const profile = parseProfile({
      format: "trace.profile/1",
      name: "Local",
      agent: "trace",
      budget: 16000,
      planning: { review: true },
      limit: 1,
      skills: [skill],
    });
    expect(profileInstructions(profile, "repair")).toBe("");
    expect(profileInstructions(profile, "implementation")).toContain("contracts.md");
    const next = { ...example.skills[0], version: 2, skill: { ...skill, text: "New instructions." } };
    writeFileSync(file, JSON.stringify({ ...example, skills: [next] }));
    book.change(act(local(), "update"), file);
    expect(profileInstructions(profile, "implementation")).not.toContain("New instructions");
    expect(readSkills(dir).installed[0].skill.text).toBe("New instructions.");
    expect(() => book.change(act(local(), "update"), file)).toThrow(/newer/);
    const updated = local();
    rmSync(file);
    expect(book.change(act(updated, "disable")).installed[0].enabled).toBe(false);
    expect(() => book.change(act(updated, "enable", false))).toThrow(/Review/);
    expect(book.change(act(updated, "enable")).installed[0].enabled).toBe(true);
    expect(book.change(act(updated, "remove")).installed).toEqual([]);
  });
  it("rejects unreviewed and stale changes, and never silently repairs modified records", () => {
    const p = local(),
      revision = act(p);
    expect(() => book.change(act(p, "install", false), file)).toThrow(/Review/);
    writeFileSync(
      file,
      JSON.stringify({ ...example, skills: [{ ...example.skills[0], description: "Changed." }] }),
    );
    expect(() => book.change(revision, file)).toThrow(/package changed/);
    const installed = book.change(act(local()), file);
    expect(() => book.change(revision, file)).toThrow(/library changed/);
    expect(readSkills(dir)).toEqual(installed);
    db.exec("UPDATE trace_skills SET data='{}'");
    expect(() => readSkills(dir)).toThrow(/Cannot verify/);
    expect(() => book.change(revision, file)).toThrow(/Cannot verify/);
  });
  it("blocks commands, stealth data, duplicates, credentials and shadowing bundled packages", () => {
    const base = example.skills[0],
      skill = base.skill;
    for (const skills of [
      [{ ...base, command: "run" }],
      [{ ...base, skill: { ...skill, tools: [] } }],
      [{ ...base, skill: { ...skill, text: "api_key=placeholder" } }],
      [{ ...base, skill: { ...skill, text: "hidden\u202e" } }],
      [{ ...base, skill: { ...skill, stages: ["review"] } }],
      [base, base],
      [{ ...base, id: "offline" }],
    ]) {
      writeFileSync(file, JSON.stringify({ ...example, skills }));
      const result = skillCatalog(file);
      expect(result.warning).toBeTruthy();
      expect(result.catalog).toEqual(skillCatalog().catalog);
      expect(catalog(file).warning).toBeUndefined();
    }
    writeFileSync(file, " ".repeat(262145));
    expect(skillCatalog(file).warning).toBeTruthy();
    expect(catalog(file).warning).toBeTruthy();
  });
});
