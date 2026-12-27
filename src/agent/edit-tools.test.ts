import { describe, it, expect, beforeEach } from "vitest";
import { editTools, EditApplier } from "./edit-tools";
import { EditProposal, ToolDefinition } from "./types";

class MemApplier implements EditApplier {
  files = new Map<string, string>();
  async readFile(rel: string) { return this.files.has(rel) ? this.files.get(rel)! : null; }
  async writeFile(rel: string, c: string) { this.files.set(rel, c); }
  async removeFile(rel: string) { return this.files.delete(rel); }
  async fileExists(rel: string) { return this.files.has(rel); }
}

const fakeContext: any = {
  addFiles: async () => {},
  removeFromIndex: async () => {},
  getWorkspaceRoot: () => "/tmp",
};

function byName(tools: ToolDefinition[], name: string): ToolDefinition {
  const t = tools.find(x => x.name === name);
  if (!t) throw new Error(`tool ${name} missing`);
  return t;
}

describe("editor line endings", () => {
  it.each(["\r\n", "\n"])("uses applied %j in checkpoints, replacements and retrieval", async eol => {
    const files = new MemApplier();
    const applier: EditApplier = Object.assign(files, {
      async writeFile(file: string, requested: string, applied?: (s: string) => void) {
        const saved = requested.replace(/\r?\n/g, eol);
        files.files.set(file, saved);
        applied?.(saved);
      }
    });
    const indexed: string[] = [];
    const edits: EditProposal[] = [];
    const context = { ...fakeContext, addFiles: async ([row]: any[]) => indexed.push(row.contents) };
    const tools = editTools({ context, applier, onEdit: e => edits.push(e) });
    const source = eol === "\n" ? "a\r\n" : "a\n";
    await byName(tools,"create-file").handler({path:"a.ts",contents:source});
    await byName(tools,"str-replace").handler({path:"a.ts",old_str:"a",new_str:"x\ny"});
    expect(edits.map(e=>e.newContents)).toEqual(["a"+eol,"x"+eol+"y"+eol]);
    expect(edits[1].oldContents).toBe(edits[0].newContents);
    expect(indexed).toEqual(edits.map(e=>e.newContents));
  });
  it("does not claim an unrelated buffer edit as part of the proposal", async () => {
    const edits: EditProposal[] = [];
    const applier = Object.assign(new MemApplier(), {
      async writeFile(_file: string, requested: string, applied?: (s: string) => void) {
        applied?.(requested+"human edit\r\n");
      }
    });
    const tools = editTools({context:fakeContext,applier,onEdit:e=>edits.push(e)});
    await byName(tools,"create-file").handler({path:"a.ts",contents:"mine\n"});
    expect(edits[0].newContents).toBe("mine\n");
  });
});

describe("edit-tools: str-replace", () => {
  let applier: MemApplier;
  let tools: ToolDefinition[];
  let edits: EditProposal[];
  beforeEach(() => {
    applier = new MemApplier();
    edits = [];
    tools = editTools({ context: fakeContext, applier, reindexOnEdit: false, onEdit: e => edits.push(e) });
  });

  it("replaces a unique substring and emits a proposal", async () => {
    applier.files.set("a.ts", "const x = 1;\nconst y = 2;\n");
    const t = byName(tools, "str-replace");
    const r = await t.handler({ path: "a.ts", old_str: "const y = 2;", new_str: "const y = 99;" });
    expect(r).toMatch(/replaced 1 occurrence/);
    expect(applier.files.get("a.ts")).toBe("const x = 1;\nconst y = 99;\n");
    expect(edits).toHaveLength(1);
    expect(edits[0].kind).toBe("str-replace");
    expect(edits[0].diff).toContain("-const y = 2;");
    expect(edits[0].diff).toContain("+const y = 99;");
  });

  it("fails on missing file", async () => {
    const t = byName(tools, "str-replace");
    const r = await t.handler({ path: "nope.ts", old_str: "x", new_str: "y" });
    expect(r).toMatch(/file not found/);
    expect(edits).toHaveLength(0);
  });

  it("fails when old_str is absent", async () => {
    applier.files.set("a.ts", "hello");
    const t = byName(tools, "str-replace");
    const r = await t.handler({ path: "a.ts", old_str: "world", new_str: "x" });
    expect(r).toMatch(/not found in/);
  });

  it("requires uniqueness unless replace_all is set", async () => {
    applier.files.set("a.ts", "foo\nfoo\nfoo\n");
    const t = byName(tools, "str-replace");
    const r = await t.handler({ path: "a.ts", old_str: "foo", new_str: "bar" });
    expect(r).toMatch(/matches 3 locations/);
    expect(applier.files.get("a.ts")).toBe("foo\nfoo\nfoo\n");
    const r2 = await t.handler({ path: "a.ts", old_str: "foo", new_str: "bar", replace_all: true });
    expect(r2).toMatch(/replaced 3/);
    expect(applier.files.get("a.ts")).toBe("bar\nbar\nbar\n");
  });
});

