import * as os from "node:os";
import { randomUUID } from "node:crypto";

const base = "http://127.0.0.1:11434";
const GB = 1_000_000_000;
// Published sizes are approximate. Only these literal tags may trigger a pull.
export const catalogue = [
  { name: "qwen3:0.6b", size: 523_000_000 },
  { name: "qwen3:1.7b", size: 1.4 * GB },
  { name: "qwen3:4b", size: 2.5 * GB },
  { name: "qwen3:8b", size: 5.2 * GB },
  { name: "qwen3:14b", size: 9.3 * GB },
];
export function hardware() {
  const limit = process.constrainedMemory?.() || Infinity;
  const total = Math.min(os.totalmem(), limit);
  const free = Math.min(total, process.availableMemory?.() ?? os.freemem());
  return { total, free, cores: os.availableParallelism(), platform: process.platform, arch: process.arch };
}
export function fit(size: number, free: number) {
  // Approximate weight bytes plus a cache/runtime allowance and host headroom.
  const required = Math.ceil(size * 1.25) + 2 * GB;
  return { required, fits: size > 0 && free >= required };
}
export function isLocalTag(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length <= 160 &&
    /^[\w][\w.-]*(?:\/[\w][\w.-]*)?(?::[\w][\w.-]*)?$/.test(name) &&
    !/(?:^|[-.:/])cloud(?:$|[-.:/])/i.test(name)
  );
}
const bytes = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0);
const digest = (s: unknown) => (typeof s === "string" && /^[a-f0-9]{64}$/i.test(s) ? s : undefined);
const label = (s: unknown) => (typeof s === "string" && /^[\w. +_-]{1,48}$/.test(s) ? s : undefined);
type Row = {
  name: string;
  size: number;
  digest?: string;
  parameters?: string;
  quant?: string;
  loaded?: number;
  vram?: number;
};
type Download = {
  id: string;
  name: string;
  state: "running" | "complete" | "cancelled" | "failed";
  phase: string;
  received: number;
  total: number;
};
async function request(endpoint: string, body?: object, signal = AbortSignal.timeout(4500)) {
  const res = await fetch(base + "/api/" + endpoint, {
    redirect: "error",
    signal,
    ...(body
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw Error("Ollama did not accept the request (" + res.status + ").");
  }
  return res;
}
async function* records(res: Response, stream = false) {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      text += value ?? "";
      if (text.length > 2 * 1024 * 1024) throw Error("Ollama response too large.");
      if (stream) {
        const lines = text.split("\n");
        text = lines.pop()!;
        for (const line of lines) if (line.trim()) yield JSON.parse(line);
      }
      if (done) break;
    }
    if (text.trim()) yield JSON.parse(text);
  } finally {
    await reader.cancel().catch(() => {});
  }
}
async function read(endpoint: string, body?: object, signal?: AbortSignal) {
  for await (const value of records(await request(endpoint, body, signal))) return value;
  throw Error("Empty Ollama response.");
}

async function inventory(endpoint: "tags" | "ps"): Promise<Row[]> {
  const data = await read(endpoint);
  if (!Array.isArray(data?.models)) throw Error("Invalid Ollama inventory.");
  const rows: Row[] = [];
  for (const item of data.models) {
    if (!isLocalTag(item?.name) || item.remote_model || item.remote_host || item.details?.remote_model)
      continue;
    rows.push({
      name: item.name,
      size: bytes(item.size),
      digest: digest(item.digest),
      parameters: label(item.details?.parameter_size),
      quant: label(item.details?.quantization_level),
      vram: bytes(item.size_vram),
    });
  }
  return rows;
}

export async function modelInfo(name: string, signal?: AbortSignal) {
  if (!isLocalTag(name)) throw Error("Choose a local model.");
  const timeout = AbortSignal.timeout(8000);
  const data = await read("show", { model: name }, signal ? AbortSignal.any([signal, timeout]) : timeout);
  if (
    !data ||
    data.error ||
    data.remote_model ||
    data.remote_host ||
    data.details?.remote_model ||
    !data.details
  )
    throw Error("Ollama did not confirm a local model. Refresh Local models.");
  const caps = Array.isArray(data.capabilities) ? data.capabilities : [];
  const context = Object.entries(data.model_info ?? {}).find(([key]) => key.endsWith(".context_length"))?.[1];
  return {
    context: bytes(context),
    tools: caps.includes("tools"),
    vision: caps.includes("vision"),
    chat: caps.includes("completion"),
  };
}

