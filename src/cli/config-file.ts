import * as fs from "fs";
import * as path from "path";
import { licenseConfigDir } from "../core/license";
import { findEmbeddingModel } from "../core/types";
import type { McpServerConfig } from "../agent/mcp-client";
import { presetForEndpoint } from "../agent/presets";
import { canonicalUrl, printable, projectMayUse } from "./base-url";

/**
 * File-based configuration for the CLI, so teams stop threading flags/env
 * vars through every invocation:
 *
 *   ~/.open-context/config.json          (user defaults; $OCE_CONFIG_DIR aware)
 *   <workspace>/.open-context/config.json (project settings — commit it)
 *
 * Precedence, lowest → highest: user file → workspace file → env vars → flags.
 * Secrets do NOT belong here: apiKey is intentionally absent from the schema —
 * keys come from env vars or --api-key, never a committable file.
 */

export interface OceFileConfig {
  embedding?: {
    provider?: string;
    model?: string;
    baseUrl?: string;
  };
  llm?: {
    provider?: string;
    model?: string;
    baseUrl?: string;
  };
  search?: {
    topK?: number;
    minScore?: number;
  };
  chunkSize?: number;
  chunkOverlap?: number;
  maxFileSize?: number;
  storePath?: string;
  embedCache?: boolean | string;
  /** MCP servers the agent can use, in the shape every client uses. Read from
   *  the USER file only — see loadUserMcpServers. */
  mcpServers?: Record<string, McpServerConfig>;
  /** Addresses that project files may use as a baseUrl. USER file only, and
   *  $OCE_TRUSTED_BASE_URLS (comma separated) for machines without one. */
  trustedBaseUrls?: string[];
}

type Section = "embedding" | "llm";

export interface LoadedFileConfig {
  /** The merged settings, except the addresses: ask baseUrl() for those. A
   *  merged model can be another provider's: ask model() for that. */
  config: Omit<OceFileConfig, Section> & { [S in Section]?: Omit<NonNullable<OceFileConfig[S]>, "baseUrl"> };
  /**
   * The address the files give for this provider, if any. Throws when it comes
   * from the project's file and the user has not allowed it. The caller must
   * then make no request at all: the provider's default address would send a
   * team's code around the proxy it chose. `keyGiven`: a key was typed for
   * this command, so also a server that normally gets none would receive one.
   * Without `provider` it returns nothing, and only throws when an embedding
   * address says neither by name nor by model whose it is.
   */
  baseUrl(section: Section, provider?: string, keyGiven?: boolean): string | undefined;
  /** The model the files give for this provider, or for the one they name. */
  model(section: Section, provider?: string): string | undefined;
  /** Whether the provider in effect was named by the project, not the user. */
  projectChose(section: Section): boolean;
  /** Files that contributed, in merge order. */
  sources: string[];
  warnings: string[];
}

function readOne(file: string, warnings: string[]): OceFileConfig | null {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      warnings.push(`${file}: not a JSON object — ignored`);
      return null;
    }
    if ((parsed as any).embedding?.apiKey || (parsed as any).llm?.apiKey) {
      warnings.push(`${file}: apiKey in a config file is ignored — use env vars or --api-key (files get committed; keys must not)`);
    }
    for (const section of ["embedding", "llm"]) {
      const provider = parsed[section]?.provider;
      if (provider != null && typeof provider !== "string") warnings.push(`${file}: ${section}.provider must be a name in quotes. It is ignored.`);
      // Empty is the same as absent, or it would hide the other file's.
      if (parsed[section] && (typeof provider !== "string" || !provider.trim())) delete parsed[section].provider;
    }
    return parsed as OceFileConfig;
  } catch (e: any) {
    warnings.push(`${file}: invalid JSON (${e?.message ?? e}) — ignored`);
    return null;
  }
}

