// Reverse one ordinary text hunk in the working copy. The browser sends only
// a header index. Both the patch and its path come from a fresh Git snapshot.
export function hunkAt(diff: string, index: number) {
  const lines = diff.split("\n");
  const header = lines[index]?.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
  if (!header) throw Error("No such hunk.");
  let start = index;
  while (start > 0 && !lines[start].startsWith("diff --git ")) start--;
  const names = lines.slice(start, index).filter((s) => s.startsWith("--- ") || s.startsWith("+++ "));
  const file = names[0]?.replace(/^--- a\//, "").trimEnd();
  if (
    !file ||
    names[0].trimEnd() !== "--- a/" + file ||
    names[1]?.trimEnd() !== "+++ b/" + file ||
    names.length !== 2
  )
    throw Error("Only unchanged paths in existing text files support hunk review.");
  const old: string[] = [],
    current: string[] = [];
  for (const line of lines.slice(index + 1)) {
    if (line.startsWith("diff --git ") || line.startsWith("@@ ") || !line) break;
    if (![" ", "+", "-"].includes(line[0])) throw Error("Review this line ending in the editor.");
    if (line[0] !== "+") old.push(line.slice(1));
    if (line[0] !== "-") current.push(line.slice(1));
  }
  if (old.length !== Number(header[2] ?? 1) || current.length !== Number(header[4] ?? 1))
    throw Error("Incomplete patch.");
  const first = Number(header[3]) - (current.length ? 1 : 0);
  return {
    file,
    reverse: (value: string) => {
      const parts = value.split("\n");
      if (
        !value.endsWith("\n") ||
        first < 0 ||
        first > parts.length - 1 ||
        current.some((s, i) => s !== parts[first + i])
      )
        throw Error("Text differs from the patch. Refresh review or open the editor.");
      parts.splice(first, current.length, ...old);
      return parts.join("\n");
    },
  };
}
