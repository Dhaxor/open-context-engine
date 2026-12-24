import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { AstChunker } from "./ast-chunker";
import { CodeChunker } from "./chunker";
import { File } from "./types";

function file(contents: string, p: string): File { return { path: p, contents }; }

let chunker: AstChunker;

beforeAll(() => {
  chunker = new AstChunker({ maxChunkChars: 20000, fallback: new CodeChunker(80, 15, 20000) });
});

afterAll(() => { chunker.dispose(); });

describe("AstChunker.languageFor", () => {
  it("maps well-known extensions", () => {
    expect(AstChunker.languageFor("a.ts")).toBe("typescript");
    expect(AstChunker.languageFor("a.tsx")).toBe("tsx");
    expect(AstChunker.languageFor("a.js")).toBe("javascript");
    expect(AstChunker.languageFor("a.py")).toBe("python");
    expect(AstChunker.languageFor("a.go")).toBe("go");
    expect(AstChunker.languageFor("a.rs")).toBe("rust");
    expect(AstChunker.languageFor("a.java")).toBe("java");
    expect(AstChunker.languageFor("a.cs")).toBe("c_sharp");
  });

  it("returns null for unsupported extensions", () => {
    expect(AstChunker.languageFor("a.md")).toBeNull();
    expect(AstChunker.languageFor("Dockerfile")).toBeNull();
  });
});

describe("AstChunker (TypeScript)", () => {
  it("emits one chunk per top-level function", async () => {
    const src = [
      "export function alpha() { return 1; }",
      "export function beta() { return 2; }",
      "export function gamma() { return 3; }",
    ].join("\n\n");
    const chunks = await chunker.chunkFile(file(src, "src/x.ts"));
    const names = chunks.map(c => c.symbolName).sort();
    expect(names).toEqual(["alpha", "beta", "gamma"]);
    for (const c of chunks) {
      expect(c.symbolKind).toBe("function");
      expect(c.language).toBe("typescript");
    }
  });

  it("emits methods from inside a class with parentSymbol", async () => {
    const src = [
      "export class Widget {",
      "  render() { return 1; }",
      "  dispose() { return 2; }",
      "}",
    ].join("\n");
    const chunks = await chunker.chunkFile(file(src, "src/widget.ts"));
    const methods = chunks.filter(c => c.symbolKind === "method");
    expect(methods.map(m => m.symbolName).sort()).toEqual(["dispose", "render"]);
    for (const m of methods) expect(m.parentSymbol).toBe("Widget");
  });

  it("captures interface and type_alias declarations", async () => {
    const src = [
      "export interface Foo { a: number; }",
      "export type Bar = string | number;",
    ].join("\n");
    const chunks = await chunker.chunkFile(file(src, "src/t.ts"));
    const kinds = chunks.map(c => c.symbolKind).sort();
    expect(kinds).toContain("interface");
    expect(kinds).toContain("type");
  });
});

describe("AstChunker (Python)", () => {
  it("chunks top-level def and class methods", async () => {
    const src = [
      "def top_level(x):",
      "    return x + 1",
      "",
      "class Service:",
      "    def start(self): return 1",
      "    def stop(self): return 2",
    ].join("\n");
    const chunks = await chunker.chunkFile(file(src, "svc.py"));
    const byKind = chunks.reduce<Record<string, string[]>>((acc, c) => {
      const k = c.symbolKind || "?"; (acc[k] ||= []).push(c.symbolName || "");
      return acc;
    }, {});
    expect(byKind["function"]?.sort()).toEqual(["start", "stop", "top_level"]);
    const methods = chunks.filter(c => c.parentSymbol === "Service");
    expect(methods.map(m => m.symbolName).sort()).toEqual(["start", "stop"]);
  });
});

