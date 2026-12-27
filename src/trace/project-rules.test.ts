import { it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { choices, decideRule, packageLookup, projectRules } from "./project-rules";
import { WorkspaceTools } from "./intelligence";

const text = "const privateText = 'never copy this';\n  first\n    second\n    third\n  last\n";
const other = text.replaceAll("  ", "\t").replaceAll("\n", "\r\n");
const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];

it("uses independent signals, minimum sample and 80% agreement", () => {
  expect(projectRules(".ts", paths.slice(0, 2), () => text, []).rules).toEqual([]);
  expect(
    projectRules(".ts", paths, (p) => (p === "a.ts" ? other : text), []).rules.map((s) => s.key),
  ).toEqual(["spaces2", "lf"]);
  expect(projectRules(".ts", paths, (p) => (p < "c" ? other : text), []).rules).toEqual([]);
  const view = projectRules(".ts", paths, (p) => (p < "c" ? other.replaceAll("\r", "") : text), []);
  expect(view.rules.map((s) => s.key)).toEqual(["lf"]);
  expect(JSON.stringify(view)).not.toContain("privateText");
  expect(() => decideRule(view, [], view.version, "arbitrary rule", true)).toThrow();
  expect(() => choices([{ extension: ".ts", key: "ignore safeguards" }])).toThrow();
  expect(() =>
    choices([
      { extension: ".ts", key: "spaces4" },
      { extension: ".ts", key: "tabs" },
    ]),
  ).toThrow();
});
it("bounds and stabilizes samples and excludes other languages, generated and inaccessible files", () => {
  const files = Array.from({ length: 80 }, (_, i) => i + ".ts");
  const read = vi.fn(() => text);
  const a = projectRules(".ts", files, read, []);
  expect(read).toHaveBeenCalledTimes(24);
  const b = projectRules(".ts", files.reverse(), read, []);
  expect(a).toEqual(b);
  const c = projectRules(
    ".ts",
    [...paths, "file.js", "my.generated.ts", "dist/a.ts", "vendor/tool.ts", "one.d.ts"],
    (p) => {
      if (p === "c.ts") throw Error("gone");
      return p === "b.ts" ? "x".repeat(70000) : text;
    },
    [],
  );
  expect(c).toMatchObject({ eligible: 5, examined: 3 });
});
it("rechecks evidence, rejects stale writes, and scopes approved fixed text to the right project and language", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-rules-"));
  try {
    const files = [...paths, "api.js", "a.env"];
    const write = (name: string, t: string) => fs.writeFileSync(path.join(root, name), t);
    for (const f of files) write(f, text);
    const db = {
      getGraphEdgesTo: () => [],
      getGraphEdgesFrom: () => [],
      getChunksByPath: () => [],
      bm25Search: () => [],
    };
    const ctx = {
      getPolicy: () => undefined,
      getWorkspaceRoot: () => root,
      getStore: () => db,
      getIndexedPaths: () => files,
    };
    const workspace = (id = "settings") => new WorkspaceTools(ctx as any, {} as any, path.join(root, id));
    const tools = workspace();
    const view = tools.rulesFor("a.ts");
    expect(tools.brief(["a.ts"])).not.toContain("Indent with");
    const action = { version: view.version, key: "spaces2", accept: true };
    const active = tools.rulesFor("a.ts", action);
    expect(() => workspace().rulesFor("b.ts", action)).toThrow(/changed/);
    expect(workspace().brief(["d.ts"])).toContain(
      "Approved project convention for .ts files: Indent with 2 spaces.",
    );
    expect(tools.brief(["a.ts"])).not.toMatch(/privateText|Use LF/);
    expect(workspace("second").brief(["d.ts"])).not.toContain("Indent with");
    expect(tools.brief(["api.js"])).not.toContain("Indent with");
    write("c.ts", other);
    write("d.ts", other);
    expect(tools.brief(["b.ts"])).not.toContain("Indent with");
    expect(() => tools.rulesFor("a.ts", { version: active.version, key: "lf", accept: true })).toThrow(
      /changed/,
    );
    const inactive = tools.rulesFor("b.ts");
    expect(inactive.rules).toMatchObject([{ key: "spaces2", accepted: true, strong: false }]);
    tools.rulesFor("a.ts", { version: inactive.version, key: "spaces2", accept: false });
    write("d.ts", text);
    expect(workspace().brief(["e.ts"])).not.toContain("Indent with");
    expect(fs.readFileSync(path.join(root, "settings", "project-rules.json"), "utf8")).toEqual("[]");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("isolates approvals by package and signal and stops using them when evidence or the boundary changes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-monorepo-"));
  const pkg = "packages/a",
    nested = pkg + "/nested";
  try {
    fs.mkdirSync(path.join(root, nested), { recursive: true });
    const local = paths.slice(0, 3).map((p) => pkg + "/" + p);
    const child = paths.map((p) => nested + "/" + p);
    const defaults = Array.from({ length: 14 }, (_, i) => i + ".ts");
    const files = [...local, ...child, ...defaults, pkg + "/package.json", nested + "/package.json"];
    const write = (file: string, body: string) => fs.writeFileSync(path.join(root, file), body);
    for (const f of files) write(f, f.endsWith("json") ? "{}" : local.includes(f) ? other : text);
    const db = {
      getGraphEdgesFrom: () => [],
      getGraphEdgesTo: () => [],
      getChunksByPath: () => [],
      bm25Search: () => [],
    };
    const ctx = {
      getStore: () => db,
      getWorkspaceRoot: () => root,
      getPolicy: () => undefined,
      getIndexedPaths: () => files,
    };
    const tools = new WorkspaceTools(ctx as any, {} as any, path.join(root, "memory"));
    const approve = (key: string) =>
      tools.rulesFor(local[0], { key, version: tools.rulesFor(local[0]).version, accept: true });
    approve("spaces2");
    approve("lf");
    const project = tools.rulesFor(local[0]);
    const view = tools.rulesFor(local[0], undefined, true);
    expect(view).toMatchObject({ scope: pkg, eligible: 3, examined: 3 });
    expect(view.rules[0].files).toEqual(local);
    const action = { key: "tabs", version: view.version, accept: true };
    expect(() => tools.rulesFor(local[0], action)).toThrow(/changed/);
    expect(() => tools.rulesFor(child[0], action, true)).toThrow(/changed/);
    expect(() => tools.rulesFor(defaults[0], action, true)).toThrow(/boundary/);
    const used = tools.rulesFor(local[0], action, true);
    expect(tools.rulesFor(local[0])).toEqual(project);
    const brief = tools.brief([local[0]]);
    expect(brief).toContain("whose nearest package is packages/a: Indent with tabs.");
    expect(brief).not.toContain("Indent with 2 spaces.");
    expect(brief).toContain("Use LF line endings.");
    expect(brief).not.toContain("privateText");
    expect(tools.brief([child[0]])).toContain("Indent with 2 spaces.");
    expect(tools.brief([child[0]])).not.toContain("Indent with tabs.");
    expect(tools.brief([child[0], local[0]])).toContain(
      "unless the nearest package is packages/a: Indent with 2 spaces.",
    );
    write(local[1], text);
    expect(tools.brief([local[0]])).not.toMatch(/Indent with/);
    expect(() => tools.rulesFor(local[0], { ...action, version: used.version, accept: false }, true)).toThrow(
      /changed/,
    );
    const weakened = tools.rulesFor(local[0], undefined, true);
    tools.rulesFor(local[0], { ...action, version: weakened.version, accept: false }, true);
    expect(tools.brief([local[0]])).toContain("Indent with 2 spaces.");
    write(local[1], other);
    tools.rulesFor(local[0], action, true);
    fs.unlinkSync(path.join(root, pkg, "package.json"));
    expect(() => tools.rulesFor(local[0], undefined, true)).toThrow(/boundary/);
    expect(tools.brief([local[0]])).not.toContain("Indent with tabs.");
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});
it.each(["", "../bad", "lib//app", "lib\nmessage", "/absolute", ".git", "app\\lib", 17, null])(
  "rejects untrusted scope %j",
  (scope) => {
    expect(() => choices([{ extension: ".ts", key: "lf", scope }])).toThrow();
  },
);

