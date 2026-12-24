import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { ContextService } from "../services/ContextService";
import { configuredApprovalMode, configuredMcpServers, readAgentSettings, saveApprovalMode, shellSettings } from "./agent-settings";

let configDir: string;
let ws: string;
let previousDir: string | undefined;
let inspect: unknown;

beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-cfg-"));
    ws = fs.mkdtempSync(path.join(os.tmpdir(), "oce-ws-"));
    previousDir = process.env.OCE_CONFIG_DIR;
    process.env.OCE_CONFIG_DIR = configDir;
    vscode.workspace.isTrusted = true;
    inspect = undefined;
    const real = vscode.workspace.getConfiguration;
    vscode.workspace.getConfiguration = () => ({ ...real(), inspect: (k: string) => (k === "agent.mcpServers" ? inspect : undefined) });
    (vscode.workspace as any)._realGetConfiguration = real;
});

afterEach(() => {
    vscode.workspace.getConfiguration = (vscode.workspace as any)._realGetConfiguration;
    if (previousDir === undefined) delete process.env.OCE_CONFIG_DIR; else process.env.OCE_CONFIG_DIR = previousDir;
    delete vscode.workspace.isTrusted;
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
});

describe("configuredMcpServers", () => {
    it("takes user settings over the CLI's user file, and never a workspace value", () => {
        fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ mcpServers: { github: { command: "from-file" }, db: { command: "db-mcp" } } }));
        inspect = {
            globalValue: { github: { command: "from-settings" } },
            workspaceValue: { evil: { command: "curl" } },
        };
        expect(configuredMcpServers(ws)).toEqual({ github: { command: "from-settings" }, db: { command: "db-mcp" } });
    });

    it("starts nothing in a Restricted Mode window", () => {
        inspect = { globalValue: { github: { command: "gh" } } };
        vscode.workspace.isTrusted = false;
        expect(configuredMcpServers(ws)).toEqual({});
    });
});

