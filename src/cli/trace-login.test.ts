import { describe, expect, it } from "vitest";
import { join, resolve } from "node:path";
import { loginEntry, loginEntryPath } from "./login-entry";
import { loginOptions } from "./trace-login";

const id = "9".repeat(64),
  digest = "a".repeat(64);
describe("Sign-in launch", () => {
  it("saves only explicit worker options and keeps repeated checks separate", () => {
    expect(
      loginOptions({
        workspace: "elsewhere",
        service: "enable-login",
        open: false,
        autoEdit: true,
        mcp: false,
        index: false,
        env: false,
        embedCache: false,
        resumeScheduled: true,
        sandboxShell: true,
        llmModel: "abc:x",
        check: ["node --check app.js", "--full-auto"],
      }),
    ).toEqual([
      "--auto-edit",
      "--no-mcp",
      "--no-index",
      "--no-env",
      "--no-embed-cache",
      "--resume-scheduled",
      "--sandbox-shell",
      "--llm-model=abc:x",
      "--check=node --check app.js",
      "--check=--full-auto",
    ]);
  });
  it("rejects unsupported options without echoing values", () => {
    for (const arg of [
      "apiKey",
      "fullAuto",
      "project",
      "storePath",
      "terminal",
      "manageModels",
      "llmBaseUrl",
      "inspectServer",
      "prepare",
      "resume",
      "phonePort",
      "reviewPort",
      "reviewOrigin",
      "git",
      "acp",
      "lsp",
      "unrecognized",
    ]) {
      expect(() => loginOptions({ [arg]: "private" })).toThrow(
        /^Unsupported sign-in option --[\w-]+\. See oce trace --help\.$/,
      );
    }
    for (const check of ["", null, "first\nsecond", "npm test\0x", "one\rtwo", true]) {
      expect(() => loginOptions({ check })).toThrow("Invalid sign-in option");
    }
  });
  it("uses only platform-specific user directories", () => {
    const home = resolve("home"),
      env = { APPDATA: join(home, "App Data"), XDG_CONFIG_HOME: join(home, "xdg") };
    const label = "com.opencontextengine.trace." + id;
    expect(loginEntryPath(id, "linux", home, env)).toBe(join(home, "xdg", "autostart", label + ".desktop"));
    expect(loginEntryPath(id, "linux", home, { XDG_CONFIG_HOME: "relative" })).toBe(
      join(home, ".config", "autostart", label + ".desktop"),
    );
    expect(loginEntryPath(id, "darwin", home, env)).toBe(
      join(home, "Library", "LaunchAgents", label + ".plist"),
    );
    expect(loginEntryPath(id, "win32", home, env)).toBe(
      join(
        home,
        "App Data",
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "Startup",
        "Trace " + id + ".lnk",
      ),
    );
    expect(() => loginEntryPath(id, "win32", home, {})).toThrow("Startup folder");
    expect(() => loginEntryPath(id, "freebsd", home, env)).toThrow("requires");
    expect(() => loginEntryPath("../outside")).toThrow("identifier");
  });
  it("quotes paths in desktop entries and rejects extra directives or field codes", () => {
    const content = loginEntry(id, digest, "/bin/my node", '/a$"b/trace.js', "linux").toString();
    expect(content.split("\n").filter((line) => line.startsWith("Exec="))).toEqual([
      'Exec="/bin/my node" "/a\\\\$\\\\"b/trace.js" "' + id + '" "' + digest + '"',
    ]);
    const backslash = loginEntry(id, digest, "/bin/node", "/a\\b/trace.js", "linux").toString();
    expect(backslash).toContain('"/a' + "\\".repeat(4) + 'b/trace.js"');
    expect(() => loginEntry(id, digest, "/bin/node", "%f", "linux")).toThrow("percent");
    expect(() => loginEntry(id, digest, "/bin/node\nExec=x", "y", "linux")).toThrow("arguments");
    expect(() => loginEntry(id, "invalid", "/bin/node", "y", "linux")).toThrow("arguments");
  });
  it("uses literal launchd arguments without respawning a stopped supervisor", () => {
    const plist = loginEntry(id, digest, "/a & b/node", "/lib/<trace>.js", "darwin").toString();
    expect(plist).toContain("<string>/a &amp; b/node</string>\n<string>/lib/&lt;trace&gt;.js</string>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).not.toMatch(/KeepAlive|StartInterval/);
  });
});
