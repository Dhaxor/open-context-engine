import { expect, test } from "vitest";
import { staticEntry, staticPreview } from "./static-preview";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { execFileSync } from "node:child_process";

test.each([
  "../index.html",
  "/index.html",
  "web/.private/index.html",
  "./web.html",
  "site\\index.html",
  "s?q.html",
  "index.js",
  "web/node_modules/x.html",
  "site//#.html",
  "web/index.html\n",
])("rejects an invalid entry %j", (file) => {
  expect(() => staticEntry(file)).toThrow();
});
test("rejects refs as the snapshot identity", () => {
  expect(() => staticPreview(".", "HEAD", "index.html")).toThrow();
});
test("only loads allowed regular files in the entry directory from the captured Git tree", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "preview git "));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    const write = (file: string, text: string) => fs.writeFileSync(path.join(cwd, file), text);
    fs.mkdirSync(path.join(cwd, "page"));
    write("page/index.html", "<h1>Before</h1>");
    write("page/app bundle.js", "first()");
    write("page/extra.html", "other html");
    write("page/.hidden.js", "hidden");
    write("page/private.json", "{}");
    write("page/large.js", "a".repeat(2 * 1024 * 1024 + 1));
    write("outside.js", "sibling");
    if (process.platform !== "win32") fs.symlinkSync("../outside.js", path.join(cwd, "page/symlink.js"));
    git("add", "-f", "--", ".");
    const tree = git("write-tree").trim();
    const view = staticPreview(cwd, tree, "page/index.html");
    write("page/index.html", "<h1>After</h1>");
    write("page/app bundle.js", "updated()");
    const page = await view.asset(view.url);
    expect(page?.body.toString()).toBe("<h1>Before</h1>");
    expect(page?.headers["Content-Security-Policy"]).toContain("default-src 'none'");
    expect((await view.asset(new URL("app%20bundle.js?v=2", view.url)))?.body.toString()).toBe("first()");
    for (const bad of [
      "extra.html",
      "private.json",
      "large.js",
      "symlink.js",
      "outside.js",
      ".hidden.js",
      "..%2Foutside.js",
      "%ZZ.js",
      "https://other.invalid/app%20bundle.js",
    ])
      expect(await view.asset(new URL(bad, view.url))).toBeUndefined();
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
