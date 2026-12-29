import { expect, test } from "vitest";
import { WorkspaceTools } from "./intelligence";
import { callerPaths, callLocation } from "./call-paths";
import { computeBlobName } from "../core/utils";

function fixture(files: Record<string, string>, edges?: Record<string, string[]>) {
  const hashes = new Map(Object.entries(files).map(([file, txt]) => [file, computeBlobName(file, txt)]));
  const tools = new WorkspaceTools(
    {
      getIndexedPaths: () => Object.keys(files),
      getPolicy: () => ({ ignore: ["private/**"] }),
      getStore: () => ({
        getFileHashes: () => hashes,
        getCallerSources: (path: string) => (edges?.[path] ?? Object.keys(files)).slice().sort(),
      }),
    } as any,
    {} as any,
    "",
  );
  tools.document = (file) => ({ path: file, text: files[file], editable: false, revision: "v1" });
  return tools;
}
test("follows an exported const instance through a barrel to the inherited method, keeping source jumps", async () => {
  const tools = fixture(
    {
      "base.ts": "export class Base { read(){} }",
      "store.ts": `import {Base} from "./base"
class Store extends Base { static read(){} }
export const store = new Store()
export function here(){ store.read() }`,
      "api.ts": 'export { store as shared } from "./store"',
      "main.ts": `import {shared as cache} from "./api"
export function show(){ cache.read() }
function shadow(cache:any){ cache.read() }
function reassign(){ cache.read=()=>{}; cache.read() }`,
    },
    { "base.ts": ["store.ts"], "store.ts": ["api.ts"], "api.ts": ["main.ts"] },
  );
  const report = await callerPaths(tools, "base.ts", "Base.prototype.read");
  expect(report.chains.map((c) => c[0].name).sort()).toEqual(["here", "show"]);
  const chain = report.chains.find((c) => c[0].name === "show")!;
  expect(chain[0].via).toMatchObject([
    { file: "api.ts", name: "shared" },
    { file: "store.ts", line: 3, column: 26, name: "Store", declared: true },
    { file: "store.ts", line: 2, name: "Base", extends: true },
  ]);
});

test.each([
  "export let store=new Store()",
  "export const store:Other=new Store()",
  "export const store=new Store(); store.read=()=>{}",
  "export const store=new Store(); register(store)",
  "export const store=new Store(); store[key]()",
])("does not trust an unstable or opaque singleton (%s)", async (statement) => {
  const tools = fixture({
    "lib.ts": "export class Store { read(){} }\n" + statement,
    "app.ts": 'import {store} from "./lib"; export function run(){store.read()}',
  });
  expect((await callerPaths(tools, "lib.ts", "Store.prototype.read")).chains).toEqual([]);
});

function factoryWorkspace(build: string) {
  return fixture(
    {
      "item.ts": "export class Item<T>{ load(){} }",
      "cache.ts": 'import type {Item as Data} from "./item";\nexport class Cache {\n' + build + "\n}",
      "app.ts": `import {Cache as Store} from "./cache";
class Data {load(){}}
export class App {
 #cache:Store
 run(){const task=this.#cache.build<string>(); return task.load()}
}`,
    },
    { "item.ts": ["cache.ts"], "cache.ts": ["app.ts"] },
  );
}
test("follows a generic instance method's concrete result in its own import scope", async () => {
  const tools = factoryWorkspace("build<T>():Data<T>{throw 0}");
  const report = await callerPaths(tools, "item.ts", "Item.prototype.load");
  expect(report.chains).toHaveLength(1);
  expect(report.chains[0][0]).toMatchObject({
    name: "App.prototype.run",
    spelling: "task.load",
    via: [
      { file: "app.ts", line: 4, name: "Store", declared: true },
      { file: "cache.ts", line: 3, column: 12, name: "Data", declared: true },
    ],
  });
});
test.each([
  "build<Data>():Data{throw 0}",
  "build<T>():Data<T>|Other{throw 0}",
  "static build<T>():Data<T>{throw 0}",
  "build<T>():Data<T>; build<T>():Data<T>{throw 0}",
  "get build():Data<string>{throw 0}",
])("does not infer results from a missing or ambiguous factory (%s)", async (build) => {
  const report = await callerPaths(factoryWorkspace(build), "item.ts", "Item.prototype.load");
  expect(report.chains).toEqual([]);
});

const library = "export function render(){ return 42; }";
const bridge =
  "import {render as paint} from './lib';\nfunction draw(){return paint()}\nexport const view = () => draw();";
