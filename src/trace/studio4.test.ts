import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hunkAt } from "./hunks";
import { previewAddress } from "./browser";
import { AgentHub, askProcess, decodeAnswer } from "./hub";
import { TaskQueue, type TaskHost } from "./tasks";
import { GitHub } from "./github";
import { WorkspaceTools } from "./intelligence";
import { queryLanguageServer } from "./language";

const spec = (session: string, requires?: string[]) => ({
  session,
  branch: "trace/" + session,
  title: session,
  workspace: "/tmp/" + session,
  goal: session,
  limit: 2,
  budget: 2000,
  requires,
});
function managed(file: string) {
  let finish!: () => void;
  const pending = new Promise<void>((done) => (finish = done));
  const prompt = vi.fn(() => pending);
  const interrupt = vi.fn(finish);
  const host: TaskHost = {
    session: {
      isRunning: () => false,
      prompt,
      interrupt,
      workspaceTools: { related: () => [file], brief: () => "" },
    } as any,
    review: async () => ({ revision: file, files: [file] }),
    verify: async () => ({ revision: file, stale: false, passed: true, checks: [] }),
  };
  return { host, finish, prompt, interrupt };
}
describe("review and app inspection", () => {
  const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
  it("reverses only an exact hunk and preserves other edits", () => {
    const h = hunkAt(patch, 3);
    expect(h.file).toBe("a.ts");
    expect(h.reverse("new\nextra\n")).toBe("old\nextra\n");
    expect(() => h.reverse("modified\n")).toThrow();
    expect(() => hunkAt(patch.replace("+++ b/a.ts", "+++ b/new.ts"), 3)).toThrow();
    expect(() => hunkAt(patch, 1)).toThrow();
    expect(() => hunkAt(patch.replace("+new", ""), 3)).toThrow();
  });
  it("only accepts loopback apps without credentials", () => {
    expect(previewAddress("http://[::1]/path").pathname).toBe("/path");
    for (const u of [
      "http://127.0.0.1.example.com",
      "http://user@localhost",
      "file:///tmp",
      "https://example.com",
    ])
      expect(() => previewAddress(u)).toThrow();
  });
});
describe("bounded autonomous engineering", () => {
  it("invalidates passed checks when an operator changes the patch", async () => {
    const q = new TaskQueue(),
      w = managed("a");
    w.finish();
    const t = q.enqueue(w.host, spec("a"));
    await q.settle();
    expect(t.stage).toBe("ready");
    expect(t.changed).toEqual(["a"]);
    q.invalidate("a");
    expect(t.stage).toBe("blocked");
    expect(t.revision).toBeUndefined();
    expect(t.checks).toBeUndefined();
  });
  it.each([undefined, 0.5])("blocks on missing usage or a reached price threshold (%s)", async (usd) => {
    const q = new TaskQueue(),
      w = managed("a");
    w.host.session.hub = new AgentHub({ rates: "trace=1=2" }, "test");
    w.host.session.prompt = async (_goal, opts) => {
      opts?.onPrice?.(usd);
    };
    w.host.verify = vi.fn(w.host.verify);
    const t = q.enqueue(w.host, { ...spec("a"), maxUSD: 0.4 });
    await q.settle();
    expect(t.stage).toBe("blocked");
    expect(t.cost).toBe(usd);
    expect(t.detail).toMatch(/cost limit/);
    expect(w.host.verify).not.toHaveBeenCalled();
  });
  it("runs disjoint tasks concurrently and leaves intersecting scopes waiting", async () => {
    const queue = new TaskQueue(undefined, 3);
    const left = managed("a"),
      right = managed("b"),
      shared = managed("a");
    const first = queue.enqueue(left.host, spec("a"));
    queue.enqueue(shared.host, spec("c"));
    queue.enqueue(right.host, spec("b"));
    await vi.waitFor(() => expect(right.prompt).toHaveBeenCalled());
    expect(left.prompt).toHaveBeenCalled();
    expect(shared.prompt).not.toHaveBeenCalled();
    expect(queue.list()[1].waiting).toContain("Shared scope");
    queue.control(first.id, "pause");
    await vi.waitFor(() => expect(shared.prompt).toHaveBeenCalled());
    expect(right.interrupt).not.toHaveBeenCalled();
    right.finish();
    shared.finish();
    await queue.settle();
    expect(queue.list().map((t) => t.stage)).toEqual(["paused", "ready", "ready"]);
  });
  it("joins multiple prerequisites and runs the approved setup exactly once", async () => {
    const queue = new TaskQueue(undefined, 2);
    const a = managed("a"),
      b = managed("b"),
      c = managed("c");
    const pa = queue.enqueue(a.host, spec("a")),
      pb = queue.enqueue(b.host, spec("b"));
    c.host.prepare = vi.fn(async () => {});
    const task = queue.enqueue(c.host, spec("c", [pa.id, pb.id]));
    a.finish();
    await vi.waitFor(() => expect(pa.stage).toBe("ready"));
    expect(c.prompt).not.toHaveBeenCalled();
    expect(queue.list()[2].waiting).toContain("b");
    b.finish();
    await vi.waitFor(() => expect(c.prompt).toHaveBeenCalled());
    queue.control(task.id, "pause");
    await queue.settle();
    queue.control(task.id, "resume");
    await queue.settle();
    expect(c.host.prepare).toHaveBeenCalledTimes(1);
    expect(task.stage).toBe("ready");
  });
  it("stops every active worker at shutdown without starting queued work", async () => {
    const q = new TaskQueue(undefined, 2),
      work = ["a", "b", "c"].map(managed);
    work.forEach((w, i) => q.enqueue(w.host, spec(String(i))));
    await vi.waitFor(() => expect(work[1].prompt).toHaveBeenCalled());
    await q.shutdown();
    expect(work[2].prompt).not.toHaveBeenCalled();
    expect(q.list().map((t) => t.stage)).toEqual(["paused", "paused", "queued"]);
    expect(() => new TaskQueue(undefined, 5)).toThrow();
  });
  it("does not certify a diff altered during independent review", async () => {
    const q = new TaskQueue(),
      w = managed("a");
    w.finish();
    w.host.assess = async () => {
      w.host.review = async () => ({ revision: "moved", files: ["file"] });
      return "review";
    };
    const t = q.enqueue(w.host, { ...spec("a"), reviewer: "acp" });
    await q.settle();
    expect(t.stage).toBe("blocked");
    expect(t.revision).toBeUndefined();
  });
});
describe("Hub trust boundaries", () => {
  it.skipIf(process.platform === "win32")(
    "runs both CLI adapters in temporary directories with Trace tools only",
    async () => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "trace-cli-"));
      try {
        for (const name of ["codex", "claude"]) {
          const file = path.join(bin, name);
          fs.writeFileSync(
            file,
            `#!/usr/bin/env node
const args=process.argv.slice(2);
const input=require("node:fs").readFileSync(0,"utf8");
const ok=require("node:path").basename(process.cwd()).startsWith("trace-hub-") &&
  input.includes("read_file") && input.includes("previous answer") && !input.includes("delegate") &&
  (args[0]==="exec" ? args.includes("read-only") && args.at(-1)==="-" :
  args.includes("--strict-mcp-config") && args.at(-1)==="");
if (!ok) process.exit(1);
console.log(JSON.stringify({traceTool:"read_file",arguments:{path:"index.js"}}));`,
            { mode: 0o700 },
          );
        }
        vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
        const hub = new AgentHub({ hub: "codex,claude" }, "native");
        for (const id of ["codex", "claude"]) {
          hub.select(id);
          const tool = { name: "read_file", description: "read", parameters: {}, handler: vi.fn() };
          const answer = await hub
            .caller()!
            .call(
              [{ role: "assistant", content: "previous answer" }],
              [tool, { ...tool, name: "delegate" }],
              "Context",
            );
          expect(answer.toolCalls[0]).toMatchObject({ name: "read_file", arguments: { path: "index.js" } });
          expect(hub.current.estimated).toBeGreaterThan(0);
          expect(tool.handler).not.toHaveBeenCalled();
        }
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(bin, { recursive: true, force: true });
      }
    },
  );
  it("shares local discovery inside a project while keeping per-session usage and agent choices", async () => {
    const shared = new Set<string>();
    const main = new AgentHub({ hub: "ollama" }, "native", shared);
    const child = new AgentHub({ hub: "ollama" }, "native", shared);
    const off = new AgentHub({}, "native", shared);
    const mock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ models: [{ name: "small:latest" }] }));
    try {
      await main.discover();
    } finally {
      mock.mockRestore();
    }
    child.select("ollama:small:latest");
    expect(child.current.label).toBe("small:latest");
    expect(main.selected).toBe("trace");
    expect(() => off.select(child.selected)).toThrow();
    expect(child.caller()).toBeDefined();
  });
  it("accepts only configured engines and charges displayed rates only on reported usage", () => {
    const hub = new AgentHub({ rates: "trace=1=2" }, "test");
    expect(() => hub.select("codex")).toThrow();
    expect(() => hub.select("node -e")).toThrow();
    expect(() => new AgentHub({ acp: "relative/path" }, "test")).toThrow();
    hub.record("trace", 20, 200000, 100000);
    expect(hub.current.cost).toBeCloseTo(0.4);
  });
  it("mediates tool calls through the supplied Trace tool set", () => {
    const tool = { name: "edit", description: "", parameters: {}, handler: vi.fn() };
    expect(decodeAnswer('{"traceTool":"edit","arguments":{"file":"a"}}', [tool]).toolCalls[0].name).toBe("edit");
    expect(tool.handler).not.toHaveBeenCalled();
    expect(() => decodeAnswer('{"traceTool":"shell","arguments":{}}', [tool])).toThrow();
    expect(decodeAnswer("text", [tool]).text).toBe("text");
  });
  it("passes raw prompts on stdin without a shell and cancels long-running calls", async () => {
    const q = "user text $HOME && echo fail";
    expect(await askProcess(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], false, q)).toBe(q);
    const c = new AbortController();
    const wait = askProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], false, "", c.signal);
    c.abort();
    await expect(wait).rejects.toThrow(/aborted/i);
  });
  it("declines ACP permissions and ignores unrelated sessions and reasoning", async () => {
    const program = `
    const send=o=>console.log(JSON.stringify(o));
    require("readline").createInterface({input:process.stdin}).on("line",raw=>{
      const m=JSON.parse(raw);
      if(m.method==="initialize")send({id:m.id,result:{protocolVersion:1}});
      if(m.method==="session/new")send({id:m.id,result:{sessionId:"safe"}});
      if(m.method==="session/prompt")send({id:111,method:"session/request_permission",params:{}});
      if(m.id===111 && m.result.outcome.outcome==="cancelled"){
        for(const [sessionId,sessionUpdate,text] of [["other","agent_message_chunk","ignore"],["safe","agent_thought_chunk","ignore"],["safe","agent_message_chunk","done"]])
          send({method:"session/update",params:{sessionId,update:{sessionUpdate,content:{type:"text",text}}}});
        send({id:3,result:{stopReason:"end_turn"}});
      }
    });`;
    expect(await askProcess(process.execPath, ["-e", program], true, "test")).toBe("done");
  });
});
describe("GitHub snapshot delivery", () => {
  it("loads issues and review feedback as data without mutating a repository", async () => {
    const run = vi.fn(async (bin: string, args: string[]) => {
      expect(bin).toBe("gh");
      expect(args.slice(-2)).toEqual(["--repo", "org/project"]);
      if (args[1] === "list") return JSON.stringify([{ title: args[0], number: 7 }]);
      if (args[1] !== "view") throw Error("Unexpected write");
      return JSON.stringify({
        comments: [{ body: "x".repeat(1300) }],
        reviews: [],
        statusCheckRollup: [
          { conclusion: "SUCCESS", name: "types" },
          { state: "FAILURE", context: "Windows" },
        ],
      });
    });
    const git = new GitHub("org/project", run);
    expect(await git.list(".")).toMatchObject({ issues: [{ title: "issue" }], pulls: [{ title: "pr" }] });
    expect(await git.feedback(".", 7)).toEqual({ failed: ["Windows"], notes: ["x".repeat(1200)] });
    await expect(git.feedback(".", 0)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(3);
  });
  it("pushes a single reviewed tree to an explicit repo only after validating the match", async () => {
    const run = vi.fn(async (_bin: string, args: string[]) =>
      args[0] === "commit-tree" ? "a".repeat(40) : "https://github.com/org/repo/pull/42",
    );
    const gh = new GitHub("org/repo", run);
    const manager = {
      currentBranch: async () => "main",
      inspectChanges: vi.fn(async () => ({ revision: "head:tree:base", canLand: true, files: ["a.ts"] })),
    };
    const draft = (revision: string) => gh.draft(manager as any, "cwd", revision, "trace/test", "Title");
    await expect(draft("stale")).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(await draft("head:tree:base")).toEqual({ url: "https://github.com/org/repo/pull/42" });
    expect(run.mock.calls[0][1]).toEqual(["commit-tree", "tree", "-p", "base", "-m", "Title"]);
    expect(run.mock.calls[1]).toEqual([
      "git",
      [
        "-c", "credential.https://github.com.helper=",
        "-c", "credential.https://github.com.helper=!gh auth git-credential",
        "push", "https://github.com/org/repo.git", "a".repeat(40) + ":refs/heads/trace/test-tree",
      ],
      "cwd",
    ]);
    expect(run.mock.calls[2][1]).toContain("--draft");
    expect(() => new GitHub("org/../evil")).toThrow();
    manager.inspectChanges.mockResolvedValue({ revision: "head:tree:base", canLand: true, files: [".env"] });
    await expect(draft("head:tree:base")).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(3);
  });
});
it("uses indexed paths for exact symbols and coverage and marks outdated reports", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio4-test-"));
  try {
    const db = {
      getChunksBySymbol: () => [{ path: "a.ts", symbolName: "sum", startLine: 2 }],
      bm25Search: () => [],
    };
    const tools = new WorkspaceTools(
      {
        getWorkspaceRoot: () => root,
        getStore: () => db,
        getPolicy: () => undefined,
        getIndexedPaths: () => ["a.ts", ".env", ".git"],
        findSymbolReferences: () => [
          { path: "a.ts", startLine: 7, contents: "// test\nsum()" },
          { path: ".env", startLine: 1, contents: "sum" },
        ],
      } as any,
      {} as any,
      root,
    );
    expect(tools.lookup("sum").map((h) => h.line)).toEqual([2, 8]);
    expect(tools.paths()).toEqual(["a.ts"]);
    const failures = [{ check: "npm", fingerprint: "1789" }];
    tools.rememberCheck(["a.ts", ".env"], failures, false);
    tools.rememberCheck(["a.ts"], failures, true);
    expect(tools.outcomes()).toMatchObject([{ file: "a.ts", fingerprint: "1789", recovered: true }]);
    const prior=tools.outcomes()[0];
    fs.writeFileSync(path.join(root,"outcomes.json"), JSON.stringify([
      {...prior,check:"bad\\nINJECT"}, {...prior,fingerprint:"not evidence"}, {...prior,file:".env"},
      {...prior,body:"untrusted"}
    ]));
    expect(tools.outcomes()).toEqual([prior]);
    tools.forgetOutcomes();
    expect(tools.outcomes()).toEqual([]);
    fs.writeFileSync(path.join(root, "a.ts"), "sum()");
    fs.mkdirSync(path.join(root, "coverage"));
    fs.writeFileSync(
      path.join(root, "coverage/lcov.info"),
      "SF:a.ts\nDA:1,1\nDA:2,0\nend_of_record\nSF:../secret\nDA:1,0\n",
    );
    expect(tools.coverage(["a.ts"])[0]).toMatchObject({ missed: [2], total: 2, hit: 1 });
    fs.utimesSync(path.join(root, "a.ts"), new Date(), new Date(Date.now() + 5000));
    expect(tools.coverage(["a.ts"])[0].stale).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
it.skipIf(process.platform === "win32")(
  "queries a stdio language server and excludes external results",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio4-lsp-"));
    try {
      const file = path.join(root, "server");
      fs.writeFileSync(
        file,
        `#!/usr/bin/env node
const {createMessageConnection,StreamMessageReader,StreamMessageWriter}=require(${JSON.stringify(require.resolve("vscode-jsonrpc/node"))});
const rpc=createMessageConnection(new StreamMessageReader(process.stdin),new StreamMessageWriter(process.stdout));
rpc.onRequest("initialize",()=>({capabilities:{referencesProvider:true}}));
rpc.onRequest("textDocument/references",m=>[m.textDocument.uri,"file:///outside.ts"].map(uri=>({uri,range:{start:{line:4}}})));
rpc.listen();`,
        { mode: 0o700 },
      );
      expect(await queryLanguageServer(file, root, "a.ts", "x", 1, 0, new Set(["a.ts"]))).toEqual([
        { path: "a.ts", line: 5, kind: "references", label: "Language server" },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it("opens large indexed sources read-only and enforces the byte limits on save", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-source-limit-"));
  try {
    const tools = new WorkspaceTools({
      getWorkspaceRoot: () => root,
      getPolicy: () => undefined,
      getIndexedPaths: () => ["a.ts"],
    } as any, {} as any, root);
    const file = path.join(root, "a.ts");
    fs.writeFileSync(file, "á".repeat(256 * 1024));
    expect(tools.document("a.ts").editable).toBe(true);
    fs.appendFileSync(file, "!");
    const source = tools.document("a.ts");
    expect(source.editable).toBe(false);
    await expect(tools.save("a.ts", source.revision, "shorter")).rejects.toThrow(/disabled/);
    expect(fs.readFileSync(file, "utf8")).toBe(source.text);
    fs.writeFileSync(file, "a".repeat(1024 * 1024));
    expect(tools.document("a.ts").editable).toBe(false);
    fs.appendFileSync(file, "!");
    expect(() => tools.document("a.ts")).toThrow(/1 MiB/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
