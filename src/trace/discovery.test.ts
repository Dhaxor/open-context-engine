import { expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discover } from "./discovery";
it("suggests only observed metadata, never arbitrary manifest scripts or excluded files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-discover-"));
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        scripts: { test: "echo hi", dev: "private command", other: "missing" },
        dependencies: { react: "18", next: "15" },
        packageManager: "pnpm@10.0.0",
      }),
    );
    fs.writeFileSync(path.join(dir, "Dockerfile"), "");
    const paths = ["src/main.ts", "other.py", "src/main.test.ts", "src/hidden.ts", "Dockerfile"];
    const info = discover(dir, paths, () => true, true);
    expect(info.languages).toEqual(["TypeScript", "Python"]);
    expect(info.frameworks).toEqual(["Next.js", "React"]);
    expect(info.commands.map((c) => c.command)).toEqual(["pnpm test", "pnpm run dev"]);
    expect(info.environments[0].name).toBe("Docker");
    expect(info.entry).toBe("src/main.ts");
    expect(info.test).toBe("src/main.test.ts");
    expect(JSON.stringify(info)).not.toContain("private command");
    expect(discover(dir, paths, () => false)).toMatchObject({
      commands: [],
      frameworks: [],
      languages: [],
      environments: [],
    });
    fs.writeFileSync(path.join(dir, "package.json"), "[");
    expect(discover(dir, paths, () => true).commands).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
