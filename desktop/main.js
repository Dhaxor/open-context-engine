// Trace desktop — the Electron shell.
//
// Deliberately thin. The server, the session, and Studio are all the same code
// the CLI runs; this process starts them in-process and puts a window in front.
// Everything worth testing (bounds validation, the menu, deep links, when to
// notify) lives in src/trace/desktop/shell.ts and runs in the normal suite.
//
// Why Electron rather than a lighter shell: the index is a native SQLite handle
// that has to live in the same process as the server, and the VS Code extension
// already runs the same better-sqlite3 inside Electron. A Rust shell would need
// Node shipped alongside it as a sidecar.

const { resolveDesktopConfig, desktopProvider } = require("../dist/trace/desktop/config");
const { desktopLaunch } = require("../dist/trace/desktop/launch");
const { createCheckChooser } = require("../dist/trace/desktop/checks");
const { LayoutStore } = require("../dist/trace/desktop/layout-store");
const { app, BrowserWindow, Menu, Notification, dialog, shell, ipcMain } = require("electron");
const path = require("path");

const {
  MENU_ACTION_IDS, WindowStateStore, attentionFor, isTrustedUrl, externalWebLink,
  menuTemplate, parseDeepLink, studioUrl,
} = require("../dist/trace/desktop/shell");
const { openStudioProject } = require("../dist/cli/studio-project");
const { startTraceServer } = require("../dist/trace/server");

const PROTOCOL = "trace";

let mainWindow = null;
let server = null;
let built = null;
let windowState = null;
let pendingDeepLink = null;

// One instance owns the index; a second would open the same SQLite file twice.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const link = argv.find(a => a.startsWith(`${PROTOCOL}://`));
    if (link) handleDeepLink(link);
    focusWindow();
  });
  registerProtocol();
  main();
}

async function main() {
  await app.whenReady();
  windowState = WindowStateStore.forUserData(app.getPath("userData"));

  let workspace, check;
  try {
    const launch = desktopLaunch(process.argv.slice(1));
    check = launch.check;
    workspace = launch.workspace || await chooseWorkspace();
    if (!workspace) return app.quit();
    workspace = require("node:fs").realpathSync(workspace);
    await startBackend(workspace, launch);
  } catch (err) {
    dialog.showErrorBox("Trace could not start", String((err && err.message) || err));
    app.quit();
    return;
  }

  const chooseCheck = createCheckChooser(check);
  const layouts = new LayoutStore(app.getPath("userData"));
  const trusted = event => {
    const frame = event.senderFrame;
    return !!mainWindow && !mainWindow.isDestroyed() && !!frame &&
      event.sender === mainWindow.webContents && frame === mainWindow.webContents.mainFrame &&
      isTrustedUrl(frame.url, server.port);
  };
  // One synchronous read before first paint. Writes acknowledge persistence
  // asynchronously, including failures on a read-only profile.
  ipcMain.on("trace:layout-read", event => {
    event.returnValue = trusted(event) ? layouts.read() : null;
  });
  ipcMain.handle("trace:layout-save", (event, raw) => trusted(event) && layouts.save(raw));
  ipcMain.handle("trace:choose-check", (event, value) =>
    chooseCheck(value, () => !!built?.registry && trusted(event), async command => {
      const result = await dialog.showMessageBox(mainWindow, {
        type: "warning", buttons: ["Cancel", "Use check"], defaultId: 0, cancelId: 0,
        message: "Use " + command + " for tasks in this workspace?",
        detail: workspace + "\n\nChecks can execute project code and agent edits on this computer. Failed output may be sent to the model. This choice lasts until Trace quits or changes workspace.",
      });
      return result.response === 1;
    }));
  createWindow();
  installMenu();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else focusWindow();
  });
}

async function startBackend(workspace, launch) {
  built = await openStudioProject({
    opts: { ...launch, workspace, watch: true, provider: desktopProvider(workspace), hub: "ollama" },
    diag: { progress: log, info: log, warn: log, error: log, debug: () => {} },
    resolveConfig: resolveDesktopConfig,
    fatal: (message) => { throw new Error(message); },
  });


  server = await startTraceServer({
    session: built.session,
    registry: built.registry,
    port: 0,
    staticDir: path.join(__dirname, "..", "dist", "trace", "studio"),
    onLog: log,
  });

  // Desktop notifications are the one thing the shell adds to the web surface:
  // an agent that blocks on approval while you are in another window is
  // otherwise invisible.
  built.session.subscribe(envelope => {
    const focused = !!(mainWindow && mainWindow.isFocused());
    const notice = attentionFor(envelope.event, focused);
    if (!notice || !Notification.isSupported()) return;
    const notification = new Notification({ title: notice.title, body: notice.body });
    notification.on("click", focusWindow);
    notification.show();
  });
}