describe("AstChunker (Go/Rust/Java)", () => {
  it("parses Go functions", async () => {
    const src = "package main\n\nfunc Add(a, b int) int { return a + b }\n";
    const chunks = await chunker.chunkFile(file(src, "main.go"));
    expect(chunks.map(c => c.symbolName)).toContain("Add");
    expect(chunks[0].language).toBe("go");
  });

  it("parses Rust fn and struct", async () => {
    const src = "pub struct User { name: String }\n\npub fn greet(u: &User) -> String { u.name.clone() }\n";
    const chunks = await chunker.chunkFile(file(src, "lib.rs"));
    const names = chunks.map(c => c.symbolName).sort();
    expect(names).toContain("User");
    expect(names).toContain("greet");
  });

  it("parses Java methods inside a class", async () => {
    const src = [
      "public class Calc {",
      "  public int add(int a, int b) { return a + b; }",
      "  public int sub(int a, int b) { return a - b; }",
      "}",
    ].join("\n");
    const chunks = await chunker.chunkFile(file(src, "Calc.java"));
    const methods = chunks.filter(c => c.symbolKind === "method").map(c => c.symbolName).sort();
    expect(methods).toEqual(["add", "sub"]);
  });
});

describe("AstChunker fallback", () => {
  it("falls back for unknown extensions", async () => {
    const src = Array.from({ length: 50 }, (_, i) => `# line ${i}`).join("\n");
    const chunks = await chunker.chunkFile(file(src, "notes.md"));
    expect(chunks.length).toBeGreaterThan(0);
    for (const c of chunks) expect(c.symbolName).toBeUndefined();
  });

  it("falls back for files with no recognizable top-level symbols", async () => {
    const src = "console.log('hi');\nconst x = 1;\n";
    const chunks = await chunker.chunkFile(file(src, "top.ts"));
    expect(chunks.length).toBeGreaterThan(0);
  });
});

