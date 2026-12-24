import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { applyRecencyBoost, getFileRecencyScores, RecencyScores } from "./git-recency";

describe("getFileRecencyScores", () => {
  let dir: string;
  const git = (args: string[], env: Record<string, string> = {}) =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, stdio: "pipe", env: { ...process.env, ...env } });
  const commit = (file: string, daysAgo: number) => {
    const date = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    fs.writeFileSync(path.join(dir, file), file);
    git(["add", file]);
    git(["commit", "-q", "-m", file], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  };

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-recency-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("scores files committed inside the window, newer ones higher", () => {
    git(["init", "-q"]);
    commit("old.ts", 90);
    commit("month.ts", 20);
    commit("today.ts", 0);
    const { scores } = getFileRecencyScores(dir);
    expect([...scores.keys()].sort()).toEqual(["month.ts", "today.ts"]);
    expect(scores.get("today.ts")!).toBeGreaterThan(scores.get("month.ts")!);
    expect(getFileRecencyScores(dir, 365).scores.has("old.ts")).toBe(true);
  });

  it("returns nothing outside a git repository", () => {
    expect(getFileRecencyScores(dir).scores.size).toBe(0);
  });

  // This is a library entry point, so a plain JS caller can pass any string.
  // `&` separates commands in both sh and cmd.exe.
  it("never hands the window to a shell", () => {
    getFileRecencyScores(dir, '1" & echo ran> injected.txt & echo "' as unknown as number);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("applyRecencyBoost", () => {
  const makeResult = (path: string, score: number) => ({
    chunk: { id: path, path, startLine: 1, endLine: 10, contents: "test" },
    score,
  });

  it("boosts results from recently-modified files", () => {
    const results = [
      makeResult("old-file.ts", 1.0),
      makeResult("recent-file.ts", 0.9),
    ];
    const recency: RecencyScores = {
      scores: new Map([["recent-file.ts", 0.95], ["old-file.ts", 0.1]]),
      computedAt: Date.now(),
    };
    const boosted = applyRecencyBoost(results, recency, 0.5);
    expect(boosted[0].chunk.path).toBe("recent-file.ts");
  });

  it("returns original order when no recency data", () => {
    const results = [
      makeResult("a.ts", 1.0),
      makeResult("b.ts", 0.5),
    ];
    const recency: RecencyScores = { scores: new Map(), computedAt: Date.now() };
    const boosted = applyRecencyBoost(results, recency, 0.5);
    expect(boosted[0].chunk.path).toBe("a.ts");
  });

  it("respects weight parameter", () => {
    const results = [makeResult("file.ts", 1.0)];
    const recency: RecencyScores = {
      scores: new Map([["file.ts", 1.0]]),
      computedAt: Date.now(),
    };
    const boosted03 = applyRecencyBoost(results, recency, 0.3);
    const boosted09 = applyRecencyBoost(results, recency, 0.9);
    expect(boosted09[0].score).toBeGreaterThan(boosted03[0].score);
  });

  it("does not penalize files not in recency data", () => {
    const results = [makeResult("unknown.ts", 1.0)];
    const recency: RecencyScores = {
      scores: new Map([["other.ts", 1.0]]),
      computedAt: Date.now(),
    };
    const boosted = applyRecencyBoost(results, recency, 0.5);
    expect(boosted[0].score).toBe(1.0);
  });
});
