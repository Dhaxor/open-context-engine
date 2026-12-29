import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { comparePixels } from "./visual-review";
import { previewAddress, type Inspection } from "./browser";

export function scenario(address: string, clicks: string[], expected?: string) {
  return createHash("sha256")
    .update(JSON.stringify([previewAddress(address).href, clicks, expected]))
    .digest("hex");
}
export function saveBaseline(location: string, image: Inspection, key: string) {
  // Do not persist logs, request paths, element text, selectors or the app URL.
  fs.writeFileSync(
    location,
    JSON.stringify({
      format: "trace.visual/1",
      scenario: key,
      width: image.width,
      height: image.height,
      image: image.image,
    }) + "\n",
    { mode: 0o600, flag: "wx" },
  );
}
export function readBaseline(location: string, key: string) {
  const stat = fs.lstatSync(location);
  if (!stat.isFile() || stat.size > 6 * 1024 * 1024)
    throw Error("Choose a local Trace visual baseline up to 6 MiB.");
  const entry = JSON.parse(fs.readFileSync(location, "utf8"));
  if (
    entry?.format !== "trace.visual/1" ||
    entry.scenario !== key ||
    typeof entry.image !== "string" ||
    !entry.image.startsWith("/9j/")
  )
    throw Error("The visual baseline does not match this URL and interaction sequence.");
  return entry as Pick<Inspection, "width" | "height" | "image">;
}
export async function visualDifference(
  before: Pick<Inspection, "width" | "height" | "image">,
  after: Inspection,
) {
  if (before.width !== after.width || before.height !== after.height)
    throw Error("Compare captures from the same viewport.");
  const chromium = require("playwright").chromium;
  const browser = await chromium.launch({ timeout: 15000 });
  try {
    const page = await browser.newPage({ offline: true, serviceWorkers: "block" });
    return (await page.evaluate(comparePixels, {
      before: before.image,
      after: after.image,
      width: after.width,
      height: after.height,
    })) as Awaited<ReturnType<typeof comparePixels>>;
  } finally {
    await browser.close();
  }
}
