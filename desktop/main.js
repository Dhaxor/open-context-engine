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
const { AlertQueue, readAlerts, initialAlerts, alertSignals, silent } = require("../dist/trace/alerts");
const { inboxItems } = require("../dist/trace/inbox");
const { LayoutStore, AlertStore } = require("../dist/trace/desktop/layout-store");
const { app, BrowserWindow, Menu, Notification, dialog, shell, ipcMain } = require("electron");
const path = require("path");

const {
  MENU_ACTION_IDS, WindowStateStore, isTrustedUrl, externalWebLink,
  menuTemplate, parseDeepLink, studioUrl,
} = require("../dist/trace/desktop/shell");
const { openStudioProject } = require("../dist/cli/studio-project");
const { startTraceServer } = require("../dist/trace/server");

const PROTOCOL = "trace";
let desktopUpdates;
let closing;
let stopAlerts;
let updateAlerts;
function stopBackend(){
  stopAlerts?.();
  closing??=(async()=>{await server?.close();await built?.close();})();
  return closing;
}
function updaterMenu(){
  if(!app.isPackaged)return;
  const file=path.join(__dirname,"release-channel.json");
  const fs=require("node:fs");
  if(!fs.existsSync(file))return;
  const config=JSON.parse(fs.readFileSync(file,"utf8"));
  if(config.platform!==process.platform||config.arch!==process.arch||
    (process.platform==="linux"&&!process.env.APPIMAGE))return;
  desktopUpdates=require("./updates.cjs").updates({
    app,dialog,updater:require("./update-runtime.cjs").runtime(config),
    canRestart:()=>!hasDrafts&&!built.session.isRunning()&&!built.registry?.list().some(item=>item.running||item.checking)&&
      !built.registry?.taskInfo().tasks.some(task=>["queued","working","checking"].includes(task.stage)),
    shutdown:stopBackend,refresh:installMenu,
  });
}

let mainWindow = null;
let server = null;
let built = null;
let windowState = null;
let pendingDeepLink = null;
let nextWorkspace;
let hasDrafts = false;

// One instance owns the index; a second would open the same SQLite file twice.
// Some Linux launchers add this switch if the host lacks user namespaces.
// Refuse before opening any workspace, even if a launcher silently added it.
if (app.commandLine.hasSwitch("no-sandbox")) {
  dialog.showErrorBox("Trace requires Chromium sandboxing",
    "Use a regular user account and a sandbox-compatible installation. On Linux, try the Debian package or browser Studio.");
  app.exit(1);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.enableSandbox();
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
  const alertStore = new AlertStore(app.getPath("userData"));
  const trusted = event => {
    const frame = event.senderFrame;
    return !!mainWindow && !mainWindow.isDestroyed() && !!frame &&
      event.sender === mainWindow.webContents && frame === mainWindow.webContents.mainFrame &&
      isTrustedUrl(frame.url, server.port);
  };
  // One synchronous read before first paint. Writes acknowledge persistence
  // asynchronously, including failures on a read-only profile.
  ipcMain.on("trace:drafts", (event, dirty) => {
    if (trusted(event) && typeof dirty === "boolean") hasDrafts = dirty;
  });
  ipcMain.on("trace:layout-read", event => {
    event.returnValue = trusted(event) ? layouts.read() : null;
  });
  ipcMain.handle("trace:layout-save", (event, raw) => trusted(event) && layouts.save(raw));
  ipcMain.on("trace:alerts-read", event => {
    event.returnValue = trusted(event) ? alertStore.read() : null;
  });
  ipcMain.handle("trace:alerts-save", (event, value) => {
    if (!trusted(event) || !alertStore.save(value)) return false;
    alertSettings = readAlerts(value) ?? initialAlerts;
    updateAlerts?.();
    return true;
  });
  alertSettings = readAlerts(alertStore.read()) ?? initialAlerts;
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
  try{updaterMenu();}catch{log("Automatic desktop updates unavailable for this installation.");}
  installMenu();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else focusWindow();
  });
}

