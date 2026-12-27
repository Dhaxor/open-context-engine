// Keep the error heading and user frames when a long stack would displace them.
// Only compact text that already exceeds the repair budget. The check's exit
// status, and the original verification record in Studio, stay independent.
export function checkExcerpt(output: string, limit: 800 | 4000): string {
  if (output.length <= limit) return output;
  let omitted = false;
  const lines: string[] = [];
  for (const line of output.split("\n")) {
    const internal =
      /^\s*at /.test(line) &&
      (line.includes("(node:internal/") || line.trimStart().startsWith("at node:internal/"));
    if (!internal) lines.push(line);
    else if (!omitted) lines.push("[internal frames omitted]");
    omitted = internal;
  }
  const text = lines.join("\n");
  if (text.length <= limit) return text;
  const gap = "\n[output omitted]\n";
  const head = Math.floor((limit - gap.length) / 2);
  return text.slice(0, head) + gap + text.slice(-(limit - gap.length - head));
}
