import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OpenContext } from "./context";
import { declarationIn } from "./declarations";
import type { Chunk } from "./types";

const FILES: Record<string, string> = { TypeScript: "a.ts", Go: "a.go", Python: "a.py", Java: "A.java", C: "a.c", "C++": "a.cpp", "C#": "A.cs", Kotlin: "A.kt", PHP: "a.php", Rust: "a.rs" };
const chunk = (language: string, lines: string[], more: Partial<Chunk> = {}): Chunk => ({ id: "c", path: FILES[language], startLine: 11, endLine: 10 + lines.length, contents: lines.join("\n"), ...more });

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
    ["Go", "StatusOpen", ["\tStatusOpen Status = iota", "\tStatusDone", ")"], [11, 11]],
    ["Go", "StatusDone", ["\tStatusOpen Status = iota", "\tStatusDone", ")"], [12, 12]],
    ["C", "counter", ["#include <a.h>", "static unsigned long counter;"], [12, 12]],
    ["C++", "table", ["std::vector<int> table = make();"], [11, 11]],
    ["Rust", "LIMIT", ["use a::b;", "pub(crate) const LIMIT: usize = 3;"], [12, 12]],
  ])("finds one in %s (%s)", (language, symbol, lines, [startLine, endLine]) => {
    expect(declarationIn(chunk(language, lines), symbol)).toMatchObject({ symbolName: symbol, startLine, endLine, contents: lines.slice(startLine - 11, endLine - 10).join("\n") });
  });

  it.each<[string, string, string[], number]>([
    ["TypeScript", "limit", ["@Injectable()", "export class Cart {", "  private readonly limit = 3;", "  total?: number;"], 13],
    ["TypeScript", "total", ["export class Cart {", "  private readonly limit = 3;", "  total?: number;"], 13],
    ["TypeScript", "seen", ["class Cart {", "  #seen = new Set();"], 12],
    ["Python", "retries", ["class Cart(Base):", "    limit = 3", "    retries: int = 5"], 13],
    ["Java", "MAX", ["public class Cart {", "    private static final int MAX = 3;"], 12],
    ["Java", "count", ["public class Cart {", "    private int count;"], 12],
    ["C#", "Name", ["public class Cart {", '    public static readonly string Name = "x";'], 12],
    ["Kotlin", "TAG", ["class Cart {", "    val open = 1", "    companion object {", '        const val TAG = "x"'], 14],
    ["PHP", "MAX", ["class Cart {", "    public const MAX = 3;"], 12],
  ])("finds a field of a class in %s (%s)", (language, symbol, lines, startLine) => {
    expect(declarationIn(chunk(language, lines, { symbolName: "Cart", symbolKind: "class" }), symbol)).toMatchObject({ symbolName: symbol, parentSymbol: "Cart", startLine });
  });

  it.each<[string, string, string, string[]]>([
    ["a use", "TypeScript", "total", ["show(total);", "if (total == 1) go();", "x.total = 2;", "order => total => 1"]],
    ["a type", "TypeScript", "Cart", ["const cart: Cart = load();", "const cart = new Cart();"]],
    ["part of a name", "TypeScript", "item", ["const items = 1;", "const item$ = 2;", "const my_item = 3;"]],
    ["a comment", "TypeScript", "limit", ["// const limit = 1", "/*", "const limit = 2", "*/"]],
    ["a comment", "Python", "limit", ["# limit = 3", '"""', "limit = 4", '"""']],
    ["a string", "TypeScript", "total", ["const cases = [", '  "export const total = 1;",', "];", "const code = `", "const total = 1;", "`;"]],
    ["a local variable", "TypeScript", "total", ['it("adds", () => {', "  const total = 1;", "});", "for (const total of all) show(total);"]],
    ["a value in a table", "TypeScript", "price", ["const cart = {", "  price: 1,", "  sum: price,", "};"]],
    ["a field of a value", "Go", "Name", ["var cart = Cart{", "\tName: x,", "\tName", "}"]],
    ["a value that is returned", "C", "total", ["return total;", "goto total;"]],
  ])("does not take %s for one (%s)", (_what, language, symbol, lines) => {
    expect(declarationIn(chunk(language, lines), symbol)).toBeUndefined();
  });

  it("leaves functions alone, where it could only be a local variable, and prose", () => {
    const lines = ["function pay() {", "  const total = 1;", "}"];
    expect(declarationIn(chunk("TypeScript", lines, { symbolName: "pay", symbolKind: "function" }), "total")).toBeUndefined();
    expect(declarationIn({ ...chunk("TypeScript", ["const total = 1;"]), path: "README.md" }, "total")).toBeUndefined();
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
