import { createHash } from "node:crypto";
import { fileConventions } from "./conventions";

// The entire vocabulary that can enter a prompt. No arbitrary text, file
// contents or commands are read from the persisted preference.
const names = {
  spaces2: "Indent with 2 spaces.",
  spaces4: "Indent with 4 spaces.",
  tabs: "Indent with tabs.",
  lf: "Use LF line endings.",
  crlf: "Use CRLF line endings.",
} as const;
type Key = keyof typeof names;
const keys = Object.keys(names) as Key[];
export function ruleGroup(key: Key) {
  return key === "lf" || key === "crlf" ? "endings" : "indent";
}
export function family(file: string) {
  return /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|html|py|go|rs|java|kt|rb|php|cs|cpp|c|h|swift|sh)$/i
    .exec(file)?.[0]
    .toLowerCase();
}

// Scopes are derived from indexed manifests, never used as paths to open.
// Restrict labels to simple project-relative segments suitable for a brief.
function validScope(scope: unknown): scope is string {
  return (
    typeof scope === "string" &&
    scope.length <= 160 &&
    scope.split("/").every((part) => /^[a-zA-Z0-9_@-][a-zA-Z0-9_@.-]*$/.test(part))
  );
}

// A native manifest wins a tie in a mixed directory. Keep package.json as
// the cross-language fallback so existing JS projects retain their scopes.
function markers(extension: string): string[] {
  const names: string[] = [];
  switch (extension) {
    case ".py":
      names.push("pyproject.toml", "setup.cfg", "setup.py");
      break;
    case ".rs":
      names.push("Cargo.toml");
      break;
    case ".go":
      names.push("go.mod");
      break;
    case ".php":
      names.push("composer.json");
      break;
    case ".rb":
      names.push("Gemfile");
      break;
    case ".java":
    case ".kt":
      names.push("build.gradle.kts", "build.gradle", "pom.xml");
      break;
    case ".swift":
      names.push("Package.swift");
      break;
    case ".c":
    case ".cpp":
    case ".h":
      names.push("CMakeLists.txt");
      break;
  }
  names.push("package.json");
  return names;
}

export function indexedManifest(paths: string[], scope: string, extension: string) {
  return markers(extension).find((name) => paths.includes(scope + "/" + name));
}

export function nearestPackage(file: string, exists: (file: string) => boolean) {
  const ext = family(file);
  if (!ext) return;
  const candidates = markers(ext);
  let end = file.lastIndexOf("/");
  while (end > 0) {
    const scope = file.slice(0, end);
    const manifest = candidates.find((name) => exists(scope + "/" + name));
    if (manifest) return validScope(scope) ? { scope, manifest } : undefined;
    end = file.lastIndexOf("/", end - 1);
  }
  return undefined;
}

export function packageLookup(paths: string[]) {
  const indexed = new Set(paths);
  return (file: string) => nearestPackage(file, (p) => indexed.has(p));
}

export type RuleChoice = { extension: string; key: Key; scope?: string; manifest?: string };
export function choices(data: unknown): RuleChoice[] {
  if (
    !Array.isArray(data) ||
    data.length > 100 ||
    data.some(
      (r) =>
        !r ||
        typeof r.extension !== "string" ||
        r.extension !== family(r.extension) ||
        !keys.includes(r.key) ||
        (r.scope !== undefined && !validScope(r.scope)) ||
        (r.manifest !== undefined && (!r.scope || !markers(r.extension).includes(r.manifest))),
    )
  )
    throw Error("Could not read saved conventions.");
  if (new Set(data.map((r) => JSON.stringify([r.scope, r.extension, ruleGroup(r.key)]))).size !== data.length)
    throw Error("Conflicting saved conventions.");
  // Legacy local choices were made against package.json only.
  return data.map(({ extension, key, scope, manifest }) => ({
    extension,
    key,
    ...(scope ? { scope, manifest: manifest ?? "package.json" } : {}),
  }));
}

export function projectRules(
  extension: string,
  paths: string[],
  read: (file: string) => string,
  saved: RuleChoice[],
  scope?: string,
) {
  const lookup = scope ? packageLookup(paths) : undefined;
  if (scope !== undefined && !validScope(scope)) throw Error("Choose an indexed package.");
  if (extension !== family(extension)) throw Error("Choose a supported source file.");
  const manifest = scope ? indexedManifest(paths, scope, extension) : undefined;
  if (scope && !manifest) throw Error("Package boundary changed. Refresh the index.");
  // setup.py and Package.swift are executable build metadata, not votes
  // for the project's source formatting.
  const manifests = new Set(markers(extension));
  const pool = [
    ...new Set(
      paths.filter(
        (p) =>
          family(p) === extension &&
          !manifests.has(p.slice(p.lastIndexOf("/") + 1)) &&
          (!lookup || lookup(p)?.scope === scope) &&
          !/(^|\/)(node_modules|dist|build|vendor|generated|coverage|out)\/|\.(min|generated|bundle|d)\.[^.]+$/i.test(
            p,
          ),
      ),
    ),
  ].sort();
  const size = Math.min(pool.length, 24);
  const sample = Array.from({ length: size }, (_, i) => pool[Math.floor(((i + 0.5) * pool.length) / size)]);
  const evidence = sample.flatMap((file) => {
    try {
      const text = read(file);
      if (Buffer.byteLength(text) > 64 * 1024) return [];
      const hints = fileConventions(text);
      return [{ file, votes: keys.filter((k) => hints.includes(names[k])) }];
    } catch {
      return [];
    }
  });
  const enabled = saved
    .filter((s) => s.extension === extension && s.scope === scope)
    .sort((a, b) => a.key.localeCompare(b.key));
  const version = createHash("sha256")
    .update(JSON.stringify([extension, scope, manifest, enabled, evidence]))
    .digest("hex");
  const rules = keys.flatMap((key) => {
    const relevant = evidence.filter((e) => e.votes.some((v) => ruleGroup(key) === ruleGroup(v)));
    const files = relevant.filter((e) => e.votes.includes(key)).map((e) => e.file);
    const strong = files.length >= 3 && files.length >= 0.8 * relevant.length;
    const choice = enabled.find((s) => s.key === key);
    const accepted = !!choice;
    const changedPackage = accepted && choice.manifest !== manifest;
    return strong || accepted
      ? [{ key, text: names[key], accepted, strong, changedPackage, files, total: relevant.length }]
      : [];
  });
  return { extension, scope, manifest, version, examined: evidence.length, eligible: pool.length, rules };
}

export function decideRule(
  data: ReturnType<typeof projectRules>,
  saved: RuleChoice[],
  version: string,
  id: string,
  accept: boolean,
) {
  if (data.version !== version) throw Error("Evidence or preferences changed. Refresh before saving.");
  const rule = data.rules.find((r) => r.key === id);
  if (!rule || typeof accept !== "boolean" || rule.accepted === accept || (accept && !rule.strong))
    throw Error("Rule unavailable.");
  const next = saved.filter(
    (s) =>
      s.scope !== data.scope || s.extension !== data.extension || ruleGroup(s.key) !== ruleGroup(rule.key),
  );
  if (accept)
    next.push({ extension: data.extension, key: rule.key, scope: data.scope, manifest: data.manifest });
  return choices(next);
}
