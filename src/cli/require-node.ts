/**
 * Imported first by the CLI, before anything that needs the version it checks:
 * npm only warns about an unsupported Node, so without this the first thing a
 * user on an older one sees is a stack trace from inside a dependency.
 *
 * 22.12 is the first 22.x that can require() an ES module, which chokidar is.
 * Keep it in step with "engines" in package.json.
 */
export const MIN_NODE = [22, 12] as const;

export function nodeTooOld(version: string): string | null {
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
  if (major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])) return null;
  return `Open Context Engine needs Node.js ${MIN_NODE.join(".")} or newer, and this is ${version}. Install a current version from https://nodejs.org and run the command again.`;
}

const problem = nodeTooOld(process.version);
if (problem) {
  process.stderr.write(problem + "\n");
  process.exit(1);
}
