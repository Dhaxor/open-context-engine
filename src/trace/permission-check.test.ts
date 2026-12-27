import { expect, test } from "vitest";
import { matchesTrialTools, readPermissionCheck } from "./permission-check";
const offered = ["read", "edit", "webfetch", "bash"];
const samples = [
  ["trace", "ran", "not-offered", "not-offered", ["read-file", "str-replace"]],
  ["opencode", "ran", "not-offered", "not-offered", ["read", "edit"]],
  ["t3-default", "ran", "ran", "ran", offered],
  ["t3-edit-shell", "ran", "waiting", "not-tested", offered],
  ["t3-edit-web", "ran", "not-tested", "waiting", offered],
  ["t3-ask-edit", "waiting", "not-tested", "not-tested", offered],
].map(([mode, edit, shell, web, offered]) => ({
  mode,
  edit,
  shell,
  web,
  offered,
  read: "ran",
  private: "secret",
}));
const read = (results: unknown, other: object = {}) =>
  readPermissionCheck(
    JSON.stringify({ format: "trace-tool-check-v1", opencode: "1.19.6", t3: "0.1.18", results, ...other }),
  );
test("reports tools that ran, waited, or were absent independently of fixture order", () => {
  const result = read([...samples].reverse());
  expect(result.rows).toHaveLength(5);
  expect(result.rows[0]).toMatchObject({ label: "Trace", shell: "not-offered" });
  expect(result.rows[2]).toMatchObject({ edit: "ran", shell: "ran", web: "ran" });
  expect(result.rows[3]).toMatchObject({ edit: "ran", shell: "waiting", web: "waiting" });
  expect(result.rows[4]).toMatchObject({ edit: "waiting", shell: "not-tested", web: "not-tested" });
  expect(JSON.stringify(result)).not.toMatch(/secret|offered":|private|read-file/);
});
test("does not promote an absent or untested tool into a positive result", () => {
  for (const [i, changes] of [
    [0, { shell: "ran" }],
    [0, { offered: ["read", "edit"] }],
    [1, { offered: ["read", "edit", "bash"], shell: "ran" }],
    [2, { offered: ["read", "edit", "bash"], web: "not-offered" }],
    [1, { offered: ["bash", "read", "edit"] }],
    [2, { web: "not-offered" }],
    [3, { shell: "not-tested" }],
    [4, { edit: "waiting" }],
    [4, { web: "not-tested" }],
    [5, { shell: "waiting" }],
    [5, { offered: [null] }],
  ] as const)
    expect(() => read(samples.map((r, j) => (j === i ? { ...r, ...changes } : r)))).toThrow(/complete/);
});
test("only reads complete, bounded and uniquely identified permission reports", () => {
  for (const invalid of [
    null,
    {},
    [],
    samples.slice(1),
    samples.concat(samples),
    [...samples.slice(1), samples[4]],
    samples.map(() => null),
  ])
    expect(() => read(invalid)).toThrow(/complete/);
  for (const other of [
    { t3: "not a version" },
    { opencode: 1 },
    { format: "v9" },
    { details: "x".repeat(65536) },
  ])
    expect(() => read(samples, other)).toThrow(/complete/);
  expect(() => readPermissionCheck("{")).toThrow(/complete/);
});
test("the trial relay requires the exact shell-free function set on every request", () => {
  const tool = (name: string) => ({ type: "function", function: { name } });
  const open = ["write", "read", "glob", "grep", "edit"].map(tool);
  const trace = [
    "repo-map",
    "create-file",
    "find-symbol-definition",
    "find-symbol-references",
    "list-files",
    "read-file",
    "remove-file",
    "codebase-retrieval",
    "str-replace",
    "view-range",
  ].map(tool);
  expect(matchesTrialTools("trace", trace)).toBe(true);
  expect(matchesTrialTools("opencode", open)).toBe(true);
  for (const invalid of [
    null,
    {},
    undefined,
    [],
    trace,
    open.slice(1),
    [...open, tool("bash")],
    ...["webfetch", "run-command", "edit", "new-tool"].map((name) => [tool(name), ...open.slice(1)]),
    [null, ...open.slice(1)],
    [{ ...open[0], type: "custom" }, ...open.slice(1)],
  ]) {
    expect(matchesTrialTools("opencode", invalid)).toBe(false);
  }
});