const app = "import * as ui from './bridge';\nexport function start(){return ui.view()}";
test("follows only call expressions through named aliases, local wrappers, arrow exports and namespaces", async () => {
  const files = {
    "app.ts": app,
    "bridge.ts": bridge,
    "lib.ts": library,
    "noise.ts": "import {render} from './lib'; const ref=render; // render()",
  };
  const tools = fixture(files, {
    "lib.ts": ["bridge.ts", "noise.ts"],
    "bridge.ts": ["app.ts"],
    "app.ts": [],
  });
  const report = await callerPaths(tools, "lib.ts", "render");
  expect(report.partial).toBe(false);
  expect(report.chains.map((c) => c.map((site) => site.name))).toEqual([
    ["draw"],
    ["view", "draw"],
    ["start", "view", "draw"],
  ]);
  expect(report.chains[2].map((s) => s.spelling)).toEqual(["ui.view", "draw", "paint"]);
  expect(callLocation(report, report.revision, 2, 1)).toEqual({
    file: "bridge.ts",
    line: 3,
    column: 27,
    revision: "v1",
  });
  expect(callLocation(report, report.revision, -1, 0)).toEqual({
    file: "lib.ts",
    line: 1,
    column: 1,
    revision: "v1",
  });
  expect(() => callLocation(report, report.revision, 2, -1)).toThrow(/Invalid/);
  files["bridge.ts"] += "\n// moved";
  const fresh = await callerPaths(tools, "lib.ts", "render");
  expect(fresh.chains).toEqual([]);
  expect(fresh.partial).toBe(true);
  expect(() => callLocation(fresh, report.revision, 2, 0)).toThrow(/changed/);
  const updated = await callerPaths(fixture(files), "lib.ts", "render");
  expect(() => callLocation(updated, report.revision, 2, 0)).toThrow(/changed/);
});
test("rejects type-only imports, assignments, destructuring, nested callbacks, parameter shadowing and unrelated names", async () => {
  const tools = fixture({
    "lib.ts": library,
    "other.ts": library,
    "type.ts": "import type {render} from './lib'; function f(){render()}",
    "other.js": "import {render} from './other.ts'; function f(){render()}",
    "s.ts":
      "import {render} from './lib'; function f(render:any){render()} function g(){let {render}=obj;render()} function h(){queue(()=>render())} function i(){render=other;render()} function j(){return {render}} function k(){obj.render()} function l(){function render(){} render()}",
  });
  expect((await callerPaths(tools, "lib.ts", "render")).chains).toEqual([]);
});
test("skips competing indexed modules, invalid syntax, secrets and project exclusions", async () => {
  const tools = fixture({
    "lib.ts": library,
    "lib.js": library,
    "bridge.ts": bridge,
    "private/entry.ts": bridge,
    "bad.ts": "function oops(",
    ".env": "PRIVATE",
  });
  const report = await callerPaths(tools, "lib.ts", "render");
  expect(report).toMatchObject({ chains: [], partial: true });
  expect(JSON.stringify(report)).not.toMatch(/private|PRIVATE|bad.ts/);
  await expect(callerPaths(tools, "private/entry.ts", "view")).rejects.toThrow(/indexed/);
  await expect(callerPaths(tools, "../lib.ts", "render")).rejects.toThrow(/indexed/);
  await expect(callerPaths(tools, "lib.ts", "absent")).rejects.toThrow(/named/);
});
test("connects Python aliases without attributing shadowed or nested calls", async () => {
  const tools = fixture({
    "lib.py": "def render():\n    return 42",
    "bridge.py":
      "from lib import render as draw\n\ndef view():\n    return draw()\n\ndef skip(draw):\n    draw()\n\ndef nested():\n    def cb():\n        draw()",
    "main.py": "import bridge as ui\n\ndef start():\n    ui.view()",
  });
  const report = await callerPaths(tools, "lib.py", "render");
  expect(report.chains.map((c) => c.map((site) => site.name))).toEqual([["view"], ["start", "view"]]);
});
test("matches exported names and default functions, preserves distinct call columns and bounds recursion", async () => {
  const tools = fixture({
    "lib.js": "export default function render(){ wrap() } function wrap(){ render();render() }",
    "first.js": "import draw from './lib'; function one(){draw()} export {one as show}",
    "next.js": "import {show} from './first'; function two(){show()}",
  });
  const report = await callerPaths(tools, "lib.js", "default");
  expect(report.chains.map((c) => c.map((site) => site.name))).toEqual([
    ["one"],
    ["wrap"],
    ["wrap"],
    ["two", "one"],
  ]);
  expect(report.chains[1][0].column).toBeLessThan(report.chains[2][0].column);
});
test("rechecks intermediate source revisions even when a scan has already parsed that file", async () => {
  const files = { "lib.ts": library, "bridge.ts": bridge, "app.ts": app };
  const tools = fixture(files, { "lib.ts": ["bridge.ts"], "bridge.ts": ["app.ts"] });
  const read = tools.document;
  tools.document = (file) => {
    if (file === "app.ts") files["bridge.ts"] += " // edited during scan";
    return read(file);
  };
  await expect(callerPaths(tools, "lib.ts", "render")).rejects.toThrow(/evidence changed/);
});
test("retains distinct diamond sites while expanding a shared caller only once", async () => {
  const tools = fixture({
    "lib.ts":
      library +
      " function a(){render()} function b(){render()} function both(){a();b()} function top(){both()}",
  });
  const report = await callerPaths(tools, "lib.ts", "render");
  expect(report.chains.map((c) => c.map((s) => s.name))).toEqual([
    ["a"],
    ["b"],
    ["both", "a"],
    ["both", "b"],
    ["top", "both", "a"],
  ]);
});
test("returns the second UTF-16 call column on a shared line for Monaco", async () => {
  const text = 'export function render() {} function draw(){const x="🙂";render();render()}';
  const report = await callerPaths(fixture({ "lib.js": text }), "lib.js", "render");
  expect(callLocation(report, report.revision, 1, 0).column).toBe(text.lastIndexOf("render") + 1);
});
test("caps depth, breadth and read volume and respects cancellation", async () => {
  const tools = fixture({
    "lib.ts":
      library +
      Array.from(
        { length: 8 },
        (_, i) => " function f" + i + "(){" + (i ? "f" + (i - 1) : "render") + "()}",
      ).join(""),
  });
  const result = await callerPaths(tools, "lib.ts", "render");
  expect(result.chains).toHaveLength(5);
  expect(result.gaps.depth).toBe(1);
  expect(result.partial).toBe(true);
  const wide = fixture({
    "lib.ts": library,
    ...Object.fromEntries(Array.from({ length: 175 }, (_, i) => ["f" + i + ".ts", bridge])),
  });
  const found = await callerPaths(wide, "lib.ts", "render");
  expect(found.partial).toBe(true);
  expect(found.scanned).toBe(160);
  expect(found.chains).toHaveLength(100);
  expect(found.reached).toEqual(["files", "paths"]);
  const expanded = await callerPaths(wide, "lib.ts", "render", undefined, true);
  expect(expanded.scanned).toBe(176);
  expect(expanded.chains).toHaveLength(250);
  expect(expanded.reached).toEqual(["paths"]);
  expect(() => callLocation(expanded, found.revision, 0, 0)).toThrow(/changed/);
  expect(callLocation(expanded, expanded.revision, 200, 0).file).toBe(expanded.chains[200][0].file);
  await expect(callerPaths(wide, "lib.ts", "render", AbortSignal.abort(), true)).rejects.toThrow();
  await expect(callerPaths(wide, "lib.ts", "render", AbortSignal.abort())).rejects.toThrow();
});

test.each(["ts", "tsx", "mts", "cts"])(
  "qualified import types preserve the actual %s call location",
  async (extension) => {
    const file = "view." + extension;
    const code = [
      'import {render} from "./lib";',
      'type Data = import("./types").Data;',
      'export function view(x: import("./types").Input) { return render(x); }',
    ];
    const result = await callerPaths(
      fixture({ "lib.ts": library, [file]: code.join("\n") }),
      "lib.ts",
      "render",
    );
    expect(result.chains).toHaveLength(1);
    expect(result.chains[0][0]).toMatchObject({
      file,
      name: "view",
      line: 3,
      column: code[2].indexOf("render(") + 1,
    });
  },
);
test("import type recovery refuses value expressions, lookalike string contents and remaining syntax errors", async () => {
  const prefix = 'import {render} from "./lib"; type Data = import("./types").Data;\n';
  for (const tail of [
    'const result=import("./module").then(render);',
    "const result='import(\"./module\").then';",
    '// import("./module").then',
    "function broken(",
  ]) {
    const report = await callerPaths(
      fixture({ "lib.ts": library, "view.ts": prefix + "function view(){render()}\n" + tail }),
      "lib.ts",
      "render",
    );
    expect(report.chains).toEqual([]);
    expect(report.partial).toBe(true);
  }
});
test("follows re-export chains from the index and checks every forwarding revision", async () => {
  const files = {
    "graphics/pixel.ts": library,
    "graphics/index.ts": "export * from './pixel.js';",
    "public.ts": "import { render as draw } from './graphics/index.js';\nexport { draw as view };",
    "app.ts": "import {view} from './public'; function run(){view()}",
  };
  const edges = {
    "graphics/pixel.ts": ["graphics/index.ts"],
    "graphics/index.ts": ["public.ts"],
    "public.ts": ["app.ts"],
    "app.ts": [],
  };
  const trace = () => callerPaths(fixture(files, edges), "graphics/pixel.ts", "render");
  const report = await trace();
  expect(report.chains).toHaveLength(1);
  expect(report.chains[0][0]).toMatchObject({
    name: "run",
    spelling: "view",
    via: [
      { file: "public.ts", name: "view", line: 2, column: 10 },
      { file: "graphics/index.ts", name: "render", line: 1, column: 1 },
    ],
  });
  expect(callLocation(report, report.revision, 0, 0, 0)).toMatchObject({
    file: "public.ts",
    line: 2,
    column: 10,
  });
  expect(() => callLocation(report, report.revision, 0, 0, 2)).toThrow(/Invalid/);
  expect(() => callLocation(report, report.revision, 0, 0, "0")).toThrow(/Invalid/);
  const publicReport = await callerPaths(fixture(files, edges), "public.ts", "view");
  expect(publicReport.target).toMatchObject({ file: "graphics/pixel.ts", name: "render" });
  expect(callLocation(publicReport, publicReport.revision, -1, 0, 1).file).toBe("graphics/index.ts");
  files["public.ts"] += " // edited";
  expect(() => callLocation(report, publicReport.revision, 0, 0)).toThrow(/changed/);
  expect(() => callLocation(report, report.revision, -1, -1, 0)).toThrow(/Invalid/);
  const newer = await trace();
  expect(() => callLocation(newer, report.revision, 0, 0, 0)).toThrow(/changed/);
});