export async function unloadLocal(name: string, expected: string) {
  if (!isLocalTag(name) || !digest(expected)) throw Error("Choose an installed local model.");
  const running = await inventory("ps");
  if (!running.some((row) => row.name === name && row.digest === expected))
    throw Error("Model changed. Refresh before releasing memory.");
  await modelInfo(name);
  const result = await read(
    "generate",
    { model: name, keep_alive: 0, stream: false },
    AbortSignal.timeout(15000),
  );
  if (result?.done !== true) throw Error("Ollama did not confirm the unload. Refresh to check memory.");
}

export async function installedModels() {
  const tags = await inventory("tags");
  return tags.slice(0, 100);
}

export type LocalSnapshot = Awaited<ReturnType<typeof localSnapshot>>;
export async function localSnapshot(enabled: boolean, managed: boolean) {
  const host = hardware();
  const choices = catalogue.map((c) => ({ ...c, ...fit(c.size, host.free) }));
  const recommended = choices.filter((c) => c.fits).at(-1)?.name;
  let online = false,
    loadedKnown = false;
  let models: Row[] = [];
  if (enabled) {
    const [tags, running] = await Promise.allSettled([installedModels(), inventory("ps")]);
    online = tags.status === "fulfilled";
    loadedKnown = running.status === "fulfilled";
    if (tags.status === "fulfilled") models = tags.value;
    if (running.status === "fulfilled") {
      for (const row of models) {
        const active = running.value.find((m) => m.name === row.name && m.digest === row.digest);
        if (active) {
          row.loaded = active.size;
          row.vram = active.vram;
        }
      }
    }
  }
  return {
    enabled,
    managed,
    host,
    online,
    loadedKnown,
    recommended,
    choices,
    models: models.map((m) => ({ ...m, ...fit(m.size, host.free) })),
  };
}

// One transfer per server, independent of the browser that started it.
// A stale tab can only cancel the specific job it has seen.
export class ModelTransfer {
  private current?: Download;
  private abort?: AbortController;
  private closed = false;
  status() {
    return this.current ? { ...this.current } : null;
  }
  cancel(id: string) {
    if (!this.current || this.current.id !== id || !this.abort) throw Error("Download no longer active.");
    this.abort.abort();
  }
  close() {
    this.closed = true;
    this.abort?.abort();
  }
  start(name: string) {
    if (this.closed || this.abort) throw Error("Wait for the current download.");
    const item = catalogue.find((row) => row.name === name);
    if (!item) throw Error("Choose a model from the catalogue.");
    const job: Download = {
      id: randomUUID(),
      name,
      state: "running",
      phase: "Checking installation",
      received: 0,
      total: item.size,
    };
    const controller = new AbortController();
    this.abort = controller;
    this.current = job;
    void this.run(job, controller);
    return this.status();
  }
  private async run(job: Download, controller: AbortController) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45 * 60_000)]);
    try {
      const tags = await inventory("tags");
      if (tags.some((m) => m.name === job.name)) {
        job.phase = "Already installed";
        job.state = "complete";
        return;
      }
      signal.throwIfAborted();
      job.phase = "Requesting model";
      const res = await request("pull", { model: job.name, stream: true }, signal);
      let success = false;
      const layers = new Map<string, { total: number; received: number }>();
      for await (const message of records(res, true)) {
        signal.throwIfAborted();
        if (message.error) throw Error();
        if (message.status === "success") {
          success = true;
          break;
        }
        if (typeof message.digest === "string" && bytes(message.total)) {
          if (layers.size >= 100) throw Error();
          layers.set(message.digest, {
            total: message.total,
            received: Math.min(message.total, bytes(message.completed)),
          });
          job.phase = "Downloading";
          job.received = 0;
          job.total = 0;
          for (const layer of layers.values()) {
            job.received += layer.received;
            job.total += layer.total;
          }
        } else if (job.received) job.phase = "Verifying files";
      }
      if (!success || !(await inventory("tags")).some((m) => m.name === job.name)) throw Error();
      job.state = "complete";
      job.phase = "Installed";
    } catch {
      job.state = controller.signal.aborted ? "cancelled" : "failed";
      job.phase = controller.signal.aborted
        ? "Download cancelled"
        : "Download failed. Check Ollama, disk space and network, then retry.";
    } finally {
      this.abort = undefined;
    }
  }
}
