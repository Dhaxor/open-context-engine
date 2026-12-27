// Verify the local runtime and file on both sides of a paired trial.
// Never open a path supplied by the server or send a local path to it.
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

function trialOptions(env) {
  const time = env.TRACE_BENCH_TIMEOUT_MS ?? "90000";
  const limit = env.TRACE_BENCH_REPAIRS ?? "0";
  const first = env.TRACE_BENCH_FIRST ?? "trace";
  if (!/^[1-9]\d{3,5}$/.test(time) || Number(time) > 600000)
    throw Error("Choose a deadline of 1000 to 600000 ms.");
  if (!/^[0-3]$/.test(limit)) throw Error("Choose 0 to 3 repairs.");
  if (!["trace", "opencode"].includes(first)) throw Error("Start with trace or opencode.");
  return { timeoutMs: Number(time), repairs: Number(limit), first: first === "trace" ? 0 : 1 };
}

async function identifyModel(endpoint, model, gguf) {
  const get = async (route, options) => {
    const r = await fetch(endpoint.slice(0, -3) + route, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw Error("Cannot verify local model at " + route);
    return r.json();
  };
  if (/cloud/i.test(model)) throw Error("Choose a local model.");
  if (gguf === undefined) {
    const tag = (await get("/api/tags")).models.find((m) => m.name === model);
    if (!/^[0-9a-f]{64}$/.test(tag?.digest) || tag.remote_model || tag.remote_host)
      throw Error("Choose an already installed local Ollama model with its full tag.");
    const info = await get("/api/show", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
    });
    if (
      info.remote_model ||
      info.remote_host ||
      info.details?.format !== "gguf" ||
      !info.capabilities?.includes("tools")
    )
      throw Error("Choose a local tool-capable GGUF model.");
    return { runtime: "ollama", digest: tag.digest };
  }
  if (!path.isAbsolute(gguf) || !(await fs.stat(gguf)).isFile())
    throw Error("Choose an absolute path to a regular GGUF file.");
  const props = await get("/props");
  const inventory = await get("/v1/models");
  if (
    props.model_path !== gguf ||
    props.model_alias !== model ||
    !inventory.data?.some((m) => m.id === model && m.owned_by === "llamacpp") ||
    props.chat_template_caps?.supports_tools !== true ||
    props.chat_template_caps?.supports_tool_calls !== true
  )
    throw Error(
      "Start a dedicated local llama-server with this GGUF path, alias and a tool-capable template.",
    );
  const hash = createHash("sha256");
  const file = await fs.open(gguf, "r");
  try {
    const header = Buffer.alloc(4);
    await file.read(header, 0, 4, 0);
    if (!header.equals(Buffer.from("GGUF"))) throw Error("Expected GGUF data.");
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
  } finally {
    await file.close();
  }
  return {
    runtime: "llama.cpp",
    build: props.build_info,
    context: props.default_generation_settings?.n_ctx,
    digest: hash.digest("hex"),
  };
}
// After a cancelled stream the server may keep processing a large prompt.
// Require two idle samples on the single inference slot, outside the trial clock.
async function waitForIdle(endpoint, maxWaitMs = 180000) {
  const start = performance.now();
  let idle = false;
  for (;;) {
    const remaining = maxWaitMs - (performance.now() - start);
    if (remaining < 1) throw Error("Local model still busy. Stop other clients and retry.");
    const res = await fetch(endpoint.slice(0, -3) + "/slots", {
      redirect: "error",
      signal: AbortSignal.timeout(Math.ceil(Math.min(remaining, 5000))),
    });
    const slots = res.ok && (await res.json());
    if (!Array.isArray(slots) || slots.length !== 1 || typeof slots[0]?.is_processing !== "boolean")
      throw Error("Use a dedicated llama-server with one slot and /slots enabled.");
    if (idle && !slots[0].is_processing) return Math.round(performance.now() - start);
    idle = !slots[0].is_processing;
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
}
module.exports = { trialOptions, identifyModel, waitForIdle };
