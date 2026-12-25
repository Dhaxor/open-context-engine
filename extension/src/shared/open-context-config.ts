import * as vscode from "vscode";
import { ContextService } from "../services/ContextService";
import { noEmbeddingKeyNeeded, takesEmbeddingKey } from "./embedding-messages";
import { defaultModelFor, resolveEmbeddingModel, resolveLLMModel, userSetting } from "./model-settings";

export { defaultModelFor, resolveEmbeddingModel, resolveLLMModel };

export interface OpenContextConfigPayload {
  type: "config";
  provider: string;
  model: string;
  baseUrl: string;
  hasKey: Record<string, boolean>;
  hasWebSearchKey: boolean;
  hasEmbeddingKey: boolean;
  embeddingProvider: string;
  embeddingModel: string;
  indexWorkspaceRoot: string;
}

export async function buildConfigPayload(): Promise<OpenContextConfigPayload> {
  const cfg = vscode.workspace.getConfiguration("openContext");
  const provider = cfg.get<string>("llm.provider", "openai");
  const model = resolveLLMModel(cfg, provider, ContextService.getInstance().getLLMSelection());
  const baseUrl = userSetting(cfg, "llm.baseUrl") ?? "";
  const embeddingProvider = cfg.get<string>("embedding.provider", "voyage");
  const embeddingModel = resolveEmbeddingModel(cfg, embeddingProvider);
  const svc = ContextService.getInstance();
  const hasKey: Record<string, boolean> = {
    openai: await svc.hasLLMApiKey("openai"),
    anthropic: await svc.hasLLMApiKey("anthropic"),
    google: await svc.hasLLMApiKey("google"),
    custom: await svc.hasLLMApiKey("custom"),
  };
  return {
    type: "config",
    provider,
    model,
    baseUrl,
    hasKey,
    hasWebSearchKey: await svc.hasWebSearchApiKey(),
    hasEmbeddingKey: await svc.hasEmbeddingApiKey(),
    embeddingProvider,
    embeddingModel,
    indexWorkspaceRoot: svc.getIndexWorkspaceRoot(),
  };
}

export interface ConfigMessageHandlers {
  onModelChange?: () => void;
  onConfigSent?: () => Promise<void>;
}

interface ConfigMessage { type?: string; [k: string]: unknown }

let previous: Promise<unknown> = Promise.resolve();

/** Handle config-related webview messages. Returns true if handled. A save
 *  posts several at once; each waits for the one before. */
export function handleConfigMessage(msg: ConfigMessage, handlers?: ConfigMessageHandlers): Promise<boolean> {
  const handled = previous.then(() => handle(msg, handlers));
  previous = handled.catch(() => {});
  return handled;
}

async function handle(msg: ConfigMessage, handlers?: ConfigMessageHandlers): Promise<boolean> {
  const svc = ContextService.getInstance();
  switch (msg.type) {
    case "setLLMSelection":
      if (msg.provider && msg.model) {
        await svc.setLLMSelection(String(msg.provider), String(msg.model));
        handlers?.onModelChange?.();
      }
      // Last. With the old provider still selected, the user would be asked
      // whether that one's key may go to the new address.
      if (typeof msg.baseUrl === "string") {
        await svc.setLLMBaseUrl(msg.baseUrl);
        await handlers?.onConfigSent?.();
      }
      return true;
    case "saveLLMKey":
      if (typeof msg.apiKey === "string" && msg.provider) {
        await svc.setLLMApiKey(msg.apiKey, String(msg.provider));
        await handlers?.onConfigSent?.();
      }
      return true;
    case "saveEmbeddingKey":
      if (typeof msg.apiKey === "string") {
        const provider = vscode.workspace.getConfiguration("openContext").get<string>("embedding.provider", "voyage");
        if (takesEmbeddingKey(provider)) await svc.setEmbeddingApiKey(msg.apiKey);
        else void vscode.window.showWarningMessage(noEmbeddingKeyNeeded(provider));
        await handlers?.onConfigSent?.();
      }
      return true;
    case "setWebSearchKey":
      if (typeof msg.apiKey === "string") {
        await svc.setWebSearchApiKey(msg.apiKey);
        await handlers?.onConfigSent?.();
      }
      return true;
    case "getConfig":
      await handlers?.onConfigSent?.();
      return true;
    default:
      return false;
  }
}
