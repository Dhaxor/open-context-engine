import { test, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TaskWriter } from "./scheduler";
import { readProfiles } from "./profile-book";
import { parseProfile, bindProfile, checkBindings, profileInstructions } from "./profile";

const engines = ["trace", "acp", "review"].map((id) => ({
  id,
  protocol: "fixture",
  available: true,
  enabled: true,
  label: id,
  calls: 0,
  tokens: 0,
  estimated: 0,
}));
const body = parseProfile({
  format: "trace.profile/1",
  name: "Release",
  agent: "trace",
  budget: 9000,
  limit: 1,
  maxUSD: 2,
  planning: { review: true, tests: "acp", width: 2 },
  reviewer: "review",
  skills: [{ name: "Check", text: "Verify format\r\nRound trip." }],
});
const bindings = bindProfile(body, engines, 2);

test("portable profiles only contain task settings and bounded text", () => {
  expect(parseProfile(JSON.parse(JSON.stringify(body)))).toEqual(body);
  expect(profileInstructions(body)).toContain("Round trip.");
  expect(body.skills[0].text).toBe("Verify format\nRound trip.");
  expect(profileInstructions({ ...body, skills: [] })).toBe("");
  for (const invalid of [
    { name: "\n" },
    { agent: "bad\u202ename" },
    { budget: 0 },
    { limit: 6 },
    { maxUSD: 0 },
    { reviewer: "acp" },
    { permissions: "allow" },
    { schedule: 123 },
    { goal: "from earlier" },
    { environment: {} },
    { apiKey: "anything" },
    { format: "trace.profile/2" },
    { planning: { review: false } },
    { planning: { review: true, width: 9 } },
    { skills: [{ name: "docs", text: "docs", command: "test" }] },
    { skills: [{ name: "docs", text: "x".repeat(8001) }] },
    {
      skills: [
        { name: "Docs", text: "a" },
        { name: "docs", text: "b" },
      ],
    },
    { skills: [{ name: "docs", text: "API_KEY=" + "x".repeat(12) }] },
    {
      skills: [
        { name: "a", text: "x".repeat(7000) },
        { name: "b", text: "y".repeat(6000) },
      ],
    },
  ])
    expect(() => parseProfile({ ...body, ...invalid })).toThrow();
});

test("applies stage filters in canonical order without serializing other roles or metadata", () => {
  const skill = {
    name: "Contract",
    text: "Limit assertions.",
    stages: ["tests", "plan"],
    references: [{ name: "cases.json", text: '[\r\n  "final newline"\r\n]' }],
  };
  const p = parseProfile({ ...body, skills: [...body.skills, skill] });
  expect(p.skills[1].stages).toEqual(["plan", "tests"]);
  expect(p.skills[1].references?.[0].text).toBe('[\n  "final newline"\n]');
  for (const stage of ["plan", "tests", "implementation", "docs", "repair"] as const) {
    const message = profileInstructions(p, stage);
    expect(message).toContain("Round trip.");
    expect(message.includes("final newline")).toBe(stage === "plan" || stage === "tests");
    expect(message).not.toContain('"stages"');
  }
  expect(profileInstructions({ ...p, skills: [p.skills[1]] }, "docs")).toBe("");
  expect(profileInstructions({ ...p, limit: 0 }, "repair")).toBe("");
  expect(parseProfile(JSON.parse(JSON.stringify(p)))).toEqual(p);
});

test.each([[], ["review"], ["tests", "tests"], ["plan", "other"], ["Docs"], [""], [false], null, "tests"])(
  "rejects invalid skill stage selection %#",
  (stages) => {
    expect(() => parseProfile({ ...body, skills: [{ ...body.skills[0], stages }] })).toThrow(/stage/);
  },
);

test("changing profile execution mode cannot silently broaden skill delivery", () => {
  for (const phase of ["plan", "tests", "docs", "repair"]) {
    expect(() =>
      parseProfile({
        ...body,
        limit: 0,
        planning: undefined,
        skills: [{ ...body.skills[0], stages: [phase] }],
      }),
    ).toThrow(/stage/);
  }
});

