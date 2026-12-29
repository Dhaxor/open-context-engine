// The only bridge between the shell and Studio.
//
// Studio is the same bundle the browser loads, so it must not depend on
// Electron existing. Menu and deep-link actions are therefore re-published as
// ordinary DOM CustomEvents: in the desktop app they fire, in a browser they
// simply never do, and Studio needs no branch for either case.
//
// Expose named actions and layout preferences only. Keep ipcRenderer private.

const { contextBridge, ipcRenderer } = require("electron");

const CHANNELS = [
  "trace:new-session",
  "trace:command-palette",
  "trace:interrupt",
  "trace:toggle-rail",
  "trace:session",
  "trace:open-alert",
  "trace:rewind",
];

for (const channel of CHANNELS) {
  ipcRenderer.on(channel, (_event, value) => {
    window.dispatchEvent(new CustomEvent(channel, { detail: value }));
  });
}

contextBridge.exposeInMainWorld("traceDesktop", {
  version: 1,
  drafts: dirty => {
    if (typeof dirty === "boolean") ipcRenderer.send("trace:drafts", dirty);
  },
  chooseCheck: value => typeof value === "string" && value.length <= 32
    ? ipcRenderer.invoke("trace:choose-check", value)
    : Promise.resolve(false),
  alerts: {
    read: () => ipcRenderer.sendSync("trace:alerts-read"),
    save: raw => typeof raw === "string" && raw.length <= 384
      ? ipcRenderer.invoke("trace:alerts-save", raw)
      : Promise.resolve(false),
  },
  layout: {
    read: () => ipcRenderer.sendSync("trace:layout-read"),
    save: raw => typeof raw === "string" && raw.length <= 8192
      ? ipcRenderer.invoke("trace:layout-save", raw)
      : Promise.resolve(false),
  },
});
