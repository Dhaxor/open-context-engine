/**
 * The address of an Ollama server without the `/v1` at its end. The chat API
 * needs that part, so many people have it in their settings, and everything
 * else at the server is found without it.
 */
export function ollamaServer(address?: string): string {
  return (address || process.env.OLLAMA_BASE_URL || "http://localhost:11434").replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Is a local Ollama actually running? Used by `oce setup` to lead with it. */
export async function probeOllama(timeoutMs = 1500): Promise<{ up: boolean; models: string[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${ollamaServer()}/api/tags`, { signal: controller.signal });
    if (!res.ok) return { up: false, models: [] };
    const body = await res.json() as { models?: { name?: string }[] };
    return { up: true, models: (body.models ?? []).map(m => m.name ?? "").filter(Boolean) };
  } catch {
    return { up: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}
