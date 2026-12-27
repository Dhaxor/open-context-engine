/** A preview can activate a button and check for a visible result. It
 * never accepts selectors, arbitrary script, input values or navigation. */
export const MAX_PREVIEW_STEPS = 5;
export type PreviewStep = { click?: string; expected?: string };

export function readStep(value: unknown): PreviewStep {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => key !== "click" && key !== "expected")
  )
    throw Error("Only a button name and visible text are supported.");
  function label(text: unknown) {
    if (text === undefined) return;
    if (typeof text !== "string" || text.length > 160 || /[\x00-\x1f\x7f\u2028\u2029]/.test(text))
      throw Error("Use a single line up to 160 characters.");
    return text.trim() || undefined;
  }
  const step = value as Record<string, unknown>;
  return { click: label(step.click), expected: label(step.expected) };
}

export function stepsOf(snapshot: PreviewStep & { steps?: PreviewStep[] }) {
  if (snapshot.steps) return snapshot.steps;
  return snapshot.click || snapshot.expected ? [{ click: snapshot.click, expected: snapshot.expected }] : [];
}

export function describePreview(
  snapshot: PreviewStep & { steps?: PreviewStep[]; entry: string; tree: string },
) {
  const steps = stepsOf(snapshot);
  const notes = steps.map((step, index) => {
    const parts = [];
    if (step.click) parts.push("after clicking " + step.click);
    if (step.expected) parts.push("found " + step.expected);
    return (steps.length > 1 ? "\n" + (index + 1) + ". " : " · ") + parts.join(" · ");
  });
  return snapshot.entry + " · tree " + snapshot.tree + notes.join("") + "\n";
}