describe("edit-tools: create-file", () => {
  it("creates when missing", async () => {
    const applier = new MemApplier();
    const edits: EditProposal[] = [];
    const tools = editTools({ context: fakeContext, applier, reindexOnEdit: false, onEdit: e => edits.push(e) });
    const t = byName(tools, "create-file");
    const r = await t.handler({ path: "new.md", contents: "# hi\n" });
    expect(r).toMatch(/Created new.md/);
    expect(applier.files.get("new.md")).toBe("# hi\n");
    expect(edits[0].kind).toBe("create");
    expect(edits[0].diff).toContain("+# hi");
  });

  it("refuses when file exists", async () => {
    const applier = new MemApplier();
    applier.files.set("x.txt", "old");
    const tools = editTools({ context: fakeContext, applier, reindexOnEdit: false });
    const r = await byName(tools, "create-file").handler({ path: "x.txt", contents: "new" });
    expect(r).toMatch(/already exists/);
    expect(applier.files.get("x.txt")).toBe("old");
  });
});

describe("edit-tools: remove-file", () => {
  it("removes and emits proposal", async () => {
    const applier = new MemApplier();
    applier.files.set("gone.md", "bye");
    const edits: EditProposal[] = [];
    const tools = editTools({ context: fakeContext, applier, reindexOnEdit: false, onEdit: e => edits.push(e) });
    const r = await byName(tools, "remove-file").handler({ path: "gone.md" });
    expect(r).toMatch(/Removed/);
    expect(applier.files.has("gone.md")).toBe(false);
    expect(edits[0].kind).toBe("remove");
    expect(edits[0].diff).toContain("-bye");
  });
  it("errors when missing", async () => {
    const applier = new MemApplier();
    const tools = editTools({ context: fakeContext, applier, reindexOnEdit: false });
    const r = await byName(tools, "remove-file").handler({ path: "nope" });
    expect(r).toMatch(/file not found/);
  });
});

describe("edit-tools: view-range", () => {
  it("returns numbered slice", async () => {
    const applier = new MemApplier();
    applier.files.set("a.ts", ["a", "b", "c", "d", "e"].join("\n"));
    const tools = editTools({ context: fakeContext, applier, reindexOnEdit: false });
    const r = await byName(tools, "view-range").handler({ path: "a.ts", start_line: 2, end_line: 4 });
    expect(r).toContain("a.ts (2-4 of 5)");
    expect(r).toContain("b");
    expect(r).toContain("c");
    expect(r).toContain("d");
    expect(r).not.toMatch(/\s1\s+a/);
  });
});

