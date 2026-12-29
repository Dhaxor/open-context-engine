import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vm from "vm";
import { OpenContext } from "./context";
import { declarationIn } from "./declarations";
import type { Chunk } from "./types";

const FILES: Record<string, string> = { TypeScript: "a.ts", Go: "a.go", Python: "a.py", Java: "A.java", C: "a.c", "C++": "a.cpp", "C#": "A.cs", Kotlin: "A.kt", PHP: "a.php", Rust: "a.rs", Ruby: "a.rb", Swift: "A.swift", JavaScript: "a.js" };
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
    ["Rust", "square", ["#[macro_export]", "macro_rules! square {", "    ($x:expr) => { $x * $x };", "}"], [12, 14]],
    ["Kotlin", "Handler", ["typealias Handler = (String) -> Unit"], [11, 11]],
    ["Swift", "Handler", ["public typealias Handler = (String) -> Void"], [11, 11]],
    ["Python", "limit", ["limit: int | None", "other: str"], [11, 11]],
    ["TypeScript", "spawn", ["export const { exec, spawn } = tools;"], [11, 11]],
    ["TypeScript", "run", ["const { exec: run, spawn } = tools;"], [11, 11]],
    ["JavaScript", "log", ['const log = require("debug")("cart");'], [11, 11]],
    ["JavaScript", "router", ['const router = require("express").Router();'], [11, 11]],
    ["C", "sizes", ["static const struct {", "  int width;", "} sizes[] = {", "  { 1 },", "};"], [13, 15]],
    ["C", "names", ["static const char *const names[] = {", '  "a",', "};"], [11, 13]],
    ["C", "colour", ["API_BEGIN", "enum colour {", "  RED,", "};"], [12, 14]],
    ["C", "separator", ["#ifdef _WIN32", "  static const char separator = '\\\\';", "#else"], [12, 12]],
    ["C", "current", ["enum { IDLE, BUSY } *current;"], [11, 11]],
    ["C", "backend_fd", ["#define LOOP_FIELDS \\", "  unsigned long flags; \\", "  int backend_fd; \\"], [13, 13]],
    ["C++", "kLimit", ["  const int kLimit = 3;", "  const int kOther = 4;"], [11, 11]],
    ["C", "defaults", ["static const struct { int width; } defaults = { 1 };"], [11, 11]],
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
    ["PHP", "$name", ["class Cart {", "    private ?string $name = null;"], 12],
    ["PHP", "name", ["class Cart {", "    protected static $name;"], 12],
    ["Python", "email", ["@dataclass", "class Cart:", "    name: str", "    email: str"], 14],
    ["TypeScript", "name", ["class Cart {", "  @Input() name!: string;"], 12],
    ["TypeScript", "items", ["class Cart {", "  items: Item[];"], 12],
    ["Java", "mPrices", ["class Cart {", "    @Nullable private Map<String, List<Integer>> mPrices;"], 12],
    ["Java", "mStore", ["class Cart {", "    int size;", "    /* package */ final Store mStore;"], 13],
    ["Swift", "items", ["final class Cart {", "    private(set) var items: [Item] = []"], 12],
    ["Kotlin", "store", ["class Cart(", "    private val store: Store,", ") : Base() {", "  val open = true"], 12],
    ["Kotlin", "EMPTY", ["class Cart {", "  val open = 1", "  companion object {", "    val EMPTY = Cart()"], 14],
    ["C++", "total_", ["class Cart {", " public:  // for all", "  int size;", "#if WIDE", "  long total_ = 0;", "#endif"], 15],
    ["C++", "store_", ["class Cart : public Base<Item> {", "  std::shared_ptr<Store<Item>>& store_;"], 12],
  ])("finds a field of a class in %s (%s)", (language, symbol, lines, startLine) => {
    expect(declarationIn(chunk(language, lines, { symbolName: "Cart", symbolKind: "class" }), symbol)).toMatchObject({ symbolName: symbol, parentSymbol: "Cart", startLine });
  });

  it.each<[string, string, string, string[]]>([
    ["a use", "TypeScript", "total", ["show(total);", "if (total == 1) go();", "x.total = 2;", "order => total => 1"]],
    ["a type", "TypeScript", "Cart", ["const cart: Cart = load();", "const cart = new Cart();"]],
    ["part of a name", "TypeScript", "item", ["const items = 1;", "const item$ = 2;", "const my_item = 3;"]],
    ["a variable of a macro", "C", "result", ["#define WITH_LOCK(m) \\\n  int result = lock(m); \\\n  if (result) \\\n    return result;", "#define SWAP(a, b) \\\n  int result = a; \\\n  a = b; \\\n  b = result;"]],
    ["a variable of a function that is cut in two", "C", "received", ["  int received = 0;\n  while (received < size) {\n    received += 1;\n  }"]],
    ["a comment that is cut in two", "C", "data", [" *     unsigned data;\n *     int size;"]],
    ["a comment", "TypeScript", "limit", ["// const limit = 1", "/*", "const limit = 2", "*/"]],
    ["a comment", "Python", "limit", ["# limit = 3", '"""', "limit = 4", '"""']],
    ["a string", "TypeScript", "total", ["const cases = [", '  "export const total = 1;",', "];", "const code = `", "const total = 1;", "`;"]],
    ["a local variable", "TypeScript", "total", ['it("adds", () => {', "  const total = 1;", "});", "for (const total of all) show(total);"]],
    ["a value in a table", "TypeScript", "price", ["const cart = {", "  price: 1,", "  sum: price,", "};"]],
    ["a field of a value", "Go", "Name", ["var cart = Cart{", "\tName: x,", "\tName", "}"]],
    ["a value that is returned", "C", "total", ["return total;", "goto total;"]],
    ["the type of a field", "Java", "Store", ["  private final Store mStore;", "  protected static final Map<Store, Integer> COUNTS = of();"]],
    ["the type of a variable", "C", "server", ["static struct server *owner;", "extern server first;"]],
    ["the type that a function returns", "C++", "Store", ["static Store open(int id);", "const Store &current();"]],
    ["a function without its body", "C", "open_store", ["static int open_store(int id);"]],
    ["an import", "JavaScript", "cart", ['const cart = require("./cart");', 'const { cart } = require("./cart");', 'const cart = await import("./cart");', 'const cart = require("./cart").default;', 'var cart = require("./cart"), fs = require("fs");']],
    ["a row of an object", "TypeScript", "price", ["export default {", "  price: 1,", "  sum: price,", "};"]],
    ["a word in a text", "Python", "note", ["note: read this first", "note : also this"]],
  ])("does not take %s for one (%s)", (_what, language, symbol, lines) => {
    expect(declarationIn(chunk(language, lines), symbol)).toBeUndefined();
  });

  it("leaves functions alone, where it could only be a local variable, and prose", () => {
    const lines = ["function pay() {", "  const total = 1;", "}"];
    expect(declarationIn(chunk("TypeScript", lines, { symbolName: "pay", symbolKind: "function" }), "total")).toBeUndefined();
    expect(declarationIn({ ...chunk("TypeScript", ["const total = 1;"]), path: "README.md" }, "total")).toBeUndefined();
  });
});

