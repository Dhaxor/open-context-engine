import { savedInference } from "../../../src/core/inference-policy";
import { createHash } from "crypto";
import * as vscode from "vscode";
import type { ApprovalMode } from "../../../src/agent/permissions";
import { isLoopback } from "../../../src/agent/presets";
import { defaultMaxTokens } from "../../../src/agent/providers";
import type { LLMProvider } from "../../../src/agent/types";
import type { McpServerConfig } from "../../../src/agent/mcp-client";
import { canonicalUrl, ownAddress, printable } from "../../../src/cli/base-url";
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
    const local=savedInference();
    const provider = local?.provider ?? cfg.get<LLMProvider>("llm.provider", "openai");
    // Not cfg.get: package.json's default ("gpt-5.4"), or a model saved for
    // another provider, would follow the user into a provider picked in
    // settings.json.
    const model = local?.model ?? (resolveLLMModel(cfg, provider, svc.getLLMSelection()) || defaultModelFor("openai"));
    const userUrl = userSetting<string>(cfg, "llm.baseUrl");
    // Going on without the folder's address could send a team's code around
    // the proxy it chose, so stop unless it is the user's or the provider's own.
    const folderUrl = folderSetting<unknown>(cfg, "llm.baseUrl");
    const folderAddress = canonicalUrl(folderUrl);
    if (!local && folderUrl && (!folderAddress || (folderAddress !== canonicalUrl(userUrl) && folderAddress !== ownAddress(provider)))) {
        throw new SetupError({
            kind: "error",
            message: `This folder's settings set openContext.llm.baseUrl to ${shown(folderUrl)}. Your API key and code go to that address, so only your user settings can choose it. Nothing was sent. If you trust the address, set it in your user settings. If not, remove it from .vscode/settings.json (or the .code-workspace file).`,
        });
    }
    const baseUrl = local?.address ?? await addressFor(provider, userUrl);
    // Ollama and a custom server on this machine need no key; the SDK just wants a non-empty string.
    const keyless = provider === "ollama" || (provider === "custom" && isLoopback(baseUrl));
    const apiKey = local ? "none" : (await svc.getLLMApiKey(provider)) || envKey(provider) || (keyless ? "none" : "");
    if (!apiKey) throw new SetupError({ kind: "llm-key", message: missingKeyMessage(provider) });

    const { enabled: shellEnabled, sandbox: shellSandbox, allowlist: shellAllowlist } = shellSettings();
    const shellTimeoutMs = limit(cfg, "agent.shell.timeoutMs", 60000);
    const webSearch = !local && allowed(cfg, "agent.webSearch.enabled");
    const webSearchKey = webSearch ? await svc.getWebSearchApiKey() : undefined;
    const routing = {
        enabled: !local && cfg.get<boolean>("agent.routing.enabled", false),
        fastModel: cfg.get<string>("agent.routing.fastModel", ""),
        reasoningModel: cfg.get<string>("agent.routing.reasoningModel", ""),
    };
    const limits = {
        maxSteps: limit(cfg, "agent.maxSteps", 25),
        // Only when someone set it: the right default depends on the model,
        // and routing can pick a different one per query.
        maxTokens: explicitSetting<unknown>(cfg, "agent.maxTokens") === undefined ? undefined : limit(cfg, "agent.maxTokens", defaultMaxTokens(model)),
        historyTokenBudget: limit(cfg, "agent.historyTokenBudget", 120000),
        maxToolResultChars: limit(cfg, "agent.maxToolResultChars", 24000),
        maxRetries: limit(cfg, "agent.maxRetries", 3),
    };
    const includeEdits = allowed(cfg, "agent.allowEdits");
    const memory = memoryEnabled();
    // The other way round: a folder can ask for the log, not switch the user's off.
    const audit = userSetting<boolean>(cfg, "agent.audit.enabled") === true || folderSetting<boolean>(cfg, "agent.audit.enabled") === true;
    const mode = configuredApprovalMode();
    const mcpServers = local ? {} : configuredMcpServers(svc.getIndexWorkspaceRoot());
    const mcpKey = Object.keys(mcpServers).length
        ? createHash("sha256").update(JSON.stringify(mcpServers)).digest("hex").slice(0, 16)
        : "";

    const fingerprint = [
        provider, model, baseUrl ?? "", ...(local ? ["zero-cost"] : []), `edits=${includeEdits}`,
        `sh=${shellEnabled}:${shellSandbox}:${shellAllowlist.join("\u0000")}:${shellTimeoutMs}`,
        `web=${webSearch && !!webSearchKey}`, `route=${routing.enabled}:${routing.fastModel}:${routing.reasoningModel}`,
        `mem=${memory}`, `audit=${audit}`,
        `lim=${limits.maxSteps}:${limits.maxTokens}:${limits.historyTokenBudget}:${limits.maxToolResultChars}:${limits.maxRetries}`,
        `mcp=${mcpKey}`,
    ].join("|");

    return {
        provider, model, baseUrl, apiKey, webSearchKey, includeEdits,
        shell: !local && shellEnabled ? { enabled: true, allowlist: shellAllowlist, timeoutMs: shellTimeoutMs, sandbox: shellSandbox } : false,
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

/** Whether something that is on by default is still on. The user and the folder
 *  can each turn it off, and the folder cannot turn it back on. */
function allowed(cfg: vscode.WorkspaceConfiguration, key: string): boolean {
    return userSetting<boolean>(cfg, key) !== false && folderSetting<boolean>(cfg, key) !== false;
}

export function memoryEnabled(): boolean {
    return allowed(vscode.workspace.getConfiguration("openContext"), "agent.memory.enabled");
}

/** The user's limit, or the default without one. The folder can only lower it. */
function limit(cfg: vscode.WorkspaceConfiguration, key: string, otherwise: number): number {
    const [user, folder] = [userSetting<unknown>(cfg, key), folderSetting<unknown>(cfg, key)].map(n => (typeof n === "number" ? n : undefined));
    return Math.min(user ?? otherwise, folder ?? Infinity);
}

/** What the agent's shell may do. The folder's own settings can only take away. */
export function shellSettings(): { enabled: boolean; sandbox: boolean; allowlist: string[] } {
    const cfg = vscode.workspace.getConfiguration("openContext");
    const list = (value: unknown): string[] => Array.isArray(value) ? value.filter(v => typeof v === "string") : [];
    const commands = list(userSetting<unknown>(cfg, "agent.shell.allowlist"));
    return {
        enabled: allowed(cfg, "agent.shell.enabled"),
        sandbox: userSetting<boolean>(cfg, "agent.shell.sandbox") !== false || folderSetting<boolean>(cfg, "agent.shell.sandbox") === true,
        allowlist: commands.length ? commands : list(folderSetting<unknown>(cfg, "agent.shell.allowlist")),
    };
}

/** A mode picked in the composer, with the settings as they were then. */
const PICKED_MODE = "openContext.agent.pickedMode";
const modeSettings = (cfg: vscode.WorkspaceConfiguration) => JSON.stringify([userSetting(cfg, "agent.approvalMode"), folderSetting(cfg, "agent.approvalMode")]);

/**
 * The approval mode for this folder: the one picked in the composer, until the
 * setting changes. Without one, the mode in the user's settings, or the
 * folder's when that one asks more often.
 */
export function configuredApprovalMode(): ApprovalMode {
    const cfg = vscode.workspace.getConfiguration("openContext");
    const state = ContextService.getInstance().workspaceState;
    const picked = state?.get<{ mode: ApprovalMode; over: string }>(PICKED_MODE);
    if (picked && picked.over === modeSettings(cfg) && MODES.includes(picked.mode)) return picked.mode;
    // Forgotten for good, or changing the setting back would bring it back.
    if (picked) void state?.update(PICKED_MODE, undefined);
    const rank = (mode: string | undefined, otherwise: number) => { const i = MODES.indexOf(mode as ApprovalMode); return i < 0 ? otherwise : i; };
    const own = rank(userSetting(cfg, "agent.approvalMode"), MODES.indexOf("auto-edit"));
    return MODES[Math.min(own, rank(folderSetting(cfg, "agent.approvalMode"), own))];
}

/**
 * Remember an approval mode picked in the composer, for this folder only: full
 * auto in a throwaway checkout must not become the mode of the next folder
 * opened. Kept in VS Code's own storage, which the folder's files cannot write.
 */
export async function saveApprovalMode(mode: ApprovalMode): Promise<void> {
    const over = modeSettings(vscode.workspace.getConfiguration("openContext"));
    await ContextService.getInstance().workspaceState?.update(PICKED_MODE, { mode, over });
}

/** Whether `provider` uses this address of the user's without being asked:
 *  custom has no other, and it may be the provider's own. */
async function usesUnasked(provider: LLMProvider, url: string): Promise<boolean> {
    const address = canonicalUrl(url);
    if (provider !== "ollama") return provider === "custom" || (!!address && address === ownAddress(provider));
    if (!address) return false;
    // Another server on this machine can be anything, such as an LM Studio
    // that was set up as custom.
    if (isLoopback(address) && new URL(address).port === "11434") return true;
    // Ollama needs no key, so if an old one would go along, the user should know.
    return isOllamasOwn(provider, url) && (await ContextService.getInstance().keyForOllamasAddress()) !== "old";
}

/** Whether Ollama is asked at this address anyway: OLLAMA_BASE_URL is where it
 *  goes without openContext.llm.baseUrl. */
function isOllamasOwn(provider: LLMProvider, url: string): boolean {
    const server = (u: unknown) => canonicalUrl(u)?.replace(/\/v1$/, "");
    return provider === "ollama" && !!server(url) && server(url) === server(process.env.OLLAMA_BASE_URL);
}

/** Why no request can go out with this address, and what to do about it. */
function addressProblem(provider: LLMProvider, url: string | undefined): string | undefined {
    if (url && !canonicalUrl(url)) {
        return `openContext.llm.baseUrl is ${shown(url)}, which is not a web address, so nothing was sent. Write it in full, such as http://localhost:1234/v1${provider === "custom" ? "" : `, or clear it to use ${llmProviderLabel(provider)} directly`}.`;
    }
    // Without one the client would go to OpenAI, with the custom server's key.
    if (!url && provider === "custom") return "The custom endpoint has no address, so nothing was sent. In your user settings, set openContext.llm.baseUrl to the server's address, such as http://localhost:1234/v1.";
    return undefined;
}

/** The provider and address that are set now, whether there is something to
 *  ask about them, and a name for the question. */
async function addressNow(): Promise<{ provider: LLMProvider; url: string | undefined; open: boolean; question: string }> {
    const cfg = vscode.workspace.getConfiguration("openContext");
    const provider = cfg.get<LLMProvider>("llm.provider", "openai");
    const url = userSetting(cfg, "llm.baseUrl");
    const open = !!url && !addressProblem(provider, url) && !(await usesUnasked(provider, url)) && ContextService.getInstance().usesAddress(provider, url) === undefined;
    return { provider, url, open, question: questionOf(provider, url) };
}

const questionOf = (provider: LLMProvider, url: string | undefined) => `${provider} ${url}`;

/** The questions this window has asked. */
const asked = new Set<string>();
let toAsk: { question: string; timer: ReturnType<typeof setTimeout> } | undefined;

/** Asks by itself, once for each question and only in the window in use. Not at
 *  once: the Settings editor saves an address while it is being typed. */
function askSoon(question: string): void {
    if (!vscode.window.state.focused || asked.has(question) || toAsk?.question === question) return;
    clearTimeout(toAsk?.timer);
    const timer = setTimeout(async () => {
        toAsk = undefined;
        const now = await addressNow();
        if (now.open && now.question === question && !asked.has(question) && vscode.window.state.focused) void chooseAddress();
    }, 2000);
    toAsk = { question, timer };
}

/**
 * openContext.llm.baseUrl, if `provider` is to use it. The one setting serves
 * the custom endpoint, and works for a proxy in front of any other provider
 * too. Which of the two it is cannot be told: going there would hand a custom
 * server this provider's key, and going around it could bypass a proxy. So the
 * user says, once for each address and provider. Where Ollama is anyway, only
 * whether an old key goes along is theirs to say.
 */
async function addressFor(provider: LLMProvider, url: string | undefined): Promise<string | undefined> {
    const problem = addressProblem(provider, url);
    if (problem) throw new SetupError({ kind: "llm-address", message: problem });
    if (!url || await usesUnasked(provider, url)) return url || undefined;
    const uses = ContextService.getInstance().usesAddress(provider, url);
    const ollamasOwn = isOllamasOwn(provider, url);
    if (uses !== undefined) return uses || ollamasOwn ? url : undefined;
    askSoon(questionOf(provider, url));
    const label = llmProviderLabel(provider);
    if (ollamasOwn) {
        throw new SetupError({
            kind: "llm-address",
            message: `openContext.llm.baseUrl is ${shown(url)}, where your Ollama is. Your saved API key could be meant for another provider, so nothing was sent. Run "Open Context: Choose Model Address" to say whether the key goes there.`,
        });
    }
    throw new SetupError({
        kind: "llm-address",
        message: `openContext.llm.baseUrl is ${shown(url)}. It could be meant for another provider, so nothing was sent. Run "Open Context: Choose Model Address" to say whether ${label} uses it.`,
    });
}

/** Asks whether the selected provider uses openContext.llm.baseUrl, and remembers the answer. */
export async function chooseAddress(): Promise<void> {
    const svc = ContextService.getInstance();
    const { provider, url, question } = await addressNow();
    const label = llmProviderLabel(provider);
    const problem = addressProblem(provider, url);
    if (problem) {
        if (await vscode.window.showWarningMessage(problem, "Open Setting")) await vscode.commands.executeCommand("workbench.action.openSettings", "openContext.llm.baseUrl");
        return;
    }
    if (!url || await usesUnasked(provider, url)) {
        void vscode.window.showInformationMessage(url ? `${label} uses ${shown(url)}, as set in openContext.llm.baseUrl.` : `openContext.llm.baseUrl is not set, so ${label} is used directly.`);
        return;
    }
    asked.add(question);
    // It may have been given in another window: then this one's setup card does
    // not know yet, and saving it again tells it.
    const answer = svc.usesAddress(provider, url);
    if (answer !== undefined) await svc.setUsesAddress(provider, url, answer);
    const key = provider !== "ollama" ? `${label} key, ` : await svc.keyForOllamasAddress() ? "saved API key, " : "";
    const [ask, yes, no] = isOllamasOwn(provider, url)
        ? [`${shown(url)}, where your Ollama is. Should your saved API key go there too?`, "Send the Key", "Do Not Send It"]
        : [`${shown(url)}. Should your ${key}messages and code go there?`, "Use This Address", `Use ${label} Directly`];
    const pick = await vscode.window.showWarningMessage(`openContext.llm.baseUrl is ${ask}`, yes, no);
    if (pick) await svc.setUsesAddress(provider, url, pick === yes);
}

/** An address for a message. "https://api.openai.com@evil.test" is a server called evil.test. */
function shown(url: unknown): string {
    const address = canonicalUrl(url);
    const { username, host } = address ? new URL(address) : { username: "", host: "" };
    return username ? `an address on the server ${host}` : printable(address ?? url);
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
