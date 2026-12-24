import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { ContextService } from "../services/ContextService";
import { readAgentSettings } from "../trace/agent-settings";
import { wireModelKeysForm } from "./model-keys-form";
import { buildConfigPayload, handleConfigMessage } from "./open-context-config";

class FakeEl {
  hidden = false; textContent = ""; value = ""; innerHTML = ""; className = ""; placeholder = "";
  listeners: Record<string, (e?: unknown) => void> = {};
  addEventListener(type: string, cb: (e?: unknown) => void) { this.listeners[type] = cb; }
  querySelectorAll() { return []; }
}

const IDS = ["modelSel", "modelCustom", "baseUrl", "apiKey", "saveCfg"];
const real = vscode.workspace.getConfiguration;
let el: Record<string, FakeEl>;
let user: Record<string, unknown>;
let secrets: Map<string, string>;
/** What was written, in order, and what an open agent made of it each time. */
let written: string[];
let seen: string[];
let handled: Promise<unknown>[];

beforeEach(() => {
  vi.useFakeTimers();
  user = { "llm.provider": "openai", "llm.model": "gpt-5.4" };
  secrets = new Map([["openContext.llm.apiKey.openai", "openai-key"]]);
  written = []; seen = []; handled = [];
  vscode.window._messages.length = 0;
  vscode.window.state.focused = true;
  vscode.workspace._configListeners = [];
  vscode.workspace.getConfiguration = () => ({
    get: (k: string, d?: unknown) => user[k] ?? d,
    inspect: (k: string) => ({ key: k, globalValue: user[k] }),
    // As in VS Code: writing takes a while, and everyone hears of it.
    update: async (k: string, v: unknown) => {
      await new Promise(r => setTimeout(r, 20));
      user[k] = v;
      written.push(`${k}=${v}`);
      vscode.workspace._fireConfig(`openContext.${k}`);
    },
  });
  const state = new Map<string, unknown>();
  ContextService.getInstance().bindExtensionContext({
    secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } },
    globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
  } as any);
  vscode.workspace.onDidChangeConfiguration(() => {
    void readAgentSettings().then(s => { seen.push(`${s.provider} ${s.baseUrl} ${s.apiKey}`); }, err => { seen.push(err.message); });
  });
});
afterEach(() => { vi.useRealTimers(); vscode.workspace.getConfiguration = real; });

/** The form as the settings panel wires it: what it posts is not awaited. */
async function openForm() {
  el = Object.fromEntries(["providerPills", ...IDS].map(id => [id, new FakeEl()]));
  const form = wireModelKeysForm({
    $: id => (IDS.includes(id) ? el[id] : null) as any,
    root: { querySelector: () => el.providerPills } as any,
    post: m => { handled.push(handleConfigMessage(m as any)); },
    notice: () => {},
  });
  form.applyConfig({ ...(await buildConfigPayload()) });
}
const pick = (provider: string) => el.providerPills.listeners.click({ target: { closest: () => ({ dataset: { provider } }) } });
const settle = async () => { await vi.advanceTimersByTimeAsync(5000); await Promise.all(handled); };

it("sets up a custom endpoint without asking whether OpenAI's key may go there", async () => {
  await openForm();
  pick("custom");
  el.modelCustom.value = "my-model"; el.baseUrl.value = "https://my-server.test/v1"; el.apiKey.value = "custom-key";
  el.saveCfg.listeners.click();
  await settle();
  expect(written).toEqual(["llm.provider=custom", "llm.model=my-model", "llm.baseUrl=https://my-server.test/v1"]);
  expect(vscode.window._messages).toEqual([]);
  // Nor would a turn have been stopped with that question in between.
  expect(seen.join("\n")).not.toContain("whether OpenAI uses it");
  expect(await readAgentSettings()).toMatchObject({ provider: "custom", model: "my-model", baseUrl: "https://my-server.test/v1", apiKey: "custom-key" });
  expect(ContextService.getInstance().usesAddress("openai", "https://my-server.test/v1")).toBeUndefined();
});

it("handles one save after the other", async () => {
  await openForm();
  pick("custom");
  el.modelCustom.value = "first"; el.baseUrl.value = "https://first.test/v1";
  el.saveCfg.listeners.click();
  el.modelCustom.value = "second"; el.baseUrl.value = "https://second.test/v1";
  el.saveCfg.listeners.click();
  await settle();
  expect(written).toEqual([
    "llm.provider=custom", "llm.model=first", "llm.baseUrl=https://first.test/v1",
    "llm.provider=custom", "llm.model=second", "llm.baseUrl=https://second.test/v1",
  ]);
});

it("goes on after a message that failed", async () => {
  const update = vscode.workspace.getConfiguration().update;
  const works = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({ ...works(), update: async () => { throw new Error("settings.json is read-only"); } });
  const failed = handleConfigMessage({ type: "setLLMSelection", provider: "google", model: "gemini-3-pro" });
  await expect(failed).rejects.toThrow("read-only");
  vscode.workspace.getConfiguration = () => ({ ...works(), update });
  handled.push(handleConfigMessage({ type: "saveLLMKey", provider: "google", apiKey: "google-key" }));
  await settle();
  expect(secrets.get("openContext.llm.apiKey.google")).toBe("google-key");
});

it("writes no model for a save that only stores a key", async () => {
  await openForm();
  el.modelSel.value = "gpt-5.4"; el.apiKey.value = "another-key";
  el.saveCfg.listeners.click();
  await settle();
  expect(written).toEqual([]);
  expect(secrets.get("openContext.llm.apiKey.openai")).toBe("another-key");
});
