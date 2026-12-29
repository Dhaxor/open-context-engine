"use strict";
const fs = require("node:fs");
const path = require("node:path");

// Electron owns installation. Renderer and repository code cannot supply a feed,
// installer path, update command, publisher name or key.
function updates({ app, dialog, updater, canRestart, shutdown, refresh, clock = globalThis }) {
  const pref = path.join(app.getPath("userData"), "automatic-updates.json");
  let auto = false,
    busy = false,
    available,
    closed = false,
    timer,
    status = "Check for updates…";
  try {
    auto = JSON.parse(fs.readFileSync(pref, "utf8")).automatic === true;
  } catch {}
  function display(label) {
    status = label;
    if (!closed) refresh();
  }
  function message(text) {
    return dialog.showMessageBox({ type: "info", message: text, buttons: ["OK"] });
  }
  function schedule() {
    clock.clearTimeout(timer);
    if (!closed && auto) timer = clock.setTimeout(() => void check(false), 6 * 60 * 60 * 1000);
  }
  async function install() {
    if (!available || closed || busy) return;
    busy = true;
    try {
      if (!canRestart()) return await message("Save or discard drafts and finish or pause active tasks before updating Trace.");
      const answer = await dialog.showMessageBox({
        type: "question",
        message: "Install Trace " + available + " and restart?",
        detail: "Save your work first. Trace will close this workspace.",
        buttons: ["Later", "Install and restart"],
        cancelId: 0,
        defaultId: 0,
      });
      if (answer.response !== 1 || closed) return;
      if (!canRestart())
        return await message("New work is pending. Save drafts and pause active tasks before updating Trace.");
      await shutdown();
      updater.quitAndInstall(false, true);
    } catch {
      await message("Trace could not finish the update. Reopen the app and try again.");
    } finally {
      busy = false;
    }
  }
  async function check(manual) {
    if (closed || busy) return;
    if (available) return manual ? install() : undefined;
    busy = true;
    display("Checking for updates…");
    let ready = false;
    try {
      const result = await updater.checkForUpdates();
      if (!result) throw Error();
      if (!result.isUpdateAvailable) {
        display("Check for updates…");
        if (manual && !closed) await message("Trace " + app.getVersion() + " is up to date.");
        return;
      }
      if (closed || (!auto && !manual)) {
        display("Check for updates…");
        return;
      }
      const version = result.updateInfo.version;
      if (manual && !auto) {
        const ask = await dialog.showMessageBox({
          type: "question",
          message: "Download Trace " + version + "?",
          detail: "The update is verified before installation.",
          buttons: ["Cancel", "Download"],
          cancelId: 0,
          defaultId: 0,
        });
        if (closed || ask.response !== 1) {
          display("Check for updates…");
          return;
        }
      }
      display("Downloading Trace " + version + "…");
      const paths = await updater.downloadUpdate();
      if (!paths?.length) throw Error();
      available = version;
      ready = true;
      display("Restart to update to " + version + "…");
    } catch {
      display("Retry update check…");
      if (manual && !closed)
        await message(
          "No update was installed. The signed channel or installer could not be verified. Check your connection and try again.",
        );
    } finally {
      busy = false;
      if (!closed) refresh();
      if (!available) schedule();
    }
    if (ready && manual) await install();
    else if (ready && !closed)
      await message(
        "Trace " + available + " is ready. Choose Updates from the app menu when you want to restart.",
      );
  }
  updater.on("error", () => {}); // check/download promises reject too. Do not log signed asset URLs.
  function setAutomatic(next) {
    const tmp = pref + "." + require("node:crypto").randomUUID() + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify({ automatic: next }), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, pref);
    } catch {
      refresh();
      void message("Could not save update preferences in this profile.");
      return;
    }
    auto = next;
    schedule();
    refresh();
    if (auto) void check(false);
  }
  if (auto) timer = clock.setTimeout(() => void check(false), 30000);
  return {
    menu: () => ({
      label: "Updates",
      submenu: [
        { label: status, enabled: !busy, click: () => void check(true) },
        {
          label: "Automatically check and download",
          type: "checkbox",
          checked: auto,
          click: () => setAutomatic(!auto),
        },
      ],
    }),
    close() {
      closed = true;
      clock.clearTimeout(timer);
    },
    check,
    setAutomatic,
  };
}
module.exports = { updates };
