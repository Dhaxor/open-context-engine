import { afterEach, describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { describePreview } from "./preview-steps";
import {
  DevelopmentServer,
  previewCommands,
  previewInput,
  previewCopy,
  PreviewGate,
  runPreview,
} from "./server-preview";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
});
const input = previewInput({ viewport: "mobile", click: " Go ", expected: "Done" });
const config = previewCommands("node app.cjs", "node build.cjs", "/jobs");

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-launch-test-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  for (const file of [
    ".env",
    "node_modules/a.js",
    ".open-context/config.json",
    "internal.txt",
    "web/value.txt",
  ]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "original");
  }
  if (process.platform !== "win32") fs.symlinkSync("internal.txt", path.join(dir, "link"));
  fs.writeFileSync(
    path.join(dir, "build.cjs"),
    'const fs=require("fs"); if([".env","node_modules",".git",".open-context","internal.txt","link"].some(x=>fs.existsSync(x)) || process.env.TRACE_PREVIEW_TEST)process.exit(5); fs.copyFileSync("web/value.txt","out.txt");',
  );
  fs.writeFileSync(
    path.join(dir, "app.cjs"),
    'require("http").createServer((req,res)=>res.end(JSON.stringify({path:req.url,cwd:process.cwd(),value:require("fs").readFileSync("out.txt","utf8")}))).listen(+process.env.PORT,process.env.HOST)',
  );
  git("add", "-f", "--", ".");
  const tree = git("write-tree");
  fs.writeFileSync(path.join(dir, "web/value.txt"), "changed");
  return previewCopy(dir, tree, (p) => p !== "internal.txt");
}

describe("server preview approvals", () => {
  it("permits only a local path and single-line commands", () => {
    for (const route of [
      "//example.test",
      "https://example.test",
      "/a?x",
      "/b#c",
      "/\\example.test",
      "/new\nline",
    ])
      expect(() => previewCommands("node app", undefined, route)).toThrow(/local page/);
    expect(() => previewCommands(" ")).toThrow();
    expect(() => previewCommands("node app", "build\nnext")).toThrow();
    expect(() => previewInput({ viewport: "wide" })).toThrow();
    expect(() => previewInput({ viewport: "tablet", expected: {} })).toThrow();
    expect(() => previewInput({ viewport: "desktop", click: "x".repeat(161) })).toThrow();
    expect(input).toEqual({ viewport: true, click: "Go", expect: "Done" });
  });
  it("ties one launch to a session, revision, branch, included files and interaction", async () => {
    const copy = await fixture();
    const gate = new PreviewGate(config),
      s = {};
    const issue = () => gate.review(s, "rev", copy, input, "main").ticket;
    const take = (ticket: string) => gate.consume(s, "rev", copy, input, ticket, "main");
    const first = issue();
    expect(() => gate.consume({}, "rev", copy, input, first, "main")).toThrow(/expired/);
    take(first);
    expect(() => take(first)).toThrow(/expired/);
    expect(() => gate.consume(s, "next", copy, input, issue(), "main")).toThrow();
    expect(() => gate.consume(s, "rev", copy, input, issue(), "next")).toThrow();
    expect(() =>
      gate.consume(s, "rev", { ...copy, entries: copy.entries.slice(1) }, input, issue(), "main"),
    ).toThrow();
    for (const change of [{ click: "Next" }, { expect: "Fail" }, { viewport: false }]) {
      expect(() => gate.consume(s, "rev", copy, { ...input, ...change }, issue(), "main")).toThrow();
    }
    const old = issue();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300001);
    expect(() => take(old)).toThrow(/expired/);
  });
  it("normalizes ordered click and wait pairs without accepting scripts, URLs or empty steps", () => {
    const parse = (steps: unknown) => previewInput({ viewport: "desktop", steps });
    expect(
      parse([{ click: " Start " }, { expected: " Ready " }, { click: "Next", expected: " Done " }]),
    ).toEqual({
      viewport: false,
      steps: [{ click: "Start" }, { expected: "Ready" }, { click: "Next", expected: "Done" }],
    });
    expect(parse(Array(5).fill({ click: "Continue" })).steps).toHaveLength(5);
    for (const invalid of [
      false,
      7,
      {},
      [],
      [null],
      ["Go"],
      [{}],
      [{ click: "   " }],
      [{ expected: 5 }],
      [{ click: "go", selector: "#go" }],
      [{ expected: "X", script: "go()" }],
      [{ href: "/jobs" }],
      [{ expected: "x".repeat(161) }],
      [{ click: "save\nnow" }],
      [{ expected: "a\u2028b" }],
      Array(6).fill({ click: "Continue" }),
    ]) {
      expect(() => parse(invalid)).toThrow();
    }
    expect(() => previewInput({ viewport: "mobile", steps: [{ click: "Go" }], expected: "Done" })).toThrow();
  });
  it("binds approval to the order and every intermediate assertion", async () => {
    const copy = await fixture();
    const steps = [
      { click: "Open", expected: "Loaded" },
      { click: "Confirm", expected: "Saved" },
    ];
    const gate = new PreviewGate(config),
      s = {};
    const issue = () => gate.review(s, "rev", copy, previewInput({ viewport: "desktop", steps }));
    for (const altered of [
      [steps[1], steps[0]],
      [steps[0]],
      [{ ...steps[0], expected: "Loading" }, steps[1]],
      [steps[0], { click: "Discard" }],
    ]) {
      const { ticket } = issue();
      expect(() =>
        gate.consume(s, "rev", copy, previewInput({ viewport: "desktop", steps: altered }), ticket),
      ).toThrow(/expired/);
      expect(() =>
        gate.consume(s, "rev", copy, previewInput({ viewport: "desktop", steps }), ticket),
      ).toThrow(/expired/);
    }
    const review = issue();
    expect(review.steps).toEqual(steps);
    gate.consume(s, "rev", copy, previewInput({ viewport: "desktop", steps }), review.ticket);
  });
  it("keeps the route, revision and ordered evidence when annotating captures", () => {
    const base = { entry: "/jobs", tree: "abc" };
    expect(describePreview(base)).toBe("/jobs · tree abc\n");
    expect(describePreview({ ...base, click: "Go", expected: "Done" })).toBe(
      "/jobs · tree abc · after clicking Go · found Done\n",
    );
    const steps = [{ expected: "Ready" }, { click: "Next", expected: "Done" }];
    expect(describePreview({ ...base, steps })).toBe(
      "/jobs · tree abc\n1. found Ready\n2. after clicking Next · found Done\n",
    );
  });
  it("refuses non-tree input or a fully excluded snapshot", async () => {
    const copy = await fixture();
    await expect(previewCopy(copy.cwd, "HEAD", () => true)).rejects.toThrow(/Invalid/);
    await expect(previewCopy(copy.cwd, copy.tree, () => false)).rejects.toThrow(/No project/);
  });
});