describe("malformed model edits", () => {
  it.each([
    ["str-replace", {path:"a.ts",old_str:"a"}],
    ["str-replace", {path:"a.ts",old_str:"a",new_str:null}],
    ["str-replace", {path:"a.ts",old_str:"a",new_str:"b",replace_all:"false"}],
    ["str-replace", {path:"a.ts",old_str:1,new_str:"b"}],
    ["remove-file", {}],
    ["remove-file", {path:["a.ts"]}],
    ["create-file", {path:"new.ts"}],
    ["create-file", {path:"new.ts",contents:42}],
    ["create-file", {path:" ", contents:"text"}],
  ] as const)("refuses %s with %j without touching the workspace", async (name, args) => {
    const applier = new MemApplier();
    applier.files.set("a.ts","aa");
    applier.files.set("undefined","keep");
    const before = new Map(applier.files);
    const edits: EditProposal[] = [];
    const tool = byName(editTools({ context: fakeContext, applier, onEdit:e=>edits.push(e) }),name);
    expect(tool.validate?.(args)).toBeTruthy();
    const result = await tool.handler(args);
    expect(tool.failed?.(result)).toBe(true);
    expect(applier.files).toEqual(before);
    expect(edits).toEqual([]);
  });

  it("accepts deliberate empty strings and a boolean replace_all",async()=>{
    const applier = new MemApplier();
    const tools = editTools({context:fakeContext,applier,reindexOnEdit:false});
    await byName(tools,"create-file").handler({path:"empty.ts", contents:""});
    expect(applier.files.get("empty.ts")).toBe("");
    applier.files.set("a.ts","abcabc");
    await byName(tools,"str-replace").handler({path:"a.ts",old_str:"a",new_str:"",replace_all:true});
    expect(applier.files.get("a.ts")).toBe("bcbc");
  });
});
describe("syntax feedback on saved edits", () => {
  it.each([["stats.js","exports mean(numbers) { return 0; }"],["math.py","def broken(:\n  pass"]])(
    "provides a location on creation, preserving the checkpoint for %s", async (file, contents) => {
      const applier = new MemApplier();
      const edits: EditProposal[] = [];
      const tools = editTools({ context: fakeContext, applier, onEdit: e => edits.push(e) });
      const create = byName(tools,"create-file");
      const note = await create.handler({path:file, contents});
      expect(note).toMatch(/Possible syntax error near line 1/);
      expect(note).not.toContain(contents);
      expect(create.failed?.(note)).toBe(false);
      expect(applier.files.get(file)).toBe(contents);
      expect(edits[0].newContents).toBe(contents);
    }
  );
  it("keeps warning through an unsuccessful repair and drops the note on correction", async () => {
    const applier = new MemApplier();
    applier.files.set("calc.js","// original\nmodule.exports = 2;");
    const replace=byName(editTools({context:fakeContext,applier}),"str-replace");
    const change=(old_str:string,new_str:string)=>replace.handler({path:"calc.js",old_str,new_str});
    expect(await change("2",")")).toContain("near line 2");
    expect(await change("original","changed")).toContain("near line 2");
    expect(await change(")","3")).not.toContain("syntax error");
  });
  it("does not attribute pre-existing or concurrent syntax problems to the agent",async()=>{
    const applier=new MemApplier();
    const tools=editTools({context:fakeContext,applier});
    const change=(old_str:string,new_str:string)=>byName(tools,"str-replace").handler({path:"bad.js",old_str,new_str});
    applier.files.set("bad.js","// before\nconst x = );");
    expect(await change("before","after")).not.toContain("syntax error");
    expect(await change(")","3")).not.toContain("syntax error");
    expect(await change("3",")")).toContain("near line 2");
    applier.files.set("bad.js","// external\nconst x = );");
    expect(await change("external","new")).not.toContain("syntax error");
    const created=await byName(tools,"create-file").handler({path:"new.js",contents:"exports x() {}"});
    expect(created).toContain("near line 1");
    const retry=await byName(tools,"str-replace").handler({path:"new.js",old_str:"x()",new_str:"y()"});
    expect(retry).toContain("near line 1");
    expect(retry).not.toContain("exports");
  });
  it("skips large or unsupported files without executing them", async()=>{
    const applier=new MemApplier();
    const create=byName(editTools({context:fakeContext,applier}),"create-file");
    for(const [path,contents] of [["large.js","(".repeat(131073)],["example.txt","("],["test.js","throw Error('unused')"]]){
      expect(await create.handler({path,contents})).not.toContain("syntax error");
    }
  });
});
