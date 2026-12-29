// Evidence for a reproduced failure should survive an edit. Match common
// test names and direct runner paths, without interpreting shell syntax.
export function isTestFile(path: string): boolean {
  return (
    /(?:^|\/)(?:__tests__|tests?|specs?|e2e)\/|(?:^|[\/._-])(?:test|spec|_?verify)[._-]/i.test(path) ||
    /Tests?\.(?:java|kt|swift|cs)$/.test(path)
  );
}

const runnerConfig =
  /^(?:vitest|jest|playwright|cypress|karma|mocha)\.config\.[cm]?[jt]s$|^(?:pytest\.ini|conftest\.py|\.mocharc\.json)$/i;
const interpreter = /^(?:node|tsx|deno|bun|python[23]?|ruby|sh|bash|php|pwsh)(?:\.exe)?$/;
export function changedCheck(
  command: string,
  existing: readonly string[],
  includeTests: boolean,
): string | undefined {
  if (!existing.length) return;
  // Only a script position is a runner. "node --check x.js" and "tsc x.ts"
  // inspect the candidate source, which is expected to change.
  const words =
    command
      .trim()
      .replaceAll("\\", "/")
      .match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const [program = "", second = "", third = ""] = words
    .slice(0, 3)
    .map((s) => s.replace(/^["']|["']$/g, "").replace(/^\.\//, ""));
  const name = program.split("/").at(-1) ?? "";
  const script =
    interpreter.test(name) && !second.startsWith("-")
      ? (name === "deno" || name === "bun") && second === "run"
        ? third
        : second
      : program;
  const manifest = /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?$/.test(name);
  const runner = existing.find((path) => {
    const file = path.split("/").at(-1)!;
    return path === script || runnerConfig.test(file) || (manifest && file === "package.json");
  });
  return runner ?? (includeTests ? existing.find(isTestFile) : undefined);
}
