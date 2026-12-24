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

  it("picks the likeliest of several files with one name", () => {
    const resolve = moduleResolver(["b.js", "b.py", "b/index.ts", "b.ts", "c.js", "d/index.js", "e.css"]);
    expect(["b", "b.js", "b/index", "c", "d", "e", "e.css", "f"].map(resolve)).toEqual(["b.ts", "b.js", "b/index.ts", "c.js", "d/index.js", undefined, "e.css", undefined]);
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