test("follows namespace exports, named defaults and alias exports while excluding type-only bindings", async () => {
  const report = await callerPaths(
    fixture({
      "lib.ts": library,
      "api.ts":
        "export * as drawing from './lib'; export {render as default} from './lib'; export type {render as hidden} from './lib';",
      "a.ts":
        "import render,{drawing,hidden} from './api'; function run(){render();drawing.render();hidden();drawing()}",
      "b.ts": "import * as imported from './lib';export {imported as api}",
      "c.ts": "import {api} from './b'; function paint(){api.render()}",
    }),
    "lib.ts",
    "render",
  );
  expect(report.chains.map((chain) => chain[0].spelling)).toEqual(["render", "drawing.render", "api.render"]);
});

test.each([
  "export * from './lib';export * from './other'",
  "export * from './lib';export * from './unknown'",
  "export * from './lib';export * from 'external'",
  "export * from './lib';export * from './private/hidden'",
  "export * from './lib';export * from './barrel'",
  "export {render} from './lib';export {render} from './other'",
  "export * from './lib';export {render} from './other'",
  "export * from './lib';export const render=() => 0",
  "export * from './lib';export const render=untrusted",
  "export type {render} from './lib'",
  "export {type render} from './lib'",
])("skips ambiguous, shadowed, cyclic or type-only sources: %s", async (barrel) => {
  const report = await callerPaths(
    fixture({
      "lib.ts": library,
      "other.ts": library,
      "private/hidden.ts": library,
      "barrel.ts": barrel,
      "app.ts": "import {render} from './barrel'; function run(){render()}",
    }),
    "lib.ts",
    "render",
  );
  expect(report.chains).toEqual([]);
  expect(JSON.stringify(report)).not.toContain("private/");
});
test("does not forward default via a wildcard and respects direct precedence", async () => {
  const files = {
    "lib.ts": "export default function render(){}",
    "other.ts": library,
    "b.ts": "export * from './lib';export * from './other'",
    "app.ts": "import run from './b';function entry(){run()}",
  };
  expect((await callerPaths(fixture(files), "lib.ts", "default")).chains).toHaveLength(0);
  files["b.ts"] += ";export {default} from './lib'";
  expect((await callerPaths(fixture(files), "lib.ts", "default")).chains).toHaveLength(1);
});
test("requires even competing wildcard files to be current and distinguishes a single binding reached twice", async () => {
  const files = {
    "lib.ts": library,
    "also.ts": "export * from './lib'",
    "unrelated.ts": "export function other(){}",
    "b.ts": "export * from './lib';export * from './also';export * from './unrelated';",
    "app.ts": "import {render} from './b'; function entry(){render()}",
  };
  const tools = fixture(files);
  const good = await callerPaths(tools, "lib.ts", "render");
  expect(good.chains).toHaveLength(1);
  files["unrelated.ts"] += " // revision";
  expect((await callerPaths(tools, "lib.ts", "render")).chains).toHaveLength(0);
  expect((await callerPaths(fixture(files), "lib.ts", "render")).revision).not.toEqual(good.revision);
});

test("bounds the length of forwarding-only chains", async () => {
  const files: Record<string, string> = { "0.ts": library };
  for (let i = 1; i <= 9; i++) files[i + ".ts"] = "export * from './" + (i - 1) + "'";
  files["app.ts"] = "import {render} from './9';function view(){render()}";
  expect(await callerPaths(fixture(files), "0.ts", "render")).toMatchObject({ chains: [], partial: true });
});

