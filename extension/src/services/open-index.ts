import * as path from "path";
import { keywordDirectory } from "../../../src/core/keyword-index";
import { OpenContext } from "../../../src/core/context";
import { createEmbeddingProvider } from "../../../src/core/embedder";
import { ollamaServer } from "../../../src/core/ollama";
import { SqliteStore, readStoreIdentity } from "../../../src/core/sqlite-store";
import { EMBEDDING_MODELS, type EmbeddingConfig, type OpenContextConfig } from "../../../src/core/types";
import type { KeptIndex, KeywordReason } from "../shared/embedding-messages";
import { embeddingConfigFor, embeddingModelSetting } from "../shared/model-settings";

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

/**
 * Whether Ollama can embed with this model, by using it once: undefined when it
 * can. Asked for before the index is opened for Ollama, because that clears a
 * keyword index, and without the model nothing would come in its place. Not
 * through the embedder, whose retries would keep every search waiting.
 */
export async function checkOllama({ model, dimension }: EmbeddingConfig): Promise<KeywordReason | undefined> {
    let response: Response, body: string;
    try {
        response = await fetch(`${ollamaServer()}/api/embed`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model, input: ["ready"] }),
            // Loading the model for the first time takes a while.
            signal: AbortSignal.timeout(60_000),
        });
        body = await response.text();
    } catch {
        return { kind: "ollama-off", model };
    }
    if (response.status === 404 && /model/i.test(body)) return { kind: "ollama-no-model", model };
    if (!response.ok) return { kind: "ollama-failed", model, error: `HTTP ${response.status}: ${firstLine(body).slice(0, 200)}` };
    let size: number | undefined;
    try { size = JSON.parse(body).embeddings[0].length; } catch { /* not an answer from Ollama */ }
    if (size && (!dimension || size === dimension)) return undefined;
    return { kind: "ollama-failed", model, error: size ? `${model} makes vectors of ${size} numbers, not the ${dimension} expected of it` : "the answer had no vector in it" };
}

function firstLine(err: unknown): string {
    return (err instanceof Error ? err.message : String(err)).split("\n")[0];
}

/**
 * Opens the index for `config`. When keyword search is only a fallback and the
 * folder already has a semantic index (built by the `oce` CLI, or with a key
 * that is no longer set), the core refuses to open it: that would throw paid
 * embeddings away. The core also refuses while another process is building the
 * index with other settings. Search still has to work, so keep that index
 * untouched and use a keyword index next to it. `keep`: do that whenever opening
 * the index would clear it, also when nothing is in it yet.
 */
export async function openIndex(config: OpenContextConfig, keep = false, waitingForReplacement = false): Promise<{ ctx: OpenContext; kept?: KeptIndex }> {
    if (!waitingForReplacement && (!keep || await opensUnchanged(config))) {
        try {
            return { ctx: await OpenContext.create(config) };
        } catch (err) {
            if (!(err instanceof Error) || !["KeywordFallbackRefusedError", "IndexBusyError"].includes(err.name)) throw err;
        }
    }
    const kept = await readKeptIndex(config);
    const storePath = keywordDirectory(storeDirOf(config));
    return { ctx: await OpenContext.create({ ...config, keywordOnly: "fallback", storePath }), kept };
}

/** What built the semantic index and what opens it, read without changing it. */
async function readKeptIndex(config: OpenContextConfig): Promise<KeptIndex | undefined> {
    const { provider, model, dimension, hasVectors = true } = readStoreIdentity(storeDirOf(config)) ?? {};
    if (!hasVectors) return undefined; // a keyword index in the format of another version
    const fits = provider && model
        ? [{ provider, model: embeddingModelSetting(model) }]
        : Object.entries(EMBEDDING_MODELS).filter(([, m]) => m.dimension === dimension).map(([key, m]) => ({ provider: m.provider, model: key }));
    const kept: KeptIndex = provider ? { builtWith: `${provider}:${model}` } : {};
    for (const settings of fits) {
        const embedding = embeddingConfigFor(settings.provider, settings.model);
        if (await opensUnchanged({ ...config, embedding, keywordOnly: undefined })) return { ...kept, opensWith: settings };
    }
    return kept;
}

/** Whether this folder has a semantic index that opening with `embedding` leaves alone. */
export async function opensAsItIs(config: Pick<OpenContextConfig, "workspaceRoot" | "storePath">, embedding: EmbeddingConfig): Promise<boolean> {
    const existing = readStoreIdentity(storeDirOf(config));
    return !!existing?.populated && existing.hasVectors && opensUnchanged({ ...config, embedding });
}

/** Whether opening the index with these settings clears nothing, not even an empty index of another kind. */
export async function opensUnchanged(config: Pick<OpenContextConfig, "workspaceRoot" | "storePath" | "embedding" | "keywordOnly">): Promise<boolean> {
    const { embedding, keywordOnly } = config;
    const existing = readStoreIdentity(storeDirOf(config));
    if (!existing) return true;
    if (existing.hasVectors !== (!keywordOnly && SqliteStore.sqliteVecResolvable())) return false;
    const store = new SqliteStore(storeDirOf(config), embedding.dimension || existing.dimension || 0, {
        embeddingModel: `${embedding.provider}:${embedding.model}`, readOnly: true, ...(keywordOnly ? { keywordOnly } : {}),
    });
    try {
        await store.initialize();
        return store.getStaleReason() === null;
    } catch {
        return false;
    } finally {
        store.close();
    }
}

export function storeDirOf(config: Pick<OpenContextConfig, "workspaceRoot" | "storePath">): string {
    return config.storePath || path.join(config.workspaceRoot, ".open-context");
}
