import * as path from "path";
import { OpenContext } from "../../../src/core/context";
import { createEmbeddingProvider } from "../../../src/core/embedder";
import type { EmbeddingConfig, OpenContextConfig } from "../../../src/core/types";
import type { KeptIndex, KeywordReason } from "../shared/embedding-messages";

/** Joined, as in the core's embedder, so esbuild leaves the import for run time:
 *  the package is optional and no VSIX contains it. */
const TRANSFORMERS = ["@huggingface", "transformers"].join("/");

/**
 * Whether `local` embeddings work here, by using them once: undefined when they
 * do. Without the package every file would fail to embed and every search would
 * throw, so the caller falls back to keywords instead. The package is found
 * only in a node_modules folder above the extension's own, e.g. in the home
 * folder; the first successful call downloads the model.
 */
export async function checkLocalEmbeddings(
    embedding: EmbeddingConfig,
    load: () => Promise<unknown> = () => import(TRANSFORMERS),
): Promise<KeywordReason | undefined> {
    try {
        await load();
    } catch (err: any) {
        // The same code covers a broken install, where one of the package's own
        // dependencies is what is missing.
        if (err?.code === "ERR_MODULE_NOT_FOUND" && String(err.message).includes(`'${TRANSFORMERS}'`)) return { kind: "local-missing" };
        return { kind: "local-failed", error: firstLine(err) };
    }
    try {
        await createEmbeddingProvider(embedding).embed(["ready"]);
        return undefined;
    } catch (err) {
        // The core's own words for a gated model end in an `oce` command.
        const error = /gated on Hugging Face/.test(String(err))
            ? `the model ${embedding.model} is gated on Hugging Face. Set openContext.embedding.model to all-MiniLM-L6-v2, or get access and set HF_TOKEN`
            : firstLine(err);
        return { kind: "local-failed", error };
    }
}

function firstLine(err: unknown): string {
    return (err instanceof Error ? err.message : String(err)).split("\n")[0];
}

/**
 * Opens the index for `config`. When keyword search is only a fallback and the
 * folder already has a semantic index (built by the `oce` CLI, or with a key
 * that is no longer set), the core refuses to open it: that would throw paid
 * embeddings away. Search still has to work, so keep that index untouched and
 * use a keyword index next to it.
 */
export async function openIndex(config: OpenContextConfig): Promise<{ ctx: OpenContext; kept?: KeptIndex }> {
    try {
        return { ctx: await OpenContext.create(config) };
    } catch (err) {
        if (!(err instanceof Error) || err.name !== "KeywordFallbackRefusedError") throw err;
    }
    const kept = await readKeptIndex(config);
    const storePath = path.join(config.storePath || path.join(config.workspaceRoot, ".open-context"), "keyword");
    return { ctx: await OpenContext.create({ ...config, storePath }), kept };
}

/** What built the semantic index, read without changing it. */
async function readKeptIndex(config: OpenContextConfig): Promise<KeptIndex> {
    const ctx = await OpenContext.create({ ...config, readOnly: true });
    try {
        const builtWith = ctx.getStore().getMetaValue("embedding_model");
        return builtWith ? { builtWith } : {};
    } finally {
        ctx.close();
    }
}
