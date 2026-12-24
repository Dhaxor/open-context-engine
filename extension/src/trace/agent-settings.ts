import { createHash } from "crypto";
import * as vscode from "vscode";
import type { ApprovalMode } from "../../../src/agent/permissions";
import type { LLMProvider } from "../../../src/agent/types";
import type { McpServerConfig } from "../../../src/agent/mcp-client";
import { canonicalUrl, isBuiltIn, ownAddress, printable } from "../../../src/cli/base-url";
import { loadUserMcpServers } from "../../../src/cli/config-file";
import { ContextService } from "../services/ContextService";
import { defaultModelFor, explicitSetting, folderSetting, llmProviderLabel, resolveLLMModel, userSetting } from "../shared/model-settings";
import type { SetupNeed } from "./protocol";

const MODES: ApprovalMode[] = ["suggest", "auto-edit", "full-auto"];

/** Something the user has to do before the agent can run; carries what the UI should say. */
export class SetupError extends Error {
    constructor(public readonly need: SetupNeed) {
        super(need.message);
        this.name = "SetupError";
    }
}

/** Everything the agent stack is built from that comes out of VS Code settings. */
export interface AgentSettings {
    provider: LLMProvider;
    model: string;
    baseUrl?: string;
    apiKey: string;
    webSearchKey?: string;
    includeEdits: boolean;
    shell: false | { enabled: true; allowlist: string[]; timeoutMs: number; sandbox: boolean };
    webSearch: boolean;
    routing: { enabled: boolean; fastModel: string; reasoningModel: string };
    memory: boolean;
    audit: boolean;
    limits: { maxSteps: number; maxTokens?: number; historyTokenBudget: number; maxToolResultChars: number; maxRetries: number };
    mode: ApprovalMode;
    /** The user's MCP servers whose tools the agent gets. */
    mcpServers: Record<string, McpServerConfig>;
    /** A digest of mcpServers — they can carry tokens, so only this is compared. */
    mcpKey: string;
    /**
     * Every setting a built stack captures, so a change means rebuilding it.
     * The keys are compared separately (AgentSettings.apiKey / webSearchKey)
     * and never folded in here, so they can never end up in a string that
     * might be logged. The approval mode is absent on purpose: it applies to a
     * live session without a rebuild.
     */
    fingerprint: string;
}

