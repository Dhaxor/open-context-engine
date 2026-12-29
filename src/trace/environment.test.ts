import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  environmentRecord,
  environmentId,
  parseEnvironment,
  saveEnvironment,
  loadEnvironment,
  environmentDiff,
  requireEnvironment,
} from "./environment";
describe("reproducible environments", () => {
  it("does not run scripts, copy secrets, disclose paths or replace existing files", () => {
    const root = mkdtempSync(join(tmpdir(), "trace-env-"));
    try {
      const name = join(root, "package.json");
      writeFileSync(name, JSON.stringify({ privateField: "SENSITIVE", scripts: { prepare: "exit 1" } }));
      writeFileSync(join(root, ".env"), "SENSITIVE");
      const baseline = environmentRecord(root),
        record = join(root, "receipt.json");
      saveEnvironment(record, baseline);
      expect(loadEnvironment(record)).toEqual(baseline);
      expect(JSON.stringify(baseline)).not.toContain(root);
      expect(JSON.stringify(baseline)).not.toContain("SENSITIVE");
      expect(environmentRecord(root, () => false).files).toEqual([]);
      expect(() => saveEnvironment(record, baseline)).toThrow();
      expect(() => requireEnvironment(root, baseline)).not.toThrow();
      writeFileSync(name, "{}");
      writeFileSync(join(root, "pnpm-lock.yaml"), "lock");
      expect(environmentDiff(baseline, environmentRecord(root))).toEqual([
        "package.json changed",
        "pnpm-lock.yaml added",
      ]);
      expect(() => requireEnvironment(root, baseline)).toThrow(/package.json/);
      expect(environmentId(baseline)).not.toEqual(environmentId(environmentRecord(root)));
      linkSync(name, join(root, "link.json"));
      expect(() => environmentRecord(root)).toThrow(/regular/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("rejects arbitrary filenames, duplicate entries, unknown fields and untrusted versions", () => {
    const data = environmentRecord(process.cwd());
    const item = { path: "go.mod", digest: "d".repeat(64) };
    for (const record of [
      { ...data, extra: "here" },
      { ...data, files: [item, item] },
      { ...data, files: [{ ...item, path: "../.env" }] },
      { ...data, runtime: { ...data.runtime, node: "unknown\nother" } },
    ]) {
      expect(() => parseEnvironment(record)).toThrow(/Invalid/);
    }
    expect(environmentDiff({ ...data, runtime: { ...data.runtime, node: "1.0.0" } }, data)[0]).toMatch(
      /node expects/,
    );
  });
});
