// This entry is bundled into the desktop stage only.
const { Provider } = require("electron-updater/out/providers/Provider");
const { fetchManifest } = require("./channel.cjs");
function runtime(config, autoUpdater = require("electron-updater").autoUpdater) {
  class TraceProvider extends Provider {
    constructor(_options, _api, settings) {
      super({ ...settings, isUseMultipleRangeRequest: false });
    }
    async getLatestVersion() {
      return fetchManifest(config);
    }
    resolveFiles(info) {
      return info.files.map((file) => ({ url: new URL(file.url), info: file }));
    }
  }
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.autoDownload = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.disableDifferentialDownload = true;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.logger = null;
  autoUpdater.setFeedURL({ provider: "custom", updateProvider: TraceProvider });
  return autoUpdater;
}
module.exports = { runtime };