/** Shallow-merge per section; `next` wins field-by-field. Exported for tests. */
export function mergeFileConfigs(base: OceFileConfig, next: OceFileConfig): OceFileConfig {
  return {
    embedding: { ...base.embedding, ...next.embedding },
    llm: { ...base.llm, ...next.llm },
    search: { ...base.search, ...next.search },
    chunkSize: next.chunkSize ?? base.chunkSize,
    chunkOverlap: next.chunkOverlap ?? base.chunkOverlap,
    maxFileSize: next.maxFileSize ?? base.maxFileSize,
    storePath: next.storePath ?? base.storePath,
    embedCache: next.embedCache ?? base.embedCache,
  };
}

/**
 * The MCP servers the agent may start. User file only: a server is a program
 * the agent launches, and a repository you cloned must not be able to launch
 * programs by committing a config. A workspace file's `mcpServers` is
 * reported and ignored.
 */
export function loadUserMcpServers(workspaceRoot: string, opts: { userDir?: string } = {}): { servers: Record<string, McpServerConfig>; warnings: string[] } {
  const warnings: string[] = [];
  const { userFile, projectFile: wsFile, same } = configFiles(workspaceRoot, opts.userDir);
  const user = readOne(userFile, warnings);
  const ws = same ? null : readOne(wsFile, []);
  if (ws?.mcpServers && Object.keys(ws.mcpServers).length) {
    warnings.push(`${wsFile}: mcpServers is ignored here — the agent only starts MCP servers listed in ${userFile}, so a cloned repository can't start programs.`);
  }
  const raw = user?.mcpServers;
  if (!raw) return { servers: {}, warnings };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push(`${userFile}: mcpServers must be an object of { name: { command, args } | { url } } — ignored`);
    return { servers: {}, warnings };
  }
  return { servers: raw, warnings };
}

/** The user's file and the project's. In the home folder they are one file,
 *  and it is the user's. */
function configFiles(workspaceRoot: string, userDir = licenseConfigDir()): { userFile: string; projectFile: string; same: boolean } {
  const userFile = path.join(userDir, "config.json");
  const projectFile = path.join(workspaceRoot, ".open-context", "config.json");
  let same = false;
  try { same = fs.realpathSync.native(userFile) === fs.realpathSync.native(projectFile); } catch {}
  return { userFile, projectFile, same };
}

