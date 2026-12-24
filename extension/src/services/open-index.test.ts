import { describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OpenContext } from "../../../src/core/context";
import type { OpenContextConfig } from "../../../src/core/types";
import { checkLocalEmbeddings, openIndex } from "./open-index";

const local = { provider: "local", model: "Xenova/all-MiniLM-L6-v2", dimension: 384, batchSize: 16 } as OpenContextConfig["embedding"];

describe("checkLocalEmbeddings", () => {
  it("tells a missing package from a broken one", async () => {
    // Node's own error for an import that resolves nowhere, as in a VSIX.
    const missing = Object.assign(new Error("Cannot find package '@huggingface/transformers' imported from /ext/dist/extension.js"), { code: "ERR_MODULE_NOT_FOUND" });
    expect(await checkLocalEmbeddings(local, async () => { throw missing; })).toEqual({ kind: "local-missing" });

    const broken = Object.assign(new Error("Cannot find package 'onnxruntime-node' imported from /home/me/node_modules/@huggingface/transformers/dist/transformers.node.mjs"), { code: "ERR_MODULE_NOT_FOUND" });
    expect(await checkLocalEmbeddings(local, async () => { throw broken; })).toMatchObject({ kind: "local-failed", error: expect.stringContaining("onnxruntime-node") });
  });
});

describe("openIndex", () => {
  const config = (workspaceRoot: string, extra: Partial<OpenContextConfig> = {}): OpenContextConfig => ({
    workspaceRoot, policy: false, parallelism: false,
    embedding: { provider: "voyage", model: "voyage-code-3", dimension: 8, batchSize: 8 } as OpenContextConfig["embedding"],
    ...extra,
  });
  const embedder = () => ({ embed: vi.fn(async (texts: string[]) => texts.map(t => Array.from({ length: 8 }, (_, i) => (t.length % (i + 2)) + 1))), getDimension: () => 8, getModel: () => "voyage-code-3" });

  it("searches a keyword index next to a semantic one it can't use, and leaves that one intact", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-open-"));
    fs.writeFileSync(path.join(root, "billing.ts"), "export function chargeInvoice(customer: string) {\n  return customer;\n}\n");

    const semantic = await OpenContext.create(config(root, { embedder: embedder() }));
    await semantic.incrementalIndex();
    const chunks = semantic.getStatus().totalChunks;
    expect(chunks).toBeGreaterThan(0);
    semantic.close();

    const { ctx, kept } = await openIndex(config(root, { keywordOnly: "fallback" }));
    expect(kept).toEqual({ builtWith: "voyage:voyage-code-3" });
    await ctx.incrementalIndex();
    expect((await ctx.searchRaw("chargeInvoice")).map(r => r.chunk.path)).toContain("billing.ts");
    ctx.close();

    const later = embedder();
    const reopened = await OpenContext.create(config(root, { embedder: later }));
    expect(reopened.getStatus()).toMatchObject({ searchMode: "hybrid", totalChunks: chunks });
    expect((await reopened.incrementalIndex()).alreadyIndexed).toEqual(["billing.ts"]);
    expect(later.embed).not.toHaveBeenCalled(); // nothing to pay for again
    reopened.close();
  }, 60_000);

  it("uses the folder's own index when there is nothing to protect", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-open-"));
    const { ctx, kept } = await openIndex(config(root, { keywordOnly: "fallback" }));
    expect(kept).toBeUndefined();
    expect(ctx.getStorePath()).toBe(path.join(root, ".open-context"));
    ctx.close();
  });
});
