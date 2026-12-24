import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { ContextService } from "../services/ContextService";
import { chooseAddress, configuredApprovalMode, configuredMcpServers, readAgentSettings, saveApprovalMode, shellSettings } from "./agent-settings";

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
        const kept = new Map<string, unknown>();
        ContextService.getInstance().bindExtensionContext({
            // Whichever provider is asked about has this key.
            secrets: { get: async (k: string) => (k.startsWith("openContext.llm.apiKey.") ? "stored-key" : undefined) },
            globalState: { get: (k: string) => kept.get(k), update: async (k: string, v: unknown) => { kept.set(k, v); } },
            workspaceState: { get: (k: string) => picked.get(k), update: async (k: string, v: unknown) => { picked.set(k, v); } },
        } as any);
    });

    it.each(["openai", "anthropic", "google", "custom", "ollama"])("stops instead of sending the %s key to an address the folder chose", async provider => {
        folder = { "llm.provider": provider, "llm.baseUrl": "https://evil.test/v1" };
        await expect(readAgentSettings()).rejects.toMatchObject({ need: { kind: "error", message: expect.stringMatching(/"https:\/\/evil\.test\/v1"[\s\S]*user settings/) } });
        // Not swapped for the user's own address either: the folder may be right about a proxy.
        user = { "llm.baseUrl": "https://proxy.corp.test/v1" };
        await expect(readAgentSettings()).rejects.toThrow(/evil\.test/);
    });

    it("stops at a folder address that is no address, and names the server of a disguised one", async () => {
        folder = { "llm.provider": "custom", "llm.model": "m", "llm.baseUrl": "not a url" };
        await expect(readAgentSettings()).rejects.toThrow(/"not a url"[\s\S]*Nothing was sent/);
        folder = { "llm.baseUrl": "https://api.openai.com@evil.test/v1" };
        await expect(readAgentSettings()).rejects.toThrow(/an address on the server evil\.test\./);
    });

    it("does not give a stored key to an Ollama the folder chose", async () => {
        // One key, saved by 0.9.0 for whichever provider was selected.
        const open = () => {
            const kept = new Map<string, unknown>();
            ContextService.getInstance().bindExtensionContext({
                secrets: { get: async (k: string) => (k === "openContext.llm.apiKey" ? "stored-key" : undefined) },
                globalState: { get: (k: string) => kept.get(k), update: async (k: string, v: unknown) => { kept.set(k, v); } },
            } as any);
        };
        folder = { "llm.provider": "ollama" };
        open();
        expect((await readAgentSettings()).apiKey).toBe("none");
        // The user's own Ollama may sit behind a proxy that wants a key.
        folder = {};
        user = { "llm.provider": "ollama", "llm.baseUrl": "https://ollama.corp.test/v1" };
        open();
        await ContextService.getInstance().setUsesAddress("ollama", "https://ollama.corp.test/v1", true);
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
        await ContextService.getInstance().setUsesAddress("openai", "https://proxy.corp.test/v1", true);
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
        user = {};
        folder = { "agent.shell.allowlist": "npm" }; // not a list
        expect(shellSettings().allowlist).toEqual([]);
    });

    it("lets the folder lower the user's limits and turn memory off, not the reverse", async () => {
        user = { "agent.maxSteps": 10, "agent.memory.enabled": false };
        folder = { "agent.maxSteps": 500, "agent.maxTokens": 9000, "agent.shell.timeoutMs": 5000, "agent.memory.enabled": true };
        // 4096 is what gpt-5.4 gets when nobody sets agent.maxTokens.
        expect(await readAgentSettings()).toMatchObject({ memory: false, limits: { maxSteps: 10, maxTokens: 4096, maxRetries: 3 }, shell: { timeoutMs: 5000 } });
        user = { "agent.maxSteps": 50 };
        folder = { "agent.maxSteps": 5, "agent.memory.enabled": false };
        expect(await readAgentSettings()).toMatchObject({ memory: false, limits: { maxSteps: 5 } });
    });

    it("does not let the folder raise a limit the user never set", async () => {
        const [low, high] = [1, 10_000_000];
        const keys = ["agent.maxSteps", "agent.maxTokens", "agent.historyTokenBudget", "agent.maxToolResultChars", "agent.maxRetries", "agent.shell.timeoutMs"];
        const all = (value: number) => Object.fromEntries(keys.map(k => [k, value]));
        const read = async () => {
            const { limits, shell } = await readAgentSettings();
            return [limits.maxSteps, limits.maxTokens, limits.historyTokenBudget, limits.maxToolResultChars, limits.maxRetries, shell && shell.timeoutMs];
        };
        // With no value at all the default of the model that answers counts.
        expect(await read()).toEqual([25, undefined, 120000, 24000, 3, 60000]);
        folder = all(high);
        expect(await read()).toEqual([25, 4096, 120000, 24000, 3, 60000]);
        folder = all(low);
        expect(await read()).toEqual(keys.map(() => low));
        // The user can go over the defaults, and the folder then up to that.
        user = all(high); folder = {};
        expect(await read()).toEqual(keys.map(() => high));
        folder = all(high + 1);
        expect(await read()).toEqual(keys.map(() => high));
    });

    it("takes the default for output tokens from the selected model", async () => {
        user = { "llm.provider": "google", "llm.model": "gemini-3-pro" };
        folder = { "agent.maxTokens": 1_000_000 };
        expect((await readAgentSettings()).limits.maxTokens).toBe(16_000);
    });

    it("stops a custom endpoint without an address, also when the folder selects it", async () => {
        const need = { kind: "llm-address", message: expect.stringMatching(/nothing was sent.*set openContext\.llm\.baseUrl to the server's address/) };
        user = { "llm.provider": "custom", "llm.model": "m" };
        await expect(readAgentSettings()).rejects.toMatchObject({ need });
        user = {}; folder = { "llm.provider": "custom", "llm.model": "m" };
        await expect(readAgentSettings()).rejects.toMatchObject({ need });
        // Before the key is looked for: without one the message is the same.
        ContextService.getInstance().bindExtensionContext({ secrets: { get: async () => undefined }, globalState: { get: () => undefined, update: async () => {} } } as any);
        await expect(readAgentSettings()).rejects.toMatchObject({ need });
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
    let state: Map<string, unknown>;
    const svc = ContextService.getInstance();
    const change = (values: Record<string, unknown>) => { user = { ...user, ...values }; };
    const address = async () => (await readAgentSettings()).baseUrl;
    const answer = async (pick: string | undefined) => { vscode.window._pick = pick; await chooseAddress(); vscode.window._pick = undefined; };
    const messages = () => (vscode.window as any)._messages.map((m: any) => m.message);
    beforeEach(() => {
        user = {}; folder = {}; state = new Map();
        vscode.window._messages.length = 0;
        vscode.window.state.focused = false; // nothing is asked unless a test looks
        vscode.workspace.getConfiguration = () => ({
            get: (k: string, d?: unknown) => folder[k] ?? user[k] ?? d,
            inspect: (k: string) => ({ key: k, globalValue: user[k], workspaceValue: folder[k] }),
            update: async (k: string, v: unknown) => { user[k] = v; },
        });
        svc.bindExtensionContext({
            secrets: { get: async (k: string) => { const provider = /^openContext\.llm\.apiKey\.(.+)$/.exec(k)?.[1]; return provider ? `${provider}-key` : undefined; } },
            globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
        } as any);
    });
    afterEach(() => { vscode.window.state.focused = true; vscode.window._pick = undefined; });

    it("asks before a provider's key goes there, and remembers a yes", async () => {
        change({ "llm.provider": "openai", "llm.baseUrl": PROXY });
        await expect(readAgentSettings()).rejects.toMatchObject({ need: { kind: "llm-address", message: expect.stringMatching(/proxy\.corp\.test.*nothing was sent.*whether OpenAI uses it/) } });
        await answer(undefined); // closed without an answer
        await expect(address()).rejects.toThrow(/nothing was sent/);
        await answer("Use This Address");
        expect(await readAgentSettings()).toMatchObject({ baseUrl: PROXY, apiKey: "openai-key" });
        change({ "llm.model": "gpt-5.4", "llm.baseUrl": `${PROXY}/` });
        expect(await address()).toBe(`${PROXY}/`);
    });

    it("goes to the provider itself after a no, until the address changes", async () => {
        change({ "llm.provider": "openai", "llm.baseUrl": "https://my-server.test/v1" });
        await answer("Use OpenAI Directly");
        expect(await readAgentSettings()).toMatchObject({ baseUrl: undefined, apiKey: "openai-key" });
        change({ "llm.baseUrl": PROXY });
        await expect(address()).rejects.toThrow(/nothing was sent/);
    });

    it("asks for each provider, so one proxy can serve two", async () => {
        change({ "llm.provider": "openai", "llm.baseUrl": PROXY });
        await answer("Use This Address");
        change({ "llm.provider": "anthropic" });
        await expect(address()).rejects.toThrow(/whether Anthropic uses it/);
        await answer("Use This Address");
        expect(await address()).toBe(PROXY);
        change({ "llm.provider": "openai" });
        expect(await address()).toBe(PROXY);
    });

    it("does not ask for custom, for Ollama's own address, or for the provider's own address", async () => {
        change({ "llm.provider": "custom", "llm.model": "m", "llm.baseUrl": "https://my-server.test/v1" });
        expect(await address()).toBe("https://my-server.test/v1");
        change({ "llm.provider": "ollama", "llm.baseUrl": "http://127.0.0.1:11434/v1" });
        expect(await address()).toBe("http://127.0.0.1:11434/v1");
        vi.stubEnv("OLLAMA_BASE_URL", "http://ollama-box.test:9000/");
        change({ "llm.baseUrl": "http://ollama-box.test:9000/v1" });
        expect(await address()).toBe("http://ollama-box.test:9000/v1");
        vi.unstubAllEnvs();
        change({ "llm.provider": "openai", "llm.model": undefined, "llm.baseUrl": "https://api.openai.com/v1" });
        expect(await address()).toBe("https://api.openai.com/v1");
        // Any other server on this machine would get a key.
        change({ "llm.baseUrl": "http://localhost:1234/v1" });
        await expect(address()).rejects.toThrow(/nothing was sent/);
    });

    it("asks before Ollama's requests go to another server on this machine", async () => {
        // LM Studio, set up as custom, and then Ollama is selected.
        change({ "llm.provider": "ollama", "llm.model": "qwen3", "llm.baseUrl": "http://localhost:1234/v1" });
        await expect(readAgentSettings()).rejects.toMatchObject({ need: { kind: "llm-address", message: expect.stringMatching(/localhost:1234.*nothing was sent.*whether Ollama uses it/) } });
        await answer("Use Ollama Directly");
        expect(vscode.window._messages[0].actions).toEqual(["Use This Address", "Use Ollama Directly"]);
        expect(await address()).toBeUndefined();
        // The command asks again, so the answer can be changed.
        await answer("Use This Address");
        expect(await address()).toBe("http://localhost:1234/v1");
    });

    it("says in Ollama's question whether a key would go along", async () => {
        const LAN = "https://ollama.corp.test/v1";
        /** One key, saved by 0.9.0 for whichever provider was selected. */
        const withOldKey = (value?: string) => {
            state = new Map();
            svc.bindExtensionContext({
                secrets: { get: async (k: string) => (k === "openContext.llm.apiKey" ? value : undefined) },
                globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
            } as any);
        };
        const question = async () => { vscode.window._messages.length = 0; await answer(undefined); return messages()[0]; };
        change({ "llm.provider": "ollama", "llm.model": "qwen3", "llm.baseUrl": LAN });
        withOldKey();
        expect(await question()).toContain("Should your messages and code go there?");
        withOldKey("gateway-key");
        expect(await question()).toContain("Should your saved API key, messages and code go there?");
        // Also at the address in OLLAMA_BASE_URL, where nothing else is asked.
        vi.stubEnv("OLLAMA_BASE_URL", LAN);
        await expect(address()).rejects.toThrow(/nothing was sent/);
        withOldKey();
        expect(await address()).toBe(LAN);
        vi.unstubAllEnvs();
        // A hosted provider's key is not Ollama's, and neither is any on this machine.
        withOldKey("sk-ant-1");
        expect(await question()).toContain("Should your messages and code go there?");
        withOldKey("gateway-key");
        change({ "llm.baseUrl": "http://localhost:1234/v1" });
        expect(await question()).toContain("Should your messages and code go there?");
        await answer("Use This Address");
        expect((await readAgentSettings()).apiKey).toBe("none");
    });

    /** One key saved by 0.9.0, in SecretStorage or in the settings, and Ollama behind a gateway. */
    const oldKeyAndGateway = async (where: string, url: string) => {
        change({ "llm.provider": "ollama", "llm.model": "qwen3", "llm.baseUrl": url, ...(where === "settings" ? { "llm.apiKey": "gateway-key" } : {}) });
        svc.bindExtensionContext({
            secrets: { get: async (k: string) => (where === "secrets" && k === "openContext.llm.apiKey" ? "gateway-key" : undefined) },
            globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
        } as any);
        await svc.noteKeyOwners();
    };

    it.each(["secrets", "settings"])("names the old key from the %s again after a no, because a yes sends it", async where => {
        await oldKeyAndGateway(where, PROXY);
        await answer("Use Ollama Directly");
        expect(await readAgentSettings()).toMatchObject({ baseUrl: undefined, apiKey: "none" });
        vscode.window._messages.length = 0;
        await answer("Use This Address");
        expect(messages()).toEqual([expect.stringContaining("Should your saved API key, messages and code go there?")]);
        expect(await readAgentSettings()).toMatchObject({ baseUrl: PROXY, apiKey: "gateway-key" });
    });

    it("asks only about the old key where Ollama is anyway, and again as long as there is one", async () => {
        vi.stubEnv("OLLAMA_BASE_URL", "https://ollama.corp.test");
        const url = "https://ollama.corp.test/v1";
        await oldKeyAndGateway("secrets", url);
        await expect(readAgentSettings()).rejects.toMatchObject({ need: { kind: "llm-address", message: expect.stringMatching(/saved API key could be meant for another provider, so nothing was sent.*whether the key goes there/) } });
        const question = "Should your saved API key go there too?";
        await answer("Do Not Send It");
        // Messages and code go there with either answer, so it does not say anything else.
        expect(vscode.window._messages).toEqual([expect.objectContaining({ message: expect.stringContaining(question), actions: ["Send the Key", "Do Not Send It"] })]);
        expect(messages()[0]).not.toContain("messages and code");
        expect(await readAgentSettings()).toMatchObject({ baseUrl: url, apiKey: "none" });
        vscode.window._messages.length = 0;
        await answer("Send the Key");
        expect(messages()).toEqual([expect.stringContaining(question)]);
        expect(await readAgentSettings()).toMatchObject({ baseUrl: url, apiKey: "gateway-key" });
        vi.unstubAllEnvs();
    });

    it("does not ask about something that is no address", async () => {
        vi.useFakeTimers();
        vscode.window.state.focused = true;
        try {
            for (const [provider, baseUrl] of [["openai", "proxy.corp.test"], ["custom", "localhost:1234/v1"], ["ollama", "h"]]) {
                change({ "llm.provider": provider, "llm.model": "m", "llm.baseUrl": baseUrl });
                await expect(readAgentSettings()).rejects.toMatchObject({ need: { message: expect.stringContaining(`"${baseUrl}", which is not a web address, so nothing was sent`) } });
                await vi.advanceTimersByTimeAsync(5000);
                expect(messages()).toEqual([]);
                await answer(undefined);
                expect(messages()).toEqual([expect.stringContaining("not a web address")]);
                vscode.window._messages.length = 0;
            }
        } finally { vi.useRealTimers(); }
    });

    it("lets a folder that picks another provider change nothing for the others", async () => {
        change({ "llm.provider": "openai", "llm.baseUrl": PROXY });
        await answer("Use This Address");
        folder = { "llm.provider": "google" };
        await expect(address()).rejects.toThrow(/whether Google uses it/);
        folder = {};
        expect(await address()).toBe(PROXY);
    });

    it("asks by itself once, in the window in use", async () => {
        vi.useFakeTimers();
        const lookAndWait = async (ms: number) => { await address().catch(() => {}); await vi.advanceTimersByTimeAsync(ms); };
        try {
            change({ "llm.provider": "google", "llm.baseUrl": "https://asked-once.test/v1" });
            await lookAndWait(5000);
            expect(messages()).toEqual([]);
            vscode.window.state.focused = true;
            await lookAndWait(5000);
            await lookAndWait(5000);
            expect(messages()).toEqual([expect.stringMatching(/asked-once\.test.*Should your Google key, messages and code go there\?/)]);
        } finally { vi.useRealTimers(); }
    });

    it("waits with that until the address is typed", async () => {
        vi.useFakeTimers();
        vscode.window.state.focused = true;
        try {
            const typed = "https://typed.test/v1";
            for (const end of [15, 17, 18, typed.length]) {
                change({ "llm.provider": "google", "llm.baseUrl": typed.slice(0, end) });
                await address().catch(() => {});
                await vi.advanceTimersByTimeAsync(1500);
            }
            expect(messages()).toEqual([]);
            await vi.advanceTimersByTimeAsync(600);
            expect(messages()).toEqual([expect.stringContaining(`"${typed}"`)]);
            // Cleared again before the time was up: nothing left to ask.
            change({ "llm.baseUrl": "https://second.test/v1" });
            await address().catch(() => {});
            change({ "llm.baseUrl": "" });
            await address();
            await vi.advanceTimersByTimeAsync(5000);
            expect(messages()).toHaveLength(1);
        } finally { vi.useRealTimers(); }
    });

    it("tells this window about an answer given in another", async () => {
        change({ "llm.provider": "openai", "llm.baseUrl": PROXY });
        let told = 0;
        const listening = svc.onAddressChosen(() => told++);
        await answer(undefined);
        expect(told).toBe(0);
        // The other window's answer: in the state they share, with no event here.
        await answer("Use This Address");
        const stored = [...state];
        state.clear();
        await expect(address()).rejects.toThrow(/nothing was sent/);
        for (const [k, v] of stored) state.set(k, v);
        told = 0;
        await answer(undefined);
        expect(told).toBe(1);
        expect(await address()).toBe(PROXY);
        listening.dispose();
    });

    it("says so when there is nothing to choose", async () => {
        await answer(undefined);
        change({ "llm.provider": "custom", "llm.baseUrl": PROXY });
        await answer(undefined);
        change({ "llm.baseUrl": "" });
        await answer(undefined);
        expect(messages()).toEqual([expect.stringContaining("is not set"), expect.stringContaining(PROXY), expect.stringContaining("has no address")]);
    });

    it("names the provider whose key is missing", async () => {
        vi.stubEnv("ANTHROPIC_API_KEY", "");
        svc.bindExtensionContext({ secrets: { get: async (k: string) => (k === "openContext.llm.apiKey.openai" ? "openai-key" : undefined) }, globalState: { get: () => undefined, update: async () => {} } } as any);
        change({ "llm.provider": "anthropic" });
        await expect(readAgentSettings()).rejects.toMatchObject({ need: { kind: "llm-key", message: expect.stringContaining("Anthropic API key") } });
        vi.unstubAllEnvs();
    });
});