test("validates all reference content before saving or installing", () => {
  const example = { name: "example.md", text: "Expected output." };
  for (const references of [
    [],
    null,
    example,
    [{ ...example, name: "sample.sh" }],
    [{ ...example, name: "../sample.txt" }],
    [{ ...example, name: "C:\\sample.txt" }],
    [{ ...example, name: "invalid.json" }],
    [{ ...example, url: "file:///private" }],
    [{ ...example, text: "bad\u202ename" }],
    [{ ...example, text: "a".repeat(7999) }],
    [example, { ...example, name: "EXAMPLE.MD" }],
    ["a", "b", "c", "d"].map((id) => ({ ...example, name: id + ".txt" })),
  ]) {
    expect(() => parseProfile({ ...body, skills: [{ ...body.skills[0], references }] })).toThrow();
  }
  const skill = { name: "A", text: "x", references: [{ ...example, text: "a".repeat(7999) }] };
  expect(parseProfile({ ...body, skills: [skill] }).skills).toEqual([skill]);
  expect(() => parseProfile({ ...body, skills: [skill, { name: "B", text: "b".repeat(4001) }] })).toThrow(
    /12,000/,
  );
});

test("reference and assignment edits invalidate saved approvals across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-restart-"));
  let writer = new TaskWriter(dir);
  try {
    const profile = (stage: string, content: string) => ({
      ...body,
      skills: [
        {
          name: "Data",
          text: "See example.",
          stages: [stage],
          references: [{ name: "case.txt", text: content }],
        },
      ],
    });
    const first = writer.profiles.save(profile("docs", "A"), bindings, engines, 2);
    writer.close();
    writer = new TaskWriter(dir);
    expect(writer.profiles.load(first)).toEqual(first);
    const second = writer.profiles.save(profile("tests", "A"), bindings, engines, 2, first);
    const third = writer.profiles.save(profile("tests", "B"), bindings, engines, 2, second);
    for (const old of [first, second]) expect(() => writer.profiles.load(old)).toThrow(/changed/);
    expect(writer.profiles.load(third).body.skills[0].references?.[0].text).toBe("B");
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("profiles bind every recipient and the configured worker limit", () => {
  const item = { id: "x", version: "1", bindings, body };
  expect(() => checkBindings(item, engines, 1)).toThrow(/worker slots/);
  for (const id of ["trace", "acp", "review"]) {
    expect(() =>
      checkBindings(
        item,
        engines.map((e) => (e.id === id ? { ...e, enabled: false } : e)),
        2,
      ),
    ).toThrow(/Unavailable/);
    expect(() =>
      checkBindings(
        item,
        engines.map((e) => (e.id === id ? { ...e, digest: "other" } : e)),
        2,
      ),
    ).toThrow(/changed/);
  }
});

test("project library survives restart, rejects stale updates, duplicate names and old approvals after reinstall", () => {
  const dir = mkdtempSync(join(tmpdir(), "profiles-"));
  let writer: TaskWriter | undefined;
  try {
    expect(readProfiles(dir)).toEqual([]);
    writer = new TaskWriter(dir);
    const first = writer.profiles.save(body, bindings, engines, 2);
    expect(readProfiles(dir)).toEqual([first]);
    writer.close();
    writer = new TaskWriter(dir);
    const book = writer.profiles;
    expect(book.load(first)).toEqual(first);
    expect(() => book.save({ ...body, name: "release" }, bindings, engines, 2)).toThrow(/taken/);
    expect(() => book.save(body, [], engines, 2, first)).toThrow(/changed/);
    const next = book.save({ ...body, limit: 2 }, bindings, engines, 2, first);
    expect(next.id).toBe(first.id);
    expect(() => book.save(body, bindings, engines, 2, first)).toThrow(/changed/);
    expect(() => book.remove(first)).toThrow(/changed/);
    const third = book.save(body, bindings, engines, 2, next);
    expect(third.version).not.toBe(first.version);
    book.remove(third);
    expect(readProfiles(dir)).toEqual([]);
    const installed = book.save(body, bindings, engines, 2);
    expect(installed.id).not.toBe(first.id);
    expect(() => book.load(first)).toThrow(/removed/);
  } finally {
    writer?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
