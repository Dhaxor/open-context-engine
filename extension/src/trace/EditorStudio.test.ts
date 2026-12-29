import { afterEach, describe, it, expect, vi } from "vitest";
import * as path from "node:path";
import * as vscode from "vscode";
import { EditorStudio } from "./EditorStudio";
import type { TraceSession } from "../../../src/trace/session";
import type { SessionRegistry } from "../../../src/trace/registry";

const root = path.resolve("project");
function start() {
  let trusted = true;
  const studio = new EditorStudio(root, path.resolve("storage"), () => trusted);
  const session = {
    meta: () => ({ workspace: root, windowTokens: 4096 }),
    isRunning: () => false,
    workspaceTools: {
      paths: () => ["main.ts", "app.ts"],
      lookup: (q: string) => [{ path: "app.ts", title: q }],
      memory: () => [{ text: "Find users in profiles" }],
      sessions: () => [{ title: "User account" }],
      decisions: (file: string) => [file],
      document: () => {
        throw Error("File unavailable.");
      },
      previewScope: vi.fn((goal: string) => ({ goal })),
      coverage: () => [82],
      impact: (file: string) => ({ path: file, all: 2 }),
    },
  } as unknown as TraceSession;
  const registry = {
    list: () => [{ workspace: root }],
    busy: () => false,
    checkpointAction: vi.fn(() => ({ id: "fresh" })),
    reports: () => ({ reports: [] }),
  } as unknown as SessionRegistry;
  const run = (action: string, body: Record<string, unknown> = {}, signal = new AbortController().signal) =>
    studio.workspace(registry, session, { ...body, action }, signal);
  return {
    studio,
    registry,
    session,
    run,
    revoke: () => {
      trusted = false;
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("Editor Studio", () => {
  it("uses the same repository, indexed evidence and context window as the active VS Code session", async () => {
    const { run, session } = start();
    expect(await run("lookup", { query: "User" })).toMatchObject([
      {
        index: 0,
        workspace: root,
        sessions: [{ title: "User account" }],
        notes: [{ text: "Find users in profiles" }],
      },
    ]);
    expect(await run("impact", { file: "app.ts" })).toMatchObject({ all: 2, coverage: 82 });
    await run("scope", { goal: "Find payments", includeSource: "true" });
    expect(session.workspaceTools?.previewScope).toHaveBeenCalledWith(
      "Find payments",
      4096,
      false,
      expect.anything(),
    );
    await expect(run("document", { file: "../private" })).rejects.toThrow(/unavailable/);
    await expect(run("architectureLocation", { index: 1, file: "app.ts" })).rejects.toThrow(/unavailable/);
    await expect(run("paths", {}, AbortSignal.abort())).rejects.toThrow();
  });
  it("requires native confirmation for a fixed check and re-checks workspace trust on return", async () => {
    const { studio, revoke } = start();
    const popup = vi
      .spyOn(vscode.window, "showWarningMessage")
      .mockResolvedValue("Allow for this window" as any);
    expect(await studio.chooseCheck("npm test && echo x")).toBe(false);
    expect(popup).not.toHaveBeenCalled();
    const pending = studio.chooseCheck("npm test");
    revoke();
    expect(await pending).toBe(false);
    expect(await studio.chooseCheck("npm test")).toBe(false);
    const fresh = start().studio;
    expect(await fresh.chooseCheck("npm test")).toBe(true);
    expect(await fresh.chooseCheck("node --test")).toBe(false);
    expect(popup).toHaveBeenCalledTimes(2);
  });
  it("blocks arbitrary server capabilities, unsupported checkpoint actions and revoked views", async () => {
    const { run, revoke, registry } = start();
    for (const action of [
      "terminal",
      "accounts",
      "github",
      "save",
      "modelTransfer",
      "shell",
      "issue-comments",
    ])
      await expect(run(action)).rejects.toThrow(/unavailable/);
    await expect(run("timeline", { op: "restore", to: "hash" })).rejects.toThrow(/checkpoint/);
    expect(await run("timeline", { op: "diff", to: "hash" })).toEqual({ id: "fresh" });
    expect(registry.checkpointAction).toHaveBeenCalledOnce();
    revoke();
    await expect(run("paths")).rejects.toThrow(/trusted/);
  });
  it("refuses verification, branching and merging behind an unsaved document in a worktree", async () => {
    const { studio, registry, run } = start();
    const docs = vscode.workspace.textDocuments as vscode.TextDocument[];
    const doc = { isDirty: true, uri: { fsPath: root + "-peer/app.ts" } };
    docs.push(doc as unknown as vscode.TextDocument);
    try {
      studio.assertSaved(registry);
      doc.uri.fsPath = path.join(root, "lib", "file.ts");
      expect(() => studio.assertSaved(registry)).toThrow(/Save/);
      await expect(run("timeline", { op: "branch", to: "hash" })).rejects.toThrow(/Save/);
      expect(registry.checkpointAction).not.toHaveBeenCalled();
      doc.isDirty = false;
      studio.assertSaved(registry);
    } finally {
      docs.pop();
    }
  });
});