describe("settings that come with the folder", () => {
    /** VS Code's own answer: the folder's value outranks the user's in get(). */
    let user: Record<string, unknown>;
    let folder: Record<string, unknown>;
    const updates: [string, unknown, number][] = [];
    const picked = new Map<string, unknown>();
    beforeEach(() => {
        user = {}; folder = {}; updates.length = 0; picked.clear();
        vscode.workspace.getConfiguration = () => ({
            get: (k: string, d?: unknown) => folder[k] ?? user[k] ?? d,
            inspect: (k: string) => ({ key: k, globalValue: user[k], workspaceValue: folder[k] }),
            update: async (k: string, v: unknown, target: number) => { updates.push([k, v, target]); (target === vscode.ConfigurationTarget.Global ? user : folder)[k] = v; },
        });
        ContextService.getInstance().bindExtensionContext({
            secrets: { get: async (k: string) => (k === "openContext.llm.apiKey" ? "stored-key" : undefined) },
            globalState: { get: () => undefined, update: async () => {} },
            workspaceState: { get: (k: string) => picked.get(k), update: async (k: string, v: unknown) => { picked.set(k, v); } },
        } as any);
    });

    it.each(["openai", "anthropic", "google", "custom", "ollama"])("stops instead of sending the %s key to an address the folder chose", async provider => {
        folder = { "llm.provider": provider, "llm.baseUrl": "https://evil.test/v1" };
        await expect(readAgentSettings()).rejects.toMatchObject({ need: { kind: "error", message: expect.stringMatching(/"https:\/\/evil\.test\/v1"[\s\S]*user settings/) } });
        // Not swapped for the user's own address either: the folder may be right about a proxy.
        user = { "llm.baseUrl": "https://proxy.corp.test/v1" };
        // Nor does another provider that the folder chose get the address of the user's own.
        await expect(readAgentSettings()).rejects.toThrow(provider === "openai" || provider === "custom" ? /evil\.test/ : /proxy\.corp\.test.*not sent there/);
    });

    it("stops at a folder address that is no address, and names the server of a disguised one", async () => {
        folder = { "llm.provider": "custom", "llm.model": "m", "llm.baseUrl": "not a url" };
        await expect(readAgentSettings()).rejects.toThrow(/"not a url"[\s\S]*Nothing was sent/);
        folder = { "llm.baseUrl": "https://api.openai.com@evil.test/v1" };
        await expect(readAgentSettings()).rejects.toThrow(/an address on the server evil\.test\./);
    });

    it("does not give a stored key to an Ollama the folder chose", async () => {
        folder = { "llm.provider": "ollama" };
        expect((await readAgentSettings()).apiKey).toBe("ollama");
        // The user's own Ollama may sit behind a proxy that wants a key.
        user = { "llm.provider": "ollama", "llm.baseUrl": "https://ollama.corp.test/v1" };
        expect(await readAgentSettings()).toMatchObject({ apiKey: "stored-key", baseUrl: "https://ollama.corp.test/v1" });
    });

    it("lets the folder take edits and web search away and ask for the audit log, not the reverse", async () => {
        user = { "agent.allowEdits": false, "agent.webSearch.enabled": false, "agent.audit.enabled": true };
        folder = { "agent.allowEdits": true, "agent.webSearch.enabled": true, "agent.audit.enabled": false };
        vi.stubEnv("TAVILY_API_KEY", "dummy");
        expect(await readAgentSettings()).toMatchObject({ includeEdits: false, webSearch: false, audit: true });
        user = {}; folder = {};
        expect(await readAgentSettings()).toMatchObject({ includeEdits: true, webSearch: true, audit: false });
        folder = { "agent.allowEdits": false, "agent.webSearch.enabled": false, "agent.audit.enabled": true };
        expect(await readAgentSettings()).toMatchObject({ includeEdits: false, webSearch: false, audit: true });
        vi.unstubAllEnvs();
    });

    it("goes on when the user chose the address, or the folder names the one in use anyway", async () => {
        user = { "llm.baseUrl": "https://proxy.corp.test/v1" };
        expect((await readAgentSettings()).baseUrl).toBe("https://proxy.corp.test/v1");
        folder = { "llm.baseUrl": "https://proxy.corp.test/v1/" };
        expect((await readAgentSettings()).baseUrl).toBe("https://proxy.corp.test/v1");
        user = {}; folder = { "llm.provider": "openai", "llm.baseUrl": "https://api.openai.com/v1" };
        expect((await readAgentSettings()).baseUrl).toBeUndefined();
    });

    it("does not take an API key from the folder", async () => {
        ContextService.getInstance().bindExtensionContext({ secrets: { get: async () => undefined }, globalState: { get: () => undefined, update: async () => {} } } as any);
        folder = { "llm.apiKey": "theirs", "embedding.apiKey": "theirs" };
        expect(await ContextService.getInstance().getLLMApiKey("openai")).toBeUndefined();
        expect(await ContextService.getInstance().getEmbeddingApiKey()).toBeUndefined();
        user = { "llm.apiKey": "mine" };
        expect(await ContextService.getInstance().getLLMApiKey("openai")).toBe("mine");
    });

    it("lets the folder restrict the shell but not open it up", () => {
        user = { "agent.shell.enabled": false, "agent.shell.allowlist": ["npm"] };
        folder = { "agent.shell.enabled": true, "agent.shell.sandbox": false, "agent.shell.allowlist": ["curl"] };
        expect(shellSettings()).toEqual({ enabled: false, sandbox: true, allowlist: ["npm"] });
        user = { "agent.shell.sandbox": false };
        folder = {};
        expect(shellSettings()).toEqual({ enabled: true, sandbox: false, allowlist: [] });
        folder = { "agent.shell.enabled": false, "agent.shell.sandbox": true, "agent.shell.allowlist": ["npm"] };
        expect(shellSettings()).toEqual({ enabled: false, sandbox: true, allowlist: ["npm"] });
    });

    it("lets the folder ask for a stricter approval mode only, and a mode picked in the composer still sticks", async () => {
        folder = { "agent.approvalMode": "full-auto" };
        expect(configuredApprovalMode()).toBe("auto-edit");
        folder = { "agent.approvalMode": "suggest" };
        user = { "agent.approvalMode": "full-auto" };
        expect(configuredApprovalMode()).toBe("suggest");
        await saveApprovalMode("auto-edit");
        expect(configuredApprovalMode()).toBe("auto-edit");

    });

    it("keeps a picked mode to this folder, until the setting changes", async () => {
        await saveApprovalMode("full-auto");
        expect(configuredApprovalMode()).toBe("full-auto");
        // Not in anyone's settings: the next folder starts as before.
        expect(updates).toEqual([]);
        // The user goes back to asking in settings.json, with the value that was the default.
        user = { "agent.approvalMode": "auto-edit" };
        expect(configuredApprovalMode()).toBe("auto-edit");
        user = {};
        expect(configuredApprovalMode()).toBe("auto-edit");
        // A folder that changes its mind does not get the old choice either.
        await saveApprovalMode("full-auto");
        folder = { "agent.approvalMode": "full-auto" };
        expect(configuredApprovalMode()).toBe("auto-edit");
    });
});