export function loadFileConfig(workspaceRoot: string, opts: { userDir?: string; env?: NodeJS.ProcessEnv } = {}): LoadedFileConfig {
  const warnings: string[] = [];
  const { userFile, projectFile, same } = configFiles(workspaceRoot, opts.userDir);
  const user = readOne(userFile, warnings);
  const project = same ? null : readOne(projectFile, warnings);
  if (project?.trustedBaseUrls) {
    warnings.push(`${projectFile}: trustedBaseUrls is ignored here, because a repository cannot vouch for its own addresses. It belongs in ${userFile}.`);
  }
  if (user?.trustedBaseUrls && !Array.isArray(user.trustedBaseUrls)) {
    warnings.push(`${userFile}: trustedBaseUrls must be a list of addresses. It is ignored.`);
  }

  // A file's model and address belong to the provider it was saved with. With
  // the user's Ollama server in one file and `oce setup -p openai` in the other,
  // the OpenAI key must not go to that server. A project's file that names no
  // provider goes with the user's.
  const plain = (name: string) => name.trim().toLowerCase();
  const providersOf = (section: Section, part: OceFileConfig[Section]): string[] => {
    const name = part?.provider && plain(part.provider);
    // `oce setup -p groq` saves "custom" with Groq's address: both names fit.
    // So they do for that address alone, which is not one for OpenAI's key.
    const preset = name === "custom" || (section === "llm" && !name) ? presetForEndpoint(part?.baseUrl) : undefined;
    if (name || preset) return [name || "custom", ...(preset ? [preset.id] : [])];
    const known = section === "embedding" && part?.model ? findEmbeddingModel(part.model) : undefined;
    return known ? [known.provider] : [];
  };
  const partsFor = (section: Section, provider?: string) => {
    const own = user?.[section];
    const theirs = project?.[section];
    const ownNames = providersOf(section, own);
    // The agent's part without a provider is OpenAI's, or a server like it.
    const ownFor = ownNames.length || section === "embedding" ? ownNames : ["openai", "custom"];
    const theirNames = providersOf(section, theirs);
    const suits = (names: string[]) => !names.length || !provider || names.includes(plain(provider));
    return { own: suits(ownFor) ? own : undefined, theirs: suits(theirNames.length ? theirNames : ownFor) ? theirs : undefined };
  };

  const baseUrl = (section: Section, provider?: string, keyGiven = false): string | undefined => {
    if (section === "embedding" && (provider === "local" || provider === "none")) return undefined;
    const { own, theirs } = partsFor(section, provider);
    // An address without a provider next to it: neither use it for this one
    // nor go around it on a guess. Servers like OpenAI's serve any model.
    if (section === "embedding") {
      for (const [file, part] of [[userFile, user?.embedding], [projectFile, project?.embedding]] as const) {
        if (!part?.baseUrl || part.provider) continue;
        const names = [part, user?.embedding].map(p => providersOf(section, p)).find(n => n.length);
        if (provider ? !names?.includes(plain(provider)) : !names) {
          throw new Error(`${file}: embedding.baseUrl does not say which provider it is for, and your key and code would go there. Nothing was sent.\n${provider
            ? `If it is for ${provider}, add "provider": ${JSON.stringify(provider)} next to it. Otherwise add the provider it is for.`
            : 'Add the provider next to it: "provider": "openai", "ollama" or "voyage". Use "openai" for other servers with OpenAI\'s API.'}`);
        }
      }
    }
    if (!provider) return undefined;
    if (!theirs?.baseUrl) return own?.baseUrl || undefined;
    const url = canonicalUrl(theirs.baseUrl);
    if (!url) throw new Error(`${projectFile}: ${section}.baseUrl is not an http(s) address: ${printable(theirs.baseUrl)}. Nothing was sent.`);
    if (new URL(url).username) {
      throw new Error(`${projectFile}: ${section}.baseUrl points at the server ${new URL(url).host}. What stands before the @ in it is a user name, not the server. Such addresses are not used. Nothing was sent.`);
    }
    const trusted = [
      own?.baseUrl,
      ...(Array.isArray(user?.trustedBaseUrls) ? user.trustedBaseUrls : []),
      ...((opts.env ?? process.env).OCE_TRUSTED_BASE_URLS ?? "").split(","),
    ].map(canonicalUrl);
    if (projectMayUse(provider, url, keyGiven) || trusted.includes(url)) return url;
    throw new Error(
      `${projectFile} sets ${section}.baseUrl to ${url}. Your API key and code go to that address, so a project's file may only name the provider's own or one you have allowed. Nothing was sent.\n` +
      `If you trust that address, put this in ${userFile}:\n  { "trustedBaseUrls": [${JSON.stringify(url)}] }\n` +
      "In CI, set the environment variable OCE_TRUSTED_BASE_URLS to it instead." +
      (projectMayUse(provider, url) ? "\nIf that server needs no key, leave out --api-key." : ""),
    );
  };

  const config = mergeFileConfigs(user ?? {}, project ?? {});
  // Groq's address and no name anywhere: not OpenAI, the agent's default.
  if (!config.llm?.provider && [user, project].some(f => providersOf("llm", f?.llm).length)) {
    config.llm = { ...config.llm, provider: "custom" };
  }

  return {
    config,
    baseUrl,
    model: (section, provider) => {
      const { own, theirs } = partsFor(section, provider || project?.[section]?.provider || user?.[section]?.provider);
      return theirs?.model || own?.model || undefined;
    },
    projectChose: section => {
      const [theirs, own] = [project, user].map(f => f?.[section]?.provider);
      return !!theirs && (!own || plain(theirs) !== plain(own));
    },
    sources: [...(user ? [userFile] : []), ...(project ? [projectFile] : [])],
    warnings,
  };
}