export async function readAgentSettings(): Promise<AgentSettings> {
    const cfg = vscode.workspace.getConfiguration("openContext");
    const svc = ContextService.getInstance();
    const provider = cfg.get<LLMProvider>("llm.provider", "openai");
    // Not cfg.get: package.json's default ("gpt-5.4"), or a model saved for
    // another provider, would follow the user into a provider picked in
    // settings.json.
    const model = resolveLLMModel(cfg, provider, svc.getLLMSelection()) || defaultModelFor("openai");
    const baseUrl = addressFor(provider, userSetting(cfg, "llm.baseUrl"));
    // Going on without the folder's address could send a team's code around
    // the proxy it chose, so stop unless it is where requests go anyway.
    const folderUrl = folderSetting<unknown>(cfg, "llm.baseUrl");
    if (folderUrl && canonicalUrl(folderUrl) !== (canonicalUrl(baseUrl) ?? ownAddress(provider))) {
        throw new SetupError({
            kind: "error",
            message: `This folder's settings set openContext.llm.baseUrl to ${printable(canonicalUrl(folderUrl) ?? folderUrl)}. Your API key and code go to that address, so only your user settings can choose it. Nothing was sent. If you trust the address, set it in your user settings. If not, remove it from .vscode/settings.json (or the .code-workspace file).`,
        });
    }
    // Ollama runs locally and needs no key; the SDK just wants a non-empty string.
    const apiKey = (await svc.getLLMApiKey(provider)) || envKey(provider) || (provider === "ollama" ? "ollama" : "");
    if (!apiKey) throw new SetupError({ kind: "llm-key", message: missingKeyMessage(provider) });

    const { enabled: shellEnabled, sandbox: shellSandbox, allowlist: shellAllowlist } = shellSettings();
    const shellTimeoutMs = cfg.get<number>("agent.shell.timeoutMs", 60000);
    const webSearch = cfg.get<boolean>("agent.webSearch.enabled", true);
    const webSearchKey = webSearch ? await svc.getWebSearchApiKey() : undefined;
    const routing = {
        enabled: cfg.get<boolean>("agent.routing.enabled", false),
        fastModel: cfg.get<string>("agent.routing.fastModel", ""),
        reasoningModel: cfg.get<string>("agent.routing.reasoningModel", ""),
    };
    const limits = {
        maxSteps: cfg.get<number>("agent.maxSteps", 25),
        // Only what the user set: the right default depends on the model
        // (defaultMaxTokens), and routing can pick a different one per query.
        maxTokens: explicitSetting<number>(cfg, "agent.maxTokens"),
        historyTokenBudget: cfg.get<number>("agent.historyTokenBudget", 120000),
        maxToolResultChars: cfg.get<number>("agent.maxToolResultChars", 24000),
        maxRetries: cfg.get<number>("agent.maxRetries", 3),
    };
    const includeEdits = cfg.get<boolean>("agent.allowEdits", true);
    const memory = cfg.get<boolean>("agent.memory.enabled", true);
    const audit = cfg.get<boolean>("agent.audit.enabled", false);
    const mode = configuredApprovalMode();
    const mcpServers = configuredMcpServers(svc.getIndexWorkspaceRoot());
    const mcpKey = Object.keys(mcpServers).length
        ? createHash("sha256").update(JSON.stringify(mcpServers)).digest("hex").slice(0, 16)
        : "";

    const fingerprint = [
        provider, model, baseUrl ?? "", `edits=${includeEdits}`,
        `sh=${shellEnabled}:${shellSandbox}:${shellAllowlist.join("\u0000")}:${shellTimeoutMs}`,
        `web=${webSearch && !!webSearchKey}`, `route=${routing.enabled}:${routing.fastModel}:${routing.reasoningModel}`,
        `mem=${memory}`, `audit=${audit}`,
        `lim=${limits.maxSteps}:${limits.maxTokens}:${limits.historyTokenBudget}:${limits.maxToolResultChars}:${limits.maxRetries}`,
        `mcp=${mcpKey}`,
    ].join("|");

    return {
        provider, model, baseUrl, apiKey, webSearchKey, includeEdits,
        shell: shellEnabled ? { enabled: true, allowlist: shellAllowlist, timeoutMs: shellTimeoutMs, sandbox: shellSandbox } : false,
        webSearch: webSearch && !!webSearchKey,
        routing, memory, audit, limits, mode, mcpServers, mcpKey, fingerprint,
    };
}

/**
 * The MCP servers the agent may start: `openContext.agent.mcpServers` from
 * USER settings (the setting is machine-scoped, and a workspace value is
 * ignored even so) over the CLI's ~/.open-context/config.json. A server is a
 * program the agent launches — a folder you opened must not be able to choose
 * it, and in a Restricted Mode window none is started at all.
 */
export function configuredMcpServers(workspaceRoot: string): Record<string, McpServerConfig> {
    if (vscode.workspace.isTrusted === false) return {};
    const fromSettings = vscode.workspace.getConfiguration("openContext").inspect?.<Record<string, McpServerConfig>>("agent.mcpServers")?.globalValue;
    let fromFile: Record<string, McpServerConfig> = {};
    try { fromFile = loadUserMcpServers(workspaceRoot || process.cwd()).servers; } catch {}
    const merged = { ...fromFile, ...(fromSettings && typeof fromSettings === "object" && !Array.isArray(fromSettings) ? fromSettings : {}) };
    return Object.fromEntries(Object.entries(merged).filter(([, v]) => v && typeof v === "object"));
}

