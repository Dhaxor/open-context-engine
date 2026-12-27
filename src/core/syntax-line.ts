import type { ParsedFile } from "./ast-graph-shared";

// A tree can report recovery without a named ERROR child. Keep the nearest
// known line in that case. Bound traversal and never return source text.
export function syntaxLine(parsed: ParsedFile): number | undefined {
  let node = parsed.tree.rootNode;
  if (!node.hasError) return;
  for (let depth = 0; depth < 128 && !node.isError && !node.isMissing; depth++) {
    if (node.childCount > 50000) break;
    const child = node.children.find((c) => c?.hasError || c?.isMissing);
    if (!child) break;
    node = child;
  }
  return node.startPosition.row + 1;
}
