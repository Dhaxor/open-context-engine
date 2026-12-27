// Suggest only stable formatting patterns. Never copy arbitrary source
// lines into the agent's context or write suggestions without acceptance.
export function fileConventions(text: string): string[] {
  const endings = text.match(/\r\n|[\n\r]/g) ?? [];
  if (endings.length < 4) return [];
  const result: string[] = [];
  if (endings.every((e) => e === "\r\n")) result.push("Use CRLF line endings.");
  if (endings.every((e) => e === "\n")) result.push("Use LF line endings.");
  const indents = text
    .split(/\r?\n/)
    .filter((s) => /^[ \t]+\S/.test(s))
    .map((s) => /^[ \t]+/.exec(s)![0]);
  if (indents.length < 4) return result;
  if (indents.every((s) => /^\t+$/.test(s))) result.unshift("Indent with tabs.");
  else if (indents.every((s) => /^ +$/.test(s))) {
    const widths = indents.map((s) => s.length);
    const unit = widths.reduce((n, w) => Math.min(n, w), Infinity);
    if (
      [2, 4].includes(unit) &&
      widths.every((w) => w % unit === 0) &&
      widths.filter((w) => w === unit).length >= 2 &&
      widths.includes(2 * unit)
    )
      result.unshift("Indent with " + unit + " spaces.");
  }
  return result;
}
