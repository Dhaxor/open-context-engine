const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { generateKeyPairSync } = require("node:crypto");
const { readEnvelope, fetchManifest, target, makeEnvelope } = require("./channel.cjs");
const { releaseConfig, releaseOptions } = require("./release.cjs");
const { updates } = require("./updates.cjs");
const temp = (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "trace-update-test-"));
  t.after(() => fs.rmSync(folder, { force: true, recursive: true }));
  return folder;
};
const fixture = () => {
  // Ephemeral, process-only fixtures. Never published or accepted by a build.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    privateKey,
    config: {
      platform: "linux",
      arch: "x64",
      publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    },
  };
};
test("only signed, platform-matched release assets from the stable channel are offered", async (t) => {
  const { config, privateKey } = fixture(),
    dir = temp(t),
    item = target("linux", "x64");
  fs.writeFileSync(path.join(dir, item.file("2.0.1")), "stand-in");
  await makeEnvelope(dir, "2.0.1", config, privateKey);
  const body = fs.readFileSync(path.join(dir, item.channel));
  const result = await fetchManifest(config, async (url) => {
    assert.equal(url, item.feed);
    return new Response(body);
  });
  assert.equal(result.files[0].size, 8);
  assert.equal(
    result.files[0].url,
    "https://github.com/Dhaxor/open-context-engine/releases/download/desktop-v2.0.1/Trace-2.0.1-linux-x64.AppImage",
  );
  assert.throws(() => readEnvelope(body, { ...config, platform: "darwin" }), /target/);
  assert.throws(() => readEnvelope(body, fixture().config), /signature/);
  assert.throws(
    () => readEnvelope(Buffer.from(body.toString().replace("2.0.1", "2.0.2")), config),
    /signature/,
  );
  assert.throws(() => item.file("2.0.1-preview"));
  await assert.rejects(
    fetchManifest(config, async () => new Response(Buffer.alloc(8300))),
    /large/,
  );
  await assert.rejects(
    fetchManifest(config, async () => new Response("", { status: 404 })),
    /unavailable/,
  );
});
test("an official build fails closed without signing prerequisites", () => {
  assert.throws(() => releaseConfig("darwin", "arm64", {}), /TRACE_UPDATE_PUBLIC_KEY/);
  const keys = {
    TRACE_UPDATE_PUBLIC_KEY: fixture().config.publicKey,
    TRACE_UPDATE_SIGN_KEY_FILE: path.resolve("unused"),
  };
  assert.throws(() => releaseConfig("darwin", "arm64", keys), /CSC_LINK/);
  assert.throws(() => releaseConfig("win32", "x64", keys), /CSC_LINK/);
  assert.equal(releaseOptions({ ...fixture().config, platform: "darwin" }).forceCodeSigning, true);
  assert.equal(
    releaseOptions({ ...fixture().config, platform: "win32" }, { TRACE_WINDOWS_PUBLISHER: "Org" }).win
      .publisherName[0],
    "Org",
  );
  assert.equal(target("darwin", "arm64").file("1.0.0"), "Trace-1.0.0-mac-arm64.zip");
});
test("the release bundle delivers a signed update through the real electron-updater provider", async (t) => {
  const { AppImageUpdater } = require("electron-updater");
  const { stageChannel } = require("./release.cjs");
  const dir = temp(t);
  const appUpdateConfigPath = path.join(dir, "app-update.yml");
  fs.writeFileSync(appUpdateConfigPath, "updaterCacheDirName: trace-fixture-cache\n");
  const app = {
    name: "Trace",
    version: "1.0.0",
    isPackaged: true,
    appUpdateConfigPath,
    userDataPath: dir,
    baseCachePath: dir,
    whenReady: async () => {},
    onQuit() {
      assert.fail("The updater must never schedule installation on ordinary quit.");
    },
  };
  const { config, privateKey } = fixture();
  const linux = target(config.platform, config.arch);
  const bundle = path.join(dir, "update-runtime.cjs");
  stageChannel(dir, { ...config, unrelated: "build-only" });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "release-channel.json"), "utf8")), config);
  const { runtime } = require(bundle);
  const image = Buffer.from("an inert test asset");
  const version = "1.2.3";
  fs.writeFileSync(path.join(dir, linux.file(version)), image);
  await makeEnvelope(dir, version, config, privateKey);
  const body = fs.readFileSync(path.join(dir, linux.channel));
  let valid = false;
  const metadata = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, linux.feed);
    return new Response(valid ? body : body.toString().replace("1.2.3", "1.2.4"));
  });
  const previous = process.env.APPIMAGE;
  t.after(() => {
    if (previous === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = previous;
  });
  process.env.APPIMAGE = path.join(dir, "installed.AppImage");
  const updater = runtime(config, new AppImageUpdater(null, app));
  updater.on("error", () => {});
  let downloads = 0;
  // Only replace the platform's transport. Use the actual feed, URL
  // resolution, version selection, cache and download lifecycle.
  updater.httpExecutor = {
    async download(url, destination, options) {
      downloads++;
      assert.equal(url.href, linux.url(version));
      assert.equal(options.sha512, JSON.parse(body).signed.sha512);
      fs.writeFileSync(destination, image);
    },
  };
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.allowDowngrade, false);
  await assert.rejects(updater.checkForUpdates(), /signature/);
  valid = true;
  const check = await updater.checkForUpdates();
  assert.ok(check.isUpdateAvailable);
  assert.equal(check.updateInfo.version, version);
  assert.equal(downloads, 0);
  const [file] = await updater.downloadUpdate();
  assert.equal(path.basename(file), linux.file(version));
  assert.deepEqual(fs.readFileSync(file), image);
  assert.equal(downloads, 1);
  const newer = runtime(config, new AppImageUpdater(null, { ...app, version: "2.0.0" }));
  assert.equal((await newer.checkForUpdates()).isUpdateAvailable, false);
  assert.equal(metadata.mock.callCount(), 3);
});

