import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Issue } from "./issue-intake";
import { privateLine } from "./private-line";

export type CommentSource = { id: string; tracker: Issue["tracker"]; label: string };
export type CommentTarget = Pick<Issue, "ref" | "title"> & { version: string; updated: string };
export type CommentReview = {
  source: CommentSource;
  target: CommentTarget;
  text: string;
  ticket: string;
  expires: number;
};
export type CommentChannel = {
  source: CommentSource;
  list(signal: AbortSignal): Promise<CommentTarget[]>;
  // Implementations recheck the live issue, including source and version,
  // before handing the gate a single-use write operation.
  prepare(target: CommentTarget, signal: AbortSignal): Promise<(text: string) => Promise<void>>;
};
export const staleIssue = "The issue has changed or is no longer open. Refresh and review the new version.";
const invalid = "Write a plain-text update without private information, links, mentions or commands.";
const plain = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((s) =>
    s
      .split("\n")
      .every(
        (l) =>
          !privateLine(l) &&
          !/[@<>\t]|\]\(|https?:|www\.|^\s*[/!\\]|^(?:[\s>*_~-]|&\w+;)*\/\w|&#?\w+;/i.test(l),
      ),
  );
const request = z.discriminatedUnion("op", [
  z.object({ op: z.literal("sources") }).strict(),
  z.object({ op: z.literal("list"), source: z.string().max(120) }).strict(),
  z
    .object({
      op: z.literal("review"),
      source: z.string().max(120),
      ref: z.string().max(260),
      version: z.string().regex(/^[a-f0-9]{64}$/),
      text: plain,
    })
    .strict(),
  z.object({ op: z.literal("post"), ticket: z.string().uuid(), approved: z.literal(true) }).strict(),
]);
const digest = (r: CommentReview) =>
  createHash("sha256")
    .update(JSON.stringify([r.source.id, r.target.ref, r.target.version, r.text]))
    .digest("hex");

// Ephemeral, local Studio-only. Review tickets hold immutable text on the host,
// not in the model or task journal. A disconnect never triggers an automatic retry.
export class IssueComments {
  private readonly tickets = new Map<string, CommentReview>();
  private readonly submitted = new Set<string>();
  constructor(
    private readonly channels: CommentChannel[],
    private readonly now = Date.now,
  ) {
    if (!channels.length) throw Error("Issue comments require a connected, writable tracker.");
  }
  async act(input: unknown, signal: AbortSignal) {
    const parsed = request.safeParse(input);
    if (!parsed.success) throw Error(invalid);
    const cmd = parsed.data;
    for (const [id, r] of this.tickets) if (r.expires <= this.now()) this.tickets.delete(id);
    if (cmd.op === "sources") return this.channels.map((c) => c.source);
    if (cmd.op === "post") {
      const r = this.tickets.get(cmd.ticket);
      if (!r) throw Error("This review expired or was already used. Review the comment again.");
      this.tickets.delete(cmd.ticket);
      const channel = this.channels.find((c) => c.source.id === r.source.id);
      if (!channel) throw Error(staleIssue);
      const key = digest(r);
      const send = await channel.prepare(r.target, signal);
      signal.throwIfAborted();
      if (this.now() >= r.expires || this.submitted.has(key))
        throw Error("Expired or duplicate comment. Check the issue before trying again.");
      this.submitted.add(key);
      if (this.submitted.size > 1024) this.submitted.delete(this.submitted.values().next().value!);
      try {
        await send(r.text);
      } catch {
        throw Error(
          "Posting could not be confirmed. Check the issue directly before drafting another comment.",
        );
      }
      return { posted: true, ref: r.target.ref };
    }
    const channel = this.channels.find((c) => c.source.id === cmd.source);
    if (!channel) throw Error(staleIssue);
    const targets = await channel.list(signal);
    signal.throwIfAborted();
    if (cmd.op === "list") return targets;
    const target = targets.find((t) => t.ref === cmd.ref && t.version === cmd.version);
    if (!target) throw Error(staleIssue);
    const r: CommentReview = {
      ticket: randomUUID(),
      expires: this.now() + 120000,
      source: channel.source,
      target,
      text: cmd.text,
    };
    if (this.submitted.has(digest(r)))
      throw Error("Already submitted for this issue version. Check the tracker.");
    if (this.tickets.size >= 32) this.tickets.delete(this.tickets.keys().next().value!);
    this.tickets.set(r.ticket, r);
    return r;
  }
}
