"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { trustedKey, target, makeEnvelope } = require("./channel.cjs");

// Only invoked by the explicit signed build. A missing identity must never
// downgrade a release to an unsigned build.
function releaseConfig(platform, arch, env = process.env) {
  const needed = (name) => {
    if (!env[name]?.trim()) throw Error("Signed desktop build requires " + name + ".");
    return env[name].trim();
  };
  const publicKey = needed("TRACE_UPDATE_PUBLIC_KEY");
  trustedKey(publicKey);
  target(platform, arch);
  if (!env.TRACE_UPDATE_SIGNING_KEY && !path.isAbsolute(needed("TRACE_UPDATE_SIGN_KEY_FILE")))
    throw Error("Provide an absolute signing-key path.");
  if (platform === "darwin") {
    for (const name of [
      "CSC_LINK",
      "CSC_KEY_PASSWORD",
      "APPLE_ID",
      "APPLE_APP_SPECIFIC_PASSWORD",
      "APPLE_TEAM_ID",
    ])
      needed(name);
  }
  if (platform === "win32") {
    for (const name of ["CSC_LINK", "CSC_KEY_PASSWORD", "TRACE_WINDOWS_PUBLISHER"]) needed(name);
  }
  return { publicKey, platform, arch };
}
function releaseOptions(cfg, env = process.env) {
  return {
    forceCodeSigning: cfg.platform !== "linux",
    artifactName: "Trace-${version}-${os}-${arch}.${ext}",
    publish: [
      {
        provider: "generic",
        url: "https://github.com/Dhaxor/open-context-engine/releases/download/trace-desktop/",
      },
    ],
    ...(cfg.platform === "linux" ? { linux: { target: ["AppImage"], category: "Development" } } : {}),
    ...(cfg.platform === "darwin"
      ? {
          dmg: { sign: true },
          mac: {
            category: "public.app-category.developer-tools",
            hardenedRuntime: true,
            notarize: true,
            target: ["dmg", "zip"],
          },
        }
      : {}),
    ...(cfg.platform === "win32"
      ? { win: { target: ["nsis"], publisherName: [env.TRACE_WINDOWS_PUBLISHER.trim()] } }
      : {}),
  };
}
const run = (file, args, env = process.env) =>
  execFileSync(file, args, { env, windowsHide: true, stdio: "inherit" });
async function attest(cfg, output, appDir, version) {
  const file = target(cfg.platform, cfg.arch).file(version);
  if (cfg.platform === "win32") {
    for (const artifact of [path.join(appDir, "Trace.exe"), path.join(output, file)])
      run(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$sig=Get-AuthenticodeSignature -LiteralPath $env:TRACE_SIGNED_FILE; if($sig.Status -ne 'Valid' -or $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -ne $env:TRACE_WINDOWS_PUBLISHER){ throw 'Windows signature or publisher mismatch' }",
        ],
        { ...process.env, TRACE_SIGNED_FILE: artifact },
      );
  }
  if (cfg.platform === "darwin") {
    const app = path.join(appDir, "Trace.app");
    run("codesign", ["--verify", "--deep", "--strict", app]);
    run("xcrun", ["stapler", "validate", app]);
    run("spctl", ["--assess", "--type", "execute", app]);
  }
  await makeEnvelope(
    output,
    version,
    cfg,
    process.env.TRACE_UPDATE_SIGNING_KEY || fs.readFileSync(process.env.TRACE_UPDATE_SIGN_KEY_FILE),
  );
}
function stageChannel(dir, { publicKey, platform, arch }) {
  trustedKey(publicKey);
  target(platform, arch);
  // Only public trust information belongs in the installable app.
  fs.writeFileSync(
    path.join(dir, "release-channel.json"),
    JSON.stringify({ publicKey, platform, arch }) + "\n",
    { flag: "wx" },
  );
  require("esbuild").buildSync({
    platform: "node",
    target: "node22",
    bundle: true,
    entryPoints: [path.join(__dirname, "update-runtime.cjs")],
    outfile: path.join(dir, "update-runtime.cjs"),
    external: ["electron", "original-fs"],
    nodePaths: [path.dirname(path.dirname(require.resolve("electron-updater/package.json")))],
  });
}
module.exports = { stageChannel, releaseConfig, releaseOptions, attest };