function harness(t) {
  const dir = temp(t);
  let calls = [],
    timers = new Map(),
    choices = [],
    busy = false;
  const clock = {
    setTimeout(cb, ms) {
      timers.set(ms, cb);
      return ms;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  const updater = Object.assign(new EventEmitter(), {
    checkForUpdates: async () => {
      calls.push("check");
      return { isUpdateAvailable: true, updateInfo: { version: "2.0.0" } };
    },
    downloadUpdate: async () => {
      calls.push("download");
      return ["Trace"];
    },
    quitAndInstall: () => calls.push("install"),
  });
  const settings = {
    app: { getPath: () => dir },
    dialog: {
      showMessageBox: async ({ buttons }) => {
        calls.push(buttons.join("/"));
        return { response: choices.shift() ?? 0 };
      },
    },
    updater,
    canRestart: () => !busy,
    refresh() {},
    shutdown: async () => {
      calls.push("stop");
    },
    clock,
  };
  return {
    settings,
    timers,
    choices,
    calls,
    setBusy(b) {
      busy = b;
    },
    start: () => updates(settings),
  };
}
test("automatic downloads persist across launches, never install on a timer, and wait for agent shutdown", async (t) => {
  const h = harness(t);
  const u = h.start();
  assert.equal(h.timers.size, 0);
  u.setAutomatic(true);
  await new Promise(setImmediate);
  assert.deepEqual(h.calls, ["check", "download", "OK"]);
  h.setBusy(true);
  await u.check(true);
  assert.equal(h.calls.at(-1), "OK");
  h.setBusy(false);
  await u.check(true);
  assert.equal(h.calls.at(-1), "Later/Install and restart");
  h.choices.push(1);
  await u.check(true);
  assert.deepEqual(h.calls.slice(-2), ["stop", "install"]);
  u.close();
  const next = h.start();
  assert.ok(h.timers.has(30000));
  next.setAutomatic(false);
  assert.equal(h.timers.size, 0);
  next.close();
});
test("cancellation, update errors and concurrent checks leave the installed app alone", async (t) => {
  const h = harness(t);
  const u = h.start();
  await Promise.all([u.check(true), u.check(true)]);
  assert.deepEqual(h.calls, ["check", "Cancel/Download"]);
  h.settings.updater.checkForUpdates = async () => {
    throw Error("offline");
  };
  await u.check(true);
  assert.equal(u.menu().submenu[0].label, "Retry update check…");
  assert.ok(!h.calls.includes("install"));
  assert.ok(!h.calls.includes("download"));
  u.close();
});