test.each(["ts", "tsx", "mts", "cts"])(
  "recovers variance, generics, import types and compiler-style .js paths in %s",
  async (extension) => {
    const source = [
      "import * as core from './lib/index.js';",
      "interface Channel<in T, /** doc */ out R, in out State>{}",
      "type Box = import('./types').Unit; // here, in other code",
      "export function* generate(value:core.Value) { yield core.render(value) }",
    ];
    const report = await callerPaths(
      fixture({ "lib/index.ts": library, "lib.ts": library, ["view." + extension]: source.join("\n") }),
      "lib/index.ts",
      "render",
    );
    expect(report.chains).toHaveLength(1);
    expect(report.chains[0][0]).toMatchObject({
      name: "generate",
      spelling: "core.render",
      line: 4,
      column: source[3].indexOf("core.render") + 1,
    });
  },
);
test("never attributes a shadowed parameter or an invalid generic function to an imported binding", async () => {
  const tools = fixture({
    "lib.ts": library,
    "view.ts":
      "import {render} from './lib';function first(render:any){render()}function second({render}:Object){render()}function third(x=render){render()}",
    "invalid.ts": "import {render} from './lib'; function bad<out T>(){render()}",
  });
  const report = await callerPaths(tools, "lib.ts", "render");
  expect(report.chains.map((c) => c[0].name)).toEqual(["third"]);
  expect(report.skipped).toBe(1);
});
function spreadFixture(properties: string, other: string, tail = "") {
  return fixture(
    {
      "lib.ts": library,
      "other.ts": other,
      "view.ts":
        "import * as base from './lib';import * as extra from './other';\nconst api={" +
        properties +
        "};\nfunction screen(){api.render()}\n" +
        tail,
    },
    { "lib.ts": ["view.ts"], "other.ts": ["view.ts"] },
  );
}
test("static spreads prefer the last namespace with a binding and keep its source position", async () => {
  const tools = spreadFixture("...base,...extra", library);
  const selected = await callerPaths(tools, "other.ts", "render");
  expect(selected.chains[0][0]).toMatchObject({
    name: "screen",
    spelling: "api.render",
    via: [{ file: "view.ts", line: 2, column: 23, spread: true, name: "extra" }],
  });
  expect((await callerPaths(tools, "lib.ts", "render")).chains).toHaveLength(0);
  const earlier = await callerPaths(
    spreadFixture("...base,...extra, misc:extra", "export function unrelated(){}"),
    "lib.ts",
    "render",
  );
  expect(earlier.chains[0][0].via?.[0].name).toBe("base");
  expect(earlier.sources["other.ts"]).toBeDefined();
});
test.each([
  ["...base,...extra", "export const render=another", ""],
  ["...base,...extra", "export const {render}=other", ""],
  ["...base,...extra", "module.exports={render}", ""],
  ["...base,...extra", "export const broken=", ""],
  ["...base,...runtime", "", ""],
  ["...base,render:other", "", ""],
  ["...base,[key]:other", "", ""],
  ["...base", "", "api.render=bad;"],
  ["...base", "", "consume(api);"],
  ["...base", "", "const escape = {api};"],
  ["...base", "", "function replace(){api['render']=other}"],
  ["...base", "", "export {api}"],
  ["...base", "", "delete api.render;"],
])("skips unsafe or shadowed spreads %s %s %s", async (properties, other, tail) => {
  const report = await callerPaths(
    spreadFixture(properties, other || "export function other(){}", tail),
    "lib.ts",
    "render",
  );
  expect(report.chains).toHaveLength(0);
});
test("comments with variance-like text do not change import-type recovery", async () => {
  const report = await callerPaths(
    fixture({
      "lib.ts": library,
      "view.ts":
        "import {render} from './lib';\n// example, in other code\ntype T=import('./types').Value;\nconst v=()=>render()",
    }),
    "lib.ts",
    "render",
  );
  expect(report.chains[0][0].name).toBe("v");
});
test.each(["ts", "tsx"])(
  "keeps call positions after generic overloads and template literal types in %s",
  async (ext) => {
    const source = [
      "import {render} from './lib';",
      "interface Decide<out R> { /** A literal backslash `\\` in documentation */",
      "  register(): this",
      "  <A>(a: A): R",
      "  /** another overload */",
      "  <A, B>(a:A, b:B): R",
      "}",
      "type Label = `Choose \\`value\\` from ${string}`;",
      "type Match = {",
      "  <A>(a:A): A",
      "  <A, B>(a:A, b:B): B",
      "}",
      "export function run(out: string){",
      "  const values = [",
      "    out as any",
      "  ];",
      "  return '🔭' + render(values);",
      "}",
    ];
    const report = await callerPaths(
      fixture({ "lib.ts": library, ["demo." + ext]: source.join("\n") }),
      "lib.ts",
      "render",
    );
    expect(report.skipped).toBe(0);
    expect(report.chains).toHaveLength(1);
    expect(report.chains[0][0]).toMatchObject({
      line: 17,
      column: source[16].indexOf("render") + 1,
      name: "run",
    });
  },
);
test("rejects type repairs that would also alter runtime templates or expressions", async () => {
  const source = "import {render} from './lib';interface Box<out T>{}\n";
  const report = await callerPaths(
    fixture({
      "lib.ts": library,
      "literal.ts": source + "function run(){return `value \\` ${render()}`}",
      "body.ts": source + "function run(){ const value = 42\n  <A>(()=>render()); }",
    }),
    "lib.ts",
    "render",
  );
  expect(report.skipped).toBe(1);
  expect(report.chains.map((c) => c[0].file)).toEqual(["literal.ts"]);
});
test("prioritizes matching graph edges over a full page of unrelated imports without trusting the edge", async () => {
  const many = Array.from({ length: 500 }, (_, i) => ["f" + i + ".ts", "import {other} from './lib'"]);
  const files = {
    "lib.ts": library,
    ...Object.fromEntries(many),
    "z.ts": bridge,
    "unrelated.ts": "function unrelated(){render()}",
  };
  const tools = fixture(files);
  const store = {
    getFileHashes: tools.indexedHashes.bind(tools),
    getCallerSources: (file: string, name?: string) =>
      file !== "lib.ts"
        ? []
        : [
            ...(name === "render" ? ["z.ts", "unrelated.ts"] : []),
            ...many.map(([sourcePath]) => sourcePath),
          ].slice(0, 500),
  };
  const ranked = new WorkspaceTools(
    { getIndexedPaths: () => Object.keys(files), getPolicy: () => undefined, getStore: () => store } as any,
    {} as any,
    "",
  );
  ranked.document = tools.document;
  const report = await callerPaths(ranked, "lib.ts", "render");
  expect(report.partial).toBe(true);
  expect(report.scanned).toBe(160);
  expect(report.gaps.fanout).toBeGreaterThan(0);
  expect(report.chains.filter((c) => c.length === 1).map((c) => c[0].file)).toEqual(["z.ts"]);
});
test.each(["ts", "tsx"])("resolves awaited generic calls at the callee position in %s", async (ext) => {
  const file = "app." + ext;
  const code = [
    'import * as api from "./lib";',
    'import {render as draw} from "./lib";',
    "async function load(){ return await /* fetch */ api.render<string>(); }",
    "async function refresh(){ return await await draw<number>(); }",
    "async function boot(){ return load(); }",
    "async function shadow(draw: any){ return await draw<number>(); }",
    "async function factory(){ return (await draw)<number>(); }",
  ];
  const report = await callerPaths(
    fixture({ "lib.ts": "export async function render<T>() {}", [file]: code.join("\n") }),
    "lib.ts",
    "render",
  );
  expect(report.chains.map((chain) => chain.map((s) => s.name))).toEqual([
    ["load"],
    ["refresh"],
    ["boot", "load"],
  ]);
  for (const [chain, line, callee] of [
    [0, 3, "api.render"],
    [1, 4, "draw"],
  ] as const) {
    expect(callLocation(report, report.revision, chain, 0)).toMatchObject({
      file,
      line,
      column: code[line - 1].indexOf(callee) + 1,
    });
  }
});

test("keeps the scan budget for callers that can actually import the selected function", async () => {
  const noise = Array.from({ length: 180 }, (_, i) => "noise" + i + ".ts");
  const tools = fixture(
    {
      "lib.ts": library,
      "a.ts": "import {render} from './lib'; function hidden(){render()} function wrap(){hidden()}",
      "b.ts": "import {render} from './lib'; function show(){render()} export {show as run}",
      "client.ts": "import {run} from './b'; export function view(){run()}",
      ...Object.fromEntries(noise.map((f) => [f, "import './a'"])),
    },
    { "lib.ts": ["a.ts", "b.ts"], "a.ts": noise, "b.ts": ["client.ts"], "client.ts": [] },
  );
  const report = await callerPaths(tools, "lib.ts", "render");
  expect(report.scanned).toBe(4);
  expect(report.partial).toBe(false);
  expect(report.chains.map((chain) => chain.map((site) => site.name))).toEqual([
    ["hidden"],
    ["show"],
    ["wrap", "hidden"],
    ["view", "show"],
  ]);
});

test("looking up a private function first still finds callers of a public sibling", async () => {
  const tools = fixture(
    {
      "lib.ts": library,
      "shared.ts":
        "import {render} from './lib'; function hidden(){render()} export function show(){render()}",
      "app.ts": "import {show} from './shared'; function run(){show()}",
    },
    { "lib.ts": ["shared.ts"], "shared.ts": ["app.ts"], "app.ts": [] },
  );
  const report = await callerPaths(tools, "lib.ts", "render");
  expect(report.chains.map((chain) => chain.map((site) => site.name))).toContainEqual(["run", "show"]);
});

