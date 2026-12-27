import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OpenContext } from "./context";
import { GraphExpander } from "./graph-expander";
import { CodeGraph, moduleResolver } from "./code-graph";
import type { SearchResult } from "./types";

let dir: string;
let ctx: OpenContext;
const write = (name: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-graph-"));
  ctx = await OpenContext.create({ workspaceRoot: dir, embedding: { provider: "none", model: "none", dimension: 8 } });
});
afterEach(() => { ctx.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const importersOf = (file: string) => new CodeGraph(ctx.getStore()).getImportersOf(file).sort();

/** What expanding the chunk that declares `symbol` adds: reason by path. */
function neighbours(symbol: string): Record<string, string> {
  const [chunk] = ctx.getStore().getChunksBySymbol(symbol);
  const start: SearchResult[] = [{ chunk, score: 1 }];
  const { results, reasons } = new GraphExpander(new CodeGraph(ctx.getStore()), ctx.getStore()).expand(start, "");
  return Object.fromEntries(results.slice(1).map(r => [r.chunk.path, reasons.get(r.chunk.id)!]));
}

describe("import edges name real files", () => {
  it.each([
    ["a.ts", 'import { b } from "./b";\nexport const a = b();\n', "b.ts", "export function b() { return 1; }\n"],
    ["a.ts", 'import { b } from "./b.js";\nexport const a = b();\n', "b.ts", "export function b() { return 1; }\n"],
    ["a.ts", 'import { b } from "./lib";\nexport const a = b();\n', "lib/index.ts", "export function b() { return 1; }\n"],
    ["pkg/a.py", "from .b import run\n\ndef a():\n    return run()\n", "pkg/b.py", "def run():\n    return 1\n"],
    ["app.py", "from pkg import run\n\ndef a():\n    return run()\n", "pkg/__init__.py", "def run():\n    return 1\n"],
    ["tests/a.py", "from pkg.b import run\n\ndef a():\n    return run()\n", "src/pkg/b.py", "def run():\n    return 1\n"],
    ["src/a.ts", 'import { b } from "..";\nexport const a = b();\n', "index.ts", "export function b() { return 1; }\n"],
  ])("%s importing %j", async (from, code, to, target) => {
    write(from, code);
    write(to, target);
    await ctx.indexWorkspace();
    expect(importersOf(to)).toEqual([from]);
  });

  it("keeps them when only the imported file changes, and drops those of a deleted file", async () => {
    write("a.ts", 'import { b } from "./b";\nexport const a = b();\n');
    write("b.ts", "export function b() { return 1; }\n");
    write("c.ts", 'import { b } from "./b";\nexport const c = b();\n');
    await ctx.indexWorkspace();
    write("b.ts", "export function b() { return 2; }\n");
    await ctx.incrementalIndex();
    expect(importersOf("b.ts")).toEqual(["a.ts", "c.ts"]);
    fs.rmSync(path.join(dir, "c.ts"));
    await ctx.incrementalIndex();
    expect(importersOf("b.ts")).toEqual(["a.ts"]);
  });

  it("finds a file that is added after the one that imports it", async () => {
    write("a.ts", 'import { b } from "./b";\nexport const a = b();\n');
    await ctx.indexWorkspace();
    write("b.ts", "export function b() { return 1; }\n");
    await ctx.incrementalIndex();
    expect(importersOf("b.ts")).toEqual(["a.ts"]);
  });

  it("follows a renamed file", async () => {
    write("a.ts", 'import { b } from "./b";\nexport const a = b();\n');
    write("b.ts", "export function b() { return 1; }\n");
    await ctx.indexWorkspace();
    for (const [from, to] of [["b.ts", "b.ts"], ["b.ts", "b.tsx"], ["b.tsx", "b/index.ts"], ["b/index.ts", "b.js"]]) {
      fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
      fs.renameSync(path.join(dir, from), path.join(dir, to));
      await ctx.incrementalIndex();
      expect(importersOf(to), to).toEqual(["a.ts"]);
    }
  });

  it.each(["incrementalIndex", "indexWorkspace"] as const)("forgets a deleted file that was empty (%s)", async (run) => {
    write("pkg/__init__.py", "");
    write("main.py", "import pkg\n");
    await ctx.indexWorkspace();
    fs.rmSync(path.join(dir, "pkg/__init__.py"));
    await ctx[run]();
    expect((await ctx.incrementalIndex()).removed).toEqual([]);
    expect(importersOf("pkg/__init__.py")).toEqual([]);
  });

  it("follows a file that is removed by itself", async () => {
    write("a.ts", 'import { b } from "./b";\nexport const a = b();\n');
    write("b.ts", "export function b() { return 1; }\n");
    write("b/index.ts", "export function b() { return 2; }\n");
    await ctx.indexWorkspace();
    expect(importersOf("b.ts")).toEqual(["a.ts"]);
    await ctx.removeFromIndex(["b.ts"]);
    expect(importersOf("b/index.ts")).toEqual(["a.ts"]);
  });

  it("recovers namespace calls in an existing graph without replacing chunks", async () => {
    write("lib.ts", "export function render() {}\nexport function other() {}");
    write("a.ts", 'import { render } from "./lib"; export const ref = render;');
    write("b.ts", 'import * as api from "./lib"; export function run() { api.other(); }');
    write("z.ts", 'import * as api from "./lib"; export function draw() { api.render(); }');
    await ctx.indexWorkspace();
    const store = ctx.getStore();
    const db = (store as any).db;
    db.exec(`
      UPDATE graph_edges SET target_symbol=NULL, import_symbol=NULL WHERE kind='calls';
      UPDATE meta SET value='1' WHERE key='graph_version';
      CREATE TEMP TRIGGER keep_chunks BEFORE DELETE ON chunks BEGIN SELECT RAISE(ABORT, 'deleted chunk'); END;
      CREATE TEMP TRIGGER keep_ids BEFORE INSERT ON chunks BEGIN SELECT RAISE(ABORT, 'inserted chunk'); END;
    `);
    expect(store.getCallerSources("lib.ts", "render")).toEqual(["a.ts", "b.ts", "z.ts"]);
    const progress: string[] = [];
    expect((await ctx.incrementalIndex(step => progress.push(step))).newlyIndexed).toEqual([]);
    expect(progress).toContain("linking");
    expect(store.getCallerSources("lib.ts", "render")).toEqual(["z.ts", "a.ts", "b.ts"]);
    expect(store.getCallerSources("lib.ts", "other")[0]).toBe("b.ts");
    progress.length = 0;
    await ctx.incrementalIndex(step => progress.push(step));
    expect(progress).not.toContain("linking");
  });

  describe("an index made by 0.9.0", () => {
    const edges = () => (ctx.getStore() as any).db.prepare("SELECT source_path, source_symbol, target_path, target_symbol, kind FROM graph_edges ORDER BY 1, 2, 3, 4, 5").all();
    // What 0.9.0 leaves: no import columns, no name for a default export or a
    // required module, and no edges to a file that it read after the importer.
    const asOld = () => (ctx.getStore() as any).db.exec(`
      ALTER TABLE graph_edges DROP COLUMN import_path; ALTER TABLE graph_edges DROP COLUMN import_symbol; DELETE FROM meta WHERE key = 'graph_version';
      DELETE FROM graph_edges WHERE source_symbol = 'default' OR target_path IN ('tax.js', 'price.js') AND source_path != target_path`);
    beforeEach(async () => {
      write("cart.js", 'const price = require("./price");\nfunction cart(items) {\n  return items.map(price);\n}\n');
      write("price.js", 'import tax from "./tax.js";\nfunction price(net) {\n  return net + tax(net);\n}\nmodule.exports = price;\n');
      write("tax.js", "export default function tax(net) {\n  return net * 0.2;\n}\n");
      await ctx.indexWorkspace();
    });

    it("gets the links of a new one from an incremental run that finds nothing to index", async () => {
      const fresh = edges();
      asOld();
      const progress: string[] = [];
      expect((await ctx.incrementalIndex(status => progress.push(status))).newlyIndexed).toEqual([]);
      expect(edges()).toEqual(fresh);
      expect(progress).toContain("linking");
      progress.length = 0;
      await ctx.incrementalIndex(status => progress.push(status));
      expect(progress).not.toContain("linking");
    });

    it("gets back the links that 0.9.0 drops when both versions use the index", async () => {
      const fresh = edges();
      (ctx.getStore() as any).db.exec(`
        DELETE FROM graph_edges WHERE source_path = 'tax.js' OR target_path = 'tax.js';
        INSERT INTO graph_edges (source_path, source_symbol, target_path, target_symbol, kind) VALUES ('tax.js', 'tax', 'tax.js', 'tax', 'exports')`);
      await ctx.incrementalIndex();
      expect(edges()).toEqual(fresh);
    });
  });

  it("does not slow down with the number of files that import one module", async () => {
    const store = ctx.getStore();
    const time = (n: number) => {
      const db = (store as any).db;
      db.exec("DELETE FROM graph_edges; DELETE FROM files");
      const files = ["log.ts", ...Array.from({ length: n }, (_, i) => `f${i}.ts`)];
      db.transaction(() => { for (const f of files) store.upsertFile(f, "x"); })();
      store.addGraphEdges(files.slice(1).map(sourcePath => ({ sourcePath, sourceSymbol: "log", targetPath: "log", targetSymbol: "log", kind: "imports", confidence: 1 })));
      const start = performance.now();
      store.resolveGraphTargets();
      const took = performance.now() - start;
      expect(db.prepare("SELECT COUNT(*) AS n FROM graph_edges WHERE target_path = 'log.ts'").get().n).toBe(n);
      return took;
    };
    time(500);
    // Ten times the files took about a hundred times as long.
    expect(time(10_000)).toBeLessThan(Math.max(500, time(1000) * 40));
  }, 60_000);

  it("picks the likeliest of several files with one name", () => {
    const resolve = moduleResolver(["b.js", "b.py", "b/index.ts", "b.ts", "c.js", "d/index.js", "e.css"]);
    const from = (importer: string) => (target: string) => resolve(target, importer);
    expect(["b", "b.js", "b/index", "c", "d", "d/", "e", "e.css", "f"].map(from("a.ts"))).toEqual(["b.ts", "b.js", "b/index.ts", "c.js", "d/index.js", "d/index.js", undefined, "e.css", undefined]);
    expect(["b.py", "a.vue", "a.go", "a.rb"].map(importer => resolve("b", importer))).toEqual(["b.py", "b.ts", undefined, undefined]);
  });

  it("knows a folder from a file, and the TypeScript behind .mjs and .cjs", () => {
    const resolve = moduleResolver(["lib.ts", "lib/index.ts", "index.ts", "m.ts", "m.mts", "t.d.ts", "u.ts", "u.d.ts", "mod"]);
    const from = (target: string) => resolve(target, "a.ts");
    expect(["lib", "lib/", "./", "m.mjs", "m", "t", "u"].map(from)).toEqual(["lib.ts", "lib/index.ts", "index.ts", "m.mts", "m.ts", "t.d.ts", "u.ts"]);
    expect(resolve("mod", "Button.cs")).toBeUndefined();
  });

  it("looks where Python does", () => {
    const resolve = moduleResolver(["config.py", "worker/config.py", "worker/main.py", "app/__init__.py", "app/logging.py", "app/main.py", "app/config.py"]);
    expect(resolve("config", "worker/main.py")).toBe("worker/config.py");
    expect(resolve("config", "app/main.py")).toBe("config.py");
    expect(resolve("logging", "app/main.py")).toBeUndefined(); // Python's own
    expect(resolve("./app/config", "app/main.py")).toBe("app/config.py"); // from .config import …
    expect(resolve("./config", "worker/main.py")).toBe("config.py"); // from ..config import …
  });

  it("finds a Python app that is not at the root of the project", () => {
    const app = ["app/__init__.py", "app/models.py", "app/routes/__init__.py", "app/routes/users.py"];
    const resolve = moduleResolver([...app.map(f => `backend/${f}`), ...app.map(f => `services/api/src/${f}`), "services/api/scripts/seed.py", "tools/run.py"]);
    expect(resolve("app/models", "backend/app/routes/users.py")).toBe("backend/app/models.py");
    expect(resolve("app/models", "services/api/src/app/routes/users.py")).toBe("services/api/src/app/models.py");
    expect(resolve("app/models", "services/api/scripts/seed.py")).toBe("services/api/src/app/models.py");
    expect(resolve("models", "backend/app/routes/users.py")).toBeUndefined(); // beside a package's module
    expect(resolve("app/models", "tools/run.py")).toBeUndefined();
    expect(resolve("app/models", "/elsewhere/run.py")).toBeUndefined();
  });
});

describe("GraphExpander", () => {
  it("adds the definitions a result uses and the code that uses it", async () => {
    write("src/price.ts", 'import { tax } from "./tax";\nimport { unused } from "./unused";\n\nexport function price(net: number) {\n  return net + tax(net);\n}\n');
    write("src/tax.ts", "export function tax(net: number) {\n  return net * 0.2;\n}\n");
    write("src/unused.ts", "export function unused() {\n  return 0;\n}\n");
    write("src/cart.ts", 'import { price } from "./price";\n\nexport function total(items: number[]) {\n  return items.map(i => price(i));\n}\n');
    await ctx.indexWorkspace();
    expect(neighbours("price")).toEqual({
      "src/tax.ts": "calls src/tax.ts:tax",
      "src/cart.ts": "src/cart.ts:total calls this",
    });
  });

  it.each([
    ["a default import", 'import vat from "./tax";', "vat(net)", "export default function tax(net: number) {\n  return net * 0.2;\n}\n"],
    ["a default export by name", 'import vat from "./tax";', "vat(net)", "function tax(net: number) {\n  return net * 0.2;\n}\n\nexport default tax;\n"],
    ["a namespace", 'import * as taxes from "./tax";', "taxes.tax(net)", "export function tax(net: number) {\n  return net * 0.2;\n}\n"],
    ["require", 'const { tax: vat } = require("./tax");', "vat(net)", "function tax(net: number) {\n  return net * 0.2;\n}\n\nmodule.exports = { tax };\n"],
    ["a required module", 'const taxes = require("./tax");', "taxes.tax(net)", "function tax(net: number) {\n  return net * 0.2;\n}\n\nmodule.exports = { tax };\n"],
    ["a required function", 'const vat = require("./tax");', "vat(net)", "function tax(net: number) {\n  return net * 0.2;\n}\n\nmodule.exports = tax;\n"],
  ])("follows %s both ways", async (_, line, call, tax) => {
    write("src/price.ts", `${line}\n\nexport function price(net: number) {\n  return net + ${call};\n}\n`);
    write("src/tax.ts", tax);
    await ctx.indexWorkspace();
    expect(neighbours("price")).toEqual({ "src/tax.ts": "calls src/tax.ts:tax" });
    expect(neighbours("tax")).toEqual({ "src/price.ts": "src/price.ts:price calls this" });
  });

  it.each([
    ["import x = require", 'import taxes = require("./tax");', "taxes.tax(net)", "export function tax(net: number) {\n  return net * 0.2;\n}\n"],
    ["one name of a required module", 'const vat = require("./tax").tax;', "vat(net)", "export function tax(net: number) {\n  return net * 0.2;\n}\n"],
    ["a default export among others", 'import vat from "./tax";', "vat(net)", "function tax(net: number) {\n  return net * 0.2;\n}\n\nexport { tax as default };\n"],
    ["a name that is exported under another", 'import { vat } from "./tax";', "vat(net)", "function tax(net: number) {\n  return net * 0.2;\n}\n\nexport { tax as vat };\n"],
    ["a call in a template", 'import { tax } from "./tax";', "Number(`${tax(net)}`)", "export function tax(net: number) {\n  return net * 0.2;\n}\n"],
  ])("follows %s both ways", async (_, line, call, tax) => {
    write("src/price.ts", `${line}\n\nexport function price(net: number) {\n  return net + ${call};\n}\n`);
    write("src/tax.ts", tax);
    await ctx.indexWorkspace();
    expect(neighbours("price")).toEqual({ "src/tax.ts": "calls src/tax.ts:tax" });
    expect(neighbours("tax")).toEqual({ "src/price.ts": "src/price.ts:price calls this" });
  });

  it.each([
    ["a name", 'export { tax } from "./tax";', "tax(net)", "import { tax } from"],
    ["everything", 'export * from "./tax";', "tax(net)", "import { tax } from"],
    ["another name", 'export { tax as vat } from "./tax";', "vat(net)", "import { vat } from"],
    ["an import", 'import { tax } from "./tax";\nexport { tax };', "tax(net)", "import { tax } from"],
    ["a default export", 'export { default as tax } from "./rate";', "tax(net)", "import { tax } from"],
    ["everything, to a whole import", 'export * from "./tax";', "lib.tax(net)", "import * as lib from"],
  ])("goes through an index file that passes on %s", async (_, index, call, line) => {
    write("src/price.ts", `${line} "./lib";\n\nexport function price(net: number) {\n  return net + ${call};\n}\n`);
    write("src/lib/index.ts", `${index}\n`);
    write("src/lib/tax.ts", "export function tax(net: number) {\n  return net * 0.2;\n}\n");
    write("src/lib/rate.ts", "export default function rate(net: number) {\n  return net * 0.3;\n}\n");
    await ctx.indexWorkspace();
    const [file, name] = index.includes("default") ? ["src/lib/rate.ts", "rate"] : ["src/lib/tax.ts", "tax"];
    expect(neighbours("price")).toEqual({ [file]: `calls ${file}:${name}` });
    expect(neighbours(name)).toEqual({ "src/price.ts": "src/price.ts:price calls this" });
  });

  it("ends when index files pass names on in a circle", async () => {
    write("a/index.ts", 'export * from "../b";\n');
    write("b/index.ts", 'export * from "../a";\n');
    write("price.ts", 'import { tax } from "./a";\n\nexport function price(net: number) {\n  return tax(net);\n}\n');
    await ctx.indexWorkspace();
    expect(neighbours("price")).toEqual({});
  });

  it.each([
    ["from . import helpers", "helpers.run()"],
    ["from pkg import helpers", "helpers.run()"],
    ["from pkg import helpers as h", "h.run()"],
    ["import pkg.helpers", "pkg.helpers.run()"],
    ["import pkg.helpers as h", "h.run()"],
    ["from pkg.helpers import run", "run()"],
    ["from pkg import run", "run()"],
  ])("follows Python's %s both ways", async (line, call) => {
    write("pkg/__init__.py", "from .helpers import run\n");
    write("pkg/helpers.py", "def run():\n    return 1\n");
    write("pkg/main.py", `${line}\n\ndef main():\n    return ${call}\n`);
    await ctx.indexWorkspace();
    expect(neighbours("main")).toEqual({ "pkg/helpers.py": "calls pkg/helpers.py:run" });
    expect(neighbours("run")).toEqual({ "pkg/main.py": "pkg/main.py:main calls this" });
  });

  it("does not take another thing with the name for the import", async () => {
    write("parser.ts", "export function parse(text: string) {\n  return text;\n}\n");
    write("settings.ts", `import { parse } from "./parser";

export function readSettings(text: string) {
  return JSON.parse(text);
}

export function remarks(text: string) {
  // parse(text) is slow
  return "parse(" + text + ")" + 'parse()' + \`parse()\`;
}

export function readRows(text: string) {
  return parse(text);
}
`.replace(/\\`/g, "`"));
    await ctx.indexWorkspace();
    expect(neighbours("parse")).toEqual({ "settings.ts": "settings.ts:readRows calls this" });
    expect(neighbours("readSettings")).toEqual({});
    expect(neighbours("remarks")).toEqual({});
  });

  it("does not take the use of one member for the use of the module's default export", async () => {
    write("server.ts", "export default function start() {\n  return 1;\n}\n\nexport function helper() {\n  return 2;\n}\n");
    write("app.ts", 'import * as server from "./server";\n\nexport function boot() {\n  return server.helper();\n}\n');
    await ctx.indexWorkspace();
    expect(neighbours("boot")).toEqual({ "server.ts": "calls server.ts:helper" });
    expect(neighbours("start")).toEqual({});
  });

  it.each([
    ["TypeScript", "api.ts", "class Client {\n  load(id: string) {\n    return id;\n  }\n}\n\nexport function load(id: string) {\n  return new Client().load(id);\n}\n",
      "job.ts", 'import { load } from "./api";\n\nexport function run() {\n  return load("x");\n}\n'],
    ["Python", "api.py", "class Client:\n    def load(self, id):\n        return id\n\n\ndef load(id):\n    return Client().load(id)\n",
      "job.py", "from api import load\n\n\ndef run():\n    return load('x')\n"],
  ])("takes the function that is imported, not a method with its name (%s)", async (_, api, code, job, caller) => {
    write(api, code);
    write(job, caller);
    await ctx.indexWorkspace();
    const [fn, method] = ctx.getStore().getChunksBySymbol("load");
    expect([fn.parentSymbol, method.parentSymbol]).toEqual([undefined, "Client"]);
    const expand = (chunk: typeof fn) => new GraphExpander(new CodeGraph(ctx.getStore()), ctx.getStore()).expand([{ chunk, score: 1 }], "").results.slice(1).map(r => r.chunk.id);
    const [run] = ctx.getStore().getChunksBySymbol("run");
    expect(expand(run)).toEqual([fn.id]);
    expect(expand(fn)).toEqual([run.id]);
    expect(expand(method)).toEqual([]);
  });

  it.each([
    ["TypeScript", { "impl.ts": "export function load(id: string) {\n  return id;\n}\n",
      "api.ts": 'export { load } from "./impl";\n\nexport class Client {\n  load(id: string) {\n    return id;\n  }\n}\n',
      "job.ts": 'import { load } from "./api";\n\nexport function run() {\n  return load("x");\n}\n' }],
    ["TypeScript's export *", { "impl.ts": "export function load(id: string) {\n  return id;\n}\n",
      "api.ts": 'export * from "./impl";\n\nexport class Client {\n  load(id: string) {\n    return id;\n  }\n}\n',
      "job.ts": 'import { load } from "./api";\n\nexport function run() {\n  return load("x");\n}\n' }],
    ["Python", { "impl.py": "def load(id):\n    return id\n",
      "api.py": "from impl import load\n\n\nclass Client:\n    def load(self, id):\n        return id\n",
      "job.py": "from api import load\n\n\ndef run():\n    return load('x')\n" }],
  ])("takes the function that a file passes on, not a method with its name (%s)", async (_, files) => {
    for (const [name, code] of Object.entries(files)) write(name, code);
    await ctx.indexWorkspace();
    const [impl, api] = Object.keys(files);
    expect(neighbours("run")).toEqual({ [impl]: `calls ${impl}:load` });
    const method = ctx.getStore().getChunksBySymbol("load", 1, api)[0];
    expect(method.parentSymbol).toBe("Client");
    expect(new GraphExpander(new CodeGraph(ctx.getStore()), ctx.getStore()).expand([{ chunk: method, score: 1 }], "").reasons.size).toBe(0);
  });

  it.each([
    ["an instance", "class UserController {\n  getUser(id) {\n    return UserService.find(id);\n  }\n}\nmodule.exports = new UserController();\n"],
    ["an object", "const userController = {\n  getUser(id) {\n    return UserService.find(id);\n  },\n};\nmodule.exports = userController;\n"],
  ])("takes the method of %s that a file gives out, not one of a file that it requires", async (_, controller) => {
    write("service.js", "class UserService {\n  getUser(id) {\n    return id;\n  }\n}\nmodule.exports = { UserService };\n");
    write("controller.js", `const { UserService } = require("./service");\n${controller}`);
    write("route.js", 'const userController = require("./controller");\nfunction show(req) {\n  return userController.getUser(req.id);\n}\n');
    await ctx.indexWorkspace();
    expect(neighbours("show")).toMatchObject({ "controller.js": "calls controller.js:getUser" });
    expect(neighbours("getUser")).toMatchObject({ "route.js": "route.js:show calls this" });
  });

  it("does not take a method in an interface for a call", async () => {
    write("impl.ts", "export function load(): number {\n  return 1;\n}\n");
    write("iface.ts", 'import { load } from "./impl";\n\nexport interface Store {\n  load(): number;\n  load?<T>(id: T): number;\n}\n\nexport type Loader = {\n  load(): number;\n};\n\nexport function direct() {\n  return load();\n}\n');
    await ctx.indexWorkspace();
    expect(neighbours("load")).toEqual({ "iface.ts": "iface.ts:direct calls this" });
    expect(neighbours("Store")).toEqual({});
    expect(neighbours("Loader")).toEqual({});
  });

  it.each([
    ["py", "def run_a():\n    return 'a'\n", "def run_b():\n    return 'b'\n",
      "from b import run_b as run\n\n\ndef first():\n    from a import run_a as run\n    return run()\n\n\ndef second():\n    return run()\n"],
    ["ts", "export function run_a() {\n  return 'a';\n}\n", "export function run_b() {\n  return 'b';\n}\n",
      'import { run_b as run } from "./b";\n\nexport async function first() {\n  const { run_a: run } = await import("./a");\n  return run();\n}\n\nexport function second() {\n  return run();\n}\n'],
  ])("counts an import inside a function for that function only (.%s)", async (ext, a, b, main) => {
    write(`a.${ext}`, a);
    write(`b.${ext}`, b);
    write(`main.${ext}`, main);
    await ctx.indexWorkspace();
    expect(neighbours("first")).toEqual({ [`a.${ext}`]: `calls a.${ext}:run_a` });
    expect(neighbours("second")).toEqual({ [`b.${ext}`]: `calls b.${ext}:run_b` });
    expect(neighbours("run_a")).toEqual({ [`main.${ext}`]: `main.${ext}:first calls this` });
    expect(neighbours("run_b")).toEqual({ [`main.${ext}`]: `main.${ext}:second calls this` });
  });

  it("does not take the definition of a method for a call of an import with its name", async () => {
    write("tax.ts", "export function tax(n: number) {\n  return n;\n}\n");
    write("cart.ts", 'import { tax } from "./tax";\n\nexport class Cart {\n  tax(n: number) {\n    return n;\n  }\n  total(n: number) {\n    return tax(n);\n  }\n}\n');
    write("vat.py", "def vat(n):\n    return n\n");
    write("bill.py", "from vat import vat\n\nclass Bill:\n    def vat(self, n):\n        return n\n");
    await ctx.indexWorkspace();
    expect(neighbours("tax")).toEqual({ "cart.ts": "cart.ts:total calls this" });
    expect(neighbours("vat")).toEqual({});
  });

  it("knows no default exports in Python", async () => {
    write("api.py", "class Encoder:\n    def default(self, o):\n        return o\n\n\ndef api():\n    return 1\n");
    write("job.py", "import api\n\n\ndef register(plugins):\n    plugins.append(api)\n");
    await ctx.indexWorkspace();
    expect(neighbours("default")).toEqual({});
    expect(neighbours("register")).toEqual({});
  });

  it("follows a Python module that is imported whole", async () => {
    write("price.py", "import tax\n\ndef price(net):\n    return net + tax.vat(net)\n");
    write("tax.py", "def vat(net):\n    return net * 0.2\n");
    await ctx.indexWorkspace();
    expect(neighbours("price")).toEqual({ "tax.py": "calls tax.py:vat" });
    expect(neighbours("vat")).toEqual({ "price.py": "price.py:price calls this" });
  });

  it("stays inside the folder a search is limited to", async () => {
    write("src/price.ts", 'import { tax } from "../lib/tax";\n\nexport function price(net: number) {\n  return net + tax(net);\n}\n');
    write("lib/tax.ts", "export function tax(net: number) {\n  return net * 0.2;\n}\n");
    await ctx.indexWorkspace();
    const paths = async (pathPrefix?: string) => [...new Set((await ctx.searchRaw("price", 5, { pathPrefix })).map(r => r.chunk.path))].sort();
    expect(await paths()).toEqual(["lib/tax.ts", "src/price.ts"]);
    expect(await paths("src/")).toEqual(["src/price.ts"]);
  });

  it("keeps the room for neighbours inside that folder", async () => {
    for (const name of ["one", "two", "three", "four"]) write(`lib/${name}.ts`, `export function ${name}() {\n  return 1;\n}\n`);
    write("src/help.ts", "export function help() {\n  return 1;\n}\n");
    write("src/price.ts", `${["one", "two", "three", "four"].map(n => `import { ${n} } from "../lib/${n}";\n`).join("")}import { help } from "./help";

export function price() {
  return one() + two() + three() + four() + help();
}
`);
    await ctx.indexWorkspace();
    const paths = async (pathPrefix: string) => (await ctx.searchRaw("price", 5, { pathPrefix })).map(r => r.chunk.path).sort();
    expect(await paths("src/")).toEqual(["src/help.ts", "src/price.ts"]);
    expect(await paths("SRC/")).toEqual(["src/help.ts", "src/price.ts"]);
    expect(await paths("s_c/")).toEqual([]); // not a wildcard
  });

  it("does not add a file that only imports the name", async () => {
    write("src/price.ts", "export function price(net: number) {\n  return net;\n}\n");
    write("src/index.ts", 'export { price } from "./price";\n');
    await ctx.indexWorkspace();
    expect(neighbours("price")).toEqual({});
  });

  it("lists callers in tests after the others", async () => {
    write("src/price.ts", "export function price(net: number) {\n  return net;\n}\n");
    for (const name of ["a.test.ts", "b.test.ts", "c.test.ts", "z.ts"]) {
      write(`src/${name}`, `import { price } from "./price";\n\nexport function use${name[0].toUpperCase()}() {\n  return price(1);\n}\n`);
    }
    await ctx.indexWorkspace();
    expect(Object.keys(neighbours("price"))[0]).toBe("src/z.ts");
  });
});
