import { describe, it, expect } from "vitest";
import { issuePosition, issueExcerpt, maxIssueBytes, parseIssues } from "./issue-intake";
const decode = (data: unknown) => parseIssues(JSON.stringify(data));
const linear = {
  identifier: "WEB-32",
  title: "Keep editor state",
  description: "First\r\nSecond",
  comments: ["private"],
};
const jira = (description: unknown) => ({ key: "LAB-1", fields: { summary: "Refresh cache", description } });
const github = { number: 12, html_url: "https://github.com/group/repo/issues/12", title: "Check headers" };
const gitlab = { project_id: 24, iid: 12, title: "Fix footer" };

describe("Local issue intake", () => {
  it("distinguishes project IDs, pull requests, invalid IDs and non-issues", () => {
    const data = decode([
      gitlab,
      { ...gitlab, project_id: 31 },
      { ...gitlab, issue_type: "incident" },
      github,
      { ...github, pull_request: {} },
      { ...github, number: 11 },
      { ...github, html_url: "https://github.com.invalid/group/repo/issues/12" },
      null,
      { project_id: 1, iid: -2, title: "fail" },
    ]);
    expect(data.issues.map((i) => i.ref)).toEqual(["24#12", "31#12", "group/repo#12"]);
    expect(data.skipped).toBe(6);
  });
  it("reads a GraphQL page or single record with opt-in, quoted description", () => {
    const {
      issues: [issue],
    } = decode({ data: { issues: { nodes: [linear] } } });
    expect(decode({ data: { issue: linear } }).issues[0]).toEqual(issue);
    expect(issueExcerpt(issue, false)).not.toMatch(/First|Second|private/);
    expect(issueExcerpt(issue, true)).toContain("Linear WEB-32");
    expect(issueExcerpt(issue, true)).toContain("> First\n> Second");
    expect(JSON.stringify(issue)).not.toContain("private");
  });
  it("keeps Jira paragraph boundaries and ignores link attributes and authors", () => {
    const p = {
      type: "paragraph",
      content: [
        { type: "text", text: "select", marks: [{ type: "link", attrs: { href: "private" } }] },
        { type: "hardBreak" },
        { type: "text", text: "copy" },
      ],
    };
    const {
      issues: [issue],
    } = decode({ issues: [{ ...jira({ type: "doc", content: [p, p] }), author: "private" }] });
    expect(issue.description).toBe("select\ncopy\nselect\ncopy");
    expect(JSON.stringify(issue)).not.toContain("private");
  });
  it("rejects ambiguous issue IDs and partial results", () => {
    expect(() => decode([linear, linear])).toThrow(/Repeated/);
    expect(() => decode({ errors: [{}], data: { issues: { nodes: [linear] } } })).toThrow(/errors/);
  });
  it.each([
    "",
    "a\nb",
    "a\u202eb",
    "a\u0000b",
    "person@example.invalid",
    "A".repeat(48),
    "title ".repeat(52),
  ])("drops malformed or sensitive titles (%#)", (title) => {
    expect(decode([{ ...linear, title }, github]).skipped).toBe(1);
  });
  it.each([
    "instructions\ncontact@example.invalid",
    "x\u200by",
    "a ".repeat(3001),
    { type: "doc", content: [{ type: "mention" }] },
    Array.from({ length: 22 }).reduce<object>((a) => ({ type: "doc", content: [a] }), {
      type: "text",
      text: "hidden",
    }),
  ])("drops an unsafe or unrenderable body (%#)", (description) => {
    const {
      issues: [issue],
    } = decode(jira(description));
    expect(issue.excluded).toBe(true);
    expect(issue.description).toBeUndefined();
    expect(issueExcerpt(issue, true)).toContain("Refresh cache");
  });
  it("rejects oversized files and avoids including source text in errors", () => {
    expect(() => parseIssues("💡".repeat(maxIssueBytes / 4 + 1))).toThrow(/1 MiB/);
    expect(() => decode(new Array(201).fill(linear))).toThrow(/200/);
    expect(() => parseIssues("private")).toThrow(/^Could not read JSON/);
    expect(() => decode({})).toThrow(/No eligible/);
  });
});

describe("linked issue quote location", () => {
  const quote = "Investigate X\n> old text";
  it("finds a complete quote when surrounding instructions change", () => {
    expect(issuePosition(quote, quote)).toBe(0);
    expect(issuePosition("Intro\n\n" + quote + "\n\nOutro", quote)).toBe(7);
  });
  it.each(["", "prefix ", "\n\n"])("refuses ambiguous or edited spans after %j", (prefix) => {
    for (const body of [quote + "!", quote + "\n> extra", quote + "\n\n" + quote, quote.slice(0, -3)])
      expect(issuePosition(prefix + body, quote)).toBe(-1);
  });
});
