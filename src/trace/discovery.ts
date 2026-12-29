import { readFileSync, lstatSync } from "node:fs";
import * as path from "node:path";
import { resolveAgentFile } from "../core/utils";

export interface ProjectDiscovery {
  languages: string[];
  frameworks: string[];
  packageManager?: string;
  commands: { label: string; command: string; from: string }[];
  environments: { name: string; file: string }[];
  examples: { label: string; prompt: string; path?: string }[];
  entry?: string;
  test?: string;
  files: number;
  zeroCost: boolean;
}

const count = (values: string[]) => {
  const counts = new Map<string, number>();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts]
    .sort(([a, n], [b, m]) => m - n || a.localeCompare(b))
    .slice(0, 4)
    .map(([key]) => key);
};
const lang: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  py: "Python",
  go: "Go",
  rs: "Rust",
  java: "Java",
  swift: "Swift",
  kt: "Kotlin",
  cs: "C#",
  cpp: "C++",
  rb: "Ruby",
  php: "PHP",
  dart: "Dart",
  html: "HTML",
  vue: "Vue",
  svelte: "Svelte",
};
const stacks: Record<string, string> = {
  next: "Next.js",
  "react-native": "React Native",
  expo: "Expo",
  react: "React",
  preact: "Preact",
  angular: "Angular",
  "@angular/core": "Angular",
  vue: "Vue",
  svelte: "Svelte",
  astro: "Astro",
  vite: "Vite",
  express: "Express",
  fastify: "Fastify",
  electron: "Electron",
  vitest: "Vitest",
  jest: "Jest",
  playwright: "Playwright",
  "@playwright/test": "Playwright",
};

// Read a fixed set of metadata paths only. A discovered script is a hint, never
// an instruction to the model or permission to execute a command.
export function discover(
  root: string,
  paths: string[],
  allowed: (file: string) => boolean,
  zeroCost = false,
): ProjectDiscovery {
  const relevant = paths
    .slice(0, 50000)
    .filter((p) => p.length < 260 && !/[\x00-\x1f]/.test(p) && allowed(p));
  const file = (name: string) => {
    if (!allowed(name)) return;
    try {
      const entry = resolveAgentFile(root, name);
      const stat = lstatSync(entry);
      if (stat.isFile() && stat.nlink === 1) return entry;
    } catch {}
    return undefined;
  };
  const has = (name: string) => !!file(name);
  const languages = count(
    relevant.map((p) => lang[path.extname(p).slice(1)] || "").filter((v) => typeof v === "string"),
  );
  const frameworks = new Set<string>();
  const commands: ProjectDiscovery["commands"] = [];
  let packageManager: string | undefined;
  const manifest = file("package.json");
  if (manifest) {
    packageManager = has("pnpm-lock.yaml")
      ? "pnpm"
      : has("yarn.lock")
        ? "yarn"
        : has("bun.lock") || has("bun.lockb")
          ? "bun"
          : "npm";
    try {
      if (lstatSync(manifest).size <= 256 * 1024) {
        const data = JSON.parse(readFileSync(manifest, "utf8"));
        const packages = { ...data.dependencies, ...data.devDependencies };
        for (const [name, label] of Object.entries(stacks))
          if (Object.hasOwn(packages, name)) frameworks.add(label);
        const manager = /^(pnpm|bun|yarn|npm)@/.exec(data.packageManager)?.[1];
        if (manager) packageManager = manager;
        for (const [name, label] of [
          ["test", "Test"],
          ["typecheck", "Types"],
          ["build", "Build"],
          ["dev", "Develop"],
          ["start", "Start"],
          ["lint", "Lint"],
        ]) {
          const script = data.scripts?.[name];
          if (typeof script === "string" && script.trim() && !/no test specified/.test(script))
            commands.push({
              label,
              command: packageManager + (name === "test" ? " " : " run ") + name,
              from: "package.json",
            });
        }
      }
    } catch {}
  }
  for (const [marker, framework, test, build] of [
    ["go.mod", "Go modules", "go test ./...", "go build ./..."],
    ["Cargo.toml", "Cargo", "cargo test", "cargo build"],
    ["manage.py", "Django", "python manage.py test", ""],
    ["pytest.ini", "pytest", "python -m pytest", ""],
    ["Package.swift", "SwiftPM", "swift test", "swift build"],
    ["pubspec.yaml", "Dart", "dart test", ""],
    ["pom.xml", "Maven", "mvn test", "mvn package"],
    ["Gemfile", "Bundler", "", ""],
  ]) {
    if (!has(marker)) continue;
    frameworks.add(framework);
    if (test) commands.push({ label: "Test", command: test, from: marker });
    if (build) commands.push({ label: "Build", command: build, from: marker });
  }
  const environments = [
    ["Dev container", ".devcontainer/devcontainer.json"],
    ["Docker", "Dockerfile"],
    ["Compose", "compose.yml"],
    ["Compose", "compose.yaml"],
    ["Compose", "docker-compose.yml"],
    ["Nix", "flake.nix"],
    ["Node", ".nvmrc"],
    ["Python", "pyproject.toml"],
  ]
    .filter(([, p]) => has(p))
    .map(([name, file]) => ({ name, file }));
  const entry =
    relevant.find((file) =>
      /^(src\/)?(index|app|main|server|__main__)\.(tsx?|jsx?|mjs|go|py|rs|rb|swift)$/i.test(file),
    ) ?? relevant.find((file) => /^(src|app|lib)\/.+\.(tsx?|jsx?|py|go|rs|java)$/.test(file));
  const test = relevant.find((file) => /(?:\W|_)(test|spec)\.|(?:^|\/)(tests?|__tests__)\//i.test(file));
  const target = entry && /^[a-zA-Z0-9_./-]+$/.test(entry) ? " starting at @" + entry : "";
  return {
    languages,
    frameworks: [...frameworks].slice(0, 5),
    commands,
    environments,
    packageManager,
    entry,
    test,
    files: paths.length,
    zeroCost,
    examples: [
      {
        label: "Map the architecture",
        path: entry,
        prompt:
          "Trace the entry points and key dependencies in this repository" +
          target +
          ". Cite files and line numbers.",
      },
      {
        label: "Plan a change",
        prompt:
          "Propose a step-by-step plan with affected files and tests. Wait for my approval before editing. Goal: ",
      },
      {
        label: "Investigate a failure",
        path: test,
        prompt: "Find the root cause of this failure and the smallest test that reproduces it: ",
      },
    ],
  };
}
