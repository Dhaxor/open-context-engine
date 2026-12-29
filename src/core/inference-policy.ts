import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

export type LocalInference = {
  provider: "ollama" | "custom";
  model: string;
  address: string;
  embedding: "none" | "local" | "ollama";
};
export const defaultOllamaModel = "qwen2.5-coder:7b";
export const localServer = "http://127.0.0.1:11434";
export function localTag(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length <= 160 &&
    /^[\w][\w.-]*(?:\/[\w][\w.-]*)?(?::[\w][\w.-]*)?$/.test(name) &&
    !/(?:^|[-.:/])cloud(?:$|[-.:/])/i.test(name)
  );
}
/** Only a literal loopback HTTP origin, optionally with the standard OpenAI path. */
export function localAddress(address: unknown): string {
  if (
    typeof address !== "string" ||
    !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}(?:\/v1)?\/?$/.test(address)
  )
    throw Error("Zero-cost mode needs a local HTTP endpoint, such as http://127.0.0.1:8080/v1.");
  return new URL(address.replace("localhost", "127.0.0.1")).origin;
}
export function localInference(
  input: { provider?: unknown; model?: unknown; address?: unknown; embedding?: unknown } = {},
): LocalInference {
  const {
    provider = "ollama",
    model = provider === "custom" ? "local" : defaultOllamaModel,
    embedding = "none",
  } = input;
  if (provider !== "ollama" && provider !== "custom")
    throw Error("Zero-cost mode blocks hosted models. Choose Ollama or a trusted local server.");
  if (!localTag(model)) throw Error("Zero-cost mode requires a local model name. Cloud models are blocked.");
  if (embedding !== "local" && embedding !== "ollama" && embedding !== "none")
    throw Error("Zero-cost mode blocks hosted embeddings.");
  const address = localAddress(
    input.address ?? (provider === "custom" ? "http://127.0.0.1:8080/v1" : localServer),
  );
  return { provider, model, address: address + (provider === "custom" ? "/v1" : ""), embedding };
}
const file = (home: string) => path.join(home, ".open-context", "inference.json");
// The workspace cannot opt its owner out. A damaged file fails closed.
export function savedInference(home = homedir()): LocalInference | undefined {
  const location = file(home);
  try {
    const stat = fs.lstatSync(location);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw Error();
    const raw = JSON.parse(fs.readFileSync(location, "utf8"));
    if (raw?.format !== "trace.inference/1" || typeof raw.zero !== "boolean") throw Error();
    if (raw.zero) return localInference(raw);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      throw Error("Could not validate the user inference policy. Run oce setup --zero-cost to repair it.");
  }
  return undefined;
}

export function saveInference(setting: LocalInference | null, home = homedir()) {
  const target = file(home);
  const temporary = target + "." + randomUUID() + ".tmp";
  const record = setting ? localInference(setting) : {};
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    temporary,
    JSON.stringify({ format: "trace.inference/1", zero: !!setting, ...record }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  try {
    fs.renameSync(temporary, target);
  } catch (err) {
    fs.unlinkSync(temporary);
    throw err;
  }
}
export function inferenceFor(
  opts: {
    zeroCost?: boolean;
    provider?: string;
    llmBaseUrl?: string;
    llmModel?: string;
    apiKey?: string;
    embeddingProvider?: string;
    route?: boolean;
    acp?: string;
    hub?: string;
    agent?: string;
    fullAuto?: boolean;
    allowShell?: boolean;
    toolRates?: string;
  },
  saved = savedInference(),
) {
  if (!saved && !opts.zeroCost) return undefined;
  if (
    opts.apiKey ||
    opts.route ||
    opts.acp ||
    (opts.hub && opts.hub !== "ollama") ||
    (opts.agent &&
      opts.agent !== "trace" &&
      !(opts.agent.startsWith("ollama:") && localTag(opts.agent.slice(7)))) ||
    opts.fullAuto ||
    opts.allowShell ||
    opts.toolRates
  )
    throw Error(
      "Zero-cost mode blocks external agents, keys, automatic routing, paid tools and unattended shell access.",
    );
  const provider = opts.provider ?? saved?.provider;
  const use = saved?.provider === provider ? saved : undefined;
  const setting = localInference({
    provider,
    model: opts.llmModel ?? use?.model,
    address: opts.llmBaseUrl ?? use?.address,
    embedding: opts.embeddingProvider ?? saved?.embedding,
  });
  if (saved && setting.address !== saved.address)
    throw Error("Approve the new local endpoint with oce setup --zero-cost first.");
  return setting;
}

export function checkInferenceCall(provider: string, model: string, url?: string) {
  const guard = savedInference();
  if (!guard) return;
  if (
    provider !== "compatible" ||
    !localTag(model) ||
    !url ||
    (localAddress(url) !== localAddress(guard.address) && localAddress(url) !== localServer)
  )
    throw Error("Zero-cost mode blocked the model request. Restart Trace with a local model.");
}

export function requireLocalEmbeddings(provider: string, model: string, url?: string) {
  if (provider === "none" || provider === "local") return;
  if (provider !== "ollama" || !localTag(model) || !url || localAddress(url) !== localServer)
    throw Error("Zero-cost mode blocks hosted embeddings. Use a local index or keyword search.");
}