function createWindow() {
  const bounds = windowState.load(displayList());
  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 720,
    minHeight: 480,
    show: false,
    // Matches --void so the frame does not flash white before Studio paints.
    backgroundColor: "#0a0d12",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    if (pendingDeepLink) { handleDeepLink(pendingDeepLink); pendingDeepLink = null; }
  });

  const persist = () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) {
      windowState.save(mainWindow.getBounds());
    }
  };
  mainWindow.on("resize", persist);
  mainWindow.on("move", persist);
  mainWindow.on("close", persist);
  mainWindow.on("closed", () => { mainWindow = null; });

  // The renderer may only ever be our own loopback origin; anything else is a
  // link the user clicked and belongs in their real browser.
  // Only Studio's local, empty panel host can use the opener's DOM portal.
  mainWindow.webContents.on("did-create-window", child => {
    child.webContents.setWindowOpenHandler(() => ({action:"deny"}));
    child.webContents.on("will-navigate", event => event.preventDefault());
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url === "about:blank") return { action:"allow", overrideBrowserWindowOptions: {
      webPreferences: {contextIsolation:true,nodeIntegration:false,sandbox:true},
    }};
    if (externalWebLink(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedUrl(url, server.port)) {
      event.preventDefault();
      if (externalWebLink(url)) void shell.openExternal(url);
    }
  });

  void mainWindow.loadURL(studioUrl(server.port, server.token));
}

function installMenu() {
  const actions = {
    "new-session": () => send("trace:new-session"),
    "open-workspace": openWorkspace,
    "command-palette": () => send("trace:command-palette"),
    interrupt: () => send("trace:interrupt"),
    "toggle-rail": () => send("trace:toggle-rail"),
  };
  const template = bindMenu(menuTemplate(process.platform), actions);
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Attach click handlers to the ids the shared template declares. */
function bindMenu(template, actions) {
  return template.map(item => {
    const next = { ...item };
    if (next.submenu) next.submenu = bindMenu(next.submenu, actions);
    if (next.id && MENU_ACTION_IDS.includes(next.id) && actions[next.id]) {
      next.click = actions[next.id];
    }
    return next;
  });
}

async function chooseWorkspace() {
  const result = await dialog.showOpenDialog({
    title: "Choose a trusted project to index",
    buttonLabel: "Open in Trace",
    properties: ["openDirectory"],
  });
  return result.canceled ? undefined : result.filePaths[0];
}

async function openWorkspace() {
  const workspace = await chooseWorkspace();
  if (!workspace) return;
  // A new checkout must not inherit the previous project's check commands.
  const runtime = process.env.TRACE_SOURCE_RUNTIME;
  if (process.defaultApp && runtime && path.resolve(process.argv[1]) === path.resolve(runtime)) {
    // The source launcher owns and cleans up the runtime after the last window.
    require("node:fs").writeFileSync(path.join(runtime, "next-workspace.json"), JSON.stringify(workspace), {flag:"wx"});
  } else {
    const entry = process.defaultApp ? [path.resolve(process.argv[1])] : [];
    app.relaunch({ args: [...entry, "--workspace", workspace] });
  }
  app.quit();
}

function registerProtocol() {
  // The installer owns protocol associations. Portable/test launches must not
  // change the user's default handlers.
  pendingDeepLink = process.argv.find(a => a.startsWith(PROTOCOL + "://")) || null;
  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });
}

function handleDeepLink(url) {
  const link = parseDeepLink(url);
  if (!link) return;
  if (!mainWindow) { pendingDeepLink = url; return; }
  focusWindow();
  if (link.action !== "open") send(`trace:${link.action}`, link.value);
}

function send(channel, value) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, value);
  }
}

function focusWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

function displayList() {
  const { screen } = require("electron");
  return screen.getAllDisplays().map(d => ({ ...d.workArea }));
}

function log(message) {
  process.stdout?.write(String(message).endsWith("\n") ? String(message) : `${message}\n`);
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", async () => {
  try { await (server && server.close()); } catch {}
  try { await (built && built.close()); } catch {}
});
