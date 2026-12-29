// Update metadata is independent from npm releases. A signed JSON pointer
// names one immutable asset, scoped by OS, CPU and stable release channel.
"use strict";
const { createPublicKey, verify, createHash, sign } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const root = "https://github.com/Dhaxor/open-context-engine/releases/download/";
const extensions = { darwin: "zip", win32: "exe", linux: "AppImage" };
const platformName = { darwin: "mac", win32: "win", linux: "linux" };
const stable = /^(?:0|[1-9]\d{0,6})\.(?:0|[1-9]\d{0,6})\.(?:0|[1-9]\d{0,6})$/;
const canonical = (obj) => Buffer.from(JSON.stringify(obj));
function target(platform, arch) {
  if (!Object.hasOwn(extensions, platform) || !["arm64", "x64"].includes(arch))
    throw Error("Unsupported desktop platform.");
  const channel = "trace-" + platform + "-" + arch + ".json";
  return {
    channel,
    platform,
    arch,
    feed: root + "trace-desktop/" + channel,
    file(version) {
      if (!stable.test(version) || typeof version !== "string")
        throw Error("Expected a stable desktop version.");
      return "Trace-" + version + "-" + platformName[platform] + "-" + arch + "." + extensions[platform];
    },
    url(version) {
      return root + "desktop-v" + version + "/" + this.file(version);
    },
  };
}

function trustedKey(spki) {
  if (typeof spki !== "string" || !/^[A-Za-z0-9+/]{59}=$/.test(spki))
    throw Error("Expected a pinned public update key.");
  const key = createPublicKey({ format: "der", type: "spki", key: Buffer.from(spki, "base64") });
  if (key.asymmetricKeyType !== "ed25519") throw Error("Use an Ed25519 update key.");
  return key;
}

function readEnvelope(raw, config, now = Date.now()) {
  if (!Buffer.isBuffer(raw) || raw.length > 8192) throw Error("Unexpected update metadata.");
  const { signed, signature } = JSON.parse(raw.toString("utf8"));
  const { publicKey, platform, arch } = config;
  if (
    !signed ||
    typeof signature !== "string" ||
    !verify(null, canonical(signed), trustedKey(publicKey), Buffer.from(signature, "base64"))
  )
    throw Error("Update signature did not match the installed key.");
  const t = target(platform, arch);
  const { version, size, sha512, created } = signed;
  if (
    signed.channel !== t.channel ||
    signed.format !== "trace.update/1" ||
    signed.file !== t.file(version) ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 1024 ** 3 ||
    typeof sha512 !== "string" ||
    !/^[A-Za-z0-9+/]{86}==$/.test(sha512) ||
    !Number.isSafeInteger(created) ||
    created <= 0 ||
    created > now + 600000
  )
    throw Error("Unexpected update target, size or date.");
  return {
    version,
    releaseDate: new Date(created).toISOString(),
    files: [{ url: t.url(version), sha512, size }],
  };
}

async function digest(file) {
  const hash = createHash("sha512");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("base64");
}

async function makeEnvelope(folder, version, config, signingKey) {
  const t = target(config.platform, config.arch);
  const file = t.file(version),
    source = path.join(folder, file);
  const stat = fs.lstatSync(source);
  if (!stat.isFile()) throw Error("Expected an installer file.");
  const signed = {
    format: "trace.update/1",
    channel: t.channel,
    version,
    file,
    size: stat.size,
    sha512: await digest(source),
    created: Date.now(),
  };
  const raw = canonical({ signed, signature: sign(null, canonical(signed), signingKey).toString("base64") });
  readEnvelope(raw, config);
  fs.writeFileSync(path.join(folder, t.channel), raw, { flag: "wx" });
}

async function fetchManifest(config, request = fetch) {
  const response = await request(target(config.platform, config.arch).feed, {
    signal: AbortSignal.timeout(20000),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    cache: "no-store",
  });
  if (!response.ok || !response.body) throw Error("Update channel unavailable.");
  const parts = [];
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > 8192) throw Error("Update metadata too large.");
    parts.push(bytes);
  }
  return readEnvelope(Buffer.concat(parts), config);
}

module.exports = { target, trustedKey, readEnvelope, makeEnvelope, fetchManifest };
