import { describe, it, expect } from "vitest";
import { extractEdgesFromSource } from "./graph-extractor";

/**
 * Asserts that the extractor scales with a file's length, not with its square.
 * The large input is 16x the small one, so linear work takes about 16x as long
 * and quadratic work about 256x; 48x sits between them. The floor keeps timer
 * noise and a slow CI machine from failing work that is fast either way.
 */
function expectLinearTime(language: string, build: (size: number) => string): void {
  const small = build(8 * 1024);
  const large = build(128 * 1024);
  const time = (source: string): number => {
    const start = performance.now();
    extractEdgesFromSource("src/a", source, language);
    return performance.now() - start;
  };
  time(small); // compile the patterns first
  const limit = Math.max(300, 48 * Math.min(time(small), time(small), time(small)));
  let took = time(large);
  // One slow run can be the machine; a quadratic pattern is slow every time.
  if (took > limit) took = Math.min(took, time(large));
  expect(took).toBeLessThan(limit);
}

describe("extractEdgesFromSource", () => {
  describe("TypeScript", () => {
    it("extracts named imports", () => {
      const code = `import { foo, bar } from "./utils";`;
      const { edges } = extractEdgesFromSource("src/main.ts", code, "typescript");
      const imports = edges.filter(e => e.kind === "imports");
      expect(imports.length).toBe(2);
      expect(imports[0].sourceSymbol).toBe("foo");
      expect(imports[0].targetPath).toBe("src/utils");
      expect(imports[1].sourceSymbol).toBe("bar");
    });

    it("extracts default imports", () => {
      const code = `import React from "./react-shim";`;
      const { edges } = extractEdgesFromSource("src/app.tsx", code, "tsx");
      const imports = edges.filter(e => e.kind === "imports");
      expect(imports.some(e => e.sourceSymbol === "React" && e.targetSymbol === "default")).toBe(true);
    });

    it("extracts exports", () => {
      const code = `export function hello() {}\nexport const world = 1;\nexport class Foo {}`;
      const { edges, exports } = extractEdgesFromSource("src/lib.ts", code, "typescript");
      expect(exports).toContain("hello");
      expect(exports).toContain("world");
      expect(exports).toContain("Foo");
      expect(edges.filter(e => e.kind === "exports").length).toBe(3);
    });

    it("extracts class extends", () => {
      const code = `class Dog extends Animal {}`;
      const { edges } = extractEdgesFromSource("src/dog.ts", code, "typescript");
      const ext = edges.filter(e => e.kind === "extends");
      expect(ext.length).toBe(1);
      expect(ext[0].sourceSymbol).toBe("Dog");
      expect(ext[0].targetSymbol).toBe("Animal");
    });

    it("extracts class implements", () => {
      const code = `class UserService implements IService, Disposable {}`;
      const { edges } = extractEdgesFromSource("src/user.ts", code, "typescript");
      const impl = edges.filter(e => e.kind === "implements");
      expect(impl.length).toBe(2);
      expect(impl[0].targetSymbol).toBe("IService");
      expect(impl[1].targetSymbol).toBe("Disposable");
    });

    it("extracts function calls to imported symbols", () => {
      const code = `import { createUser } from "./users";\n\nconst u = createUser("name");`;
      const { edges } = extractEdgesFromSource("src/main.ts", code, "typescript");
      const calls = edges.filter(e => e.kind === "calls");
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(calls[0].targetSymbol).toBe("createUser");
    });

    it("links a call to the first import of that name", () => {
      const code = `import { run } from "./a";\nimport { run } from "./b";\nrun();\nrun();`;
      const { edges } = extractEdgesFromSource("src/main.ts", code, "typescript");
      expect(edges.filter(e => e.kind === "calls").map(e => e.targetPath)).toEqual(["src/a", "src/a"]);
    });

    it("ignores non-relative imports", () => {
      const code = `import express from "express";\nimport { readFile } from "fs";`;
      const { edges } = extractEdgesFromSource("src/app.ts", code, "typescript");
      expect(edges.filter(e => e.kind === "imports")).toHaveLength(0);
    });

    it("handles re-exports", () => {
      const code = `export { foo, bar } from "./utils";`;
      const { exports } = extractEdgesFromSource("src/index.ts", code, "typescript");
      expect(exports).toContain("foo");
      expect(exports).toContain("bar");
    });

    it("trims an export list of one name", () => {
      const { exports } = extractEdgesFromSource("src/index.ts", "export { foo };\nexport { a as b };", "typescript");
      expect(exports).toEqual(["foo", "a"]);
    });

    it("reads default, type and aliased names from one import", () => {
      const code = `import type Base, { type A as B, C   as\tD } from "./types";`;
      const { edges } = extractEdgesFromSource("src/main.ts", code, "typescript");
      expect(edges.filter(e => e.kind === "imports").map(e => [e.targetSymbol, e.sourceSymbol])).toEqual([
        ["default", "Base"], ["A", "B"], ["C", "D"],
      ]);
    });

    it("finds an import that follows an unfinished one", () => {
      const code = `import { half\nimport whole from "./whole";\nimport { x } of\nimport { y } from "./y";`;
      const { edges } = extractEdgesFromSource("src/main.ts", code, "typescript");
      expect(edges.filter(e => e.kind === "imports").map(e => e.targetPath)).toEqual(["src/whole", "src/y"]);
    });
  });

  describe("Python", () => {
    it("extracts from-imports", () => {
      const code = `from .utils import helper, process_data`;
      const { edges } = extractEdgesFromSource("src/main.py", code, "python");
      const imports = edges.filter(e => e.kind === "imports");
      expect(imports.length).toBe(2);
      expect(imports[0].sourceSymbol).toBe("helper");
      expect(imports[1].sourceSymbol).toBe("process_data");
    });

    it("extracts class inheritance", () => {
      const code = `class Dog(Animal, Serializable):\n    pass`;
      const { edges } = extractEdgesFromSource("src/models.py", code, "python");
      const ext = edges.filter(e => e.kind === "extends");
      expect(ext.length).toBe(2);
      expect(ext[0].targetSymbol).toBe("Animal");
      expect(ext[1].targetSymbol).toBe("Serializable");
    });

    it("records classes with and without bases", () => {
      const code = "class Plain:\n  pass\nclass Empty():\n  pass\nclass Child(Base):\n  pass\n";
      const { exports } = extractEdgesFromSource("src/models.py", code, "python");
      expect(exports.sort()).toEqual(["Child", "Empty", "Plain"]);
    });

    it("extracts module-level function exports", () => {
      const code = `def process_data():\n    pass\n\ndef validate():\n    pass`;
      const { exports } = extractEdgesFromSource("src/utils.py", code, "python");
      expect(exports).toContain("process_data");
      expect(exports).toContain("validate");
    });
  });

  describe("Go", () => {
    it("extracts imports from block", () => {
      const code = `import (\n\t"fmt"\n\t"net/http"\n)`;
      const { edges } = extractEdgesFromSource("main.go", code, "go");
      expect(edges.filter(e => e.kind === "imports").length).toBe(2);
    });

    it("extracts exported functions", () => {
      const code = `func HandleRequest(w http.ResponseWriter, r *http.Request) {}`;
      const { exports } = extractEdgesFromSource("handler.go", code, "go");
      expect(exports).toContain("HandleRequest");
    });

    it("extracts exported methods and aliased imports", () => {
      const code = `import (\n\tlog "example.com/log"\n\t_ "embed"\n)\nfunc (s *Server) Start() {}\nfunc (s *Server) stop() {}`;
      const { edges, exports } = extractEdgesFromSource("server.go", code, "go");
      expect(edges.map(e => e.targetPath)).toEqual(["example.com/log", "embed"]);
      expect(exports).toEqual(["Start"]);
    });
  });

  describe("Rust", () => {
    it("extracts use statements", () => {
      const code = `use crate::utils::helper;\nuse super::config;`;
      const { edges } = extractEdgesFromSource("src/main.rs", code, "rust");
      const imports = edges.filter(e => e.kind === "imports");
      expect(imports.length).toBe(2);
    });

    it("extracts use lists, and the path alone when the list never closes", () => {
      const code = `use crate::io::{Read, Write};\nuse super::net::{`;
      const { edges } = extractEdgesFromSource("src/main.rs", code, "rust");
      expect(edges.map(e => [e.targetPath, e.sourceSymbol])).toEqual([
        ["crate/io", "Read"], ["crate/io", "Write"], ["super/net", "net"],
      ]);
    });

    it("extracts impl Trait for Struct", () => {
      const code = `impl Display for User {}`;
      const { edges } = extractEdgesFromSource("src/user.rs", code, "rust");
      const impl = edges.filter(e => e.kind === "implements");
      expect(impl.length).toBe(1);
      expect(impl[0].sourceSymbol).toBe("User");
      expect(impl[0].targetSymbol).toBe("Display");
    });

    it("extracts pub items as exports", () => {
      const code = `pub fn process() {}\npub struct Config {}`;
      const { exports } = extractEdgesFromSource("src/lib.rs", code, "rust");
      expect(exports).toContain("process");
      expect(exports).toContain("Config");
    });
  });

  describe("Java", () => {
    it("extracts imports", () => {
      const code = `import com.example.service.UserService;`;
      const { edges } = extractEdgesFromSource("App.java", code, "java");
      const imports = edges.filter(e => e.kind === "imports");
      expect(imports.length).toBe(1);
      expect(imports[0].sourceSymbol).toBe("UserService");
    });

    it("extracts class hierarchy", () => {
      const code = `class Dog extends Animal implements Serializable, Comparable {}`;
      const { edges } = extractEdgesFromSource("Dog.java", code, "java");
      expect(edges.filter(e => e.kind === "extends").length).toBe(1);
      expect(edges.filter(e => e.kind === "implements").length).toBe(2);
    });
  });

  describe("C#", () => {
    it("extracts bases of plain and generic types", () => {
      const code = `class Plain : Base, IThing { }\nclass Repo<T> : Store<T>, IRepo<T> { }\nclass Alone<T> { }`;
      const { edges, exports } = extractEdgesFromSource("Repo.cs", code, "c_sharp");
      expect(exports).toEqual(["Plain", "Repo"]);
      expect(edges.map(e => [e.sourceSymbol, e.kind, e.targetSymbol])).toEqual([
        ["Plain", "extends", "Base"], ["Plain", "implements", "IThing"],
        ["Repo", "extends", "Store"], ["Repo", "implements", "IRepo"],
      ]);
    });
  });

  // One generated or crafted file must not be able to stall indexing. When a
  // pattern can rescan the same text from every start, each of these takes
  // seconds, and the first one took minutes at the default 1 MB file limit. The
  // long runs are shorter because they have a start at every character.
  describe("stays linear on repeated openings and long runs", () => {
    const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));
    const rows: [string, string, (size: number) => string][] = [
      ["import lists that never close", "typescript", n => fill("import {", n)],
      ["import lists sharing one brace", "typescript", n => fill("import {", n / 2) + "}" + " ".repeat(n / 2)],
      ["default plus named imports that never close", "typescript", n => fill("import a,{", n)],
      ["spaces inside an import name", "typescript", n => `import { a${" ".repeat(n / 4)}b } from "./x"`],
      ["export lists that never close", "typescript", n => fill("export {", n)],
      ["spaces inside an export name", "typescript", n => `export { a${" ".repeat(n / 4)}b, c }`],
      ["spaces inside a from-import name", "python", n => `from . import a${" ".repeat(n / 4)}b`],
      ["spaces after a class name", "python", n => `class a${" ".repeat(n)}`],
      ["class headers that never close", "python", n => fill("class a(", n)],
      ["import blocks that never close", "go", n => fill("import(", n)],
      ["a long word in an import block", "go", n => `import(${"a".repeat(n / 4)})`],
      ["receivers that never close", "go", n => fill("func (\n", n)],
      ["receivers sharing one bracket", "go", n => fill("func (\n", n / 2) + ")" + " ".repeat(n / 2)],
      ["use lists that never close", "rust", n => fill("use crate::a::{", n)],
      ["type parameters that never close", "c_sharp", n => fill("class a<", n)],
      ["type parameters sharing one bracket", "c_sharp", n => fill("class a<", n / 2) + ">" + " ".repeat(n / 2)],
    ];
    it.each(rows)("%s (%s)", (_name, language, build) => {
      expectLinearTime(language, build);
    });

    it("many imported names, each called (typescript)", () => {
      expectLinearTime("typescript", size => {
        const names = Array.from({ length: size / 8 }, (_, i) => `f${i}`);
        return `import {${names}} from "./x";\n${names.map(n => `${n}();`).join("")}`;
      });
    });
  });

  describe("unsupported language", () => {
    it("returns empty for unknown languages", () => {
      const { edges, exports } = extractEdgesFromSource("file.txt", "hello", "unknown");
      expect(edges).toHaveLength(0);
      expect(exports).toHaveLength(0);
    });
  });
});
