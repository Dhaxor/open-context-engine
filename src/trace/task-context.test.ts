import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computeBlobName } from "../core/utils";
import { WorkspaceTools } from "./intelligence";
import { liveEvidence } from "./task-feedback";
import { compileEvidence, predictImpact, questionHits, sourceFocus, type Candidate } from "./task-context";
import { taskKind, queryTerms } from "./task-kind";
import { estimateTokens } from "../agent/utils";

describe("Compiled task evidence", () => {
  it("rescues a matching symbol from a crowded lexical search while preserving the top hit", () => {
    const raw = Array.from({ length: 30 }, (_, i) => ({
      path: "other-" + i + ".ts",
      startLine: 1,
      contents: "turn reports into printable documents",
    }));
    const report = { path: "stats.ts", startLine: 91, contents: "", symbolName: "printReport" };
    const term = "Where do we print reports?";
    expect(questionHits(term, raw, [report, ...raw])).toEqual([raw[0], report, ...raw.slice(1)]);
    expect(questionHits("printReport", raw, [report])).toEqual([raw[0], report, ...raw.slice(1)]);
    expect(questionHits("print", raw, [report])).toEqual(raw);
  });
  it("counts each location once per ranked list and preserves its original citation", () => {
    const row = (path: string, startLine = 2) => ({ path, startLine, contents: "window state" });
    const first = row("first.ts");
    const one = row("single.ts");
    const repeat = row("overlap.ts", 12);
    const another = row("overlap.ts", 20);
    const focused = row("focused.ts");
    const raw = [first, one, one, one, repeat, another];
    const ranked = questionHits("window state", raw, [focused, { ...repeat }, focused, focused]);
    // The raw winner stays pinned. A lower-ranked result supported by
    // both searches beats a top result seen in only one of them.
    expect(ranked).toEqual([first, repeat, focused, one, another]);
    expect(ranked[1]).toBe(repeat);
    expect(questionHits("window state", [], [focused, one])).toEqual([focused, one]);
  });
  it("keeps a test's confirmed implementation without displacing explicit requests", () => {
    const hits = ["billing.spec.ts", "other.test.ts", "nearby.ts", "last.ts"];
    const tools = new WorkspaceTools(
      {
        getIndexedPaths: () => [...hits, "billing.ts", "other.ts", "chosen.ts"],
        getStore: () => ({
          bm25Search: () => hits.map((path) => ({ chunk: { path, contents: "members", startLine: 1 } })),
          getGraphEdgesFrom: () => [{ kind: "imports", targetPath: "billing.ts" }],
        }),
      } as any,
      {} as any,
      "",
    );
    expect(tools.related("members")).toEqual([
      "billing.spec.ts",
      "billing.ts",
      "other.test.ts",
      "nearby.ts",
      "last.ts",
    ]);
    expect(tools.related("members @chosen.ts")).toEqual([
      "chosen.ts",
      "billing.spec.ts",
      "billing.ts",
      "other.test.ts",
      "nearby.ts",
    ]);
  });
  it("links the actual method and owner and preserves legitimate token-related identifiers", () => {
    const symbols = Array.from({ length: 9 }, (_, i) => ({ name: "Request" + i, line: i + 1 }));
    symbols.push(
      { name: "RequestRouter", line: 20 },
      { name: "nextToken", line: 31 },
      { name: "secret: fake-key", line: 40 },
    );
    const focus = sourceFocus(
      symbols,
      ["request", "next"],
      [{ symbolName: "nextToken", parentSymbol: "RequestRouter", startLine: 31 }],
    );
    expect(focus.line).toBe(31);
    const { prompt } = compileEvidence("read request", [
      { kind: "source", weight: 60, reason: "Match", text: focus.names },
    ]);
    expect(prompt).toMatch(/nextToken#L31/);
    expect(prompt).toContain("RequestRouter");
    expect(prompt).not.toContain("fake-key");
  });

  it("keeps linked tests in large graphs even when many other files need revision checks", () => {
    const file = "open.ts",
      test = "open.test.ts";
    const files = [file, test, ...Array.from({ length: 60 }, (_, i) => "consumer-" + i + ".ts")];
    const db = {
      getGraphEdgesTo: () =>
        files.slice(2, 36).map((sourcePath) => ({ sourcePath, targetPath: file, kind: "imports" })),
      getGraphEdgesFrom: () =>
        files.slice(36).map((targetPath) => ({ sourcePath: file, targetPath, kind: "imports" })),
      getFileHashes: () => new Map(files.map((p) => [p, computeBlobName(p, p)])),
      getChunksByPath: () => [],
      getCallerSources: () => files.slice(36),
    };
    const tools = new WorkspaceTools(
      {
        getStore: () => db,
        getIndexedPaths: () => files,
        getPolicy: () => undefined,
        getWorkspaceRoot: () => os.tmpdir(),
      } as any,
      {} as any,
      "",
    );
    let reads = 0;
    tools.document = (path) => {
      reads++;
      return { text: path, path, revision: "abc", editable: false };
    };
    const { summary } = tools.compile("Review consumer paths", [file]);
    expect(reads).toBeLessThanOrEqual(48);
    expect(summary.sources).toContainEqual(expect.objectContaining({ path: test, kind: "test" }));
  });

  it("cites an outline and excerpt together while retaining both reasons and charging the full text", () => {
    const symbol: Candidate = {
      kind: "source",
      weight: 100,
      path: "cart.ts",
      line: 12,
      revision: "a1",
      text: "cost#L12",
      reason: "Selected symbol",
    };
    const snippet: Candidate = {
      ...symbol,
      weight: 80,
      text: "export function cost() {}",
      reason: "Excerpt",
    };
    const other: Candidate = { ...symbol, weight: 90, line: 21, text: "size#L21" };
    const { prompt, summary } = compileEvidence("change", [snippet, other, symbol]);
    expect(prompt).toBe(
      "[source · cart.ts:12] cost#L12\nexport function cost() {}\n[source · cart.ts:21] size#L21",
    );
    expect(summary.sources.map((s) => s.reason)).toEqual(["Selected symbol", "Selected symbol", "Excerpt"]);
    expect(summary.skipped).toBe(0); // A shared header does not drop the excerpt.
    expect(summary.sources.reduce((total, source) => total + source.tokens, 0)).toBe(summary.estimated);
    expect(summary.estimated).toBeGreaterThanOrEqual(estimateTokens(prompt));
    expect(summary.estimated).toBeLessThan(estimateTokens(prompt + "[source · cart.ts:12] "));
    const only = compileEvidence("change", [{ ...symbol, text: "large ".repeat(100) }, snippet], {
      limit: 20,
    });
    expect(only.prompt).toBe("[source · cart.ts:12] export function cost() {}");
    expect(only.summary.skipped).toBe(1);
    const separate = compileEvidence("change", [symbol, { ...snippet, revision: "a2" }]);
    expect(separate.prompt.match(/cart\.ts:12/g)).toHaveLength(2);
  });

  it("ranks evidence by task, deduplicates and omits private data before accounting", () => {
    const source: Candidate = {
      kind: "source",
      reason: "direct",
      weight: 72,
      text: "parseOrder",
      path: "lib/orders.ts",
    };
    const failure: Candidate = { kind: "failure", reason: "historical", weight: 68, text: "test failed" };
    const data = [
      source,
      failure,
      { ...source },
      { ...source, text: "password: example" },
      { ...source, text: "very long ".repeat(170) },
    ];
    const { summary, prompt } = compileEvidence("Fix regression", data, { limit: 24 });
    expect(summary.sources.map((s) => s.kind)).toEqual(["failure", "source"]);
    expect(summary.estimated).toBeLessThanOrEqual(24);
    expect(summary.estimated).toBeGreaterThanOrEqual(estimateTokens(prompt));
    expect(summary.skipped).toBe(3);
    expect(prompt).not.toContain("password");
    expect(JSON.stringify(summary)).not.toContain("parseOrder");
    expect(compileEvidence("write docs", data).summary.sources[0].kind).toBe("source");
    expect(compileEvidence("fix it", data, { window: 120 }).summary.budget).toBe(10);
  });
  it("identifies contract and migration boundaries, handles cycles and withholds excluded references", () => {
    const map = {
      path: "api/index.ts",
      incoming: [{ path: "client.ts", via: "calls" }],
      outgoing: [{ path: "migrations/002.sql", via: "imports" }],
      tests: [],
      symbols: [],
      truncated: false,
    };
    const result = predictImpact(
      [map],
      ["api/index.ts", "client.ts", "migrations/002.sql", "screen.ts", "architecture.md"],
      () => ["screen.ts", "api/index.ts", "screen.ts", "excluded.ts"],
    );
    expect(result.direct).toHaveLength(1);
    expect(result.indirect).toEqual([
      { path: "screen.ts", from: "client.ts", depth: 2, via: "possible upstream import or call" },
    ]);
    expect(result.contracts).toEqual(["api/index.ts"]);
    expect(result.consumers).toEqual(["client.ts"]);
    expect(result.constraints).toEqual(["architecture.md"]);
    expect(result.migrations).toEqual(["migrations/002.sql"]);
    expect(result.risks).toHaveLength(4);
  });
  it("uses fresh opt-in excerpts, category and source-bound decisions, recent changes and failures", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-context-"));
    try {
      const file = "src.ts",
        contents = "export function parseOrder(){return 42;}";
      fs.writeFileSync(path.join(dir, file), contents);
      const db = {
        getFileHashes: () => new Map([[file, computeBlobName(file, contents)]]),
        getGraphEdgesTo: () => [],
        getGraphEdgesFrom: () => [],
        getChunksByPath: () => [{ symbolName: "parseOrder", startLine: 1 }],
        bm25Search: () => [],
        getChunksBySymbol: () => [],
      };
      const ctx = {
        getPolicy: () => undefined,
        getWorkspaceRoot: () => dir,
        getIndexedPaths: () => [file],
        getStore: () => db,
        recentFileScore: () => 0.8,
      };
      const tools = new WorkspaceTools(ctx as any, {} as any, dir);
      const note = tools.changeNote(
        file,
        "Use decimal arithmetic",
        undefined,
        undefined,
        tools.decisions(file).version,
        { category: "product", approved: false, confidence: "observed" },
      )[0];
      expect(tools.brief([file])).not.toContain(note.text);
      expect(tools.compile("parseOrder", [file]).prompt).not.toContain(note.text);
      const version = tools.decisions(file).version;
      tools.changeNote(file, note.text, undefined, note.id, version, {
        category: "product",
        approved: true,
        confidence: "confirmed",
      });
      expect(tools.memoryExport().notes[0].control?.confidence).toBe("confirmed");
      expect(() => tools.changeNote(file, "overwrite", undefined, note.id, version)).toThrow(/changed/);
      tools.rememberCheck([file], [{ check: "node", fingerprint: "aaa1" }], true);
      const normal = tools.compile("fix order", [file]);
      expect(normal.prompt).not.toContain("return 42");
      expect(normal.prompt).toContain(note.text);
      expect(normal.prompt).toContain("aaa1");
      expect(normal.prompt).toContain("last 30 days");
      const withSource = tools.compile("fix order", [file], { includeSource: true });
      expect(withSource.prompt).toContain(contents);
      const feedback = liveEvidence([], 2, new Set());
      const compiled = () => tools.compile("fix order", [file], { includeSource: true, feedback });
      feedback.read.add(file);
      expect(compiled().prompt).not.toContain(contents);
      expect(compiled().summary.sources.some((r) => r.reason.includes("Already read"))).toBe(true);
      feedback.read.clear();
      feedback.failures = [file];
      expect(compiled().prompt).not.toContain(contents);
      expect(compiled().summary.sources.some((r) => r.reason.includes("failed check"))).toBe(true);
      feedback.suppressed.add(file);
      expect(compiled().prompt).toBe("");
      fs.writeFileSync(path.join(dir, file), "changed");
      const stale = tools.compile("fix order", [file], { includeSource: true });
      expect(stale.summary.stale).toBe(1);
      expect(stale.prompt).toBe("");
      expect(tools.memory()[0].current).toBe(false);
      expect(() =>
        tools.changeNote(file, "text", undefined, undefined, undefined, { category: "other" } as any),
      ).toThrow();
      tools.changeNote(file, undefined, note.id);
      expect(tools.memoryExport().notes).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("keeps meaningful query terms across cases and identifies routing classes", () => {
    expect(queryTerms("Where do we parseOrder in the code?")).toEqual(["parse", "order"]);
    expect(taskKind("Repair responsive layout")).toBe("interface");
    expect(taskKind("Rewrite parser")).toBe("refactor");
    expect(taskKind("Add regression test")).toBe("repair");
    expect(taskKind("write docs")).toBe("docs");
  });
});