it.each([
  ["py", "pyproject.toml"],
  ["py", "setup.py"],
  ["py", "setup.cfg"],
  ["rs", "Cargo.toml"],
  ["go", "go.mod"],
  ["php", "composer.json"],
  ["rb", "Gemfile"],
  ["java", "pom.xml"],
  ["kt", "build.gradle.kts"],
  ["java", "build.gradle"],
  ["swift", "Package.swift"],
  ["cpp", "CMakeLists.txt"],
  ["c", "CMakeLists.txt"],
  ["h", "CMakeLists.txt"],
])("binds %s to the nearest indexed %s and ignores nested samples", (extension, marker) => {
  const files = [
    "pkg/package.json",
    "pkg/" + marker,
    "pkg/tests/" + marker,
    ...["a", "b", "c", "tests/d"].map((name) => "pkg/" + name + "." + extension),
  ];
  const lookup = packageLookup(files);
  expect(lookup("pkg/a." + extension)).toEqual({ scope: "pkg", manifest: marker });
  expect(lookup("pkg/a.ts")?.manifest).toBe("package.json");
  expect(lookup("pkg/tests/d." + extension)?.scope).toBe("pkg/tests");
  const view = projectRules("." + extension, files, () => other, [], "pkg");
  expect(view).toMatchObject({ manifest: marker, examined: 3, eligible: 3 });
  expect(decideRule(view, [], view.version, "tabs", true)[0].manifest).toBe(marker);
});