test("distinguishes scan gaps without returning skipped paths, source text or exceptions", async () => {
  const files = {
    "lib.ts": library + "\nexport class Unknown {}",
    "view.ts": "import {render} from './lib';export function show(){render()}",
    "private/hidden.ts": bridge,
    "unreadable.ts": bridge,
    "stale.ts": bridge,
    "syntax.ts": "function unfinished(",
    "ambiguous.ts": "import {missing} from './absent';function other(){missing()}",
    "missing.ts": "import {Unknown} from './lib';function unknown(x:Unknown){x.run()}",
  };
  const tools = fixture(files);
  const read = tools.document;
  tools.document = (path) => {
    if (path === "unreadable.ts") throw Error("private error");
    return read(path);
  };
  files["stale.ts"] += "\n// new version";
  for (const wide of [false, true]) {
    const report = await callerPaths(tools, "lib.ts", "render", undefined, wide);
    expect(report.chains.map((c) => c[0].name)).toEqual(["show"]);
    expect(report.partial).toBe(true);
    expect(report.reached).toEqual([]);
    expect(report.skipped).toBe(4);
    expect(report.gaps).toEqual({
      changed: 1,
      unavailable: 2,
      syntax: 1,
      imports: 1,
      calls: 1,
      fanout: 0,
      depth: 0,
    });
    expect(JSON.stringify(report)).not.toMatch(
      /hidden|unreadable|stale\.ts|new version|private error|unfinished/,
    );
  }
});
test("keeps non-budget partial results distinct and never accepts a jump in the wrong scan mode", async () => {
  const tools = fixture({ "lib.ts": library, "bridge.ts": bridge, "unknown.ts": "export function broken(" });
  const normal = await callerPaths(tools, "lib.ts", "render");
  expect(normal).toMatchObject({ partial: true, reached: [], wide: false });
  const wider = await callerPaths(tools, "lib.ts", "render", undefined, true);
  expect(normal.chains).toEqual(wider.chains);
  expect(() => callLocation(wider, normal.revision, 0, 0)).toThrow(/changed/);
});
test("preserves JSX source during type recovery", async () => {
  const report = await callerPaths(
    fixture({
      "lib.ts": library,
      "app.tsx":
        "import {render} from './lib'; type B = import('./types').Box;export function view(){return (<div>\n  <label>{render()}</label></div>)}",
    }),
    "lib.ts",
    "render",
  );
  expect(report.skipped).toBe(0);
  expect(report.chains[0][0]).toMatchObject({ name: "view", line: 2, column: 11 });
});
test("preserves a caller from another file when one module alone fills the path limit", async () => {
  const report = await callerPaths(
    fixture({
      "lib.ts": library,
      "a.ts": "import {render} from './lib'; function many(){" + "render();".repeat(120) + "}",
      "z.ts": "import {render} from './lib'; function last(){render()}",
    }),
    "lib.ts",
    "render",
  );
  expect(report.partial).toBe(true);
  expect(report.chains).toHaveLength(100);
  expect(report.chains.filter((c) => c[0].file === "z.ts")).toHaveLength(1);
  expect(report.chains[0][0].name).toBe("many");
});

test("a class exposes an ordered method list and keeps same-spelled static and instance methods apart", async () => {
  const tools = fixture({
    "cache.ts":
      "export class Cache {\n  read(){return this.lookup()}\n  static read(){return 42}\n  lookup(){return 1}\n get ready(){return true}\n}",
    "api.ts": "export {Cache as Store} from './cache'",
    "app.ts":
      "import {Store as Box} from './api';\nexport function entry(){ const b=new Box(); return b.read() }\nexport function seed(){return Box.read()}\nexport function now(){return new Box('private constructor value').read()}",
    "other.ts": "class Other{ read(){} } function nope(){return new Other().read()}",
  });
  const index = await callerPaths(tools, "api.ts", "Store");
  expect(index.chains).toEqual([]);
  expect(index.target.methods?.map((m) => [m.member, m.dispatch, m.line])).toEqual([
    ["read", "instance", 2],
    ["read", "static", 3],
    ["lookup", "instance", 4],
  ]);
  expect(callLocation(index, index.revision, -1, 0)).toMatchObject({ file: "cache.ts", line: 1 });
  const lookup = await callerPaths(tools, "api.ts", "Store.prototype.lookup");
  expect(lookup.chains.map((c) => c.map((s) => s.name))).toEqual([
    ["Cache.prototype.read"],
    ["entry", "Cache.prototype.read"],
    ["now", "Cache.prototype.read"],
  ]);
  expect(lookup.chains[0][0].spelling).toBe("this.lookup");
  expect(lookup.chains[1][0].via).toEqual([expect.objectContaining({ file: "api.ts", name: "Store" })]);
  expect(lookup.chains[2][0].spelling).toBe("new Box(…).read");
  expect(JSON.stringify(lookup)).not.toContain("private constructor");
  expect(callLocation(lookup, lookup.revision, 2, 0)).toMatchObject({ file: "app.ts", line: 4, column: 30 });
  const stat = await callerPaths(tools, "cache.ts", "Cache.read");
  expect(stat.chains.map((c) => c.map((s) => s.name))).toEqual([["seed"]]);
  await expect(callerPaths(tools, "cache.ts", "Cache.lookup")).rejects.toThrow(/named/);
});
test("typed, inherited calls link the annotation and extends clause and verify their revisions", async () => {
  const files = {
    "lib.ts": "export class Base<T>{load(){ return 1 }}",
    "child.ts":
      "import { Base as Root } from './lib';\nexport class Child extends Root<string>{ run(){ return this.load() } }",
    "app.ts":
      "import type { Child as Cache } from './child';\nexport function start(c: Cache) {return c.load()}",
    "override.ts":
      "import { Base } from './lib';export class Other extends Base<number> { load(){return 0} run(){return this.load()} }",
  };
  const paths = {
    "lib.ts": ["child.ts", "override.ts"],
    "child.ts": ["app.ts"],
    "app.ts": [],
    "override.ts": [],
  };
  const tools = fixture(files, paths);
  const report = await callerPaths(tools, "lib.ts", "Base.prototype.load");
  expect(report.chains.map((c) => c[0].name)).toEqual(["start", "Child.prototype.run"]);
  expect(report.chains[0][0].via).toMatchObject([
    { file: "app.ts", name: "Cache", parameter: true },
    { file: "child.ts", name: "Root", extends: true },
  ]);
  expect(callLocation(report, report.revision, 0, 0, 0)).toMatchObject({
    file: "app.ts",
    line: 2,
    column: 26,
  });
  expect(callLocation(report, report.revision, 0, 0, 1)).toMatchObject({
    file: "child.ts",
    line: 2,
    column: 28,
  });
  files["child.ts"] += "\n// moved";
  const stale = await callerPaths(tools, "lib.ts", "Base.prototype.load");
  expect(stale.chains).toEqual([]);
  expect(() => callLocation(stale, report.revision, 0, 0, 1)).toThrow(/changed/);
});
test("a refilled parameter must agree with the inherited array element and retain both type jumps", async () => {
  const files = {
    "work.ts": "export class Work<T>{run(){}}",
    "pool.ts": "import {Work as Item} from './work';\nexport class Pool{items:Array<Item<number>>=[]}",
    "queue.ts": `import {Pool} from './pool'
import {Work} from './work'
export class Queue extends Pool {
  flush(item?:Work<number>) {
    const {items}=this;
    item=item || items.shift()!;
    do {item.run()} while((item=items[0]))
  }
}`,
  };
  const tools = fixture(files);
  const report = await callerPaths(tools, "work.ts", "Work.prototype.run");
  expect(report.chains.map((c) => c[0].name)).toEqual(["Queue.prototype.flush"]);
  expect(report.chains[0][0].via).toMatchObject([
    { name: "Work", parameter: true, line: 4 },
    { name: "Pool", extends: true, line: 3 },
    { name: "Item", declared: true, line: 2 },
  ]);
  expect(callLocation(report, report.revision, 0, 0, 2)).toMatchObject({
    file: "pool.ts",
    line: 2,
    column: files["pool.ts"].split("\n")[1].indexOf("Item") + 1,
  });
  files["pool.ts"] += "\n// changed";
  expect((await callerPaths(tools, "work.ts", "Work.prototype.run")).chains).toEqual([]);
});

