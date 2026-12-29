import { lstatSync, readFileSync } from "node:fs";
import { z } from "zod";

const list = z.array(z.unknown()).max(64);
const format = z.discriminatedUnion("format", [
  z.strictObject({ format: z.literal("trace.checks/1"), plugins: list }),
  z.strictObject({ format: z.literal("trace.market/1"), plugins: list, skills: list }),
]);

/** Only a selected local file. Components validate their own package types,
 * so a malformed skill cannot prevent an installed check from running. */
export function marketFeed(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 256 * 1024) throw Error("Invalid catalog file.");
  const raw = readFileSync(file);
  if (raw.length > 256 * 1024) throw Error("Catalog exceeds 256 KiB.");
  const data = format.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
  return { plugins: data.plugins, skills: data.format === "trace.checks/1" ? [] : data.skills };
}
