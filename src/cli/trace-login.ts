import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join,isAbsolute } from "node:path";
import { loginEntry, loginEntryPath } from "./login-entry";
import { startBackground } from "./trace-service";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const flags = new Set([
  "auto-edit",
  "zero-cost",
  "require-org-policy",
  "watch",
  "resume-scheduled",
  "sandbox-shell",
  "route",
  "memory",
  "audit",
  "headless",
  "no-index",
  "no-mcp",
  "no-env",
  "no-delegate",
  "no-plan",
  "no-embed-cache",
]);
const values = new Set([
  "check",
  "environment",
  "provider",
  "llm-model",
  "embedding-provider",
  "embedding-model",
  "workers",
  "port",
  "rates",
  "daily-usd",
  "reserve-usd",
  "reserve-models",
  "tool-rates",
  "agent",
  "hub",
]);
const badProfile = "Trace sign-in settings changed. Disable sign-in and register the workspace again.";

// Construct a fresh, closed set of worker arguments. Never save raw argv,
// credentials, an environment snapshot, custom endpoints or resumption IDs.
export function loginOptions(options: Record<string, unknown>) {
  const args: string[] = [];
  for (const [key, input] of Object.entries(options)) {
    if (["service", "workspace", "open"].includes(key) || input === undefined) continue;
    const name = key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    const flag = input === false ? "no-" + name : name;
    if (typeof input === "boolean" && flags.has(flag)) args.push("--" + flag);
    else if (values.has(name)) {
      for (const item of Array.isArray(input) ? input : [input]) {
        if (typeof item !== "string" || !item.trim() || /[\x00-\x1f]/.test(item))
          throw Error("Invalid sign-in option.");
        if(name==="environment" && !isAbsolute(item))throw Error("Use an absolute --environment path for sign-in launch.");
        args.push("--" + name + "=" + item);
      }
    } else throw Error("Unsupported sign-in option --" + flag + ". See oce trace --help.");
  }
  return args;
}

function paths(id: string) {
  const entry = loginEntryPath(id);
  const folder = join(homedir(), ".open-context", "studio", id, "service");
  return { entry, folder, file: join(folder, "login.json") };
}
function readRegular(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 65536) throw Error(badProfile);
  return readFileSync(file);
}
function registration(id: string) {
  const { file, entry } = paths(id);
  const saved = JSON.parse(readRegular(file).toString());
  if (
    saved.version !== 1 ||
    saved.entry !== hash(readRegular(entry)) ||
    saved.digest !== hash(JSON.stringify(saved.profile))
  )
    throw Error(badProfile);
  return saved as { profile: { root: string; inode: string; args: string[] }; digest: string };
}

export function loginStatus(root: string) {
  try {
    const id = hash(root);
    const { file, entry } = paths(id);
    if (!existsSync(file) && !existsSync(entry)) return "Sign-in launch is off.";
    registration(id);
    return "Sign-in launch is registered.";
  } catch {
    return "Check the Trace sign-in registration.";
  }
}

export function enableLogin(root: string, args: string[]) {
  const id = hash(root);
  const { folder, file, entry } = paths(id);
  if (existsSync(entry) || existsSync(file))
    throw Error("Sign-in settings already exist. Disable sign-in before replacing them.");
  const profile = { root, inode: String(statSync(root, { bigint: true }).ino), args };
  const digest = hash(JSON.stringify(profile));
  const launch = loginEntry(id, digest, process.execPath, __filename);
  const record = JSON.stringify({ version: 1, profile, digest, entry: hash(launch) });
  if (Buffer.byteLength(record) > 65536) throw Error("Sign-in settings are too large.");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
  writeFileSync(file, record, { flag: "wx", mode: 0o600 });
  try {
    writeFileSync(entry, launch, { flag: "wx", mode: 0o600 });
  } catch (error) {
    unlinkSync(file);
    throw error;
  }
}

export function disableLogin(root: string) {
  const { entry, file } = paths(hash(root));
  if (!existsSync(file) && !existsSync(entry)) return;
  if (existsSync(entry)) {
    const saved = JSON.parse(readRegular(file).toString());
    if (saved.version !== 1 || saved.entry !== hash(readRegular(entry)))
      throw Error("The startup entry was modified. Review it before removing it: " + entry);
    unlinkSync(entry);
  }
  unlinkSync(file);
}

async function launch(id: string, expected?: string) {
  const { profile, digest } = registration(id);
  const { root, args, inode } = profile;
  if (
    (expected !== undefined && expected !== digest) ||
    hash(root) !== id ||
    realpathSync(root) !== root ||
    String(statSync(root, { bigint: true }).ino) !== inode ||
    !Array.isArray(args)
  )
    throw Error(badProfile);
  for (const arg of args) {
    if (typeof arg !== "string" || !arg.startsWith("--")) throw Error(badProfile);
    const split = arg.indexOf("=");
    if (split < 0 ? !flags.has(arg.slice(2)) : !values.has(arg.slice(2, split))) throw Error(badProfile);
  }
  return startBackground(root, ["trace", "--background", "--workspace=" + root, ...args], root);
}

export function startLogin(root: string) {
  return launch(hash(root));
}

// The OS launches only this entry point. Do not disclose the local URL or
// print user-supplied launch arguments to the desktop session log.
if (require.main === module) {
  const [id, digest] = process.argv.slice(2);
  if (!id || !digest) process.exitCode = 1;
  else
    launch(id, digest).catch(() => {
      process.stderr.write("Trace could not start. Check oce trace --service status.\n");
      process.exitCode = 1;
    });
}
