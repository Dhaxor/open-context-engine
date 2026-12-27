import { randomUUID } from "node:crypto";
import { checkReferences, type ReferenceTarget } from "../agent/references";
import type { TraceSession } from "./session";
export type ReferenceReview = ReferenceTarget & { ticket: string };
type Source = Pick<TraceSession, "cursor" | "referenceTarget">;

export class ReferenceGate {
  private approvals = new WeakMap<Source, { ticket: string; target: string; seq: number; expires: number }>();
  review(session: Source): ReferenceReview {
    const target = session.referenceTarget();
    const ticket = randomUUID();
    this.approvals.set(session, {
      ticket,
      target: JSON.stringify(target),
      seq: session.cursor(),
      expires: Date.now() + 300000,
    });
    return { ...target, ticket };
  }
  consume(session: Source, body: { ticket?: unknown; text?: unknown; files?: unknown }) {
    const review = this.approvals.get(session);
    this.approvals.delete(session);
    const target = session.referenceTarget();
    if (
      !review ||
      review.ticket !== body.ticket ||
      review.expires <= Date.now() ||
      review.seq !== session.cursor() ||
      review.target !== JSON.stringify(target)
    )
      throw Error("The session changed or the review expired. Check the destination again.");
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text || /^[!/]/.test(text) || text.length > 32000)
      throw Error("Write a message of up to 32,000 characters without a command prefix.");
    return { text, files: checkReferences(body.files, target) };
  }
}
