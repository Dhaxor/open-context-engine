import { afterEach, describe, expect, it } from "vitest";
import * as vscode from "vscode";
import { DEFAULT_TIER_MODELS, findPreset } from "../../../src/agent/presets";
import { CHAT_MODELS } from "./chat-models";
import { defaultModelFor, resolveLLMModel } from "./model-settings";

const config = (vscode.workspace as any)._config as Map<string, unknown>;
afterEach(() => config.clear());

describe("the chat models on offer", () => {
  it("include every default, so the form can show what is in use", () => {
    for (const [provider, models] of Object.entries(CHAT_MODELS)) {
      expect(models, provider).toContain(defaultModelFor(provider));
      expect(models, provider).toContain(findPreset(provider)!.model);
      for (const model of Object.values(DEFAULT_TIER_MODELS[provider] ?? {})) expect(models, provider).toContain(model);
    }
  });

  it("match the ones the settings page describes", () => {
    const settings = require("../../package.json").contributes.configuration;
    const properties = Object.assign({}, ...[settings].flat().map((s: any) => s.properties));
    const text: string = properties["openContext.llm.model"].markdownDescription;
    for (const model of Object.values(CHAT_MODELS).flat()) expect(text).toContain(`\`${model}\``);
    expect(properties["openContext.llm.model"].default).toBe(defaultModelFor("openai"));
  });
});

describe("resolveLLMModel", () => {
  it("keeps a model the user set, even one no longer on the list", () => {
    config.set("llm.model", "claude-opus-4-7");
    expect(resolveLLMModel(vscode.workspace.getConfiguration(), "anthropic")).toBe("claude-opus-4-7");
  });

  it("uses the provider's default when nothing is set", () => {
    expect(resolveLLMModel(vscode.workspace.getConfiguration(), "google")).toBe(defaultModelFor("google"));
  });
});