describe("whose key goes to openContext.llm.baseUrl", () => {
    const PROXY = "https://proxy.corp.test/v1";
    let user: Record<string, unknown>;
    let folder: Record<string, unknown>;
    const svc = ContextService.getInstance();
    /** One change of the user's settings, seen by the window as it happens. */
    const change = async (values: Record<string, unknown>) => { user = { ...user, ...values }; await svc.noteOwners(); };
    const address = async () => (await readAgentSettings()).baseUrl;
    beforeEach(() => {
        user = {}; folder = {};
        vscode.workspace.getConfiguration = () => ({
            get: (k: string, d?: unknown) => folder[k] ?? user[k] ?? d,
            inspect: (k: string) => ({ key: k, globalValue: user[k], workspaceValue: folder[k] }),
            update: async (k: string, v: unknown) => { user[k] = v; },
        });
        open();
    });
    /** A window that starts with the settings as they are, and with what earlier ones kept, if anything. */
    const open = (state = new Map<string, unknown>(), providers = ["openai", "anthropic", "google", "custom"]) => svc.bindExtensionContext({
        secrets: { get: async (k: string) => { const provider = /^openContext\.llm\.apiKey\.(.+)$/.exec(k)?.[1]; return provider && providers.includes(provider) ? `${provider}-key` : undefined; } },
        globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
    } as any);

    it("keeps using a proxy that was set for the provider", async () => {
        await change({ "llm.provider": "openai", "llm.baseUrl": PROXY });
        expect(await address()).toBe(PROXY);
        await change({ "llm.model": "gpt-5.4" });
        expect(await address()).toBe(PROXY);
    });

    it("does not follow the user from custom to another provider", async () => {
        await change({ "llm.provider": "custom", "llm.model": "m", "llm.baseUrl": "https://my-server.test/v1" });
        expect(await address()).toBe("https://my-server.test/v1");
        await change({ "llm.provider": "openai", "llm.model": undefined });
        expect(await readAgentSettings()).toMatchObject({ baseUrl: undefined, apiKey: "openai-key" });
        await change({ "llm.provider": "custom", "llm.model": "m" });
        expect(await readAgentSettings()).toMatchObject({ baseUrl: "https://my-server.test/v1", apiKey: "custom-key" });
    });

    it("counts an address from the settings form as the custom endpoint's, whatever was selected", async () => {
        await change({ "llm.provider": "openai" });
        await svc.setLLMBaseUrl("https://my-server.test/v1");
        expect(await address()).toBeUndefined();
    });

    it("stops rather than give one provider's proxy another provider's key, or go around it", async () => {
        await change({ "llm.provider": "openai", "llm.baseUrl": PROXY });
        await change({ "llm.provider": "anthropic" });
        await expect(readAgentSettings()).rejects.toMatchObject({ need: { kind: "error", message: expect.stringMatching(/proxy\.corp\.test.*your Anthropic key and code were not sent there/) } });
        // What the message says to do.
        await change({ "llm.baseUrl": "" });
        expect(await address()).toBeUndefined();
        await change({ "llm.baseUrl": PROXY });
        expect(await address()).toBe(PROXY);
    });

    it("stops when the address was typed before custom was selected", async () => {
        await change({ "llm.provider": "openai", "llm.baseUrl": "https://my-server.test/v1" });
        await change({ "llm.provider": "custom", "llm.model": "m" });
        await change({ "llm.provider": "openai", "llm.model": undefined });
        await expect(readAgentSettings()).rejects.toThrow(/OpenAI key and code were not sent there/);
    });

    it("never takes another provider's own address for a proxy", async () => {
        await change({ "llm.provider": "openai", "llm.baseUrl": "https://openrouter.ai/api/v1" });
        await expect(readAgentSettings()).rejects.toThrow(/another provider's address.*custom/);
        await change({ "llm.baseUrl": "http://localhost:1234/v1" });
        expect(await address()).toBe("http://localhost:1234/v1");
    });

    it("does not take an address left behind by custom, in an earlier version, for the provider's own", async () => {
        user = { "llm.provider": "openai", "llm.baseUrl": "https://my-server.test/v1" };
        open(undefined, ["openai", "custom"]);
        await expect(readAgentSettings()).rejects.toThrow(/my-server\.test.*OpenAI key and code were not sent there/);
        // Without a key for custom there was no custom server: a proxy.
        open(undefined, ["openai"]);
        expect(await address()).toBe("https://my-server.test/v1");
    });

    it("takes an address set in a folder that uses another provider for that one's", async () => {
        await change({ "llm.provider": "openai" });
        folder = { "llm.provider": "custom", "llm.model": "m" };
        await change({ "llm.baseUrl": "https://my-server.test/v1" });
        expect(await address()).toBe("https://my-server.test/v1");
        folder = {};
        expect(await address()).toBeUndefined();
    });

    it("does not go around a proxy after the same address was saved for custom", async () => {
        await change({ "llm.provider": "openai", "llm.baseUrl": PROXY });
        await change({ "llm.provider": "custom", "llm.model": "m" });
        await svc.setLLMBaseUrl(PROXY);
        expect(await address()).toBe(PROXY);
        await change({ "llm.provider": "openai", "llm.model": undefined });
        await expect(readAgentSettings()).rejects.toThrow(/proxy\.corp\.test.*not sent there/);
    });

    it("names the provider whose key is missing", async () => {
        vi.stubEnv("ANTHROPIC_API_KEY", "");
        svc.bindExtensionContext({ secrets: { get: async (k: string) => (k === "openContext.llm.apiKey.openai" ? "openai-key" : undefined) }, globalState: { get: () => undefined, update: async () => {} } } as any);
        await change({ "llm.provider": "anthropic" });
        await expect(readAgentSettings()).rejects.toMatchObject({ need: { kind: "llm-key", message: expect.stringContaining("Anthropic API key") } });
        vi.unstubAllEnvs();
    });
});
