import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { parseEvalCases } from "./runner";

/**
 * A gold case whose file was renamed or deleted can never be answered, but the
 * eval has no way to say so: it scores a miss and reads as a retrieval
 * regression. The extension's agent rewrite did that to four cases at once.
 *
 * Covers every set directly under eval/. The ones in eval/external/ point into
 * other repositories, which are not checked out here.
 */
const ROOT = path.join(__dirname, "..", "..");
const EVAL_DIR = path.join(ROOT, "eval");
const GOLD_SETS = fs.readdirSync(EVAL_DIR).filter(f => f.endsWith(".eval.json"));

function isFile(relPath: string): boolean {
  return fs.statSync(path.join(ROOT, relPath), { throwIfNoEntry: false })?.isFile() ?? false;
}

describe("gold sets for this repo", () => {
  it("include the set the nightly eval scores", () => {
    expect(GOLD_SETS).toContain("oce.eval.json");
  });

  it.each(GOLD_SETS)("%s only expects files that exist", (name) => {
    const cases = parseEvalCases(JSON.parse(fs.readFileSync(path.join(EVAL_DIR, name), "utf8")));
    const missing = cases.flatMap(c => c.expectedPaths.filter(p => !isFile(p)).map(p => `${c.id} -> ${p}`));
    // When this fails, find where the behaviour the query asks about lives now.
    // Do not pick whichever file the search happens to return for it.
    expect(missing).toEqual([]);
  });
});