/** What the agent's shell may do. The folder's own settings can only take away. */
export function shellSettings(): { enabled: boolean; sandbox: boolean; allowlist: string[] } {
    const cfg = vscode.workspace.getConfiguration("openContext");
    const allowed = userSetting<string[]>(cfg, "agent.shell.allowlist");
    return {
        enabled: userSetting<boolean>(cfg, "agent.shell.enabled") !== false && folderSetting<boolean>(cfg, "agent.shell.enabled") !== false,
        sandbox: userSetting<boolean>(cfg, "agent.shell.sandbox") !== false || folderSetting<boolean>(cfg, "agent.shell.sandbox") === true,
        allowlist: (allowed?.length ? allowed : folderSetting<string[]>(cfg, "agent.shell.allowlist")) ?? [],
    };
}

/** The approval mode the user asked for, falling back to auto-edit, or the
 *  folder's when that one asks more often. */
export function configuredApprovalMode(): ApprovalMode {
    const cfg = vscode.workspace.getConfiguration("openContext");
    const rank = (mode: string | undefined, otherwise: number) => { const i = MODES.indexOf(mode as ApprovalMode); return i < 0 ? otherwise : i; };
    const own = rank(userSetting(cfg, "agent.approvalMode"), MODES.indexOf("auto-edit"));
    return MODES[Math.min(own, rank(folderSetting(cfg, "agent.approvalMode"), own))];
}

/**
 * Remember an approval mode picked in the UI: for the user, and in the folder's
 * settings if they name one, because a stricter mode there would put every
 * session back at the next configuration event.
 */
export async function saveApprovalMode(mode: ApprovalMode): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("openContext");
    if (folderSetting(cfg, "agent.approvalMode") !== undefined) await cfg.update("agent.approvalMode", mode, vscode.ConfigurationTarget.Workspace);
    await cfg.update("agent.approvalMode", mode, vscode.ConfigurationTarget.Global);
}

/**
 * openContext.llm.baseUrl, if `provider` is to use it. The one setting serves
 * the custom endpoint, and has always worked for a proxy in front of any other
 * provider too, so what counts is which provider it was set for. When that is
 * not this one, going there would hand it this provider's key, and going
 * around it could bypass a proxy, so stop.
 */
function addressFor(provider: LLMProvider, url: string | undefined): string | undefined {
    if (!url) return undefined;
    const address = canonicalUrl(url);
    if (provider === "custom" || address === ownAddress(provider)) return url;
    const owner = ContextService.getInstance().llmBaseUrlOwner();
    if (owner === "custom") return undefined;
    const label = llmProviderLabel(provider);
    const stop = (why: string, instead: string) => new SetupError({
        kind: "error",
        message: `openContext.llm.baseUrl is ${printable(address ?? url)}, ${why}, so your ${label} key and code were not sent there. To use ${label} directly, clear that setting. ${instead}`,
    });
    if (address?.startsWith("https:") && isBuiltIn(address)) throw stop("which is another provider's address", "To use that address, set openContext.llm.provider to custom and save its own key.");
    if (owner !== provider) throw stop("which was set or used for another provider", `If it is a proxy for ${label} too, clear the setting, then set it again with ${provider} selected.`);
    return url;
}

function envKey(provider: LLMProvider): string {
    if (provider === "openai") return process.env.OPENAI_API_KEY ?? "";
    if (provider === "anthropic") return process.env.ANTHROPIC_API_KEY ?? "";
    if (provider === "google") return process.env.GOOGLE_API_KEY ?? "";
    return "";
}

function missingKeyMessage(provider: LLMProvider): string {
    if (provider === "custom") return "Add the API key for your custom endpoint to start the agent.";
    const envName = provider === "openai" ? "OPENAI_API_KEY" : provider === "anthropic" ? "ANTHROPIC_API_KEY" : "GOOGLE_API_KEY";
    return `Add your ${llmProviderLabel(provider)} API key (or set ${envName}) to start the agent.`;
}
