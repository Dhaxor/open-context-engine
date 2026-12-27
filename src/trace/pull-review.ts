/** Pure unified-diff coordinates shared by Studio and the validation boundary. */
export type ReviewEvent = "COMMENT" | "REQUEST_CHANGES" | "APPROVE";
export interface InlineReview {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  body: string;
}
export interface ReviewFile {
  path: string;
  previous?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  protected: boolean;
  complete: boolean;
}
export interface PullReview {
  number: number;
  title: string;
  head: string;
  base: string;
  target: string;
  branch: string;
  draft: boolean;
  count: number;
  files: ReviewFile[];
  complete: boolean;
  ticket: string;
}

export function reviewLines(patch: string) {
  let left = 0,
    right = 0,
    active = false;
  return patch.split("\n").map((text) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (match) {
      left = Number(match[1]);
      right = Number(match[2]);
      active = true;
      return { kind: "hunk" as const, text };
    }
    if (active && text.startsWith("-"))
      return { kind: "rem" as const, text, line: left++, side: "LEFT" as const };
    if (active && text.startsWith("+"))
      return { kind: "add" as const, text, line: right++, side: "RIGHT" as const };
    if (active && text.startsWith(" ")) {
      left++;
      right++;
    }
    return { kind: "ctx" as const, text };
  });
}

export function validateReview(pull: PullReview, input: Record<string, unknown>, repo: string) {
  const { event, body, comments } = input;
  if (
    input.confirm !== repo + "#" + pull.number ||
    input.head !== pull.head ||
    input.base !== pull.base ||
    input.number !== pull.number
  )
    throw Error("Confirm the repository and the reviewed revision.");
  if (event !== "COMMENT" && event !== "APPROVE" && event !== "REQUEST_CHANGES")
    throw Error("Choose a review action.");
  if (event === "APPROVE" && (!pull.complete || pull.draft))
    throw Error("Only complete, non-draft patches can be approved.");
  if (
    typeof body !== "string" ||
    body.length > 10000 ||
    !body.trim() ||
    !Array.isArray(comments) ||
    comments.length > 20
  )
    throw Error("Write a review summary and use at most 20 line comments.");
  const filtered = comments.map((row): InlineReview => {
    const file = pull.files.find((f) => f.path === row?.path);
    if (
      !file?.patch ||
      typeof row.body !== "string" ||
      !row.body.trim() ||
      row.body.length > 4000 ||
      !Number.isSafeInteger(row.line) ||
      !reviewLines(file.patch).some((r) => r.line === row.line && r.side === row.side)
    )
      throw Error("One or more comments do not match the displayed patch.");
    return { path: file.path, line: row.line, side: row.side, body: row.body.trim() };
  });
  return { commit_id: pull.head, event, body: body.trim(), comments: filtered };
}
