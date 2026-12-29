import { describe, expect, it, vi } from "vitest";
import { BuildBook, BuildFiles } from "./build-files";
const doc = { path: "lib/index.js", revision: "base", text: "source", editable: true };
describe("Build buffers", () => {
  it("keeps the desktop aware of unsaved edits across different checkouts", async () => {
    const book = new BuildBook();
    const states: boolean[] = [];
    const stop = book.subscribe(() => states.push(book.hasDrafts()));
    book.at("0:main").edit(doc, "pending");
    book.at("2:task").edit(doc, "second");
    book.at("0:main").discard(doc.path);
    expect(book.hasDrafts()).toBe(true);
    expect(book.dirtySessions()).toEqual(["2:task"]);
    await book.at("2:task").save(doc.path, async () => ({ ...doc, text: "second" }));
    expect(states).toEqual([true, true, true, true, false]);
    stop();
    book.at("1:peer").edit(doc, "other");
    expect(states).toHaveLength(5);
  });

  it("preserves edits and line targets by session without broadcasting each keystroke", () => {
    const book = new BuildBook(),
      files = book.at("0:a");
    files.select(doc.path, 4);
    const listener = vi.fn(),
      end = files.subscribe(listener);
    files.edit(doc, "my");
    files.edit(doc, "my changes");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(book.dirty()).toBe(true);
    expect(book.dirty("1:a")).toBe(false);
    expect(book.at("0:b").get(doc.path)).toBeUndefined();
    book.close("0:a");
    expect(book.at("0:a").current()?.line).toBe(4);
    expect(files.get(doc.path)?.text).toBe("my changes");
    expect(() => files.edit({ ...doc, revision: "new" }, "oops")).toThrow(/Reopen/);
    files.edit(doc, doc.text);
    expect(book.dirty()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    files.select("another", 12, { revision: "new", column: 5 });
    expect(files.current()).toEqual({ file: "another", line: 12, revision: "new", column: 5 });
    end();
    files.select("new");
    expect(listener).toHaveBeenCalledTimes(3);
    book.close("0:a");
    expect(book.at("0:a").current()).toBeUndefined();
  });
  it("guards duplicate saves and preserves a conflicting draft", async () => {
    const files = new BuildFiles();
    files.edit(doc, "mine");
    const request = vi.fn(async () => {
      throw Error("File changed on disk.");
    });
    const saving = files.save(doc.path, request);
    files.discard(doc.path);
    await files.save(doc.path, request);
    await saving;
    expect(request).toHaveBeenCalledExactlyOnceWith({ file: doc.path, revision: "base", text: "mine" });
    expect(files.error(doc.path)).toMatch(/disk/);
    expect(files.get(doc.path)?.text).toBe("mine");
    const after = await files.save(doc.path, async () => ({ ...doc, revision: "next", text: "mine" }));
    expect(after?.revision).toBe("next");
    expect(files.dirty()).toBe(false);
  });
});
