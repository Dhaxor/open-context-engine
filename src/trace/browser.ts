import type { VisualTarget, VisualIssue } from "./visual-review";
import type { PreviewStep } from "./preview-steps";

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
  snapshot?: {
    tree: string;
    entry: string;
    click?: string;
    expected?: string;
    steps?: PreviewStep[];
    elapsedMs?: number;
  };
  image: string;
  capturedAt: number;
  console: { type: string; text: string }[];
  requests: { method: string; path: string; status: number | "failed"; resource: string }[];
  problems: string[];
  targets: VisualTarget[];
  diagnostics?: VisualIssue[];
}

export async function inspectApp(
  address: string,
  mobile: boolean | "tablet",
  expected?: string,
  clicks: string[] | PreviewStep[] = [],
  source?: ReturnType<typeof import("./static-preview").staticPreview>,
  signal?: AbortSignal,
): Promise<Inspection> {
  const url = source?.url ?? previewAddress(address);
  let chromium;
  try {
    chromium = require("playwright").chromium;
  } catch {
    throw Error("Install Playwright alongside Trace and install its Chromium browser.");
  }
  signal?.throwIfAborted();
  const browser = await chromium.launch({ timeout: 15000 });
  const stop = () => {
    void browser.close().catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    signal?.throwIfAborted();
    const width = mobile === "tablet" ? 768 : mobile ? 390 : 1280,
      height = mobile === "tablet" ? 1024 : mobile ? 844 : 800;
    const context = await browser.newContext({
      viewport: { width, height },
      serviceWorkers: "block",
      acceptDownloads: false,
      offline: !!source,
    });
    await context.route("**/*", async (route: any) => {
      const request = route.request();
      if (new URL(request.url()).origin !== url.origin) return route.abort();
      if (source) {
        if (request.method() !== "GET") return route.abort();
        const asset = await source.asset(new URL(request.url())).catch(() => undefined);
        if (!asset) return route.fulfill({ status: 404, body: "" });
        return route.fulfill(asset);
      }
      return route.continue();
    });
    const page = await context.newPage();
    const problems: string[] = [];
    const logs: Inspection["console"] = [];
    const requests: Inspection["requests"] = [];
    // Keep Playwright optional in both the public declarations and the build.
    type RequestInfo = { url(): string; method(): string; resourceType(): string };
    page.on("console", (event: { type(): string; text(): string }) => {
      if (logs.length >= 50 || !["warning", "error"].includes(event.type())) return;
      logs.push({ type: event.type(), text: event.text().slice(0, 500) });
    });
    const record = (request: RequestInfo, status: number | "failed") => {
      if (requests.length >= 100) return;
      const dest = new URL(request.url());
      if (dest.origin !== url.origin) return;
      requests.push({
        method: request.method(),
        path: dest.pathname.slice(0, 220),
        status,
        resource: request.resourceType(),
      });
    };
    page.on("response", (res: { request(): RequestInfo; status(): number }) =>
      record(res.request(), res.status()),
    );
    page.on("requestfailed", (req: RequestInfo) => record(req, "failed"));
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e: Error) => {
      if (problems.length < 10) problems.push(e.message.slice(0, 240));
    });
    const response = await page.goto(url.href, { waitUntil: "load" });
    if (signal && !response?.ok())
      throw Error("Preview page failed to load. Check the configured path and server response.");
    if (source && !response?.ok())
      throw Error("Cannot load this HTML file from the selected Git tree. Check its path and size.");
    if (!response?.ok()) problems.push("Page returned " + (response?.status() ?? "no response"));
    // The CLI can supply repeated clicks followed by one assertion. Studio
    // can also wait between clicks, all in this same isolated page.
    const steps: PreviewStep[] = clicks.map((step) => (typeof step === "string" ? { click: step } : step));
    if (expected) steps.push({ expected });
    for (const [index, step] of steps.entries()) {
      const prefix = typeof clicks[index] === "object" ? "Step " + (index + 1) + " · " : "";
      signal?.throwIfAborted();
      if (step.click) {
        try {
          await page.getByRole("button", { name: step.click, exact: true }).click();
        } catch (error) {
          if (source || signal)
            throw Error(prefix + "Choose one visible button by its exact accessible name.");
          throw error;
        }
      }
      if (step.expected) {
        try {
          await page
            .getByText(step.expected, { exact: false })
            .filter({ visible: true })
            .first()
            .waitFor({ state: "visible" });
        } catch (error) {
          if (signal) throw Error(prefix + "Expected text was not visible after the interaction.");
          throw error;
        }
      }
    }
    // A freshly navigated page may have loaded before Chromium has painted
    // its first surface. Let layout and the compositor settle before measuring.
    await page.waitForFunction(() => document.fonts.status === "loaded");
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    const result = await page.evaluate(() => {
      const diagnostics: VisualIssue[] = [];
      const note = (kind: VisualIssue["kind"], description: string, selector?: string) => {
        if (diagnostics.length < 64) diagnostics.push({ kind, description, selector });
      };
      if (!document.documentElement.lang) note("language", "Define a document language.");
      if (!document.querySelector("h1,[role=heading][aria-level='1']"))
        note("heading", "No primary heading found.");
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
          // Locate a target inside the captured document, without input values.
          const path: string[] = [];
          for (let node: Element | null = el; node && path.length < 12; node = node.parentElement) {
            if (node.id) {
              path.unshift("#" + CSS.escape(node.id));
              break;
            }
            const parent: Element | null = node.parentElement;
            const index = parent ? Array.prototype.indexOf.call(parent.children, node) + 1 : 1;
            path.unshift(node.localName + ":nth-child(" + index + ")");
          }
          const selector = path.join(" > ").slice(0, 350);
          const element = el as HTMLElement;
          const tag = el.tagName.toLowerCase();
          const interactive = el.matches("button,a[href],input,textarea,select,[role=button]");
          const text =
            tag === "textarea" || tag === "input" || tag === "select"
              ? ""
              : (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80);
          const visible = el.getAttribute("aria-label") || el.getAttribute("alt") || text;
          if (
            interactive &&
            !visible.trim() &&
            !el.getAttribute("aria-labelledby") &&
            !el.getAttribute("title") &&
            !(el as HTMLInputElement).labels?.length &&
            !el.querySelector("img[alt],svg title") &&
            !el.matches('input[type="submit"],input[type="reset"],input[type="button"]')
          )
            note("name", "Check the accessible name of this " + tag + ".", selector);
          if (tag === "img" && !el.hasAttribute("alt") && el.getAttribute("role") !== "presentation")
            note("alt", "Image lacks alternate text.", selector);
          if (interactive && (b.width < 24 || b.height < 24))
            note(
              "hit-area",
              "Small target · " + Math.round(b.width) + "×" + Math.round(b.height) + " px.",
              selector,
            );
          if (b.right > innerWidth + 1 || b.left < -1)
            note("overflow", "Element extends beyond the viewport.", selector);
          if (
            element.scrollWidth > element.clientWidth + 2 &&
            getComputedStyle(element).overflowX === "hidden" &&
            visible
          )
            note("clipped", "Content may be horizontally clipped.", selector);
          return [
            {
              selector,
              tag,
              label: visible.slice(0, 80),
              id: el.id?.slice(0, 100) || undefined,
              testId: el.getAttribute("data-testid")?.slice(0, 100) || undefined,
              source: el.getAttribute("data-trace-source")?.slice(0, 160) || undefined,
              description:
                tag +
                " " +
                (tag === "textarea" || tag === "input"
                  ? el.getAttribute("aria-label") || el.getAttribute("data-testid") || ""
                  : label.trim().slice(0, 80)),
              left: b.left,
              top: b.top,
              width: b.width,
              height: b.height,
            },
          ];
        });
      return { targets, diagnostics, overflow: document.documentElement.scrollWidth - innerWidth };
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
    return {
      width,
      height,
      image,
      capturedAt: Date.now(),
      snapshot: source ? { tree: source.tree, entry: source.entry, click: steps[0]?.click } : undefined,
      console: logs,
      requests,
      targets: result.targets,
      diagnostics: result.diagnostics,
      problems,
    };
  } finally {
    signal?.removeEventListener("abort", stop);
    await browser.close();
  }
}
