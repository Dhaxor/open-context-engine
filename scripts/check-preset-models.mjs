// Checks that every model id we ship as a default still exists, without a key.
//
// Providers retire models a few times a year, and a retired default means a new
// user's first question ends in an error. This reads each provider's public
// model list, or its public docs page where the list needs a key, and fails
// when an id is gone, marked for retirement, or cannot be looked up. It fails in
// that last case too, because a check that quietly stops checking is no check.
//
//   node scripts/check-preset-models.mjs      (Node 22.18+, no install, no build)
//
// When it fails: pick a current id from the page it prints, change
// src/agent/presets.ts (or extension/src/shared/chat-models.ts), and add the old
// id to the preset's `retired` list if the provider has shut it down for good.
import * as fs from "node:fs";

const { PROVIDER_PRESETS, DEFAULT_TIER_MODELS } = await import("../src/agent/presets.ts");
const { CHAT_MODELS } = await import("../extension/src/shared/chat-models.ts");

const TRIES = 3;
const cache = new Map();

/** Status and body of a public page. Throws when the site cannot answer. */
async function get(url) {
  if (cache.has(url)) return cache.get(url);
  let problem;
  for (let i = 0; i < TRIES; i++) {
    if (i) await new Promise(r => setTimeout(r, 5000 * i));
    try {
      const res = await fetch(url, { headers: { "User-Agent": "model-list-check" }, signal: AbortSignal.timeout(30_000) });
      if (res.ok || res.status === 404) {
        const page = { status: res.status, body: await res.text() };
        cache.set(url, page);
        return page;
      }
      problem = `HTTP ${res.status}`;
    } catch (err) {
      problem = err?.cause?.code ?? err?.message ?? String(err);
    }
  }
  throw new Error(`${url} did not answer (${problem})`);
}

async function getList(url) {
  const { status, body } = await get(url);
  const list = status === 200 ? JSON.parse(body).data : undefined;
  if (!Array.isArray(list) || !list.length) throw new Error(`${url} no longer returns a model list`);
  return list;
}

async function getDoc(url, landmark) {
  const { status, body } = await get(url);
  if (status !== 200 || !landmark.test(body)) throw new Error(`${url} changed shape: update the check`);
  return body;
}

const ok = { ok: true };
const bad = why => ({ ok: false, why });
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One lookup per provider: resolves to ok or bad(why), throws when it cannot tell. */
const LOOKUP = {
  async ollama(id) {
    const [name, tag = "latest"] = id.split(":");
    const { status } = await get(`https://registry.ollama.ai/v2/library/${name}/manifests/${tag}`);
    return status === 200 ? ok : bad("is not in the Ollama library");
  },

  async openrouter(id) {
    const model = (await getList("https://openrouter.ai/api/v1/models")).find(m => m.id === id);
    if (!model) return bad("is not listed any more");
    if (model.expiration_date) return bad(`will be removed on ${model.expiration_date}`);
    if (!model.supported_parameters?.includes("tools")) return bad("no longer supports tool calling");
    if (id.endsWith(":free") && (Number(model.pricing?.prompt) || Number(model.pricing?.completion))) return bad("is not free any more");
    return ok;
  },

  async cerebras(id) {
    const model = (await getList("https://api.cerebras.ai/public/v1/models")).find(m => m.id === id);
    if (!model) return bad("is not listed any more");
    return model.deprecated ? bad("is marked deprecated") : ok;
  },

  async groq(id) {
    const page = await getDoc("https://console.groq.com/docs/models.md", /## \[Production Models\][\s\S]*## \[Preview Models\]/);
    const production = page.split("## [Production Models]")[1].split("## [Preview Models]")[0];
    // A row is "[label](/docs/model/<id>)<id>", with "Enterprise" before the
    // second id when free and developer accounts cannot use it.
    const row = production.match(new RegExp(`\\(/docs/model/${escape(id)}\\)(Enterprise)?`));
    if (!row) return bad("is not a production model any more");
    return row[1] ? bad("is for enterprise accounts only now") : ok;
  },

  async google(id) {
    const { status, body } = await get(`https://aistudio.google.com/docs/models/${id}.md`);
    if (status === 404) return bad("has no model page any more");
    if (!body.includes(`\`${id}\``)) throw new Error("the model page changed shape: update the check");
    return /\[deprecated\]\(|has been shut down/i.test(body) ? bad("is marked deprecated") : ok;
  },

  async openai(id) {
    const { status, body } = await get(`https://developers.openai.com/api/docs/models/${id}.md`);
    if (status === 404) return bad("has no model page any more");
    if (!body.includes(`Model ID: \`${id}\``)) throw new Error("the model page changed shape: update the check");
    const state = body.match(/^Status: (.+)$/m)?.[1];
    return state && /deprecated|shut ?down/i.test(state) ? bad(`is marked "${state}"`) : ok;
  },

  async anthropic(id) {
    const page = await getDoc("https://platform.claude.com/docs/en/about-claude/model-deprecations.md", /\| API model name \| Current state \|/);
    // Older models are listed under their dated name.
    const state = page.match(new RegExp(`^\\| ${escape(id)}(?:-\\d{8})? \\| (\\w+) \\|`, "m"))?.[1];
    if (!state) return bad("is not listed any more");
    return state === "Active" ? ok : bad(`is marked "${state}"`);
  },
};

/** provider id -> model id -> the places that use it */
const used = new Map();
const use = (provider, model, where) => {
  const models = used.get(provider) ?? used.set(provider, new Map()).get(provider);
  models.set(model, [...(models.get(model) ?? []), where]);
};
for (const p of PROVIDER_PRESETS) use(p.id, p.model, "preset");
for (const [provider, tiers] of Object.entries(DEFAULT_TIER_MODELS)) {
  for (const [tier, model] of Object.entries(tiers)) use(provider, model, `--route ${tier}`);
}
for (const [provider, models] of Object.entries(CHAT_MODELS)) {
  for (const model of models) use(provider, model, "VS Code list");
}

const lines = [];
let failed = 0;
for (const [provider, models] of used) {
  const page = PROVIDER_PRESETS.find(p => p.id === provider)?.modelsUrl;
  for (const [model, places] of models) {
    const label = `${provider.padEnd(10)} ${model}  (${places.join(", ")})`;
    let line;
    try {
      if (!LOOKUP[provider]) throw new Error("no lookup for this provider: add one to this script");
      const result = await LOOKUP[provider](model);
      line = result.ok ? `ok     ${label}` : `GONE   ${label}: ${result.why}. Current models: ${page}`;
    } catch (err) {
      line = `UNSURE ${label}: ${err.message}`;
    }
    if (!line.startsWith("ok")) {
      failed++;
      if (process.env.GITHUB_ACTIONS) console.log(`::error::${line}`);
    }
    lines.push(line);
    console.log(line);
  }
}
const verdict = failed ? `${failed} of ${lines.length} model ids need attention.` : `All ${lines.length} model ids are current.`;
console.log(`\n${verdict}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Default model ids\n\n${verdict}\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
}
process.exitCode = failed ? 1 : 0;
