import { afterEach, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { buildIndex } from "./safe-index";
import { OpenContext } from "./context";
import type { OpenContextConfig } from "./types";
import { readStoreIdentity } from "./sqlite-store";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oce-safe-test-"));
  dirs.push(workspaceRoot);
  const storePath = path.join(workspaceRoot, ".open-context");
  fs.writeFileSync(path.join(workspaceRoot, "index.ts"), "export const saffron = 12;");
  const keyword: OpenContextConfig = {
    workspaceRoot, storePath, policy: false, onMismatch: "verify",
    embedding: { provider: "none", model: "none", dimension: 0, batchSize: 32 },
  };
  await buildIndex(keyword, false);
  const vector: OpenContextConfig = { ...keyword,
    embedding: { provider: "ollama", model: "test", dimension: 4, batchSize: 32 },
    embedder: { getModel: () => "test", getDimension: () => 4, embed: async texts => texts.map(() => [1,2,3,4]) },
  };
  return { keyword, vector, storePath };
}

it("retains searchable results on a failed provider switch", async () => {
  const { keyword, vector, storePath } = await fixture();
  let probe = true;
  vector.embedder!.embed = async () => {
    if (probe) { probe = false; return [[1,2,3,4]]; }
    throw new Error("offline");
  };
  await expect(buildIndex(vector, false)).rejects.toThrow(/existing index kept/i);
  expect(readStoreIdentity(storePath)).toMatchObject({ hasVectors: false, populated: true });
  const reader = await OpenContext.create({ ...keyword, onMismatch: "refuse" });
  try { expect(await reader.search("saffron")).toContain("saffron"); } finally { reader.close(); }
});

it("promotes a complete replacement and invalidates an old reader", async () => {
  const { keyword, vector, storePath } = await fixture();
  const reader = await OpenContext.create(keyword);
  try {
    await buildIndex(vector, true);
    expect(reader.getStore().wasReplaced()).toBe(true);
    expect(readStoreIdentity(storePath)).toMatchObject({ hasVectors: true, populated: true });
  } finally { reader.close(); }
  const active = await OpenContext.create({ ...vector, onMismatch: "refuse" });
  try { expect(await active.search("saffron")).toContain("saffron"); } finally { active.close(); }
  await buildIndex(keyword, false);
  expect(readStoreIdentity(storePath)).toMatchObject({ hasVectors: false, populated: true });
});

it("does not overwrite a concurrent writer", async () => {
  const { keyword, vector } = await fixture();
  let probe = true;
  vector.embedder!.embed = async texts => {
    if (!probe) await buildIndex(keyword, false);
    probe = false;
    return texts.map(() => [1,2,3,4]);
  };
  await expect(buildIndex(vector, false)).rejects.toThrow(/changed during/);
});

it("leaves the old vector model available if a same-dimension replacement is interrupted", async () => {
  const { vector, storePath } = await fixture();
  await buildIndex(vector, false);
  const replacement: OpenContextConfig = {
    ...vector,
    embedding: { ...vector.embedding, model: "replacement" },
    embedder: { ...vector.embedder!, getModel: () => "replacement" },
  };
  await expect(buildIndex(replacement, false, phase => {
    if (phase === "indexing") throw new Error("interrupted");
  })).rejects.toThrow(/interrupted/);
  expect(readStoreIdentity(storePath)).toMatchObject({ populated: true, model: "test" });
  const previous = await OpenContext.create({ ...vector, onMismatch: "refuse" });
  try { expect(await previous.search("saffron")).toContain("index.ts"); } finally { previous.close(); }
});

it("keeps a writer that claims the original store just before the version baseline", async () => {
  const { keyword, vector, storePath } = await fixture();
  const writer = await OpenContext.create(keyword);
  const proto = require("better-sqlite3").prototype;
  const pragma = proto.pragma;
  let started = false;
  try {
    proto.pragma = function (name: string, ...args: unknown[]) {
      if (!started && name === "data_version" && this.readonly && this.name === path.join(storePath, "context.db")) {
        started = true;
        writer.getStore().startRun();
      }
      return pragma.call(this, name, ...args);
    };
    await expect(buildIndex(vector, false)).rejects.toThrow(/being built/);
    expect(started).toBe(true);
    expect(readStoreIdentity(storePath)).toMatchObject({ populated: true, hasVectors: false, run: { pid: process.pid } });
  } finally {
    proto.pragma = pragma;
    if (started) writer.getStore().endRun();
    writer.close();
  }
});
