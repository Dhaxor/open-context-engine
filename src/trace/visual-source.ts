import type { VisualTarget } from "./visual-review";
export interface TargetSource {
  file: string;
  line: number;
  revision: string;
  reason: "source marker" | "test identifier" | "DOM identifier" | "visible label";
  component?: string;
}
export function sourcesForTarget(
  target: Partial<VisualTarget>,
  paths: string[],
  read: (file: string) => { text: string; revision: string } | undefined,
) {
  const simple = (s: unknown) =>
    typeof s === "string" && s.length > 1 && s.length <= 160 && !/[\x00-\x1f]/.test(s) ? s.trim() : "";
  const marker = /^(.{1,150}):(\d{1,6})$/.exec(simple(target.source));
  const id = simple(target.id),
    testId = simple(target.testId),
    label = simple(target.label);
  const concrete = (attr: string, value: string, text: string) =>
    !!value && ["'", '"'].some((q) => text.includes(attr + "=" + q + value + q));
  const candidates = paths.filter(
    (f) =>
      /\.(?:[jmct]sx?|html?|vue|svelte|astro|php|erb|hbs)$/i.test(f) &&
      !/(?:^|\/)(?:dist|build|node_modules|vendor|__tests__)\/|\.(?:test|spec|min)\./i.test(f),
  );
  if (marker) {
    const idx = candidates.indexOf(marker[1]);
    if (idx !== -1) candidates.unshift(...candidates.splice(idx, 1));
  }
  const results: TargetSource[] = [];
  let chars = 0,
    inspected = 0;
  const strength = { "source marker": 4, "test identifier": 3, "DOM identifier": 2, "visible label": 1 };
  for (const file of candidates.slice(0, 300)) {
    if (chars > 2400000 || results.length >= 64) break;
    inspected++;
    const data = read(file);
    if (!data || data.text.length > 220000) continue;
    chars += data.text.length;
    const lines = data.text.split("\n");
    let component: string | undefined;
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i];
      if (text.length > 2000) continue;
      const declaration =
        /^(?:export +)?(?:default +)?(?:async +)?(?:function|const|class) +([A-Z][A-Za-z0-9_$]*)/.exec(
          text.trimStart(),
        );
      if (declaration) component = declaration[1];
      const reason =
        marker?.[1] === file && +marker[2] === i + 1 && text.includes("data-trace-source")
          ? "source marker"
          : concrete("data-testid", testId, text)
            ? "test identifier"
            : concrete(" id", id, text) ||
                (concrete("id", id, text.trimStart()) && text.trimStart().startsWith("id="))
              ? "DOM identifier"
              : label.length > 2 && text.includes(label) && /[<>]|aria-label=/.test(text)
                ? "visible label"
                : undefined;
      if (reason) results.push({ reason, file, line: i + 1, revision: data.revision, component });
      if (results.length >= 64) break;
    }
  }
  results.sort(
    (a, b) => strength[b.reason] - strength[a.reason] || a.file.localeCompare(b.file) || a.line - b.line,
  );
  return {
    results: results.slice(0, 8),
    inspected,
    limited: inspected < candidates.length || results.length > 8,
  };
}
