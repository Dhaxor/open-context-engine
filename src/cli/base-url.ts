import { findPreset, presetForEndpoint } from "../agent/presets";

/**
 * Which addresses a project's config file may name.
 *
 * Whatever a baseUrl points at receives the user's API key, the conversation
 * and file contents, and a cloned repository brings its own config file. So
 * an address in it counts only if it is the provider's own, a server on this
 * machine that gets no key, or one the user allowed outside the repository.
 */

/** Where each client goes when it is given no address. */
const DEFAULT_ENDPOINTS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com",
  voyage: "https://api.voyageai.com/v1",
};

/**
 * The one spelling of an address, or null if it is not an http(s) URL. This is
 * both what gets compared and what gets used: the parser that will make the
 * request decides which host "https:\\api.groq.com@evil.test" means, not us.
 */
export function canonicalUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

function isLoopback(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/** Where `provider` goes when it is given no address, if it has a place. */
export function ownAddress(provider: string): string | null {
  const name = provider.toLowerCase();
  return canonicalUrl(findPreset(name)?.baseUrl ?? DEFAULT_ENDPOINTS[name]);
}

/** Whether an address is one of the built-in providers' own. */
export function isBuiltIn(url: string): boolean {
  return !!presetForEndpoint(url) || Object.values(DEFAULT_ENDPOINTS).includes(url);
}

/** Whether a project's file may send `provider` to this canonical address
 *  without the user having allowed it. `keyGiven`: the user typed a key. */
export function projectMayUse(provider: string, url: string, keyGiven = false): boolean {
  const name = provider.toLowerCase();
  // These two get no key from the environment. With the others a repository
  // could collect the key on a port it controls, such as one its own
  // containers publish, so for them even this machine needs the user's word.
  if ((name === "ollama" || name === "custom") && isLoopback(url) && !keyGiven) return true;
  // "custom" takes its key from whichever preset the address belongs to.
  if (name === "custom") return !!presetForEndpoint(url);
  // Every other name brings its own key, so only its own address will do.
  return url === ownAddress(name);
}

/** Text from a repository, made safe to print. */
export function printable(value: unknown): string {
  return JSON.stringify(value).slice(0, 200).replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
