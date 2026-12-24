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

  it("follows a renamed file, also from an index that did not keep the names", async () => {
    write("a.ts", 'import { b } from "./b";\nexport const a = b();\n');
    write("b.ts", "export function b() { return 1; }\n");
    await ctx.indexWorkspace();
    (ctx.getStore() as any).db.exec("ALTER TABLE graph_edges DROP COLUMN import_path; UPDATE graph_edges SET target_path = 'b' WHERE target_path = 'b.ts' AND source_path = 'a.ts'");
    for (const [from, to] of [["b.ts", "b.ts"], ["b.ts", "b.tsx"], ["b.tsx", "b/index.ts"], ["b/index.ts", "b.js"]]) {
      fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
      fs.renameSync(path.join(dir, from), path.join(dir, to));
      await ctx.incrementalIndex();
      expect(importersOf(to), to).toEqual(["a.ts"]);
    }
  });

  it("forgets a deleted file that was empty", async () => {
    write("pkg/__init__.py", "");
    write("main.py", "import pkg\n");
    await ctx.indexWorkspace();
    fs.rmSync(path.join(dir, "pkg/__init__.py"));
    expect((await ctx.incrementalIndex()).removed).toEqual(["pkg/__init__.py"]);
    expect((await ctx.incrementalIndex()).removed).toEqual([]);
    expect(importersOf("pkg/__init__.py")).toEqual([]);
  });

  it("picks the likeliest of several files with one name", () => {
    const resolve = moduleResolver(["b.js", "b.py", "b/index.ts", "b.ts", "c.js", "d/index.js", "e.css"]);
    const from = (importer: string) => (target: string) => resolve(target, importer);
    expect(["b", "b.js", "b/index", "c", "d", "d/", "e", "e.css", "f"].map(from("a.ts"))).toEqual(["b.ts", "b.js", "b/index.ts", "c.js", "d/index.js", "d/index.js", undefined, "e.css", undefined]);
    expect(["b.py", "a.vue", "a.go", "a.rb"].map(importer => resolve("b", importer))).toEqual(["b.py", "b.ts", undefined, undefined]);
  });

  it("looks where Python does", () => {
    const resolve = moduleResolver(["config.py", "worker/config.py", "worker/main.py", "app/__init__.py", "app/logging.py", "app/main.py", "app/config.py"]);
    expect(resolve("config", "worker/main.py")).toBe("worker/config.py");
    expect(resolve("config", "app/main.py")).toBe("config.py");
    expect(resolve("logging", "app/main.py")).toBeUndefined(); // Python's own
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
