import type { ReviewFile, Feedback } from "../review-file";
import { MAX_PACKET } from "../review-limits";
export async function readReviewData(file: File) {
  if (file.size > MAX_PACKET) throw Error("Choose a file up to 256 KiB.");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())) as unknown;
  } catch {
    throw Error("Cannot read this file as UTF-8 JSON.");
  }
}
export function saveReviewData(file: ReviewFile | Feedback) {
  saveJSON(file, (file.format === "trace.review.v1" ? "review-" : "feedback-") + file.id.slice(0, 8) + ".json");
}
export function saveJSON(file: unknown, filename: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
