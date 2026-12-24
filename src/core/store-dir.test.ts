import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SqliteStore } from "./sqlite-store";
import { ensureStoreDir } from "./store-dir";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-store-dir-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

describe("ensureStoreDir", () => {
  it("leaves git with the files a team commits, and none of the data", async () => {
    git("init", "-q");
    const dir = path.join(root, ".open-context");
    const store = new SqliteStore(dir, 8, { keywordOnly: "explicit" });
    await store.initialize();
    try {
      for (const f of ["config.json", "policy.json", "policy.lock", "memories.json"]) fs.writeFileSync(path.join(dir, f), "{}");
      fs.mkdirSync(path.join(dir, "sessions"));
      fs.writeFileSync(path.join(dir, "sessions", "config.json"), "{}");
      const seen = git("status", "--porcelain", "-uall").trim().split("\n").map(l => l.slice(3)).sort();
      expect(seen).toEqual([".gitignore", "config.json", "policy.json", "policy.lock"].map(f => `.open-context/${f}`));
    } finally {
      store.close();
    }
  });

  it("covers a folder that already existed, and never changes the user's own file", () => {
    const dir = path.join(root, ".open-context");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "config.json"), "{}");
    ensureStoreDir(dir);
    expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toMatch(/^\*$/m);

    fs.writeFileSync(path.join(dir, ".gitignore"), "mine\n");
    ensureStoreDir(dir);
    expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("mine\n");
  });

  it("adds nothing to a custom store folder, which may hold the user's files", () => {
    const dir = path.join(root, "shared", "index");
    ensureStoreDir(dir);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