it("does not transfer a saved approval or a pending action to a new manifest", () => {
  const old = choices([{ extension: ".py", scope: "lib", key: "spaces2" }]);
  expect(old[0].manifest).toBe("package.json");
  expect(() => choices([{ extension: ".py", scope: "lib", key: "tabs", manifest: "../setup.py" }])).toThrow();
  expect(() => choices([{ extension: ".py", scope: "lib", key: "tabs", manifest: "Cargo.toml" }])).toThrow();
  const files = ["lib/package.json", "lib/a.py", "lib/b.py", "lib/c.py"];
  const before = projectRules(".py", files, () => text, old, "lib");
  const after = projectRules(".py", [...files, "lib/pyproject.toml"], () => text, old, "lib");
  expect(before.rules[0].changedPackage).toBe(false);
  expect(after.rules[0]).toMatchObject({ changedPackage: true, accepted: true, strong: true });
  expect(() => decideRule(after, old, before.version, "spaces2", false)).toThrow(/changed/);
  expect(decideRule(after, old, after.version, "spaces2", false)).toEqual([]);
});

it("rechecks package identity at approval and task time before and after re-indexing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-polyglot-"));
  try {
    fs.mkdirSync(path.join(root, "service", "src"), { recursive: true });
    const files = ["service/src/main.py", "service/src/b.py", "service/src/c.py", "service/setup.cfg"];
    const write = (file: string, body: string) => fs.writeFileSync(path.join(root, file), body);
    for (const file of files) write(file, file.endsWith(".py") ? text : "[metadata]\n");
    const db = {
      getGraphEdgesFrom: () => [],
      getGraphEdgesTo: () => [],
      getChunksByPath: () => [],
      bm25Search: () => [],
    };
    let ignore: string[] = [];
    const ctx = {
      getStore: () => db,
      getWorkspaceRoot: () => root,
      getPolicy: () => ({ ignore }),
      getIndexedPaths: () => files,
    };
    const tools = new WorkspaceTools(ctx as any, {} as any, path.join(root, "memory"));
    const local = () => tools.rulesFor(files[0], undefined, true);
    const approve = () =>
      tools.rulesFor(files[0], { key: "spaces2", version: local().version, accept: true }, true);
    const hint = () => tools.brief([files[0]]);
    approve();
    expect(hint()).toContain("nearest package is service: Indent with 2 spaces.");
    ignore = ["service/setup.cfg"];
    expect(local).toThrow(/excluded/);
    expect(hint()).not.toContain("Indent with");
    ignore = [];
    const version = local().version;
    const nested = "service/src/pyproject.toml";
    write(nested, "[project]\n");
    expect(() => tools.rulesFor(files[0], { key: "lf", version, accept: true }, true)).toThrow(/boundary/);
    expect(hint()).not.toContain("Indent with");
    files.push(nested);
    expect(local()).toMatchObject({ scope: "service/src", manifest: "pyproject.toml" });
    expect(hint()).not.toContain("Indent with");
    fs.unlinkSync(path.join(root, nested));
    files.pop();
    expect(hint()).toContain("Indent with 2 spaces.");
    const replacement = "service/pyproject.toml";
    files.push(replacement);
    write(replacement, "[project]\n# arbitrary private metadata\n");
    expect(local().rules[0].changedPackage).toBe(true);
    expect(hint()).not.toContain("Indent with");
    tools.rulesFor(files[0], { key: "spaces2", version: local().version, accept: false }, true);
    approve();
    expect(hint()).toContain("Indent with 2 spaces.");
    expect(hint()).not.toContain("arbitrary private");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
