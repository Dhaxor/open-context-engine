import { PROVIDER_PRESETS, type ProviderPreset } from "../agent/presets";
import { AnthropicCaller, GoogleCaller, OpenAICaller, type LLMCaller } from "../agent/providers";
import { localAddress, localTag, savedInference } from "../core/inference-policy";
import { z } from "zod";
import { randomUUID } from "node:crypto";

export type AccountChoice = {
  id: string;
  provider: string;
  label: string;
  model: string;
  source: string;
  billing: "local" | "free-tier" | "paid";
  available: boolean;
  connected: boolean;
  setup?: string;
};
export type AccountList = { enabled: boolean; zeroCost: boolean; choices: AccountChoice[] };
const edit = z.strictObject({
  id: z.string().min(1).max(130),
  action: z.enum(["enable", "disconnect"]),
  confirm: z.literal(true),
  model: z.string().max(120),
});
type Item = { view: AccountChoice; preset?: ProviderPreset; origin?: string };
type Grant = { item: Item; session: string };
function entry(preset: ProviderPreset, source: string, available: boolean): Item {
  const base = preset.keyEnv.find((p) => source === p || source.startsWith(p + "_"))!;
  const alias = source === base ? "" : source.slice(base.length + 7);
  const id = "account:" + preset.id + (alias ? ":" + alias.toLowerCase() : "");
  return {
    preset,
    view: {
      id,
      label: preset.label + (alias ? " · " + alias : ""),
      provider: preset.id,
      model: preset.model,
      source,
      billing: preset.cost === "free" ? "local" : preset.cost,
      connected: false,
      available,
      setup: preset.modelsUrl,
    },
  };
}

// Shared only with worktrees opened by this project. Credentials stay in the
// process environment or native CLI. The view never contains key material.
export class ProjectAccounts {
  private grants = new Map<string, Grant>();
  private locals: Item[] = [];
  private revision = 0;
  constructor(
    private enabled: boolean,
    private zeroCost: boolean,
    private env: NodeJS.ProcessEnv = process.env,
    private localApi?: string,
  ) {}
  private candidates() {
    const rows: Item[] = [];
    const show = this.enabled && !this.zeroCost;
    for (const p of PROVIDER_PRESETS) {
      if (!p.keyEnv.length) continue;
      const base = show ? p.keyEnv.find((s) => !!this.env[s]?.trim()) : undefined;
      rows.push(entry(p, base ?? p.keyEnv[0], !!base));
      if (show) {
        for (const prefix of p.keyEnv) {
          // Multiple accounts require an explicit, public alias under the
          // provider-specific prefix, never an arbitrary variable name.
          for (const name of Object.keys(this.env)
            .filter(
              (n) =>
                n.startsWith(prefix + "_TRACE_") && /^[A-Z][A-Z0-9_]{0,15}$/.test(n.slice(prefix.length + 7)),
            )
            .sort()
            .slice(0, 8)) {
            const candidate = entry(p, name, !!this.env[name]?.trim());
            if (!rows.some((r) => r.view.id === candidate.view.id)) rows.push(candidate);
          }
        }
      }
    }
    return [...this.locals, ...rows];
  }
  list(): AccountList {
    return {
      enabled: this.enabled && !this.zeroCost,
      zeroCost: this.zeroCost,
      choices: this.candidates().map(({ view }) => ({ ...view, connected: this.grants.has(view.id) })),
    };
  }
  async scanLocal(address?: string) {
    const rev = ++this.revision;
    const guard = savedInference();
    const origin = localAddress(address ?? guard?.address ?? this.localApi ?? "http://127.0.0.1:8080");
    if (guard && localAddress(guard.address) !== origin) throw Error("Use your approved local endpoint.");
    const reply = await fetch(origin + "/v1/models", {
      redirect: "error",
      signal: AbortSignal.timeout(3500),
      credentials: "omit",
    });
    if (!reply.ok || !reply.body) throw Error("No compatible local runtime at this address.");
    const chunks: Buffer[] = [];
    let count = 0;
    for await (const chunk of reply.body as unknown as AsyncIterable<Uint8Array>) {
      count += chunk.byteLength;
      if (count > 262144) throw Error("Local model list too large.");
      chunks.push(Buffer.from(chunk));
    }
    const rows = JSON.parse(Buffer.concat(chunks).toString("utf8")).data;
    if (!Array.isArray(rows)) throw Error("Expected a local OpenAI-compatible model list.");
    const models = [
      ...new Set(rows.map((row) => row?.id).filter((m) => localTag(m) && m.length <= 96)),
    ] as string[];
    const list: Item[] = models.slice(0, 12).map((model) => ({
      origin,
      view: {
        id: "local:" + model,
        provider: "custom",
        label: "Local API",
        model,
        source: origin,
        billing: "local",
        connected: false,
        available: true,
      },
    }));
    // Do not repoint a connected model to a new address after a rescan.
    if (rev !== this.revision) throw Error("A newer model scan replaced this one.");
    for (const [id, grant] of this.grants)
      if (grant.item.origin && !list.some((r) => r.view.id === id && r.origin === grant.item.origin))
        this.grants.delete(id);
    this.locals = list;
    return this.list();
  }
  change(input: unknown) {
    const parsed = edit.safeParse(input);
    if (!parsed.success) throw Error("Review the account and model first.");
    const { id, model, action } = parsed.data;
    if (action === "disconnect") {
      const grant = this.grants.get(id);
      if (!grant || grant.item.view.model !== model) throw Error("Refresh the account list.");
      this.grants.delete(id);
    } else {
      if (this.grants.has(id)) throw Error("This connection is already active.");
      const item = this.candidates().find((r) => r.view.id === id);
      if (
        !item ||
        !item.view.available ||
        item.view.model !== model ||
        (!item.origin && (this.zeroCost || !this.enabled || savedInference()))
      )
        throw Error(
          "Refresh the available accounts. Hosted accounts require --accounts and paid inference permission.",
        );
      this.grants.set(id, { item, session: randomUUID() });
    }
    return this.list();
  }
  active() {
    return [...this.grants.values()].map(({ item, session }) => ({ ...item.view, session }));
  }
  caller(id: string): LLMCaller {
    const grant = this.grants.get(id);
    if (!grant) throw Error("Reconnect this account from Agent hub.");
    return {
      call: async (messages, tools, system, stream, signal) => {
        if (this.grants.get(id) !== grant)
          throw Error("The selected account is disconnected. Choose an agent.");
        const { view, preset, origin } = grant.item;
        let caller: LLMCaller;
        if (origin) caller = new OpenAICaller(view.model, "local", origin + "/v1");
        else {
          if (!preset || !this.enabled || this.zeroCost || savedInference())
            throw Error("Hosted inference is disabled.");
          const key = this.env[view.source]?.trim();
          if (!key) throw Error("The selected account is no longer available.");
          caller =
            preset.provider === "anthropic"
              ? new AnthropicCaller(view.model, key)
              : preset.provider === "google"
                ? new GoogleCaller(view.model, key)
                : new OpenAICaller(view.model, key, preset.baseUrl);
        }
        try {
          return await caller.call(messages, tools, system, stream, signal);
        } catch {
          signal?.throwIfAborted();
          throw Error("Provider request failed. Check the selected model, account access and limits.");
        }
      },
    };
  }
}