it.each([
  ["groups of a type", `${"A<B> ".repeat(60)}total(1)`],
  ["open brackets", `${"A<B,".repeat(200)} total(1)`],
  ["modifiers", `${"@a(b) ".repeat(150)}total(1)`],
])("answers in no time for a line that is made to be slow (%s)", (_what, line) => {
  for (const language of ["Java", "C++", "TypeScript", "PHP", "Kotlin"]) {
    const ask = () => declarationIn(chunk(language, [line]), "total") === undefined;
    expect(vm.runInNewContext("ask()", { ask }, { timeout: 5_000 })).toBe(true); // the time stops an endless one
  }
});

describe("a definition lookup", () => {
  async function lookup(files: Record<string, string>, ask: (find: (symbol: string) => string[]) => void): Promise<void> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-decl-"));
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    const ctx = await OpenContext.create({ workspaceRoot: dir, storePath: path.join(dir, ".store"), keywordOnly: "explicit", embedding: { provider: "none", model: "none", dimension: 4 } });
    try {
      await ctx.indexWorkspace();
      ask(symbol => ctx.findSymbolDefinitions(symbol).map(c => `${c.path}:${c.startLine} ${c.contents.split("\n")[0].slice(0, 60)}`));
    } finally {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("finds a constant in a row of them, and no local variable", () => lookup({
    "src/dialog.test.ts": "const Dialog = fake();\nconst other = 1;\n",
    "src/dialog.tsx": 'import * as P from "p";\nconst Dialog = P.Root;\nconst DialogClose = P.Close;\nfunction Title() {\n  const inner = 1;\n  return inner;\n}\n',
  }, find => {
    expect(find("Dialog")).toEqual(["src/dialog.tsx:2 const Dialog = P.Root;", "src/dialog.test.ts:1 const Dialog = fake();"]);
    expect(find("DialogClose")).toEqual(["src/dialog.tsx:3 const DialogClose = P.Close;"]);
    expect(find("Title")).toEqual(["src/dialog.tsx:4 function Title() {"]);
    expect(find("inner")).toEqual([]);
  }));

  it("shows every place, also when one of them is a chunk with that name", () => lookup({
    "src/config.ts": "export const TIMEOUT = 5000;\nexport const RETRIES = 3;\n",
    "tests/http.test.ts": "function run() { return 1; }\nconst TIMEOUT = 10;\nfunction stop() { return 2; }\n",
    "src/Cart.java": "public class Cart {\n  private int total;\n  private final Store store = Store.open();\n  public Cart() { total = 1; }\n  int total() { return total; }\n}\n",
  }, find => {
    expect(find("TIMEOUT")).toEqual(["src/config.ts:1 export const TIMEOUT = 5000;", "tests/http.test.ts:2 const TIMEOUT = 10;"]);
    expect(find("total").sort()).toEqual(["src/Cart.java:2   private int total;", "src/Cart.java:5   int total() { return total; }"]);
    expect(find("Cart")).toEqual(["src/Cart.java:1 public class Cart {", "src/Cart.java:4   public Cart() { total = 1; }"]);
    expect(find("store")).toEqual(["src/Cart.java:3   private final Store store = Store.open();"]);
    expect(find("Store")).toEqual([]); // it is only used here
  }));

  it("finds a method by its name, and by its class and name", () => lookup({
    "cart.cpp": "int& Cart::total() {\n  return total_;\n}\nvoid Shop::total() {\n  run();\n}\n",
    "cart.h": "class Cart {\n  int& total();\n  int total_ = 0;\n};\n",
  }, find => {
    expect(find("total")).toHaveLength(2);
    expect(find("Cart::total")).toEqual(["cart.cpp:1 int& Cart::total() {"]);
    expect(find("shop::Cart::total")).toEqual(["cart.cpp:1 int& Cart::total() {"]);
    expect(find("Cart::total_")).toEqual(["cart.h:3   int total_ = 0;"]);
    expect(find("Other::total")).toEqual([]);
    expect(find("::total")).toEqual([]);
    expect(find("Cart:::total")).toEqual([]);
    expect(find("Cart::total:")).toEqual([]);
    expect(find("0".repeat(50_000))).toEqual([]);
  }));

  it("finds the variable that an enum without a name is the type of", () => lookup({
    "src/machine.c": "static enum {\n  IDLE,\n  BUSY,\n} machine_state;\n",
  }, find => {
    expect(find("machine_state")).toEqual(["src/machine.c:4 } machine_state;"]);
    expect(find("IDLE")).toEqual(["src/machine.c:1 static enum {"]);
  }));

  it("finds what C and C++ hide behind `#ifdef`, one line and a macro", () => lookup({
    "src/paths.c": "#include <stdio.h>\n#ifdef _WIN32\n  static const char separator = '\\\\';\n#else\n  static const char separator = '/';\n#endif\nint run(void) { return 1; }\n",
    "src/state.c": "enum { IDLE, BUSY } state;\nint go(void) { return state; }\n",
    "src/shop.cpp": "SHOP_API std::string shop_version(int major) {\n  return \"1\";\n}\nstd::string Shop::name() {\n  return \"a\";\n}\n",
  }, find => {
    expect(find("separator")[0]).toBe("src/paths.c:3   static const char separator = '\\\\';");
    expect(find("state")).toEqual(["src/state.c:1 enum { IDLE, BUSY } state;"]);
    expect(find("shop_version")).toEqual(["src/shop.cpp:1 SHOP_API std::string shop_version(int major) {"]);
    expect(find("Shop::name")).toEqual(["src/shop.cpp:4 std::string Shop::name() {"]);
  }));

  it("shows a constant with one very long line once", () => lookup({
    "src/icon.ts": `export function a() { return 1; }\nexport const ICON = "${"abcdefg".repeat(6_000)}";\n`,
  }, find => expect(find("ICON")).toHaveLength(1)));
});