async function startBackend(workspace, launch) {
  built = await openStudioProject({
    opts: { ...launch, workspace, watch: true, provider: desktopProvider(workspace), automaticModel:true, hub: "ollama" },
    diag: { progress: log, info: log, warn: log, error: log, debug: () => {} },
    resolveConfig: resolveDesktopConfig,
    fatal: (message) => { throw new Error(message); },
  });


  server = await startTraceServer({
    session: built.session,
    registry: built.registry,
    port: 0,
    staticDir: path.join(__dirname, "..", "dist", "trace", "studio"),
    reviewModelDownload: async ({ name, size, origin }) => {
      const owner = mainWindow;
      const current = () => !closing && !!owner && owner === mainWindow && !owner.isDestroyed() &&
        !owner.webContents.isDestroyed() && isTrustedUrl(owner.webContents.getURL(), server.port);
      if (!current()) return false;
      const estimate = size >= 1e9 ? (size / 1e9).toFixed(1) + " GB" : Math.round(size / 1e6) + " MB";
      const result = await dialog.showMessageBox(owner, {
        type: "question", buttons: ["Cancel", "Download"], defaultId: 0, cancelId: 0,
        message: "Download " + name + " with Ollama?",
        detail: "Ollama at " + origin + " will contact the model registry and store about " + estimate +
          " on disk. The transfer continues if you close Local models. Your active model stays selected.",
      });
      return result.response === 1 && current();
    },
    onLog: log,
  });

  stopAlerts = watchAlerts(built.registry);
}

let alertSettings = initialAlerts;

// Keep polling the native registry even if Chromium throttles a hidden tab.
// The renderer has no API to choose the system message or open arbitrary links.
function watchAlerts(registry) {
  if (!registry || !Notification.isSupported()) return;
  const queue = new AlertQueue();
  let current;
  const update = () => {
    if (closing) return;
    const focused = !mainWindow || mainWindow.isDestroyed() || mainWindow.isFocused();
    if (silent(alertSettings, Date.now()) || focused) {
      current?.close();
      current = undefined;
    }
    if (alertSettings.mode === "off") { queue.poll([], alertSettings, focused); return; }
    try {
      const sessions = registry.list();
      const inbox = inboxItems(0, sessions, registry.taskInfo().tasks);
      const next = queue.poll(alertSignals(0, sessions, inbox), alertSettings, focused);
      if (!next) return;
      current?.close();
      current = new Notification({ title: next.title, body: next.body });
      const notice = current;
      current.on("click", () => {
        if (current !== notice || closing || silent(alertSettings, Date.now())) return;
        focusWindow();
        send("trace:open-alert", next.target);
      });
      current.show();
    } catch { /* OS notifications are optional. */ }
  };
  updateAlerts = update;
  update();
  const timer = setInterval(update, 2000);
  timer.unref();
  return () => { updateAlerts = undefined; clearInterval(timer); current?.close(); current = undefined; };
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
  mainWindow.on("closed", () => { mainWindow = null; hasDrafts = false; });
  // BrowserWindow.close, Quit, Reload and switching projects must all offer
  // the same choice. Electron otherwise silently blocks the attempted close.
  const owner = mainWindow;
  owner.webContents.on("will-prevent-unload", event => {
    const response = dialog.showMessageBoxSync(owner, {
      type: "warning",
      message: "Discard unsaved work?",
      detail: "Unsent messages and unsaved file edits in this window will be lost.",
      buttons: ["Keep working", "Discard and leave"],
      defaultId: 0, cancelId: 0,
    });
    if (response === 1) event.preventDefault();
    else nextWorkspace = undefined;
  });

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
  if(desktopUpdates)template.push(desktopUpdates.menu());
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
  if (!workspace || nextWorkspace) return;
  // Do not register a relaunch until every window has agreed to close.
  nextWorkspace = workspace;
  app.quit();
}

function handOff(workspace) {
  // A new checkout must not inherit the previous project's check commands.
  const runtime = process.env.TRACE_SOURCE_RUNTIME;
  if (process.defaultApp && runtime && path.resolve(process.argv[1]) === path.resolve(runtime)) {
    // The source launcher owns and cleans up the runtime after the last window.
    require("node:fs").writeFileSync(path.join(runtime, "next-workspace.json"), JSON.stringify(workspace), {flag:"wx"});
  } else {
    const entry = process.defaultApp ? [path.resolve(process.argv[1])] : [];
    app.relaunch({ args: [...entry, "--workspace", workspace] });
  }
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

// A before-quit listener runs even on a cancelled quit. Start shutdown only
// once Electron has closed the windows, and let the backend flush its writes.
let quitting = false;
let stopped = false;
app.on("will-quit", event => {
  if (stopped) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  desktopUpdates?.close();
  void stopBackend()
    .catch(() => log("Trace could not finish closing this workspace."))
    .finally(() => {
      // On Windows even a resolved shutdown promise can run inside the
      // cancelled will-quit dispatch. Electron ignores a reentrant quit.
      // Wait a full turn before registering a relaunch or requesting exit.
      setImmediate(() => {
        try {
          if (nextWorkspace) handOff(nextWorkspace);
        } catch {
          log("Could not open the next workspace. Start Trace again to choose a folder.");
        }
        stopped = true;
        app.quit();
      });
    });
});
