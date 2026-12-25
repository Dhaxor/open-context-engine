import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LocalEmbeddingProvider, __setTransformersInstalledForTests, __setTransformersLoaderForTests, localModelCacheDir, createEmbeddingProvider, transformersInstall } from "./embedder";

afterEach(() => {
  __setTransformersLoaderForTests(null);
  __setTransformersInstalledForTests(null);
  delete process.env.OCE_MODEL_DIR;
});

/** Fake transformers module: pipeline() returns a callable that mean-embeds
 *  each text to a fixed-dimension vector derived from its length. */
function fakeTransformers(dimension: number, calls: string[][]) {
  return {
    env: {} as Record<string, unknown>,
    pipeline: async (_task: string, _model: string, _opts: unknown) => {
      return async (texts: string[], _o: unknown) => {
        calls.push(texts);
        const vectors = texts.map(t => Array.from({ length: dimension }, (_, i) => (t.length + i) % 7));
        return { tolist: () => vectors };
      };
    },
  };
}

describe("LocalEmbeddingProvider", () => {
  it("embeds via the transformers pipeline with batching", async () => {
    const calls: string[][] = [];
    __setTransformersLoaderForTests(async () => fakeTransformers(4, calls));
    const p = new LocalEmbeddingProvider({ provider: "local", model: "Xenova/test", dimension: 4, batchSize: 2 });
    const vecs = await p.embed(["a", "bb", "ccc"]);
    expect(vecs).toHaveLength(3);
    expect(vecs[0]).toHaveLength(4);
    expect(calls).toEqual([["a", "bb"], ["ccc"]]); // batchSize 2 → 2 calls
  });

  it("reuses one pipeline across embed calls", async () => {
    const calls: string[][] = [];
    let pipelineBuilds = 0;
    const mod = fakeTransformers(4, calls);
    const origPipeline = mod.pipeline;
    mod.pipeline = async (...args: [string, string, unknown]) => { pipelineBuilds++; return origPipeline(...args); };
    __setTransformersLoaderForTests(async () => mod);
    const p = new LocalEmbeddingProvider({ provider: "local", model: "Xenova/test", dimension: 4, batchSize: 8 });
    await p.embed(["x"]);
    await p.embed(["y"]);
    expect(pipelineBuilds).toBe(1);
  });

  it("points the transformers cache at localModelCacheDir (OCE_MODEL_DIR wins)", async () => {
    process.env.OCE_MODEL_DIR = "/tmp/oce-test-models";
    const calls: string[][] = [];
    const mod = fakeTransformers(4, calls);
    __setTransformersLoaderForTests(async () => mod);
    const p = new LocalEmbeddingProvider({ provider: "local", model: "Xenova/test", dimension: 4, batchSize: 8 });
    await p.embed(["x"]);
    expect(mod.env.cacheDir).toBe("/tmp/oce-test-models");
    expect(localModelCacheDir()).toBe("/tmp/oce-test-models");
  });

  it("gives an actionable install message when the optional dep is missing", async () => {
    __setTransformersLoaderForTests(async () => { throw new Error("Cannot find module"); });
    __setTransformersInstalledForTests(false);
    const p = new LocalEmbeddingProvider({ provider: "local", model: "Xenova/test", dimension: 4, batchSize: 8 });
    await expect(p.embed(["x"])).rejects.toThrow(/Install it with: npm install .*@huggingface\/transformers.*MB/);
  });

  it("says what broke when the package is there but does not load", async () => {
    __setTransformersLoaderForTests(async () => { throw new Error("libonnxruntime.so.1: cannot open shared object file"); });
    __setTransformersInstalledForTests(true);
    const p = new LocalEmbeddingProvider({ provider: "local", model: "Xenova/test", dimension: 4, batchSize: 8 });
    await expect(p.embed(["x"])).rejects.toThrow(/could not load.*libonnxruntime/);
  });

  it("retries the load after a failed attempt (user installs mid-session)", async () => {
    let attempt = 0;
    const calls: string[][] = [];
    __setTransformersLoaderForTests(async () => {
      if (attempt++ === 0) throw new Error("Cannot find module");
      return fakeTransformers(4, calls);
    });
    const p = new LocalEmbeddingProvider({ provider: "local", model: "Xenova/test", dimension: 4, batchSize: 8 });
    await expect(p.embed(["x"])).rejects.toThrow();
    await expect(p.embed(["x"])).resolves.toHaveLength(1);
  });

  it("is constructed by createEmbeddingProvider for provider 'local'", () => {
    const p = createEmbeddingProvider({ provider: "local", model: "Xenova/test", dimension: 4, batchSize: 8 });
    expect(p).toBeInstanceOf(LocalEmbeddingProvider);
    expect(p.getDimension()).toBe(4);
  });
});

