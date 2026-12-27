/** Imported by both Studio and the main process. No executable text from IPC. */
export const desktopChecks = Object.freeze([
  "npm test",
  "pnpm test",
  "yarn test",
  "node --test",
  "python -m pytest",
  "cargo test",
  "go test ./...",
  "dotnet test",
]);

/** Set the registry's launch checks once. A new workspace gets a fresh list. */
export function createCheckChooser(commands: string[]) {
  let busy = false;
  return async (value: unknown, trusted: () => boolean, confirm: (command: string) => Promise<boolean>) => {
    const command = desktopChecks.find((item) => item === value);
    if (!command || busy || commands.length || !trusted()) return false;
    busy = true;
    try {
      if (!(await confirm(command)) || !trusted() || commands.length) return false;
      commands.push(command);
      return true;
    } finally {
      busy = false;
    }
  };
}