test("a queue refill cannot override shadowing, a changed field type, or an unrelated assignment", async () => {
  const tools = fixture({
    "jobs.ts": `export class Work {run(){}}
    class Other {run(){}}
    class Base {items:Work[]=[]}
    class Good extends Base {
      ok(x:Work){const {items}=this; x=x??items.pop()!; x.run()}
      unknown(x:Work){const {items}=this; x=items.shift()!;x=other();x.run()}
      shadow(x:Work){const {items}=this; if(test){const items=other();x=items[0];x.run()}}
      unrelated(x:Work){const items=getItems();x=items[0];x.run()}
    }
    class Wrong extends Base {items:Other[]=[]; bad(x:Work){const {items}=this;x=items[0];x.run()}}
    class Opaque extends Base {items=getOther(); bad(x:Work){const {items}=this;x=items[0];x.run()}}`,
  });
  expect((await callerPaths(tools, "jobs.ts", "Work.prototype.run")).chains.map((c) => c[0].name)).toEqual([
    "Good.prototype.ok",
  ]);
});

test("receiver inference stops at mutations, escapes, shadowed names, callbacks and generic parameters", async () => {
  const tools = fixture({
    "lib.ts": "export class Printer{print(){return true}}",
    "use.ts": `import {Printer} from './lib'
 function direct(){const p=new Printer();return p.print()}
 function escaped(){const p=new Printer(); change(p); return p.print()}
 function reassigned(p:Printer){p=getPrinter();return p.print()}
 function generic<Printer>(p:Printer){return p.print()}
 function shadow(Printer:any){return new Printer().print()}
 function hidden(p:Printer){if(test){const p=other();p.print()}}
 function nested(){const p=new Printer(); return ()=>p.print()}
 function changed(){const p=new Printer(); p.print=other; return p.print()}
 function dynamic(p:any){return p.print()}
 class Other { print(){return 0} run(){return this.print()} }`,
  });
  const data = await callerPaths(tools, "lib.ts", "Printer.prototype.print");
  expect(data.chains.map((c) => c[0].name)).toEqual(["direct"]);
});
test("a static assignment only invalidates the replaced method, and overloads point to their body", async () => {
  const tools = fixture({
    "sdk.ts": `export class Client {
   static erased(){}
   static load(v:string):string;
   static load(v:number):number;
   static load(v:any){return v}
   go(){return Client.load(1)}
 }
 Client.erased=other;
 Client.Factory=factory;`,
  });
  const data = await callerPaths(tools, "sdk.ts", "Client.load");
  expect(data.target.line).toBe(5);
  expect(data.chains[0][0].name).toBe("Client.prototype.go");
  await expect(callerPaths(tools, "sdk.ts", "Client.erased")).rejects.toThrow();
});
test("handles JavaScript, default exports, and local methods calling exported functions", async () => {
  const tools = fixture({
    "main.js": "import Sink from './log'; export function send(){return new Sink().log()}",
    "log.js": "export function flush(){};export default class Console{log(){flush()}}",
  });
  const data = await callerPaths(tools, "log.js", "flush");
  expect(data.chains.map((c) => c.map((s) => s.name))).toEqual([
    ["Console.prototype.log"],
    ["send", "Console.prototype.log"],
  ]);
});
test("does not follow an inheritance cycle or an overridden accessor", async () => {
  const tools = fixture({
    "lib.ts": `export class A extends B { go(){return this.nope()} }
 class B extends A {}
 export class Base { load(){} }
 class Child extends Base {get load(){return external} use(){return this.load()} }`,
  });
  await expect(callerPaths(tools, "lib.ts", "A.prototype.nope")).rejects.toThrow();
  expect((await callerPaths(tools, "lib.ts", "Base.prototype.load")).chains).toEqual([]);
});

