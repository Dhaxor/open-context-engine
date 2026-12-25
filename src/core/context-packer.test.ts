import { describe, expect, it } from "vitest";
import { packSearchResults } from "./context-packer";
import { SearchResult } from "./types";

function result(path: string, startLine: number, contents: string, score = 1): SearchResult {
  const lines = contents.split("\n").length;
  return {
    chunk: { id: `${path}:${startLine}`, path, startLine, endLine: startLine + lines - 1, contents, symbolName: "Thing" },
    score,
  };
}

describe("packSearchResults", () => {
  it("groups chunks by file and emits numbered context", () => {
    const packed = packSearchResults([
      result("src/a.ts", 10, "const a = 1;", 1),
      result("src/b.ts", 1, "const b = 2;", 0.9),
    ], { maxTotalChars: 4000 });

    expect(packed.output).toContain("Relevant context (packed)");
    expect(packed.output).toContain("## src/a.ts");
    expect(packed.output).toContain("   10 │ const a = 1;");
    expect(packed.includedFiles).toBe(2);
  });

  it("merges nearby ranges from the same file", () => {
    const packed = packSearchResults([
      result("src/a.ts", 1, "one", 1),
      result("src/a.ts", 3, "three", 0.9),
    ], { mergeLineGap: 3 });

    expect(packed.includedChunks).toBe(2);
    expect(packed.decisions.some(d => d.action === "merged")).toBe(true);
    expect(packed.output).toContain("Lines 1-3");
  });

  it("keeps the numbers of the lines right after a gap, and shows no line twice", () => {
    const { output } = packSearchResults([
      result("src/a.ts", 10, "a\nb", 1),
      result("src/a.ts", 17, "c\nd\ne", 0.9),
      result("src/a.ts", 19, "e\nf", 0.8),
    ]);
    expect(output.split("\n").filter(l => /│|omitted/.test(l))).toEqual(["   10 │ a", "   11 │ b", "... (5 lines omitted)", "   17 │ c", "   18 │ d", "   19 │ e", "   20 │ f"]);
  });

  const long = (word: string, lines: number) => Array.from({ length: lines }, (_, i) => `${word} ${i} ${"x".repeat(40)}`).join("\n");

  it("cuts a result that is too long instead of leaving it out", () => {
    const { output, includedChunks, droppedChunks } = packSearchResults([result("src/a.ts", 1, long("row", 900))]);
    expect(output).toContain("    1 │ row 0 ");
    expect(output).toMatch(/\.\.\. \(cut here, continues to line 900\)$/);
    expect(output.length).toBeLessThan(8_200);
    expect([includedChunks, droppedChunks]).toEqual([1, 0]);
  });

  it("gives the room of a file to its best result first", () => {
    const { output, includedChunks, droppedChunks } = packSearchResults([
      result("src/a.ts", 1, long("poor", 130), 0.2),
      result("src/a.ts", 131, long("best", 130), 0.9),
    ]);
    expect(output).toContain("  260 │ best 129 ");
    expect(output).toMatch(/poor 0 [\s\S]*cut here, continues to line 130[\s\S]*best 0 /);
    expect([includedChunks, droppedChunks]).toEqual([2, 0]);
    const tight = packSearchResults([result("src/a.ts", 1, long("poor", 130), 0.2), result("src/a.ts", 131, long("best", 158), 0.9)], { maxFileChars: 8_000 });
    expect(tight.output).toContain("best 0 ");
    expect(tight.output).not.toContain("poor");
    expect([tight.includedChunks, tight.droppedChunks]).toEqual([1, 1]);
  });

  it("shows the lines that two results have in common, whichever is better", () => {
    for (const [one, two] of [[0.2, 0.9], [0.9, 0.2], [0.5, 0.5]]) {
      const lines = long("row", 170).split("\n");
      const { output } = packSearchResults([result("a.md", 1, lines.slice(0, 95).join("\n"), one), result("a.md", 81, lines.slice(80, 170).join("\n"), two)]);
      for (let i = 80; i < 95; i++) expect(output, `${one} ${two}`).toContain(`row ${i} `);
    }
  });

  it("shows the start of a result whose first line is too long", () => {
    const { output, includedChunks, droppedChunks } = packSearchResults([result("src/a.json", 1, `{"key":"${"x".repeat(12_000)}"}\nlast`)]);
    expect(output).toContain('    1 │ {"key":"xxx');
    expect(output).toMatch(/\.\.\. \(cut here, continues to line 2\)$/);
    expect(output.length).toBeLessThan(8_200);
    expect([includedChunks, droppedChunks]).toEqual([1, 0]);
  });

  it("shows the parts of one long line that were found", () => {
    const part = (id: string, contents: string): SearchResult => ({ chunk: { id, path: "a.json", startLine: 1, endLine: 1, contents }, score: 1 });
    const { output } = packSearchResults([part("1", '"home": 1'), part("2", '"cart": 2')]);
    expect(output).toContain('"home": 1');
    expect(output).toContain('"cart": 2');
  });

  it.each([24_000, 10_000, 4_000, 1_000])("stays within %i characters and counts what it leaves out", max => {
    const results = Array.from({ length: 20 }, (_, i) => result(`src/${i}.ts`, 1, long(`file${i}`, 60), 1 - i / 100));
    const { output, includedChunks, droppedChunks, includedFiles } = packSearchResults(results, { maxTotalChars: max });
    const shown = results.filter((_, i) => output.includes(`file${i} 0 `)).length;
    expect(output.length).toBeLessThanOrEqual(max);
    expect([includedFiles, includedChunks, droppedChunks]).toEqual([shown, shown, 20 - shown]);
    expect(output).toContain(`${shown} chunk${shown === 1 ? "" : "s"}, ${20 - shown} dropped by budget.`);
  });

  it("stays within its limit when a long line comes last", () => {
    for (let first = 400; first < 480; first++) {
      const { output } = packSearchResults([result("src/a.ts", 1, [first, 400, 4_000].map(n => "x".repeat(n)).join("\n"))], { maxTotalChars: 1_000 });
      expect(output.length).toBeLessThanOrEqual(1_000);
    }
  });

  it("drops low-ranked chunks when per-file budget is exceeded", () => {
    const packed = packSearchResults([
      result("src/a.ts", 1, "one", 3),
      result("src/a.ts", 20, "two", 2),
      result("src/a.ts", 40, "three", 1),
    ], { maxChunksPerFile: 2 });

    expect(packed.decisions).toContainEqual(expect.objectContaining({ action: "dropped", reason: "per-file chunk budget" }));
  });
});
