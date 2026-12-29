import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { packageVersion } from "../version";

// Fixed root-level inputs only. Never export contents, tool output,
// environment variables, paths, user identity or credentials.
export const manifests = [
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  ".node-version",
  ".nvmrc",
  ".tool-versions",
  "mise.toml",
  "deno.json",
  "deno.lock",
  "pyproject.toml",
  "requirements.txt",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  ".python-version",
  "Gemfile.lock",
  "Cargo.toml",
  "Cargo.lock",
  "go.mod",
  "go.sum",
  "composer.lock",
  "pom.xml",
  "gradle.lockfile",
  "build.gradle",
  "build.gradle.kts",
  "gradle.properties.lock",
  "global.json",
  "packages.lock.json",
  "flake.lock",
  "Dockerfile",
  "docker-compose.yml",
  "compose.yaml",
  "devcontainer.json",
  "Package.resolved",
  "pubspec.lock",
] as const;
const hex = z.string().regex(/^[0-9a-f]{64}$/);
const version = z.string().regex(/^[a-z0-9_.+-]{1,64}$/i);
const schema = z
  .object({
    format: z.literal("trace.environment/1"),
    runtime: z
      .object({ trace: version, node: version, platform: version, arch: version, modules: version })
      .strict(),
    files: z.array(z.object({ path: z.enum(manifests), digest: hex }).strict()).max(manifests.length),
  })
  .strict();
export type EnvironmentRecord = z.infer<typeof schema>;
const sha = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
export function environmentId(record: EnvironmentRecord) {
  return sha(JSON.stringify(record));
}
function stat(file: string) {
  try {
    return lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
}
function read(file: string, max: number) {
  const s = stat(file);
  if (!s) return;
  if (!s.isFile() || s.nlink !== 1 || s.size > max)
    throw Error("Environment inputs must be regular, unlinked files within the size limits.");
  const bytes = readFileSync(file);
  const current = stat(file);
  if (
    !current ||
    !current.isFile() ||
    s.ino !== current.ino ||
    current.mtimeMs !== s.mtimeMs ||
    current.size !== bytes.length ||
    current.size > max
  )
    throw Error("Environment changed while reading. Capture again.");
  return bytes;
}
export function environmentRecord(root: string, allowed = (file: string) => !!file): EnvironmentRecord {
  const files: EnvironmentRecord["files"] = [];
  for (const name of manifests) {
    if (!allowed(name)) continue;
    const data = read(join(root, name), 16 * 1024 * 1024);
    if (data) files.push({ path: name, digest: sha(data) });
  }
  return schema.parse({
    format: "trace.environment/1",
    runtime: {
      trace: packageVersion(),
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      modules: process.versions.modules,
    },
    files,
  });
}
export function parseEnvironment(record: unknown) {
  const data = schema.safeParse(record);
  if (!data.success || new Set(data.data.files.map((f) => f.path)).size !== data.data.files.length)
    throw Error("Invalid Trace environment record. Create a fresh record with oce environment.");
  return data.data;
}
export function saveEnvironment(file: string, record: EnvironmentRecord) {
  writeFileSync(file, JSON.stringify(parseEnvironment(record), null, 2) + "\n", { flag: "wx", mode: 0o600 });
}
export function loadEnvironment(path: string) {
  const text = read(path, 65536);
  if (!text) throw Error("Environment record not found.");
  let raw: unknown;
  try {
    raw = JSON.parse(text.toString("utf8"));
  } catch {
    throw Error("Environment record is not valid JSON.");
  }
  return parseEnvironment(raw);
}
export function environmentDiff(required: EnvironmentRecord, current: EnvironmentRecord) {
  const changes: string[] = [];
  for (const k of Object.keys(required.runtime) as (keyof EnvironmentRecord["runtime"])[]) {
    if (required.runtime[k] !== current.runtime[k])
      changes.push(k + " expects " + required.runtime[k] + ", found " + current.runtime[k]);
  }
  for (const name of manifests) {
    const a = required.files.find((f) => f.path === name),
      b = current.files.find((f) => f.path === name);
    if (a?.digest !== b?.digest) changes.push(name + (!a ? " added" : !b ? " missing" : " changed"));
  }
  return changes;
}
export function requireEnvironment(root: string, expected: EnvironmentRecord) {
  const diff = environmentDiff(expected, environmentRecord(root));
  if (diff.length)
    throw Error(
      "Worker environment changed. " +
        diff.join(" · ") +
        ". Restore the approved environment or review a new record.",
    );
}
