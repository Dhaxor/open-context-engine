import * as fs from "fs";
import * as path from "path";

/**
 * Finding and starting other programs by name.
 *
 * Windows looks for a program in the current folder before PATH, and ours is
 * usually the user's repository: git.exe in the root of a cloned one would run
 * in place of git. So on Windows a program is found on PATH here and started by
 * its full path.
 */
export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const windows = platform === "win32";
  const exts = windows ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean) : [];
  const hasExt = exts.includes(path.extname(name).toLowerCase());
  const names = !windows || hasExt ? [name] : exts.map(ext => name + ext);
  if (/[\\/]/.test(name)) return [name, ...names].find(file => runnable(file, windows)) ?? null;

  for (const entry of (env.PATH ?? env.Path ?? "").split(windows ? ";" : ":")) {
    const dir = windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
    if (!path.isAbsolute(dir)) continue; // "." on PATH is the repository again
    const found = names.map(n => path.join(dir, n)).find(file => runnable(file, windows));
    if (found) return found;
  }
  return null;
}

function runnable(file: string, windows: boolean): boolean {
  try {
    if (!windows) fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export interface Launch {
  file: string;
  args: string[];
  options: { windowsVerbatimArguments?: boolean };
}

/** What to hand to spawn or execFile to start `name`. Throws ENOENT, as they
 *  would, when it is not installed. */
export function launch(name: string, args: string[] = [], env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Launch {
  if (platform !== "win32") return { file: name, args, options: {} };
  const file = findProgram(name, env, platform);
  if (!file) throw Object.assign(new Error(`${name} is not on PATH`), { code: "ENOENT" });
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args, options: {} };
  // npm installs tools as .cmd files, which Node cannot start: cmd.exe has to.
  const line = [escapeForCmd(file), ...args.map(a => escapeForCmd(quote(a)))].join(" ");
  return { file: env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], options: { windowsVerbatimArguments: true } };
}

/** Quoted the way Windows programs split their command line. */
function quote(arg: string): string {
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
}

function escapeForCmd(text: string): string {
  return text.replace(/[()\][%!^"`<>&|;, *?]/g, "^$&");
}