describe("transformersInstall", () => {
  let root: string;
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  /** Where oce sits when npm installed it into `...parts` of a temp folder. */
  function installedIn(parts: string[], isProject: boolean): string {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-install-"));
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    if (isProject) fs.writeFileSync(path.join(dir, "package.json"), "{}");
    return path.join(dir, "node_modules", "@dhaxor", "open-context");
  }

  it("installs beside a global oce", () => {
    expect(transformersInstall(installedIn(["lib"], false))).toEqual({ command: "npm install -g @huggingface/transformers", oce: "oce" });
  });

  it("installs into the project that holds a local oce, from wherever it is run", () => {
    const at = installedIn(["app"], true);
    expect(transformersInstall(at)).toEqual({ command: `npm install --prefix "${path.join(root, "app")}" @huggingface/transformers`, oce: "npx oce" });
  });

  it.each([
    [[".npm", "_npx", "1a2b"]],
    [["bunx-1000-@dhaxor", "open-context@latest"]],
    [["pnpm", "dlx", "8f3a", "19b-2f", "node_modules", ".pnpm", "@dhaxor+open-context@0.9.1"]],
  ])("replaces a one-off run with a global install, which stays (%s)", parts => {
    expect(transformersInstall(installedIn(parts, true))).toEqual({ command: "npm install -g @dhaxor/open-context @huggingface/transformers", oce: "oce" });
  });

  it.each([
    ["bun.lock", (at: string) => `bun add --cwd "${at}" @huggingface/transformers`],
    ["bun.lockb", (at: string) => `bun add --cwd "${at}" @huggingface/transformers`],
    ["yarn.lock", (at: string) => `yarn --cwd "${at}" add @huggingface/transformers`],
  ])("uses the tool of the project (%s)", (lock, command) => {
    const at = installedIn(["app"], true);
    fs.writeFileSync(path.join(root, "app", lock), "");
    expect(transformersInstall(at)).toEqual({ command: command(path.join(root, "app")), oce: "npx oce" });
  });

  it.each([
    [["app", "node_modules", ".pnpm", "@dhaxor+open-context@0.9.1"], (at: string) => ({ command: `pnpm add --dir "${path.join(at, "app")}" @huggingface/transformers`, oce: "pnpm exec oce" })],
    [["pnpm", "global", "5", ".pnpm", "@dhaxor+open-context@0.9.1"], () => ({ command: "pnpm add -g @huggingface/transformers", oce: "oce" })],
    [["pnpm-home", "global", "5", ".pnpm", "@dhaxor+open-context@0.9.1"], () => ({ command: "pnpm add -g @huggingface/transformers", oce: "oce" })],
    [["pnpm", "store", "v11", "links", "@dhaxor", "open-context", "0.9.1", "e7fc4e"], () => ({ command: 'pnpm add -g "@dhaxor/open-context,@huggingface/transformers"', oce: "oce" })],
  ])("uses pnpm for a pnpm install (%s)", (parts, expected) => {
    const at = installedIn(parts, false);
    expect(transformersInstall(at)).toEqual(expected(root));
  });

  it.each([
    [[".bun", "install", "global"], "bun add -g @huggingface/transformers"],
    [[".config", "yarn", "global"], "yarn global add @huggingface/transformers"],
    [["Yarn", "Data", "global"], "yarn global add @huggingface/transformers"],
  ])("uses the tool that installed oce for everyone (%s)", (parts, command) => {
    expect(transformersInstall(installedIn(parts, true))).toEqual({ command, oce: "oce" });
  });

  it("gives the plain command outside an npm install", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "oce-install-"));
    expect(transformersInstall(root).command).toBe("npm install @huggingface/transformers");
  });
});
