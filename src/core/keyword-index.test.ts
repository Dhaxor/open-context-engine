import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { keywordDirectory, keywordIndexFor, type ActiveIndex } from "./keyword-index";

describe("separate keyword index", () => {
  let dir: string;
  let config: ActiveIndex;
  const vector = { hasVectors: true, populated: true };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-index-choice-"));
    config = {
      workspaceRoot: dir,
      embedding: { provider: "none", model: "none", dimension: 0, batchSize: 1 },
      keywordOnly: "fallback",
    };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("uses the existing root for an empty workspace, prior keyword index or explicit replacement", () => {
    expect(keywordIndexFor(config, null)).toBe(config);
    expect(keywordIndexFor(config, { ...vector, hasVectors: false })).toBe(config);
    const chosen = { ...config, keywordOnly: "explicit" as const };
    expect(keywordIndexFor(chosen, vector)).toBe(chosen);
    const local = { ...config, embedding: { ...config.embedding, provider: "local" as const } };
    expect(keywordIndexFor(local, vector)).toBe(local);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("never nests side indexes and keeps the original store for memory and audit data", () => {
    for (const storePath of [undefined, path.join(dir, "custom")]) {
      const root = storePath || path.join(dir, ".open-context");
      const active = keywordIndexFor({ ...config, storePath }, { ...vector, populated: false });
      expect(active.primaryStore).toBe(root);
      expect(active.storePath).toBe(path.join(root, "keyword"));
      expect(keywordIndexFor(active, vector)).toBe(active);
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("declines a linked keyword directory before creating a database", () => {
    const target = path.join(dir, "files");
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(dir, "keyword"), "junction");
    expect(() => keywordDirectory(dir)).toThrow(/linked/);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it.each(["context.db", "context.db-shm", "context.db-wal", "context.db-journal"])(
    "never opens a linked %s",
    (name) => {
      const target = path.join(dir, "keep");
      fs.mkdirSync(path.join(dir, "keyword"));
      fs.writeFileSync(target, "original");
      fs.linkSync(target, path.join(dir, "keyword", name));
      expect(() => keywordDirectory(dir)).toThrow(/linked/);
      expect(fs.readFileSync(target, "utf8")).toBe("original");
    },
  );
});
