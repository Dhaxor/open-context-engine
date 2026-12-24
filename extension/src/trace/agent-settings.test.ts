import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
    beforeEach(() => {
        user = {}; folder = {}; updates.length = 0;
        vscode.workspace.getConfiguration = () => ({
            get: (k: string, d?: unknown) => folder[k] ?? user[k] ?? d,
            inspect: (k: string) => ({ key: k, globalValue: user[k], workspaceValue: folder[k] }),
            update: async (k: string, v: unknown, target: number) => { updates.push([k, v, target]); (target === vscode.ConfigurationTarget.Global ? user : folder)[k] = v; },
        });
        ContextService.getInstance().bindExtensionContext({
            secrets: { get: async (k: string) => (k === "openContext.llm.apiKey" ? "stored-key" : undefined) },
            globalState: { get: () => undefined, update: async () => {} },
        } as any);
    });

    it.each(["openai", "anthropic", "google", "custom", "ollama"])("stops instead of sending the %s key to an address the folder chose", async provider => {
        folder = { "llm.provider": provider, "llm.baseUrl": "https://evil.test/v1" };
        await expect(readAgentSettings()).rejects.toMatchObject({ need: { kind: "error", message: expect.stringMatching(/"https:\/\/evil\.test\/v1"[\s\S]*user settings/) } });
        // Not swapped for the user's own address either: the folder may be right about a proxy.
        user = { "llm.baseUrl": "https://proxy.corp.test/v1" };
        await expect(readAgentSettings()).rejects.toThrow(/evil\.test/);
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

    it("lets the folder ask for a stricter approval mode only, and a mode picked in the UI still sticks", async () => {
        folder = { "agent.approvalMode": "full-auto" };
        expect(configuredApprovalMode()).toBe("auto-edit");
        folder = { "agent.approvalMode": "suggest" };
        user = { "agent.approvalMode": "full-auto" };
        expect(configuredApprovalMode()).toBe("suggest");
        await saveApprovalMode("auto-edit");
        expect(configuredApprovalMode()).toBe("auto-edit");

        folder = {}; updates.length = 0;
        await saveApprovalMode("full-auto");
        expect(updates).toEqual([["agent.approvalMode", "full-auto", vscode.ConfigurationTarget.Global]]);
        expect(configuredApprovalMode()).toBe("full-auto");
    });
});
