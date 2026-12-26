/** Explicitly opted-in local browser inspection. No shared cookies or storage. */
export function previewAddress(input: string) {
  const url = new URL(input);
  if (
    url.username ||
    url.password ||
    !["http:", "https:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    throw Error("Choose a loopback app URL.");
  return url;
}
export interface Inspection {
  width: number;
  height: number;
  image: string;
  problems: string[];
  targets: { description: string; left: number; top: number; width: number; height: number }[];
}

export async function inspectApp(
  address: string,
  mobile: boolean,
  expected?: string,
  clicks: string[] = [],
): Promise<Inspection> {
  const url = previewAddress(address);
  let chromium;
  try {
    chromium = require("playwright").chromium;
  } catch {
    throw Error("Install Playwright alongside Trace and install its Chromium browser.");
  }
  const browser = await chromium.launch({ timeout: 15000 });
  try {
    const width = mobile ? 390 : 1280,
      height = mobile ? 844 : 800;
    const context = await browser.newContext({
      viewport: { width, height },
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    await context.route("**/*", (route: any) => {
      const request = route.request();
      if (new URL(request.url()).origin !== url.origin) return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    const problems: string[] = [];
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e: Error) => {
      if (problems.length < 10) problems.push(e.message.slice(0, 240));
    });
    const response = await page.goto(url.href, { waitUntil: "load" });
    if (!response?.ok()) problems.push("Page returned " + (response?.status() ?? "no response"));
    for (const label of clicks) await page.getByRole("button", { name: label, exact: true }).click();
    if (expected) await page.getByText(expected, { exact: false }).first().waitFor({ state: "visible" });
    // A freshly navigated page may have loaded before Chromium has painted
    // its first surface. Let layout and the compositor settle before measuring.
    await page.waitForFunction(() => document.fonts.status === "loaded");
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const result = await page.evaluate(() => {
      const targets = Array.from(
        document.querySelectorAll(
          "a,button,textarea,input,select,label,h1,h2,h3,[role=button],img,[data-testid]",
        ),
      )
        .slice(0, 1000)
        .flatMap((el) => {
          const b = el.getBoundingClientRect();
          if (
            !b.width ||
            !b.height ||
            b.right < 0 ||
            b.bottom < 0 ||
            b.left >= innerWidth ||
            b.top >= innerHeight
          )
            return [];
          const label =
            el.getAttribute("aria-label") ||
            el.getAttribute("data-testid") ||
            el.getAttribute("alt") ||
            el.textContent ||
            "";
          return [
            {
              description: el.tagName.toLowerCase() + " " + label.trim().slice(0, 80),
              left: b.left,
              top: b.top,
              width: b.width,
              height: b.height,
            },
          ];
        });
      return { targets, overflow: document.documentElement.scrollWidth - innerWidth };
    });
    if (result.overflow > 0) problems.push("Horizontal overflow · " + result.overflow + "px");
    const capture = () => page.screenshot({ type: "jpeg", quality: 84, animations: "disabled" });
    // A transient compositor error must never repeat the user's clicks.
    let image: string;
    try {
      image = (await capture()).toString("base64");
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes("Unable to capture screenshot")) throw err;
      await page.waitForTimeout(150);
      image = (await capture()).toString("base64");
    }
    return { width, height, image, targets: result.targets, problems };
  } finally {
    await browser.close();
  }
}
