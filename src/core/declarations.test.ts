import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OpenContext } from "./context";
import { declarationIn } from "./declarations";
import type { Chunk } from "./types";

const chunk = (lines: string[], symbolName?: string): Chunk => ({ id: "c", path: "a", startLine: 11, endLine: 10 + lines.length, contents: lines.join("\n"), symbolName });

describe("declarationIn", () => {
  it.each<[string, string, string[], [number, number]]>([
    ["TypeScript", "Dialog", ["const Other = 1;", "const Dialog = Primitive.Root;", "const Last = 2;"], [12, 12]],
    ["TypeScript", "RULES", ["export const RULES: Rule[] = [", "  a,", "", "  b,", "];"], [11, 12]],
    ["TypeScript", "$store", ["let x = 1, $y = 2;", "export let $store = make();"], [12, 12]],
    ["Go", "ErrGone", ["const (", "\tOne = 1", ")", 'var ErrGone = errors.New("gone")'], [14, 14]],
    ["Go", "Two", ["const (", "\tOne = 1", "\tTwo = 2", ")"], [13, 13]],
    ["Python", "LIMIT", ["import os", "LIMIT: int = 3", "OTHER = 4"], [12, 12]],
    ["Java", "MAX", ["private static final Map<String, Integer> MAX = of(", "    1);", "int b;"], [11, 12]],
    ["C", "BUFFER", ["#include <a.h>", "#define BUFFER 1024"], [12, 12]],
    ["C++", "kName", ["static const std::string kName = \"x\";"], [11, 11]],
    ["Kotlin", "name", ["val name by lazy { 1 }"], [11, 11]],
  ])("finds one in %s (%s)", (_language, symbol, lines, [startLine, endLine]) => {
    expect(declarationIn(chunk(lines), symbol)).toMatchObject({ symbolName: symbol, startLine, endLine, contents: lines.slice(startLine - 11, endLine - 10).join("\n") });
  });

  it.each([
    ["a use", "total", ["show(total);", "if (total == 1) go();", "x.total = 2;", "order => total => 1"]],
    ["a type", "Cart", ["const cart: Cart = load();", "const cart = new Cart();"]],
    ["part of a name", "item", ["const items = 1;", "const item$ = 2;", "const my_item = 3;"]],
    ["a comment", "limit", ["// const limit = 1", " * let limit = 2", "# limit = 3"]],
  ])("does not take %s for one", (_what, symbol, lines) => {
    expect(declarationIn(chunk(lines), symbol)).toBeUndefined();
  });

  it("leaves chunks alone that have a name, where it could only be a local variable", () => {
    expect(declarationIn(chunk(["function pay() {", "  const total = 1;", "}"], "pay"), "total")).toBeUndefined();
  });
});

it("a definition lookup finds a constant in a row of them, and no local variable", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-decl-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src/dialog.test.ts"), "const Dialog = fake();\nconst other = 1;\n");
  fs.writeFileSync(path.join(dir, "src/dialog.tsx"), 'import * as P from "p";\nconst Dialog = P.Root;\nconst DialogClose = P.Close;\nfunction Title() {\n  const inner = 1;\n  return inner;\n}\n');
  const ctx = await OpenContext.create({ workspaceRoot: dir, storePath: path.join(dir, ".store"), keywordOnly: "explicit", embedding: { provider: "none", model: "none", dimension: 4 } });
  try {
    await ctx.indexWorkspace();
    expect(ctx.findSymbolDefinitions("Dialog").map(c => [c.path, c.startLine, c.contents])).toEqual([["src/dialog.tsx", 2, "const Dialog = P.Root;"], ["src/dialog.test.ts", 1, "const Dialog = fake();"]]);
    expect(ctx.findSymbolDefinitions("DialogClose").map(c => c.startLine)).toEqual([3]);
    expect(ctx.findSymbolDefinitions("Title").map(c => c.startLine)).toEqual([4]);
    expect(ctx.findSymbolDefinitions("inner")).toEqual([]);
  } finally {
    ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
