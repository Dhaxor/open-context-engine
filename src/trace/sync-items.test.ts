import { it, describe, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkspaceTools } from "./intelligence";
import { parseSyncItem, parseSyncPackage, syncRows, type SyncPackage } from "./sync-items";
import { initial } from "./layout-prefs";
import { maxFileBytes, seal, unseal, updateFile } from "./studio/sync-file";

const note = {
  kind: "memory",
  id: "beef0001-5000-4001-8eff-beef00000011",
  path: "a.ts",
  text: "Preserve existing bookmarks.",
  control: { category: "product", confidence: "confirmed", approved: true },
  revision: "a".repeat(64),
} as const;
const layout = { kind: "layout", body: { ...initial, name: "Focus", theme: "dark" } } as const;
const profile = {
  kind: "profile" as const,
  body: {
    format: "trace.profile/1" as const,
    name: "Verification",
    agent: "trace",
    budget: 2000,
    limit: 0,
    skills: [{ name: "First", text: "Exercise the API." }],
  },
};
const data: SyncPackage = {
  format: "trace.sync/1",
  project: "ledger",
  saved: 1,
  items: [note, layout, profile],
};
describe("device sync", () => {
  it("round trips the three supported data types with fresh encryption each time", async () => {
    const sample = "visible sample text for tests";
    const a = await seal(data, sample),
      b = await seal(data, sample);
    expect(a).not.toEqual(b);
    expect(new TextDecoder().decode(a)).not.toMatch(/Preserve|beef0001|ledger|First|sample/);
    expect(await unseal(a, sample)).toEqual(data);
    await expect(unseal(a, "different sample text")).rejects.toThrow(/unlock/);
    a[a.length - 1] ^= 1;
    await expect(unseal(a, sample)).rejects.toThrow(/unlock/);
    await expect(unseal(a.slice(0, 10), sample)).rejects.toThrow(/MiB/);
    await expect(unseal(new Uint8Array(maxFileBytes + 1), sample)).rejects.toThrow(/MiB/);
    await expect(seal(data, "short")).rejects.toThrow(/passphrase/);
  });
  it("refuses stale file writes while holding a writer and aborts on failure", async () => {
    const write = vi.fn(),
      abort = vi.fn(async () => {}),
      close = vi.fn(),
      createWritable = vi.fn(async () => ({ write, abort, close }));
    const selected = { getFile: async () => new File(["old"], "trace"), createWritable };
    const now = new TextEncoder().encode("old"),
      next = new TextEncoder().encode("new");
    await expect(updateFile(selected, next, next)).rejects.toThrow(/changed/);
    expect(createWritable).toHaveBeenCalledWith({ mode: "exclusive" });
    expect(write).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledTimes(1);
    await updateFile(selected, now, next);
    expect(write).toHaveBeenCalledWith(next);
    expect(close).toHaveBeenCalledOnce();
    write.mockRejectedValueOnce(new Error("Disk full"));
    await expect(updateFile(selected, now, next)).rejects.toThrow(/Disk full/);
    expect(abort).toHaveBeenCalledTimes(2);
  });
  it("classifies matching and conflicting records without choosing a side", () => {
    const remote = [
      layout,
      { ...note, text: "A second decision" },
      { ...layout, body: { ...layout.body, name: "New" } },
    ];
    expect(syncRows(data.items, remote).map((r) => r.status)).toEqual([
      "In sync",
      "Different",
      "File only",
      "Local only",
    ]);
    expect(() =>
      parseSyncPackage({ ...data, items: [layout, { ...layout, body: { ...layout.body, name: "FOCUS" } }] }),
    ).toThrow(/Duplicate/);
    expect(() => parseSyncPackage({ ...data, credentials: {} })).toThrow(/fields/);
    expect(() => parseSyncPackage({ ...data, format: "trace.sync/2" })).toThrow(/supported/);
  });
  it.each([
    { ...note, text: "password = example" },
    { ...note, path: "../src/a.ts" },
    { ...note, path: ".env" },
    { ...note, text: "run in /home/developer" },
    { ...note, text: "hello\u202e there" },
    { ...note, path: "C:\\some\\file.ts" },
    { ...note, control: { ...note.control, approved: false } },
    { ...note, control: { ...note.control, shell: "run" } },
    { ...layout, body: { ...layout.body, right: 10000 } },
    { ...layout, body: { ...layout.body, script: "run" } },
    { ...profile, body: { ...profile.body, command: "run" } },
    {
      ...profile,
      body: { ...profile.body, skills: [{ name: "Docs", text: "Contact hello@invalid.example" }] },
    },
    { kind: "approval" },
  ])("rejects unsafe item %#", (item) => expect(() => parseSyncItem(item)).toThrow());

  it("keeps stable identities and blocks changed sources, edits, local privacy changes and obsolete replacements", () => {
    const root = mkdtempSync(join(tmpdir(), "device-items-"));
    let ignored = false;
    const tools = new WorkspaceTools(
      {
        getIndexedPaths: () => ["a.ts"],
        getWorkspaceRoot: () => root,
        getPolicy: () => (ignored ? { ignore: ["*.ts"] } : undefined),
      } as any,
      {} as any,
      join(root, "store"),
    );
    try {
      writeFileSync(join(root, "a.ts"), "export const a=3;\n");
      const copy = { ...note, revision: tools.document("a.ts").revision };
      expect(() => tools.syncMemory(note)).toThrow(/Source/);
      ignored = true;
      expect(() => tools.syncMemory(copy)).toThrow(/permitted/);
      ignored = false;
      tools.syncMemory(copy);
      expect(tools.memory()[0]).toMatchObject({ id: copy.id, current: true });
      const next = { ...copy, text: "Keep notes too." };
      expect(() => tools.syncMemory(next)).toThrow(/changed or is private/);
      tools.syncMemory(next, copy);
      expect(() => tools.syncMemory(copy, copy)).toThrow(/changed or is private/);
      const revise = (text: string, approved = true) =>
        tools.changeNote("a.ts", text, undefined, note.id, tools.decisions("a.ts").version, {
          ...note.control,
          approved,
        });
      revise("Local edits");
      expect(() => tools.syncMemory(copy, next)).toThrow(/changed or is private/);
      revise(next.text, false);
      expect(() => tools.syncMemory(copy, next)).toThrow(/changed or is private/);
      expect(tools.notes()).toHaveLength(1);
      tools.changeNote("a.ts", undefined, copy.id);
      expect(() => tools.syncMemory(copy, next)).toThrow(/removed/);
      expect(tools.notes()).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
