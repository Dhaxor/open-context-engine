const path = require("node:path");

// CLI fixtures change HOME. Keep the parent's Playwright cache, including
// on macOS where the executable lives several levels inside an app bundle.
module.exports = function browserCache(executable, configured = process.env.PLAYWRIGHT_BROWSERS_PATH) {
  if (configured) return configured === "0" ? configured : path.resolve(configured);
  let dir = path.dirname(executable);
  while (dir !== path.dirname(dir)) {
    if (/^chromium-\d+$/.test(path.basename(dir))) return path.dirname(dir);
    dir = path.dirname(dir);
  }
  throw Error("Set PLAYWRIGHT_BROWSERS_PATH to the directory containing the installed Chromium builds.");
};