describe("AstChunker keeps the whole file searchable", () => {
  /** Every chunk as "first-last kind Parent.name", in file order. */
  async function outline(path: string, lines: string[]): Promise<string[]> {
    const chunks = await chunker.chunkFile(file(lines.join("\n"), path));
    const covered = new Set(chunks.flatMap(c => Array.from({ length: c.endLine - c.startLine + 1 }, (_, i) => c.startLine + i)));
    for (const c of chunks) expect(c.contents).toBe(lines.slice(c.startLine - 1, c.endLine).join("\n"));
    const lost = lines.filter((l, i) => !covered.has(i + 1) && !/^\s*(?:[\])};\s]*|import .*|package .*|using .*|use .*|#include .*|end|<\?php|namespace .*|(?:const|type) \()$/.test(l));
    expect(lost).toEqual([]);
    return chunks.sort((a, b) => a.startLine - b.startLine).map(c => `${c.startLine}-${c.endLine} ${c.symbolKind ?? "-"} ${c.parentSymbol ? c.parentSymbol + "." : ""}${c.symbolName ?? "-"}`);
  }

  it("names functions held by a constant, a class field or `exports`", async () => {
    expect(await outline("a.tsx", [
      'import { memo } from "react";',
      "export const total = (order) => {",
      "  return order.price;",
      "};",
      "const Row = memo(({ id }) => {",
      "  return <b>{id}</b>;",
      "});",
      "export class Shop {",
      "  open = false;",
      "  buy = () => {",
      "    this.open = true;",
      "  };",
      "}",
      "exports.run = function () {",
      "  return 1;",
      "};",
    ])).toEqual(["2-4 function total", "5-7 function Row", "8-9 class Shop", "10-12 method Shop.buy", "14-16 function run"]);
  });

  it("keeps tables, constants and statements between the functions", async () => {
    expect(await outline("a.ts", [
      "function first() { return 1; }",
      "export const LIMIT = 3;",
      "export const ROUTES = {",
      '  home: "/",',
      "};",
      "const ids = ROUTES.home.split(\"\").map(c => {",
      "  return c;",
      "});",
      "function last() { return 2; }",
      "first();",
      "last();",
    ])).toEqual(["1-1 function first", "2-2 variable LIMIT", "3-5 variable ROUTES", "6-8 variable ids", "9-9 function last", "10-11 - -"]);
  });

  it("gives a class its fields, also those below a method", async () => {
    expect(await outline("a.ts", [
      "export class Shop extends Base {",
      "  private items = [];",
      "",
      "  add(x) { this.items.push(x); }",
      "",
      "  static MAX = 10;",
      "}",
      "export class NotFound extends Error {}",
    ])).toEqual(["1-2 class Shop", "4-4 method Shop.add", "6-7 field Shop.-", "8-8 class NotFound"]);
  });

  it("cuts an object full of functions like a class", async () => {
    expect(await outline("a.js", [
      "const api = {",
      '  base: "/v1",',
      "  get(id) {",
      "    return this.base + id;",
      "  },",
      '  key: "abc",',
      "};",
    ])).toEqual(["1-2 variable api", "3-5 method api.get", "6-7 - api.-"]);
  });

  it("does not cut up the callbacks of a test file", async () => {
    const lines = ['describe("cart", () => {', "  const order = {", "    price: 1,", "  };", '  it("adds", () => {', "    const run = () => {", "      return order;", "    };", "    run();", "  });", "});", "function helper() { return 1; }"];
    expect(await outline("cart.test.ts", lines)).toEqual(["1-11 - -", "12-12 function helper"]);
  });

  it("puts decorators and short comments with the code below them", async () => {
    expect(await outline("a.ts", [
      "/** Adds the tax. */",
      "// Rounded up.",
      "export function tax() { return 1; }",
      "",
      "// How orders are stored, kept apart from what uses them.",
      "",
      "function next() { return 1; }",
    ])).toEqual(["1-3 function tax", "5-5 - -", "7-7 function next"]);
    expect(await outline("a.py", [
      "# Serves the start page.",
      '@app.route("/")',
      "def index():",
      '    return "hello"',
      "",
      "@dataclass",
      "class Order:",
      "    price: int = 0",
      "",
      "    @property",
      "    def total(self):",
      "        return self.price",
      "",
      "LIMITS = {",
      '    "a": 1,',
      "}",
    ])).toEqual(["1-4 function index", "6-8 class Order", "10-12 function Order.total", "14-16 variable LIMITS"]);
  });

  it("keeps a long comment as a chunk of its own, apart from the decorators below it", async () => {
    const long = ["# Serves the start page. The page is built once and then kept,", "# because every visitor asks for it and it hardly ever changes."];
    expect(await outline("a.py", [...long, '@app.route("/")', "# Never cached.", "def index():", '    return "hello"'])).toEqual(["1-2 - -", "3-6 function index"]);
    expect(await outline("a.ts", ["class Shop {", "  /**", "   * Puts one in the basket, or raises the number of what is there already.", "   */", "  add() { return 1; }", "}"]))
      .toEqual(["1-1 class Shop", "2-4 - Shop.-", "5-5 method Shop.add"]);
  });

  it("leaves out comments for lawyers and linters, and keeps those about a license plan", async () => {
    const names = async (comment: string) => (await chunker.chunkFile(file(`${comment}\n\nfunction a() { return 1; }\n`, "a.ts"))).length;
    expect(await names("// Copyright 2026 Someone. This file is licensed under the terms of the Apache License, version 2.0.")).toBe(1);
    expect(await names("/* eslint-disable no-console, no-undef, no-empty, no-var, no-eval, no-alert */")).toBe(1);
    expect(await names("// The license plan decides which of the features a team can use here.")).toBe(2);
  });

  it.each<[string, string[], string[]]>([
    ["a.go", ["package x", 'import "fmt"', "const Max = 5", "// Run runs.", "func Run() {", "\tfmt.Println(Max)", "}", "type (", "\tA struct {", "\t\tx int", "\t}", ")"],
      ["3-3 variable Max", "4-7 function Run", "9-11 type A"]],
    ["a.rs", ["use std::fmt;", "const MAX: u32 = 5;", "/// A shop.", "#[derive(Debug)]", "pub struct Shop {", "    items: u32,", "}", "impl<T> Show for Shop<T> {", "    /// Adds.", "    fn add(&mut self) {", "        run();", "    }", "}"],
      ["2-2 variable MAX", "3-7 struct Shop", "8-8 - Shop.-", "9-12 function Shop.add"]],
    ["A.java", ["package x;", "import java.util.List;", "/** An invoice. */", "public class Invoice {", "  private int total;", "  /** Adds. */", "  public int add(int a) {", "    return total + a;", "  }", "}"],
      ["3-5 class Invoice", "6-9 method Invoice.add"]],
    ["A.cs", ["using System;", "namespace Shop {", "  public class Invoice {", "    private int total;", "    public int Add(int a) {", "      return total + a;", "    }", "  }", "}"],
      ["3-4 class Shop.Invoice", "5-7 method Invoice.Add"]],
    ["a.cpp", ["#include <vector>", "static const int kMax = 5;", "class Shop {", " public:", "  int items;", "  // Adds.", "  void add(int x) {", "    items += x;", "  }", "};"],
      ["2-2 - -", "3-5 class Shop", "6-9 function Shop.add"]],
    ["a.rb", ['require "json"', "MAX = 5", "class Shop < Base", "  attr_reader :items", "  # Adds.", "  def add(x)", "    @items << x", "  end", "end"],
      ["1-2 - -", "3-4 class Shop", "5-8 method Shop.add"]],
    ["a.php", ["<?php", "class Shop extends Base {", "  private $items = [];", "  /** Adds. */", "  public function add($x) {", "    $this->items[] = $x;", "  }", "}"],
      ["2-3 class Shop", "4-7 method Shop.add"]],
    ["a.kt", ["package x", "class Shop(val name: String) {", "  private val items = listOf<String>()", "  // Adds.", "  fun add(x: String) {", "    println(x)", "  }", "}"],
      ["2-3 class Shop", "4-7 function Shop.add"]],
    ["a.swift", ["import Foundation", "class Shop {", "  var items: [String] = []", "  /// Adds.", "  func add(x: String) {", "    items.append(x)", "  }", "}"],
      ["2-3 class Shop", "4-7 function Shop.add"]],
  ])("covers %s", async (path, lines, expected) => {
    expect(await outline(path, lines)).toEqual(expected);
  });

  it("cuts long runs into pieces and never makes two chunks with one id", async () => {
    const table = Array.from({ length: 200 }, (_, i) => `register("name-${i}", ${i});`);
    const chunks = await chunker.chunkFile(file([...table, "function a() { return 1; }", ...table].join("\n"), "a.ts"));
    expect(Math.max(...chunks.map(c => c.endLine - c.startLine + 1))).toBeLessThanOrEqual(80);
    expect(new Set(chunks.map(c => c.id)).size).toBe(chunks.length);
    for (const n of [0, 199]) expect(chunks.filter(c => c.contents.includes(`"name-${n}"`)).length).toBeGreaterThanOrEqual(2);
  });

  it("does not store a minified file once for each of its functions", async () => {
    const line = Array.from({ length: 3000 }, (_, i) => `function f${i}(a){return a+${i}}`).join(";");
    const start = performance.now();
    const chunks = await chunker.chunkFile(file(`/* a bundle */\n${line}\n`, "bundle.js"));
    expect(performance.now() - start).toBeLessThan(5000);
    expect(chunks.reduce((n, c) => n + c.contents.length, 0)).toBeLessThan(line.length * 1.1);
    expect(Math.max(...chunks.map(c => c.contents.length))).toBeLessThanOrEqual(20000);
    expect(chunks.map(c => c.contents).join("").replace("/* a bundle */", "").replace(/\n/g, "")).toBe(line);
  });

  it("still names the members of a small class on one line", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `m${i}`);
    const chunks = await chunker.chunkFile(file(`class A { ${names.map(n => `${n}() {}`).join(" ")} }`, "a.ts"));
    expect(chunks.map(c => c.symbolName)).toEqual(["A", ...names]);
    expect(new Set(chunks.map(c => c.id)).size).toBe(13);
  });

  it("cuts a long table into parts that a search result can show whole", async () => {
    const rows = Array.from({ length: 400 }, (_, i) => `  { name: "country ${i}", capital: "city ${i}" },`);
    const chunks = await chunker.chunkFile(file(["export const COUNTRIES = [", ...rows, "];", "export function find() { return 1; }"].join("\n"), "a.ts"));
    const table = chunks.filter(c => c.symbolName === "COUNTRIES");
    expect(table.length).toBeGreaterThan(3);
    expect(Math.max(...table.map(c => c.contents.length))).toBeLessThanOrEqual(5_000);
    expect(table.map(c => c.contents).join("\n").split("\n")).toHaveLength(402);
    expect([table[0].startLine, table[table.length - 1].endLine]).toEqual([1, 402]);
  });

  it.each<[string, string, string, string]>([
    ["an object without a name", "a.js", "module.exports = {", "};"],
    ["statements", "a.sh.ts", "start();", "stop();"],
    ["a list in Kotlin", "a.kt", "val CITIES = listOf(", ")"],
  ])("cuts long code between the functions as well (%s)", async (_what, name, first, last) => {
    const rows = Array.from({ length: 400 }, (_, i) => name === "a.sh.ts" ? `add("country ${i}", "city ${i}", "${"x".repeat(60)}");` : `  "country ${i}${"x".repeat(90)}",`);
    const lines = [first, ...(name === "a.js" ? rows.map((r, i) => r.replace(",", `: ${i},`)) : rows), last];
    const chunks = await chunker.chunkFile(file([name === "a.kt" ? "fun find() = 1" : "function find() { return 1; }", ...lines].join("\n"), name));
    expect(Math.max(...chunks.map(c => c.contents.length))).toBeLessThanOrEqual(7_000);
    for (let i = 0; i < lines.length; i++) expect(chunks.some(c => c.startLine <= i + 2 && c.endLine >= i + 2)).toBe(true);
  });

  it("keeps code beside a comment, and what comes after a license", async () => {
    const lines = ["// Copyright 2026 Someone. Licensed under the MIT license.", "/** What a cart costs, with the tax of the country it is sent to. */", "", "const MAX = 3; /* three", "  of them */", "/* package */ const MIN = 1;", "function a() { return 1; }"];
    expect(await outline("a.ts", lines)).toEqual(["1-6 - -", "7-7 function a"]);
    const swift = ["// Copyright 2026 Someone.", "", "/// Reads the prices of all carts and keeps them until the next day.", "", "import Foundation", "func a() {}"];
    expect((await chunker.chunkFile(file(swift.join("\n"), "a.swift"))).map(c => [c.startLine, c.endLine])).toEqual([[6, 6], [3, 3]]);
  });

  it("keeps the lines that ask for a feature by name", async () => {
    const text = (await chunker.chunkFile(file(["#ifdef HAVE_GIF", "int a(void) { return 1; }", "#endif", "#ifdef __cplusplus", "#endif"].join("\n"), "a.c"))).map(c => c.contents).join("\n");
    expect(text).toContain("#ifdef HAVE_GIF");
    expect(text).not.toContain("__cplusplus");
  });

  it("makes no chunk of lines that say nothing, and leaves `template <…>` with its function", async () => {
    const lines = ["#if 1", "#pragma once", "namespace shop {", "template <typename T>", "T twice(T value) {", "  return value + value;", "}", "", "}  // namespace shop", "#endif"];
    expect((await chunker.chunkFile(file(lines.join("\n"), "cart.hpp"))).map(c => [c.symbolName, c.startLine, c.endLine])).toEqual([["twice", 4, 7]]);
    const rust = ["pub fn run() {}", "", "#[cfg(test)]", "mod tests {", "    #[test]", "    fn works() {}", "}"];
    expect((await chunker.chunkFile(file(rust.join("\n"), "a.rs"))).map(c => [c.symbolName, c.startLine, c.endLine])).toEqual([["run", 1, 1], ["works", 5, 6]]);
  });

  it("puts what stands in two scopes into the inner one", async () => {
    const lines = ["export namespace shop {", "  export class Cart {", "    add() {}", "", "    total = 1;", "  }", "  export const LIMIT = 2;", "}"];
    const chunks = await chunker.chunkFile(file(lines.join("\n"), "a.ts"));
    expect(chunks.filter(c => /total|LIMIT/.test(c.contents)).map(c => [c.contents.trim().split("\n")[0], c.parentSymbol])).toEqual([["total = 1;", "Cart"], ["export const LIMIT = 2;", "shop"]]);
  });

  it("makes one chunk of a Go variable over several lines", async () => {
    const lines = ["package main", "var Limits = map[string]int{", '\t"a": 1,', "}", "var (", "\tNames = []string{", '\t\t"b",', "\t}", ")"];
    const chunks = await chunker.chunkFile(file(lines.join("\n"), "main.go"));
    expect(chunks.map(c => [c.symbolName, c.startLine, c.endLine])).toEqual([["Limits", 2, 4], ["Names", 5, 9]]);
  });

  it("does not name a group of Go constants after a single one beside it", async () => {
    const lines = ["package main", "", "const (", "\tStatusOpen Status = iota", "\tStatusDone", ")", "", "var ErrGone = 1", "", "func run() {}"];
    const chunks = await chunker.chunkFile(file(lines.join("\n"), "main.go"));
    expect(chunks.map(c => c.symbolName)).toEqual(["run", undefined]);
  });

  it("takes time that grows with the file, not with its square", async () => {
    const code = Array.from({ length: 8_000 }, (_, i) => `export const LIMIT_${i} = ${i};\nexport class Part${i} {\n  size = ${i};\n  grow() { return ${i}; }\n}`).join("\n");
    const parsed = await chunker.parseFile(file(code, "big.ts"));
    const start = Date.now();
    expect((await chunker.chunkFile(file(code, "big.ts"), { parsed })).length).toBeGreaterThan(16_000);
    parsed!.dispose();
    expect(Date.now() - start).toBeLessThan(15_000); // it took a minute
  }, 120_000);

  it("reads many comments without looking back at all of them each time", async () => {
    const code = `${Array.from({ length: 24_000 }, (_, i) => `// line ${i}`).join("\n")}\nfunction a() {}`;
    const parsed = await chunker.parseFile(file(code, "notes.ts"));
    const start = Date.now();
    await chunker.chunkFile(file(code, "notes.ts"), { parsed });
    parsed!.dispose();
    expect(Date.now() - start).toBeLessThan(8_000); // it took eighteen
  }, 120_000);

  it("cuts one long line, also where its parts are the same", async () => {
    const data = `const ICON = "${"A".repeat(90_000)}";`;
    const chunks = await chunker.chunkFile(file(`function a() { return ICON; }\n${data}\n`, "a.ts"));
    expect(Math.max(...chunks.map(c => c.contents.length))).toBeLessThanOrEqual(20000);
    expect(new Set(chunks.map(c => c.id)).size).toBe(chunks.length);
    expect(chunks.filter(c => c.startLine === 2 && c.endLine === 2).length).toBeGreaterThan(1);
  });

  it.each<[string, string[], string[]]>([
    ["theme.php", ["<?php", "function helper() { return 1; }", "?>", "<?php get_header(); ?>", "<?php the_post_thumbnail('large'); ?>"], ["get_header", "the_post_thumbnail"]],
    ["a.rb", ["module Billing", "  MAX_RETRIES = 5", "  def self.run; end", "end"], ["MAX_RETRIES = 5"]],
    ["a.ts", ['import type { A } from "./a"; const early = 1;', "export function f() { return early; }"], ["const early = 1"]],
  ])("keeps the code beside an import, a PHP tag or the start of a module (%s)", async (name, lines, kept) => {
    const text = (await chunker.chunkFile(file(lines.join("\n"), name))).map(c => c.contents).join("\n");
    for (const part of kept) expect(text).toContain(part);
  });

  it.each(["server.h", "server.hpp"])("does not take a use of a C struct for its definition (%s)", async name => {
    const lines = ["struct server;", "struct connection {", "  struct server *owner;", "  int fd;", "};", "struct server {", "  struct connection *first;", "};", "int server_start(struct server *s);"];
    const chunks = await chunker.chunkFile(file(lines.join("\n"), name));
    expect(chunks.filter(c => c.symbolName).map(c => [c.symbolName, c.startLine, c.endLine])).toEqual([["connection", 2, 5], ["server", 6, 8]]);
    expect(chunks.map(c => c.contents).join("\n")).toContain("int server_start");
  });

  it("names a function that is given to what a required module makes", async () => {
    const chunks = await chunker.chunkFile(file('const http = require("http");\nconst server = require("http").createServer((req, res) => {\n  res.end();\n});\n', "a.js"));
    expect(chunks.map(c => c.symbolName).filter(Boolean)).toEqual(["server"]);
  });

  it("reads a class line with a very long name fast", async () => {
    const start = Date.now();
    await chunker.chunkFile(file(`class API ${"a".repeat(100_000)}<int> {\n  int size;\n};\n`, "a.cpp"));
    expect(Date.now() - start).toBeLessThan(5_000); // it took forty
  }, 60_000);

  it("reads files with Windows line ends the same way", async () => {
    const src = "/** Doubles. */\nexport const double = (v) => {\n  return v * 2;\n};\n\nconst LIMIT = 3;\n\nfunction last() {\n  return 1;\n}\n";
    const where = async (s: string) => (await chunker.chunkFile(file(s, "a.ts"))).map(c => [c.startLine, c.endLine, c.symbolName]);
    expect(await where(src.replace(/\n/g, "\r\n"))).toEqual(await where(src));
  });
});
