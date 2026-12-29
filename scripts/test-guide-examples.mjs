// Public guides are usable without a build of the CLI or a live model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluatePacking, serverConfig, setupStep, samplePath, clients } from "../web/guide-tools.mjs";
import { renderGuideExample } from "./guide-examples.mjs";

const page = name => readFileSync(new URL("../web/" + name + ".html", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const portable = (args, extra = {}) => ({ mcpServers: { "open-context": { command: "oce", args, ...extra } } });
const workspace = ["mcp", "--workspace", "${workspaceFolder}"];

test("editor config and portable Copilot entry use different destinations and arguments", () => {
  assert.deepEqual(serverConfig("vscode"), {
    servers: { "open-context": { type: "stdio", command: "oce", args: workspace } },
  });
  assert.equal(clients.vscode.file, ".vscode/mcp.json");
  assert.equal(clients.copilot.file, ".mcp.json");
  assert.deepEqual(serverConfig("copilot"), portable(["mcp", "--workspace", samplePath], {
    type: "stdio",
    tools: ["index-status", "codebase-retrieval", "read-file", "find-symbol-definition", "find-symbol-references"],
  }));
  assert.equal(setupStep("copilot")[1], "oce --version");
});

test("the five installer examples default to the expected scope", () => {
  assert.deepEqual(serverConfig("claude-code"), portable(["mcp"]));
  assert.deepEqual(serverConfig("cursor"), portable(workspace));
  for (const id of ["claude-desktop", "windsurf"]) {
    assert.deepEqual(serverConfig(id), portable(["mcp", "--workspace", samplePath]));
  }
  for (const name of ["claude-code", "cursor", "vscode", "windsurf", "claude-desktop"]) {
    assert.equal(setupStep(name)[1], "oce mcp install " + name + " --print");
  }
});

test("folders survive a JSON round trip as exactly one argument", () => {
  for (const path of ["C:\\Projects\\Book Store", "D:/books/store", "/home/alex/études", "/Users/Kit's projects/review"]) {
    for (const id of ["copilot", "claude-desktop", "windsurf"]) {
      const config = JSON.parse(JSON.stringify(serverConfig(id, path)));
      const entry = config.mcpServers["open-context"];
      assert.deepEqual(entry.args, ["mcp", "--workspace", path]);
      assert.equal(entry.command, "oce");
    }
  }
});

test("a missing, relative or ambiguous folder cannot leave a stale setup", () => {
  for (const bad of ["", "  ", ".", "./api", "~/projects", "/", "C:\\", "C:projects", "/home/../", "/tmp/\n", "${workspaceFolder}"]) {
    assert.throws(() => serverConfig("claude-desktop", bad), /full path/);
    assert.deepEqual(serverConfig("cursor", bad), portable(workspace));
  }
  assert.throws(() => serverConfig("unknown"), /supported client/);
});

test("three calculations give the documented failures, then six passes", () => {
  const failed = key => evaluatePacking(key).filter(row => !row.pass).map(row => row.count);
  assert.deepEqual(failed("original"), [0, 6, 12]);
  assert.deepEqual(failed("floor"), [1, 7, 13]);
  assert.deepEqual(failed("ceil"), []);
  assert.deepEqual(evaluatePacking("ceil").map(row => row.actual), [0, 1, 1, 2, 2, 3]);
});

test("server configs and test results are visible in the initial HTML", () => {
  for (const [slug, kind] of Object.entries({
    "mcp-server": "picker", "vscode": "copilot", "windsurf": "windsurf",
    "claude-desktop": "claude-desktop", "agentic-workflow": "packing",
  })) {
    const html = page(slug);
    assert.equal(renderGuideExample(html, kind), html);
    assert.equal(html.match(/src="\/guide-tools\.mjs"/g)?.length, 1);
    assert.equal(html.match(/href="\/guide-examples\.css"/g)?.length, 1);
    if (kind === "packing") {
      assert.equal(html.match(/data-result="pass"/g)?.length, 3);
      assert.equal(html.match(/data-result="fail"/g)?.length, 3);
    } else {
      assert.deepEqual(JSON.parse(html.match(/<code data-json>([\s\S]*?)<\/code>/)[1]), serverConfig(kind === "picker" ? "copilot" : kind));
    }
  }
  assert.throws(() => renderGuideExample("missing", "picker"), /one guide example/);
});