describe("temporary server", () => {
  it("reuses only the approved process and removes its copy on explicit stop", async () => {
    const copy = await fixture();
    const owner = {},
      dev = new DevelopmentServer(),
      signal = new AbortController().signal;
    const urlSeen: string[] = [];
    let dir = "";
    const inspect = async (url: string) => {
      const reply = (await (await fetch(url)).json()) as { cwd: string };
      urlSeen.push(url);
      dir = reply.cwd;
      return {
        width: 390,
        height: 844,
        image: "",
        capturedAt: Date.now(),
        problems: [],
        requests: [],
        targets: [],
        console: [],
      };
    };
    try {
      const first = dev.bind(owner, "r1", copy, { ...input, keep: true });
      await dev.capture(owner, "r1", copy, config, first, signal, inspect);
      expect(dev.state(owner)).toMatchObject({ running: true, owner: true, tree: copy.tree });
      expect(dev.state({})).toMatchObject({ running: true, owner: false });
      expect(() => dev.bind({}, "r1", copy, first)).toThrow(/active/);
      expect(() => dev.bind(owner, "r2", copy, first)).toThrow(/changed/);
      expect(() => dev.bind(owner, "r1", { ...copy, entries: copy.entries.slice(1) }, first)).toThrow(
        /changed/,
      );
      const reuse = dev.bind(owner, "r1", copy, first);
      expect(reuse.reuse).toBeTruthy();
      await dev.capture(owner, "r1", copy, config, reuse, signal, inspect);
      expect(urlSeen[1]).toBe(urlSeen[0]);
      expect(fs.existsSync(dir)).toBe(true);
      await dev.stop();
      expect(fs.existsSync(dir)).toBe(false);
      expect(dev.state(owner)).toEqual({ running: false });
      await expect(dev.capture(owner, "r1", copy, config, reuse, signal, inspect)).rejects.toThrow(/changed/);
    } finally {
      await dev.stop();
    }
  }, 20000);
  it("builds the reviewed files, omits private paths and caller env, stops and cleans up", async () => {
    vi.stubEnv("TRACE_PREVIEW_TEST", "sentinel");
    const copy = await fixture();
    expect(copy.entries.map((e) => e.file)).toEqual(["app.cjs", "build.cjs", "web/value.txt"]);
    let dir = "",
      address = "";
    const result = await runPreview(
      copy,
      config,
      input,
      new AbortController().signal,
      async (url, viewport, expected, clicks, source, signal) => {
        address = url;
        expect([viewport, expected, clicks, source, signal?.aborted]).toEqual([
          true,
          "Done",
          ["Go"],
          undefined,
          false,
        ]);
        const body = (await (await fetch(url)).json()) as any;
        dir = body.cwd;
        expect(body.value).toBe("original");
        expect(body.path).toBe("/jobs");
        expect(dir).not.toBe(copy.cwd);
        expect(fs.existsSync(path.join(dir, "out.txt"))).toBe(true);
        return {
          width: 390,
          height: 844,
          image: "",
          capturedAt: Date.now(),
          problems: [],
          requests: [],
          targets: [],
          console: [],
        };
      },
    );
    expect(result.snapshot).toMatchObject({ tree: copy.tree, click: "Go", expected: "Done", entry: "/jobs" });
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(copy.cwd, "out.txt"))).toBe(false);
    await expect(fetch(address, { signal: AbortSignal.timeout(1500) })).rejects.toThrow();
  }, 15000);
  it("cleans up a cancelled capture", async () => {
    const copy = await fixture();
    const controller = new AbortController();
    let dir = "";
    await expect(
      runPreview(copy, config, input, controller.signal, async (url) => {
        dir = ((await (await fetch(url)).json()) as any).cwd;
        controller.abort(Error("Stopped by test"));
        throw Error("Stopped by test");
      }),
    ).rejects.toThrow(/Stopped by test/);
    expect(dir).toBeTruthy();
    expect(fs.existsSync(dir)).toBe(false);
  }, 15000);
  it("reports build and launch failures without leaking command output", async () => {
    const copy = await fixture();
    for (const [build, action] of [
      [true, "build failed"],
      [false, "server stopped"],
    ] as const) {
      const fail = 'node -e "console.error(1234567);process.exit(9)"';
      await expect(
        runPreview(
          copy,
          build ? previewCommands("node app.cjs", fail) : previewCommands(fail),
          input,
          new AbortController().signal,
        ),
      ).rejects.toThrow(new RegExp(action + " .*exit 9"));
    }
  }, 15000);
});