test("follows a typed field across modules and refuses the same path if the declaration goes stale", async () => {
  const files = {
    "lib.ts": "export class Engine { start(){} }",
    "job.ts": "import type {Engine} from './lib'; export class Job { engine?:Engine }",
    "app.ts":
      "import {Job} from './job'; interface Input{job:Job} export function launch(input:Input){const e=input.job.engine; e?.start()}",
  };
  const routes = { "lib.ts": ["job.ts"], "job.ts": ["app.ts"], "app.ts": [] };
  const tools = fixture(files, routes);
  const report = await callerPaths(tools, "lib.ts", "Engine.prototype.start");
  expect(report.chains).toHaveLength(1);
  expect(report.chains[0][0]).toMatchObject({
    name: "launch",
    via: [
      { file: "app.ts", declared: true, name: "Job" },
      { file: "job.ts", declared: true, name: "Engine" },
    ],
  });
  expect(callLocation(report, report.revision, 0, 0, 1)).toMatchObject({ file: "job.ts", line: 1 });
  files["job.ts"] = "export class Job { engine?:import('./lib').Engine }";
  const stale = await callerPaths(tools, "lib.ts", "Engine.prototype.start");
  expect(stale.chains).toEqual([]);
  expect(stale.skipped).toBe(1);
  const refreshed = await callerPaths(fixture(files, routes), "lib.ts", "Engine.prototype.start");
  expect(refreshed.chains[0][0].via?.[1]).toMatchObject({ file: "job.ts", declared: true, name: "Engine" });
  expect(() => callLocation(refreshed, report.revision, 0, 0, 1)).toThrow(/changed/);
});
test("proves each field in its own module and rechecks the intermediate source", async () => {
  const files = {
    "db.ts": "export class DB { read(){} }",
    "service.ts": "import type {DB as Source} from './db';\nexport class Service { readonly db?:Source }",
    "hub.ts":
      "import type {Service} from './service';\nexport class Hub { constructor(readonly service:Service){} }",
    "app.ts": `import type {Hub} from './hub'
class Source {read(){}}
export function use(hub: Hub){return hub./*do-not-leak*/service.db?.read()}
export class Screen {
  private hub?: Hub;
  render(){return this.hub!.service.db?.read()}
  preview(){const {db: reader}=this.hub!.service;return reader?.read()}
}`,
  };
  const tools = fixture(files, {
    "db.ts": ["service.ts"],
    "service.ts": ["hub.ts"],
    "hub.ts": ["app.ts"],
    "app.ts": [],
  });
  const report = await callerPaths(tools, "db.ts", "DB.prototype.read");
  expect(report.chains.map((c) => c[0].spelling).sort()).toEqual([
    "hub.service.db.read",
    "reader.read",
    "this.hub.service.db.read",
  ]);
  expect(JSON.stringify(report)).not.toContain("do-not-leak");
  const index = report.chains.findIndex((c) => c[0].name === "use");
  expect(report.chains[index][0]).toMatchObject({
    line: 3,
    column: 38,
    via: [
      { file: "app.ts", name: "Hub" },
      { file: "hub.ts", name: "Service" },
      { file: "service.ts", name: "Source" },
    ],
  });
  expect(callLocation(report, report.revision, index, 0, 1)).toMatchObject({ file: "hub.ts", line: 2 });
  files["hub.ts"] += "\n// edited";
  const changed = await callerPaths(tools, "db.ts", "DB.prototype.read");
  expect(changed.chains).toEqual([]);
  expect(changed.skipped).toBe(1);
});
test("uses typed fields, a simple getter and immutable picks, skipping dynamic and mutated receivers", async () => {
  const tools = fixture({
    "db.ts": "export class DB { read(){} }",
    "app.ts": `import type {DB} from './db'
interface Options { db: DB }
class Screen {
  private #db: DB
  constructor(private opts: Options){}
  get source(){return this.opts}
  get dynamic(){return other ? this.opts : unknown}
  get changed(){return this.opts}
  set changed(s: Options){this.opts=s}
  direct(){return this.#db.read()}
  simple(){const {db}=this.source; if (db.name !== "test") return db.read()}
  alias(){const db=this.opts.db!; return db.read()}
  unknown(){return this.dynamic.db.read()}
  both(){return this.changed.db.read()}
  variable(){return this.opts[key].read()}
  fallback(){const {db=other}=this.opts; return db.read()}
  escaped(){const {db}=this.source; db.read=other; return db.read()}
  nested(){return ()=>this.opts.db.read()}
  mutation(){this.opts.db.read=other; return this.opts.db.read()}
  removed(){delete this.opts.db.read; return this.opts.db.read()}
  bracket(){this[key]=other; return this.opts.db.read()}
  static no(){return this.opts.db.read()}
}
function pick(opts:Options){const {db:reader}=opts;return reader.read()}
function hidden(opts:Options){if(flag){const opts=other;opts.db.read()}}
function changed(opts:Options){opts.db=other;return opts.db.read()}
function generic<Options>(opts:Options){return opts.db.read()}
class Generic<DB>{db:DB;run(){return this.db.read()}}
class Either{db:DB|Other;run(){return this.db.read()}}`,
  });
  const report = await callerPaths(tools, "db.ts", "DB.prototype.read");
  expect(report.chains.map((c) => c[0].name).sort()).toEqual([
    "Screen.prototype.alias",
    "Screen.prototype.direct",
    "Screen.prototype.simple",
    "pick",
  ]);
});
test("inherits declared fields but never borrows a base declaration through an override", async () => {
  const tools = fixture(
    {
      "db.ts": "export class DB{read(){}}",
      "base.ts": "import type {DB} from './db'; export abstract class Base{protected db:DB; #secret:DB}",
      "app.ts": `import {Base} from './base'
 export class Valid extends Base{run(){this.db.read()}}
 class Replaced extends Base{db=other;run(){this.db.read()}}
 class Prop extends Base{constructor(public db:Other){super()}run(){this.db.read()}}
 class Getter extends Base{get db(){return external()}run(){this.db.read()}}
 class Hidden extends Base{#secret=external();run(){this.#secret.read()}}`,
    },
    { "db.ts": ["base.ts"], "base.ts": ["app.ts"], "app.ts": [] },
  );
  const report = await callerPaths(tools, "db.ts", "DB.prototype.read");
  expect(report.chains).toHaveLength(1);
  expect(report.chains[0][0]).toMatchObject({
    name: "Valid.prototype.run",
    via: [
      { name: "Base", extends: true },
      { name: "DB", declared: true },
    ],
  });
});
test("repeat traces recheck the index, import uniqueness, revisions and permissions", async () => {
  const files: Record<string, string> = {
    "db.ts": "export class DB{read(){}}",
    "app.ts": "import {DB} from './db'; export function get(db:DB){return db.read()}",
  };
  const tools = fixture(files);
  const hashes = new Map(Object.entries(files).map(([file, txt]) => [file, computeBlobName(file, txt)]));
  tools.indexedHashes = () => new Map(hashes);
  const trace = () => callerPaths(tools, "db.ts", "DB.prototype.read");
  const first = await trace();
  first.chains[0][0].via![0].name = "changed by consumer";
  const again = await trace();
  expect(again.revision).toBe(first.revision);
  expect(again.chains[0][0].via![0].name).toBe("DB");
  files["db/index.ts"] = "export class DB{read(){}}";
  hashes.set("db/index.ts", computeBlobName("db/index.ts", files["db/index.ts"]));
  expect((await trace()).chains).toEqual([]);
  delete files["db/index.ts"];
  hashes.delete("db/index.ts");
  expect((await trace()).chains).toHaveLength(1);
  files["app.ts"] = files["app.ts"].replace("get(", "load(");
  expect((await trace()).skipped).toBe(1);
  hashes.set("app.ts", computeBlobName("app.ts", files["app.ts"]));
  const fresh = await trace();
  expect(fresh.chains[0][0].name).toBe("load");
  expect(() => callLocation(fresh, first.revision, 0, 0, 0)).toThrow(/changed/);
  tools.gitPathAllowed = (path) => path !== "app.ts";
  expect((await trace()).chains).toEqual([]);
});
test("follows a fresh instance through explicit interfaces and simple field initializers", async () => {
  const tools = fixture(
    {
      "db.ts": "export class DB{read(){}}",
      "options.ts": "import type {DB} from './db';export interface Options { db:DB }",
      "base.ts":
        "import type {Options} from './options';export class Base{constructor(protected options:Options){}}",
      "use.ts": `import {Base} from './base'
 import {DB as Reader} from './db'
 class Client extends Base { run(){return this.options.db.read()} }
 class Store { db=new Reader(); }
 class View {
   store?:Store;
   go(){const s=new Store();new Panel(s);this.store=s;return s.db.read()}
   hidden(){const s=new Store();change(s);s.db.read()}
   changed(){const s=new Store();s.db=other;s.db.read()}
   nested(){const s=new Store();if(flag){const s=other;s.db.read()}}
 }
 class Unknown{db:Reader|Other=new Reader();run(){return this.db.read()}}`,
    },
    { "db.ts": ["options.ts", "use.ts"], "options.ts": ["base.ts"], "base.ts": ["use.ts"], "use.ts": [] },
  );
  const report = await callerPaths(tools, "db.ts", "DB.prototype.read");
  expect(report.chains.map((c) => c[0].name).sort()).toEqual(["Client.prototype.run", "View.prototype.go"]);
  expect(report.chains.find((c) => c[0].name === "Client.prototype.run")![0].via?.map((v) => v.name)).toEqual(
    ["Base", "Options", "DB"],
  );
});
test("resolves an inherited single type parameter through a named interface, retaining its proof", async () => {
  const files = {
    "db.ts": "export class DB{read(){}}",
    "options.ts": "import type {DB} from './db'; export interface Shared { db: DB }",
    "child.ts": "import type {Shared} from './options';export interface Child extends Shared {name:string}",
    "base.ts": "export class Base<T>{constructor(protected readonly options:T){}}",
    "use.ts": `import {Base} from './base'
 import type {Child} from './child'
 class View extends Base<Child>{show(){return this.options.db.read()}}
 class List<P extends Child> extends Base<P>{show(){const {db}=this.options;return db.read()}}
 class Abstract<T> extends Base<T>{run(){return this.options.db.read()}}
 class Union extends Base<Child|Other>{run(){return this.options.db.read()}}
 class Hidden extends Base<Child>{options:Other;run(){return this.options.db.read()}}
 interface Ambiguous extends Child,Other {}
 class Multiple extends Base<Ambiguous>{run(){return this.options.db.read()}}`,
  };
  const tools = fixture(files, {
    "db.ts": ["options.ts"],
    "options.ts": ["child.ts"],
    "child.ts": ["use.ts"],
    "use.ts": [],
    "base.ts": ["use.ts"],
  });
  const report = await callerPaths(tools, "db.ts", "DB.prototype.read");
  expect(report.chains.map((c) => c[0].name).sort()).toEqual(["List.prototype.show", "View.prototype.show"]);
  for (const [i, chain] of report.chains.entries()) {
    expect(chain[0].via?.map((v) => v.name)).toEqual(["Base", "Child", "T", "Shared", "DB"]);
    expect(callLocation(report, report.revision, i, 0, 2)).toMatchObject({ file: "base.ts", line: 1 });
  }
  files["base.ts"] += "// changed";
  expect((await callerPaths(tools, "db.ts", "DB.prototype.read")).chains).toEqual([]);
});
test("unrelated writes keep a typed parameter valid and writes on the call path block it", async () => {
  const tools = fixture({
    "x.ts": `export class DB{ read(){} }
 interface State { db: DB; done:boolean }
 function other(s:State){s.done=true;s.cache.get(key)!.done=true;return s.db.read()}
 function key(s:State){s[key]=other;return s.db.read()}
 function direct(s:State){s.db=other;return s.db.read()}
 function replacement(s:State){s=other;return s.db.read()}
 function method(s:State){s.db.read=other;return s.db.read()}
 function deleteField(s:State){delete s.db;return s.db.read()}
 function directMethod(s:DB){s.read=other;return s.read()}`,
  });
  const report = await callerPaths(tools, "x.ts", "DB.prototype.read");
  expect(report.chains.map((c) => c[0].name)).toEqual(["other"]);
});
test("only a factory returning its own class can establish that assignment", async () => {
  const tools = fixture({
    "lib.ts":
      "export class Store {static current():Store{return new Store()} static other():Other{return new Other()} read(){} } class Other{read(){}}",
    "use.ts":
      "import {Store as S} from './lib';export function get(){const a=S.current();return a.read()} export function other(){const a=S.other();return a.read()}",
  });
  const report = await callerPaths(tools, "lib.ts", "Store.prototype.read");
  expect(report.chains).toHaveLength(1);
  expect(report.chains[0][0]).toMatchObject({
    name: "get",
    via: [{ file: "lib.ts", name: "Store", declared: true }],
  });
});
test("uses typed fields and method results in nested blocks without crossing a shadow or union", async () => {
  const tools = fixture({
    "service.ts": `class A {work(){}} class B {work(){}}
  export {A,B};
  interface Opts{ client?:A }
  class Service{
    #maybe: A | undefined;
    #either:A | B;
    constructor(private opts:Opts){}
    make():A{return new A()}
    fromField(){const client=this.#maybe;if(!client)return;client.work()}
    fromOptions(){const client=this.opts.client;if(client)client.work()}
    fromFactory(){if(flag){const client=this.make();client.work()}else{const client=new B();client.work()}}
    fromEither(){const client=this.#either; client.work()}
    shadow(){const client=new A();{const client=other();client.work()}}
  }`,
  });
  const a = await callerPaths(tools, "service.ts", "A.prototype.work");
  expect(a.chains.map((c) => c[0].name)).toEqual([
    "Service.prototype.fromField",
    "Service.prototype.fromOptions",
    "Service.prototype.fromFactory",
  ]);
  const b = await callerPaths(tools, "service.ts", "B.prototype.work");
  expect(b.chains.map((c) => c[0].name)).toEqual(["Service.prototype.fromFactory"]);
});

