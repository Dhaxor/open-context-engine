// Linux-only integration check. Do not run any harness on the host.
// Usage: node scripts/check-harness-permissions.cjs /path/to/t3 /path/to/opencode
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const assert = require("node:assert/strict");
const root = path.join(__dirname, "..");
const modeList = ["trace", "opencode", "t3-default", "t3-edit-shell", "t3-edit-web", "t3-ask-edit"];

function isolate(mode, runtime, provider) {
  const mounts = [
    ["/usr/bin", "/usr/bin"],
    ["/usr/lib", "/usr/lib"],
    ["/usr/share/git-core", "/usr/share/git-core"],
    [process.execPath, "/tools/node"],
    [provider, "/tools/opencode"],
    [path.join(root, "dist"), "/test/dist"],
    [path.join(root, "node_modules"), "/test/node_modules"],
    [path.join(root, "package.json"), "/test/package.json"],
    [path.join(__dirname, "fixtures/harness-permissions.cjs"), "/test/scripts/check.cjs"],
  ];
  if (mode.startsWith("t3-")) {
    for (const item of ["t3", "lib", "node_modules", "resource-monitor", "client"])
      mounts.push([path.join(runtime, item), "/runtime/" + item]);
  }
  // Synthetic identities only. The namespace has no external network, shared
  // home, host checkout, credential store, display, host /tmp or IPC sockets.
  const flags = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    ...mounts.flatMap(([src, dst]) => ["--ro-bind", src, dst]),
    ...(fs.existsSync("/usr/lib64") ? ["--ro-bind", "/usr/lib64", "/usr/lib64"] : []),
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
    "--dir",
    "/etc",
    "--dir",
    "/etc/ssl/certs",
    "--chdir",
    "/test",
    "/tools/node",
    "/test/scripts/check.cjs",
    mode,
  ];
  const raw = execFileSync("/usr/bin/bwrap", flags, {
    cwd: "/",
    timeout: 210000,
    killSignal: "SIGKILL",
    maxBuffer: 16384,
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    env: { HOME: "/tmp", PATH: "/bin:/usr/bin", LANG: "C.UTF-8", USER: "test", LOGNAME: "test" },
  });
  const sample = JSON.parse(raw);
  assert.equal(sample.mode, mode);
  return sample;
}
function main() {
  if (process.platform !== "linux" || process.argv.length !== 4)
    throw Error(
      "Use Linux with Bubblewrap. Pass the T3 Code 0.1.18 native t3 and OpenCode 1.19.6 executables.",
    );
  const bin = fs.realpathSync(process.argv[2]);
  const engine = fs.realpathSync(process.argv[3]);
  assert.equal(path.basename(bin), "t3");
  const results = modeList.map((mode) => {
    process.stderr.write("Checking " + mode + " in a disposable namespace…\n");
    return isolate(mode, path.dirname(bin), engine);
  });
  console.log(
    JSON.stringify({ format: "trace-tool-check-v1", t3: "0.1.18", opencode: "1.19.6", results }, null, 2),
  );
}
try {
  main();
} catch (error) {
  console.error(
    error.status != null ? "Isolated tool check failed. No comparison was created." : error.message,
  );
  process.exitCode = 1;
}
