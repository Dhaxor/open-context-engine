// Keep the CLI's native driver intact. This build owns only a fresh temporary
// runtime tree and desktop/release, never the checkout's node_modules.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const product = require("../package.json");
const release = require("./release.cjs");
const version = require("./package.json").devDependencies.electron;
const output = path.join(__dirname, "release");

function run(binary, args, cwd, env = process.env) {
  const child = { ...env };
  for (const key of Object.keys(child)) if (/^(CSC_|APPLE_|TRACE_UPDATE_SIGN)/.test(key)) delete child[key];
  const result = spawnSync(binary, args, { cwd, env: child, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw Error(path.basename(binary) + " failed (" + (result.signal || result.status) + ")");
}

function stage(dir, channel) {
  if (!process.env.npm_execpath)
    throw Error("Run with npm --prefix desktop run pack, dist, test:pack or start.");
  for (const name of [
    "dist/cli/studio-project.js",
    "dist/trace/studio/index.html",
    "dist/trace/desktop/shell.js",
  ]) {
    if (!fs.existsSync(path.join(root, name))) throw Error("Run npm run build in the repository root first.");
  }
  for (const name of ["package.json", "package-lock.json", "LICENSE"])
    fs.copyFileSync(path.join(root, name), path.join(dir, name));
  // Optional platform packages include sqlite-vec. Run only the selected
  // native install below. Never execute the root prepare in this directory.
  run(
    process.execPath,
    [
      process.env.npm_execpath,
      "ci",
      "--prefix",
      dir,
      "--omit=dev",
      "--include=optional",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    dir,
  );
  const modules = path.join(dir, "node_modules");
  const sqlite = path.join(modules, "better-sqlite3");
  run(
    process.execPath,
    [path.join(modules, "prebuild-install", "bin.js"), "--runtime=electron", "--target=" + version],
    sqlite,
  );
  fs.cpSync(path.join(root, "dist"), path.join(dir, "dist"), {
    recursive: true,
    filter: (f) => !fs.lstatSync(f).isSymbolicLink() && !/(\.test\.js|\.d\.ts|\.map)$/.test(f),
  });
  fs.mkdirSync(path.join(dir, "desktop"));
  for (const name of ["main.js", "preload.js", "updates.cjs"])
    fs.copyFileSync(path.join(__dirname, name), path.join(dir, "desktop", name));
  if (channel) release.stageChannel(path.join(dir, "desktop"), channel);
  const {
    author,
    license,
    description,
    homepage,
    version: desktopVersion,
    dependencies,
    optionalDependencies,
  } = product;
  const meta = {
    name: "trace-desktop",
    productName: "Trace",
    desktopName: "trace-desktop.desktop",
    version: desktopVersion,
    private: true,
    main: "desktop/main.js",
    description,
    author,
    license,
    homepage,
    dependencies,
    optionalDependencies,
  };
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(meta, null, 2) + "\n");
  fs.unlinkSync(path.join(dir, "package-lock.json"));
  const electron = require("electron");
  run(
    electron,
    [
      "-e",
      [
        'const db=new (require("better-sqlite3"))(":memory:");',
        'require("sqlite-vec").load(db);',
        'db.prepare("SELECT vec_version()").get();',
        'db.exec("CREATE VIRTUAL TABLE search USING fts5(content)");db.close();',
        'console.log("Staged SQLite, FTS5 and sqlite-vec verified in Electron",process.versions.electron);',
      ].join(""),
    ],
    dir,
    { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  );
  return electron;
}

async function main([mode, ...args]) {
  if (!["start", "dist", "pack", "test", "signed"].includes(mode)) throw Error("Unknown desktop build mode.");
  // macOS aliases /var to /private/var. npm 11 compares --prefix with
  // the physical cwd and can treat a symlinked staging path as a dependency.
  const channel = mode === "signed" ? release.releaseConfig(process.platform, process.arch) : undefined;
  if (channel && fs.existsSync(output) && fs.readdirSync(output).length)
    throw Error("Use a fresh empty desktop/release directory. Keep earlier installers separate.");
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "trace-runtime-"));
  try {
    const electron = stage(dir, channel);
    if (mode === "start") {
      const cwd = process.env.INIT_CWD || root;
      // A source launch owns a temporary Electron runtime. Keep it alive
      // while the workspace menu hands off to a new process.
      const handoff = path.join(dir, "next-workspace.json");
      for (;;) {
        run(electron, [dir, ...args], cwd, { ...process.env, TRACE_SOURCE_RUNTIME: dir });
        if (!fs.existsSync(handoff)) return;
        const next = JSON.parse(fs.readFileSync(handoff, "utf8"));
        fs.unlinkSync(handoff);
        if (typeof next !== "string" || !path.isAbsolute(next)) throw Error("Invalid workspace handoff");
        args = ["--workspace", next];
      }
    }
    const { build, Platform } = require("electron-builder");
    const platform = Platform.current();
    let appOutDir;
    const artifacts = await build({
      projectDir: dir,
      targets:
        mode === "dist" || mode === "signed" || (mode === "test" && args.includes("--dist"))
          ? platform.createTarget()
          : platform.createTarget("dir"),
      publish: "never",
      config: {
        afterPack: async (context) => {
          appOutDir = context.appOutDir;
        },
        appId: "com.opencontextengine.trace",
        productName: "Trace",
        directories: { output },
        electronVersion: version,
        electronDist: path.join(path.dirname(require.resolve("electron/package.json")), "dist"),
        npmRebuild: false,
        icon: path.join(root, "web", "logo.png"),
        files: [
          "desktop/**",
          "dist/**",
          "LICENSE",
          "!node_modules/better-sqlite3/{src,deps}/**",
          "!node_modules/better-sqlite3/binding.gyp",
          "!node_modules/**/*.map",
        ],
        asarUnpack: ["node_modules/better-sqlite3/build/Release/*.node", "node_modules/sqlite-vec-*/**/*"],
        protocols: [{ name: "Trace", schemes: ["trace"] }],
        win: { target: ["nsis", "zip"] },
        mac: { category: "public.app-category.developer-tools", target: ["dmg", "zip"] },
        // Override v26's desktop entry argument. A desktop shortcut must
        // request the same Chromium isolation as a direct launch.
        appImage: { executableArgs: [] },
        linux: {
          syncDesktopName: true,
          category: "Development",
          target: ["AppImage", "deb"],
          // The npm author has no email. Debian requires a maintainer contact.
          maintainer: "Open Context Engine <hello@opencontextengine.com>",
        },
        ...(channel ? release.releaseOptions(channel) : {}),
      },
    });
    if (channel) await release.attest(channel, output, appOutDir, product.version);
    console.log("Trace", product.version, "built in", output);
    for (const file of artifacts) console.log(path.basename(file));
    if (mode === "test") {
      if (process.platform === "linux" && args.includes("--dist")) {
        const image = artifacts.find((file) => file.endsWith(".AppImage"));
        if (!image) throw Error("Missing AppImage");
        run(image, ["--appimage-extract", "trace-desktop.desktop"], dir);
        const entry = fs.readFileSync(path.join(dir, "squashfs-root", "trace-desktop.desktop"), "utf8");
        if (!/^Exec=AppRun %U$/m.test(entry) || !/^StartupWMClass=trace-desktop$/m.test(entry))
          throw Error("AppImage launcher must use Trace window identity and keep sandboxing enabled.");
      }
      const binary =
        process.platform === "win32"
          ? "Trace.exe"
          : process.platform === "darwin"
            ? "Trace.app/Contents/MacOS/Trace"
            : "trace-desktop";
      run(process.execPath, [path.join(root, "scripts/check-electron.cjs")], root, {
        ...process.env,
        NODE_PATH: path.join(__dirname, "node_modules"),
        TRACE_PACKAGED_BIN: path.join(appOutDir, binary),
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
