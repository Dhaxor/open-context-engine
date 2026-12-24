import { CHAT_MODELS } from "./chat-models";
import { esc } from "./webview/render";

export interface ModelKeysFormOptions {
  $: (id: string) => HTMLElement | null;
  post: (m: unknown) => void;
  notice: (text: string) => void;
  /** Root element containing provider pills (defaults to document). */
  root?: ParentNode;
  /** Show the Close button in the actions row. */
  showCancel?: boolean;
  /** Called after a successful save. */
  onSaved?: () => void;
}

export interface ModelKeysFormController {
  applyConfig: (m: Record<string, unknown>) => void;
  rebuildModels: () => void;
}

export function wireModelKeysForm(opts: ModelKeysFormOptions): ModelKeysFormController {
  const root = opts.root ?? document;
  const modelSel = opts.$("modelSel") as HTMLSelectElement | null;
  const modelCustom = opts.$("modelCustom") as HTMLInputElement | null;
  const baseUrl = opts.$("baseUrl") as HTMLInputElement | null;
  const apiKey = opts.$("apiKey") as HTMLInputElement | null;
  const keyStatus = opts.$("keyStatus");
  const tavilyKey = opts.$("tavilyKey") as HTMLInputElement | null;
  const tavilyStatus = opts.$("tavilyStatus");
  const embeddingKey = opts.$("embeddingKey") as HTMLInputElement | null;
  const embeddingStatus = opts.$("embeddingStatus");
  const embeddingMeta = opts.$("embeddingMeta");
  const modelSelRow = opts.$("modelSelRow");
  const modelCustomRow = opts.$("modelCustomRow");
  const baseUrlRow = opts.$("baseUrlRow");
  const baseUrlHint = opts.$("baseUrlHint");
  const saveBtn = opts.$("saveCfg");
  const cancelBtn = opts.$("settingsCancel");
  const providerPills = root.querySelector("#providerPills");

  let uiProvider = "openai";
  let uiHasKey: Record<string, boolean> = {};
  let uiHasTavily = false;
  let uiHasEmbedding = false;
  let uiEmbeddingProvider = "voyage";
  // The chat selection as last loaded, so Save writes llm.* only when it changed.
  let savedProvider = "";
  let savedModel = "";

  /** The embedding key belongs to whichever provider is selected in settings. */
  function embeddingKeyHint(): string {
    if (uiEmbeddingProvider === "openai") return "OpenAI key (sk-…)";
    if (uiEmbeddingProvider === "voyage") return "Voyage key (pa-…)";
    return `Not needed for ${uiEmbeddingProvider}`;
  }

  if (cancelBtn) cancelBtn.hidden = opts.showCancel === false;

  function rebuildModels() {
    if (!modelSel || uiProvider === "custom") return;
    modelSel.innerHTML = (CHAT_MODELS[uiProvider] || []).map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("");
  }

  function updateKeyStatus() {
    const has = !!uiHasKey[uiProvider];
    if (keyStatus) {
      keyStatus.className = "key-status " + (has ? "set" : "unset");
      keyStatus.textContent = has ? "set" : "not set";
    }
    if (apiKey) {
      apiKey.placeholder = has ? "•••••• (blank = keep)" : (uiProvider === "custom" ? "API key (stored securely)" : "sk-… (stored securely)");
      apiKey.value = "";
    }
    if (tavilyStatus) {
      tavilyStatus.className = "key-status " + (uiHasTavily ? "set" : "unset");
      tavilyStatus.textContent = uiHasTavily ? "set" : "not set";
    }
    if (tavilyKey) {
      tavilyKey.placeholder = uiHasTavily ? "•••••• (blank = keep)" : "tvly-… (web search)";
      tavilyKey.value = "";
    }
    if (embeddingStatus) {
      embeddingStatus.className = "key-status " + (uiHasEmbedding ? "set" : "unset");
      embeddingStatus.textContent = uiHasEmbedding ? "set" : "not set";
    }
    if (embeddingKey) {
      embeddingKey.placeholder = uiHasEmbedding ? "•••••• (blank = keep)" : embeddingKeyHint();
      embeddingKey.value = "";
    }
  }

  function setProviderUI(p: string) {
    uiProvider = p;
    const isCustom = p === "custom";
    providerPills?.querySelectorAll(".pill").forEach((b) => b.classList.toggle("active", (b as HTMLElement).dataset.provider === p));
    if (modelSelRow) modelSelRow.hidden = isCustom;
    if (modelCustomRow) modelCustomRow.hidden = !isCustom;
    if (baseUrlRow) baseUrlRow.hidden = !isCustom;
    if (baseUrlHint) baseUrlHint.hidden = !isCustom;
    if (!isCustom) rebuildModels();
    updateKeyStatus();
  }

  function applyConfig(m: Record<string, unknown>) {
    uiHasKey = (m.hasKey as Record<string, boolean>) || {};
    uiHasTavily = !!m.hasWebSearchKey;
    uiHasEmbedding = !!m.hasEmbeddingKey;
    uiEmbeddingProvider = String(m.embeddingProvider || "voyage");
    savedProvider = String(m.provider || "");
    savedModel = String(m.model || "");
    setProviderUI(String(m.provider || "openai"));
    if (m.provider === "custom") {
      if (modelCustom) modelCustom.value = String(m.model || "");
      if (baseUrl) baseUrl.value = String(m.baseUrl || "");
    } else if (m.model && modelSel) {
      modelSel.value = String(m.model);
      if (!modelSel.value) {
        const opt = document.createElement("option");
        opt.value = String(m.model);
        opt.textContent = String(m.model);
        modelSel.appendChild(opt);
        modelSel.value = String(m.model);
      }
    }
    if (embeddingMeta && (m.embeddingProvider || m.embeddingModel)) {
      embeddingMeta.textContent = "Current: " + (m.embeddingProvider || "—") + " · " + (m.embeddingModel || "—");
    }
    updateKeyStatus();
  }

  function save() {
    const isCustom = uiProvider === "custom";
    const model = isCustom ? (modelCustom?.value.trim() || "") : (modelSel?.value || "");
    if (!model) {
      opts.notice(isCustom ? "Enter a model ID" : "Select a model");
      return;
    }
    if (isCustom && !baseUrl?.value.trim()) {
      opts.notice("Enter a base URL for custom endpoints");
      return;
    }
    // Only when it changed: writing it anyway would pin llm.model in the
    // user's settings on a save that was only meant to store a key.
    const selection = uiProvider !== savedProvider || model !== savedModel ? { provider: uiProvider, model } : {};
    // The address goes with it: on its own it would be the old provider's.
    const address = isCustom ? { baseUrl: baseUrl!.value.trim() } : {};
    if (Object.keys({ ...selection, ...address }).length) opts.post({ type: "setLLMSelection", ...selection, ...address });
    if (apiKey?.value) {
      opts.post({ type: "saveLLMKey", provider: uiProvider, apiKey: apiKey.value });
      apiKey.value = "";
    }
    if (embeddingKey?.value) {
      opts.post({ type: "saveEmbeddingKey", apiKey: embeddingKey.value });
      embeddingKey.value = "";
    }
    if (tavilyKey?.value) {
      opts.post({ type: "setWebSearchKey", apiKey: tavilyKey.value });
      tavilyKey.value = "";
    }
    opts.notice("Saved " + uiProvider + " · " + model);
    opts.post({ type: "getConfig" });
    opts.onSaved?.();
  }

  providerPills?.addEventListener("click", (e) => {
    const t = (e.target as HTMLElement).closest(".pill") as HTMLElement | null;
    if (t?.dataset.provider) setProviderUI(t.dataset.provider);
  });
  modelSel?.addEventListener("change", () => { if (modelCustom) modelCustom.value = ""; });
  saveBtn?.addEventListener("click", save);

  rebuildModels();

  return { applyConfig, rebuildModels };
}
