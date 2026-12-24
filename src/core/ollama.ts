/**
 * The address of an Ollama server without the `/v1` at its end. The chat API
 * needs that part, so many people have it in their settings, and everything
 * else at the server is found without it.
 */
export function ollamaServer(address?: string): string {
  return (address || process.env.OLLAMA_BASE_URL || "http://localhost:11434").replace(/\/+$/, "").replace(/\/v1$/, "");
}
