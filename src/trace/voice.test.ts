import { describe, it, expect } from "vitest";
import { voicePreview, voiceText } from "./voice";
import { parseComposer } from "./composer";

describe("spoken navigation and drafts", () => {
  it("recognizes a task and makes each condition a separate draft", () => {
    expect(
      voicePreview(
        "Please create a task to keep bookmarks. Verify that entries open offline. Also verify that reloading works.",
      ),
    ).toEqual({
      kind: "task",
      goal: "keep bookmarks",
      plan: false,
      criteria: ["entries open offline", "reloading works"],
    });
    expect(voicePreview("Plan a task to replace foo.bar and verify that foo is gone")).toEqual({
      kind: "task",
      goal: "replace foo.bar",
      plan: true,
      criteria: ["foo is gone"],
    });
    expect(voicePreview("New task: Fix theme")).toMatchObject({
      kind: "task",
      goal: "Fix theme",
      criteria: [],
    });
  });
  it("supports repository questions and a fixed list of screens", () => {
    expect(voicePreview("Search this project for where do we store tokens?")).toEqual({
      kind: "find",
      query: "where do we store tokens?",
    });
    expect(voicePreview("Show the Timeline.")).toEqual({ kind: "open", title: "timeline", page: "timeline" });
    expect(voicePreview("Go to focus")).toMatchObject({ page: "session" });
  });
  it.each([
    "Show __proto__",
    "Show constructor",
    "Open builder",
    "open review and approve",
    "delete all files",
    "Create a task to /reset",
    "!ls",
    "Plan !echo",
    "Approve it",
    "Search the project for " + "a".repeat(161),
    "Plan a task to edit. Verify that " + "b".repeat(221),
    "New task: fix." + " Verify that it works.".repeat(13),
    "Go to inbox\u202e",
  ])("keeps '%s' as ordinary text", (input) => {
    expect(voicePreview(input)).toBeUndefined();
  });
  it.each([" /reset", "!rm", "@a", "pin @src/app.ts @other/path", "send to hello@test"])(
    "does not interpret composer commands or pins for '%s'",
    (phrase) => {
      const plain = voiceText(phrase);
      expect(parseComposer(plain)).toEqual({ kind: "prompt", text: plain, mentions: [] });
      if (phrase.includes("hello")) expect(plain).toBe(phrase);
    },
  );
});
