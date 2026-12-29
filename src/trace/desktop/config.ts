/**
 * Config resolution for the desktop shell.
 *
 * The CLI's resolver lives inside src/cli/index.ts and is wired to commander
 * flags. The desktop app has no flags — it has a workspace and whatever the
 * user already configured — so this reads the same sources in the same
 * precedence order (env, then user config, then workspace config, then
 * defaults) without pulling the CLI's argument parsing into an Electron
 * process.
 */

import { DEFAULT_MODEL_FOR_PROVIDER, OpenContextConfig, findEmbeddingModel } from "../../core/types";
import { savedInference } from "../../core/inference-policy";
import { defaultStorePath } from "../../core/context";
import { readStoreIdentity } from "../../core/sqlite-store";
import { loadFileConfig } from "../../cli/config-file";

/** Defer to the normal resolver when a provider or OpenAI key is configured.
 * Otherwise the desktop can open locally before a model has been installed. */
export function desktopProvider(workspace: string, env: NodeJS.ProcessEnv = process.env): "ollama" | undefined {
  const { config } = loadFileConfig(workspace, { env });
  return savedInference() || config.llm?.provider || env.OPENAI_API_KEY?.trim() ? undefined : "ollama";
}

export interface DesktopConfigOptions {
  workspace?: string;
  /** Overrides, for tests and for a future settings pane. */
  provider?: OpenContextConfig["embedding"]["provider"];
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
}

export function resolveDesktopConfig(opts: DesktopConfigOptions = {}): OpenContextConfig {
  const env = opts.env ?? process.env;
  const workspace = opts.workspace || process.cwd();
  const { config: file, baseUrl: fileBaseUrl, model: fileModel } = loadFileConfig(workspace, { env });

  const chosen = (opts.provider || env.OCE_EMBEDDING_PROVIDER || file.embedding?.provider)?.toLowerCase();
  const savedModel = opts.model || fileModel("embedding", chosen);
  // Nothing chosen: use the index the way it was built, as the CLI does. The
  // default below would clear an index built with anything else.
  const existing = chosen || savedModel ? null : readStoreIdentity(file.storePath || defaultStorePath(workspace));
  const recorded = existing?.populated ? existing : null;
  const provider = (chosen || recorded?.provider || (recorded?.keywordOnly ? "none" : "voyage")) as OpenContextConfig["embedding"]["provider"];

  const modelKey = savedModel || recorded?.model || DEFAULT_MODEL_FOR_PROVIDER[provider] || "voyage-code-3";
  const info = findEmbeddingModel(modelKey);

  let apiKey = opts.apiKey;
  let baseUrl = opts.baseUrl || (provider === "ollama" ? env.OLLAMA_BASE_URL : undefined);
  if (!baseUrl && ["openai", "voyage", "ollama"].includes(provider)) {
    baseUrl = fileBaseUrl("embedding", provider);
  }
  if (provider === "openai") apiKey = apiKey || env.OPENAI_API_KEY || env.OCE_EMBEDDING_API_KEY;
  else if (provider === "voyage") apiKey = apiKey || env.VOYAGE_API_KEY || env.OCE_EMBEDDING_API_KEY;
  else if (provider === "ollama") baseUrl = baseUrl || "http://localhost:11434";

  // The same rule as the CLI: nothing chosen and no key for the default means
  // keyword-only search that works now, not an app that cannot index. The store
  // refuses the fallback if it would cost an existing vector index, which also
  // covers an index recorded as built with a provider whose key is missing.
  const keywordOnly = provider === "none"
    ? recorded?.keywordOnly ?? "explicit" as const
    : !chosen && !apiKey && (provider === "voyage" || provider === "openai") ? "fallback" as const : undefined;

  return {
    workspaceRoot: workspace,
    ...(keywordOnly ? { keywordOnly } : {}),
    embedding: {
      provider,
      // The registry may map a short key to a fully-qualified id; unknown keys
      // pass through so a custom model name still works.
      model: info?.model ?? modelKey,
      apiKey,
      baseUrl,
      dimension: info?.dimension ?? recorded?.dimension ?? 1024,
      batchSize: info?.batchSize ?? 32,
    },
    storePath: file.storePath,
    // Opening the app is not a request to rebuild an index.
    onMismatch: "refuse",
    maxFileSize: file.maxFileSize,
    chunkSize: file.chunkSize,
    chunkOverlap: file.chunkOverlap,
    ...(file.search && (file.search.topK !== undefined || file.search.minScore !== undefined)
      ? {
        search: {
          ...(file.search.topK !== undefined ? { topK: file.search.topK } : {}),
          ...(file.search.minScore !== undefined ? { minScore: file.search.minScore } : {}),
        },
      }
      : {}),
    embedCache: file.embedCache ?? true,
  };
}
