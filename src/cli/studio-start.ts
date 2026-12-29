import { localAddress, localServer } from "../core/inference-policy";
import { fit, hardware, installedModels, modelInfo } from "../trace/local-models";
import type { OceFileConfig } from "./config-file";

export type FirstModel = {
  state: "ready" | "offline" | "missing" | "memory" | "incompatible";
  model?: string;
  vision?: boolean;
  thinking?: boolean;
  digest?: string;
  context?: number;
  installed: number;
  /** Launch snapshot, never a promise about memory at the time of a later request. */
  memory?: { free: number; smallestEstimate?: number };
};
export interface StudioOptions {
  offline?: boolean;
  provider?: string;
  agent?: string;
  apiKey?: string;
  llmBaseUrl?: string;
  llmModel?: string;
  route?: boolean;
  zeroCost?: boolean;
  headless?: boolean;
  hub?: string;
  host?: string;
  automaticModel?: boolean;
  resumeScheduled?: boolean;
  [key: string]: unknown;
}
const restricted = [
  "github",
  "gitlabIssues",
  "linearIssues",
  "jiraIssues",
  "issueComments",
  "inspectApp",
  "inspectStatic",
  "inspectServer",
  "inspectBuild",
  "accounts",
  "manageModels",
  "acp",
  "lsp",
  "terminal",
  "git",
  "phonePort",
  "reviewPort",
  "route",
  "toolRates",
  "allowShell",
  "fullAuto",
  "pluginCatalog",
  "resumeScheduled",
] as const;

export function offlineOptions(opts: StudioOptions) {
  if (!opts.offline) return;
  const blocked = restricted.filter((key) => !!opts[key]);
  if (
    blocked.length ||
    (opts.host && !["127.0.0.1", "::1", "localhost"].includes(opts.host)) ||
    (opts.hub && opts.hub !== "ollama")
  )
    throw Error(
      "Offline mode permits only local inference and isolated checks. Remove network integrations, external agents and host tools.",
    );
  opts.zeroCost = true;
  opts.sandboxShell = true;
  opts.mcp = false;
}

// Do not reinterpret a named model, endpoint or configured provider. A first
// launch probes only Ollama on the local machine, without credentials or files.
export function automaticEndpoint(
  o: StudioOptions,
  config: OceFileConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (
    o.headless ||
    o.resumeScheduled ||
    o.apiKey ||
    o.agent ||
    o.route ||
    o.llmModel ||
    (o.host && !["127.0.0.1", "::1", "localhost"].includes(o.host))
  )
    return;
  if (o.zeroCost) {
    if (o.provider && o.provider !== "ollama") return;
    return localAddress(o.llmBaseUrl ?? localServer);
  }
  if (
    o.llmBaseUrl ||
    (!o.automaticModel && o.provider) ||
    config.llm?.provider ||
    config.llm?.model ||
    config.llm?.baseUrl ||
    env.OPENAI_API_KEY?.trim() ||
    env.OPENAI_BASE_URL
  )
    return;
  try {
    return localAddress(env.OLLAMA_BASE_URL ?? localServer);
  } catch {
    // A remote endpoint in the environment is never an implicit choice.
    return localServer;
  }
}
type Inventory = Awaited<ReturnType<typeof installedModels>>;
export async function chooseFirstModel(
  origin: string,
  free = hardware().free,
): Promise<{ status: FirstModel; models: Inventory }> {
  origin = localAddress(origin);
  const signal = AbortSignal.timeout(2200);
  let models: Inventory;
  try {
    models = await installedModels(origin, signal);
  } catch {
    return { status: { state: "offline", installed: 0 }, models: [] };
  }
  const installed = models.length;
  if (!installed) return { status: { state: "missing", installed }, models };
  const candidates = models.filter((m) => fit(m.size, free).fits);
  if (!candidates.length) {
    // Zero means the runtime supplied no usable size. It is not evidence
    // that a model is tiny, or that a lack of RAM prevented loading it.
    const smallest = models.reduce((n, m) => (m.size > 0 && m.size < n ? m.size : n), Infinity);
    const memory = Number.isFinite(smallest)
      ? { free, smallestEstimate: fit(smallest, free).required }
      : { free };
    return { status: { state: "memory", installed, memory }, models };
  }
  // Prefer an explicit coding model and then the largest weights that fit
  // with headroom. Validate native chat/tool support before suggesting it.
  const rank = (name: string) => (/code|coder|devstral|codestral/i.test(name) ? 1 : 0);
  candidates.sort((a, b) => rank(b.name) - rank(a.name) || b.size - a.size || a.name.localeCompare(b.name));
  for (const model of candidates.slice(0, 5)) {
    if (signal.aborted) break;
    try {
      const info = await modelInfo(model.name, signal, origin);
      if (info.chat && info.tools)
        return {
          status: {
            state: "ready",
            installed,
            model: model.name,
            digest: model.digest,
            vision: info.vision,
            thinking: info.thinking,
            context: info.context,
          },
          models,
        };
    } catch {
      /* Do not assume tool use or a local identity from its name. */
    }
  }
  return { status: { state: "incompatible", installed }, models };
}
