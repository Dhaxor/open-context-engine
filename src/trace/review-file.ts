// Shared by the local review journal and the network-free reviewer.
import { z } from "zod";
import { MAX_PACKET } from "./review-limits";
import { isKeyishPath } from "../core/keyish";

import { clean, privateLine } from "./private-line";
export { privateLine };
export function reviewPath(v: string) {
  return (
    !!v &&
    v.length <= 280 &&
    v === v.trim() &&
    !privateLine(v) &&
    !/[\\:\t]/.test(v) &&
    !isKeyishPath(v.toLowerCase()) &&
    !v.split("/").some((p) => !p || /^(?:\.{1,2}|\.git|\.open-context|\.contextignore|\.gitignore)$/i.test(p))
  );
}
const id = z.string().uuid();
const index = z.number().int().min(0).max(199);
const line = z.strictObject({
  file: z.string().refine(reviewPath),
  number: z.number().int().min(1).max(100000000),
  side: z.enum(["+", "-", " "]),
  text: z
    .string()
    .max(1500)
    .refine((v) => !privateLine(v)),
});
export type ReviewLine = z.infer<typeof line>;
const packet = z.strictObject({
  format: z.literal("trace.review.v1"),
  id,
  lines: z.array(line).min(1).max(200),
});
const response = z
  .strictObject({
    format: z.literal("trace.feedback.v1"),
    id,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    author: z
      .string()
      .trim()
      .min(1)
      .max(48)
      .refine((v) => clean(v) && !v.includes("\t")),
    notes: z
      .array(
        z.strictObject({
          index,
          body: z
            .string()
            .trim()
            .min(1)
            .max(1000)
            .refine((v) => clean(v.replaceAll("\n", ""))),
        }),
      )
      .min(1)
      .max(30),
  })
  .refine((v) => new Set(v.notes.map((n) => n.index)).size === v.notes.length);
export type ReviewFile = z.infer<typeof packet>;
export type Feedback = z.infer<typeof response>;

function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success || new TextEncoder().encode(JSON.stringify(result.data)).length > MAX_PACKET)
    throw Error("Invalid or oversized review data. Choose a Trace JSON file of up to 256 KiB.");
  return result.data;
}
export const parseReview = (value: unknown) => parse(packet, value);
export const parseFeedback = (value: unknown) => parse(response, value);
