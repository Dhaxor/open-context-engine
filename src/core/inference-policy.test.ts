import { test, expect, describe } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  localInference,
  localAddress,
  localTag,
  localServer,
  requireLocalEmbeddings,
  inferenceFor,
  saveInference,
  savedInference,
} from "./inference-policy";
describe("Local-only inference", () => {
  test("rejects non-loopback addresses, redirects through userinfo, extra paths and cloud tags", () => {
    for (const url of [
      "https://example.org",
      "http://127.0.0.1:9000@other:8080",
      "http://127.0.0.1:90/x",
      "http://localhost:10?target=paid",
      "http://[::]:8080",
      "http://127.0.0.2:8081",
      "http://127.0.0.1:65536",
      "http://localhost",
      "http://localhost:8000//v1",
    ])
      expect(() => localAddress(url)).toThrow();
    for (const model of [
      "cloud:x",
      "qwen:cloud",
      "qwen-Cloud",
      "cloud/example",
      "demo:7b-cloud",
      "org/../model",
      "",
      "@model",
      "/paid",
    ])
      expect(localTag(model)).toBe(false);
    expect(localTag("qwen2.5-coder:7b")).toBe(true);
    expect(localAddress("http://localhost:8080/v1/")).toBe("http://127.0.0.1:8080");
    expect(localAddress("http://[::1]:11434")).toBe("http://[::1]:11434");
  });
  test("rejects automatic or external escalation from a saved policy", () => {
    const guard = localInference();
    for (const opts of [
      { route: true },
      { provider: "openai" },
      { fullAuto: true },
      { allowShell: true },
      { agent: "claude" },
      { agent: "ollama:foo-cloud" },
      { hub: "all" },
      { acp: "agent" },
      { toolRates: "rates.json" },
      { embeddingProvider: "openai" },
      { llmBaseUrl: "http://127.0.0.1:9000" },
    ])
      expect(() => inferenceFor(opts, guard)).toThrow();
    expect(inferenceFor({ llmModel: "qwen:7b" }, guard)).toEqual({ ...guard, model: "qwen:7b" });
    expect(() => requireLocalEmbeddings("ollama", "embed", localServer)).not.toThrow();
    expect(() => requireLocalEmbeddings("ollama", "embed-cloud", localServer)).toThrow();
    expect(() => requireLocalEmbeddings("voyage", "x", localServer)).toThrow();
  });
  test("persists a per-user guard, fails closed on corruption, can be revoked explicitly", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "trace-inference-"));
    try {
      expect(savedInference(home)).toBeUndefined();
      const guard = localInference({
        provider: "custom",
        address: "http://localhost:8090/v1",
        model: "coder",
        embedding: "local",
      });
      saveInference(guard, home);
      expect(savedInference(home)).toEqual({ ...guard, address: "http://127.0.0.1:8090/v1" });
      const p = path.join(home, ".open-context", "inference.json");
      if (process.platform !== "win32") expect(fs.statSync(p).mode & 0o077).toBe(0);
      fs.writeFileSync(p, "{}");
      expect(() => savedInference(home)).toThrow(/repair/);
      saveInference(null, home);
      expect(savedInference(home)).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