test("chooses the innermost known receiver even before an outer declaration, without leaking through a shadow", async () => {
  const data = fixture({
    "client.ts": `export class A { execute() {} }
export class B { execute() {} }
class Worker {
  first: A;
  second: B;
  run(flag:boolean) {
    if (flag) {
      const client = this.first;
      client?.execute();
    }
    const client = this.second;
    client.execute();
  }
  mixed() {
    const client = new A();
    { const client = new B(); client.execute(); }
    client.execute();
  }
  unknown() {
    const client = new A();
    { const client = other(); client.execute(); }
  }
  changed() {
    const client = new A();
    { let client:B = new B(); client = replacement(); client.execute(); }
  }
  escaped() {
    const client = new A();
    { const client = new B(); change(client); client.execute(); }
  }
  early() {
    const client = new A();
    { client.execute(); const client = new B(); }
  }
  sibling() {
    const client = new A();
    { const client = opaque(); client.execute(); }
    client.execute();
  }
  pending() {
    const client = new A();
    { client.execute(); const client = opaque(); }
  }
}`,
  });
  const calls = async (name: string) => {
    const result = await callerPaths(data, "client.ts", name + ".prototype.execute");
    return result.chains.map(([site]) => [site.name, site.line]);
  };
  expect(await calls("A")).toEqual([
    ["Worker.prototype.run", 9],
    ["Worker.prototype.mixed", 17],
    ["Worker.prototype.sibling", 38],
  ]);
  expect(await calls("B")).toEqual([
    ["Worker.prototype.run", 12],
    ["Worker.prototype.mixed", 16],
  ]);
});

test("super resolves the parent implementation, with exact definition columns on a shared line", async () => {
  const data = fixture({
    "store.ts": "export class Base { first(){} read(){} static edit(){} }",
    "view.ts":
      "import {Base as Root} from './store';export class Panel extends Root{ read(){super.read()} static edit(){super.edit()} }",
  });
  const methods = await callerPaths(data, "store.ts", "Base");
  expect(callLocation(methods, methods.revision, -1, 0)).toMatchObject({ line: 1, column: 14 });
  const instance = await callerPaths(data, "store.ts", "Base.prototype.read");
  expect(callLocation(instance, instance.revision, -1, 0)).toMatchObject({ line: 1, column: 31 });
  expect(instance.chains[0][0]).toMatchObject({
    name: "Panel.prototype.read",
    spelling: "super.read",
    via: [{ name: "Root", extends: true }],
  });
  const stat = await callerPaths(data, "store.ts", "Base.edit");
  expect(stat.chains[0][0]).toMatchObject({ name: "Panel.edit", spelling: "super.edit" });
});
