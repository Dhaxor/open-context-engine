// Pure and deterministic so the draft view and the server classify the same goal.
// A classification chooses evidence weights. It never changes a provider by itself.
export const taskKinds = [
  "interface",
  "repair",
  "test",
  "docs",
  "refactor",
  "format",
  "explore",
  "review",
  "implementation",
] as const;
export type TaskKind = (typeof taskKinds)[number];
export function taskKind(goal: string): TaskKind {
  const text = goal.slice(0, 3000);
  if (/\b(review|audit)\b/i.test(text)) return "review";
  if (/^\s*(?:please\s+)?(?:where|what|which|explain|how\s+does|show\s+me|map\s+the|understand|trace\s+the)\b/i.test(text)) return "explore";
  if (/\b(design|visual|screenshot|figma|responsive|ui|css|layout|accessibility|theme|a11y)\b/i.test(text))
    return "interface";
  if (/\b(fix|bugs?|regression|fails?|broken|failing|crash|reproduce|error|failure|debug)\b/i.test(text))
    return "repair";
  if (/\b(readme|documentation|docs?|changelog|release notes)\b/i.test(text)) return "docs";
  if (/\b(refactor|migrate|rewrite|reorganize|architecture|extract|split)\b/i.test(text)) return "refactor";
  if (/\b(format|lint|prettier|whitespace|indentation)\b/i.test(text)) return "format";
  if (/\b(tests?|coverage|specs?|assertions?)\b/i.test(text)) return "test";
  if (/\b(find|where|understand|how|explain|explore|trace|which)\b/i.test(text)) return "explore";
  return "implementation";
}
export const categories = {
  architecture: "Architecture",
  product: "Product decision",
  preference: "Coding preference",
  operations: "Operations",
  history: "Project history",
  repair: "Repair",
} as const;
export type MemoryKind = keyof typeof categories;
export type MemoryControl = { category: MemoryKind; confidence: "observed" | "confirmed"; approved: boolean };
export function memoryControl(value: unknown): MemoryControl {
  const v = value as MemoryControl;
  if (
    !v ||
    typeof v.category !== "string" ||
    !Object.hasOwn(categories, v.category) ||
    !["observed", "confirmed"].includes(v.confidence) ||
    typeof v.approved !== "boolean"
  )
    throw Error("Choose a memory type, confidence and sharing setting.");
  return { category: v.category, confidence: v.confidence, approved: v.approved };
}

export function queryTerms(q: string) {
  // Avoid sending project questions to a model or a remote embeddings endpoint.
  return [
    ...new Set(
      q
        .slice(0, 512)
        .split(/(?<=[a-z])(?=[A-Z])|[^\p{L}\p{N}]+/u)
        .map((w) => w.toLowerCase())
        .filter(
          (w) =>
            w.length > 1 &&
            !/^(?:where|what|how|which|why|when|who|the|does|our|their|its|to|it|we|and|with|for|are|from|into|find|please|can|you|me|all|there|about|this|that|these|is|do|in|as|an|of|on|show|explain|file|files|code|project|repository|function|functions)$/.test(
              w,
            ),
        ),
    ),
  ].slice(0, 14);
}
