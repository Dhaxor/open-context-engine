import * as React from "react";
import { createPortal } from "react-dom";
import { Columns2, Monitor, Moon, PanelsTopLeft, Sun, Trash2 } from "lucide-react";
import { Icon, Modal } from "./workbench";

import { initial, normalize, readLayout, type Scheme, type Preset, type Preferences } from "../layout-prefs";

declare global {
  interface Window {
    traceDesktop?: { version: number; drafts?: (dirty:boolean) => void; chooseCheck?: (command: string) => Promise<boolean>; alerts?: { read():string|null; save(raw:string):Promise<boolean> }; layout?: { read():string|null; save(raw:string):Promise<boolean> } };
  }
}

type Panel = "inspector" | "console";
const key = "trace.layout.v1";
function load(): Preferences {
  const defaults: Preferences = { ...initial, theme: "dark", saved: [] };
  try {
    const desktop = window.traceDesktop?.layout;
    if (desktop) return readLayout(desktop.read()) ?? defaults;
    return readLayout(localStorage.getItem(key)) ?? {
      ...defaults,
      ...normalize({right: Number(localStorage.getItem("trace.panel")) || initial.right}),
    };
  } catch {
    return defaults;
  }
}
export function useLayout() {
  const [prefs, set] = React.useState(load);
  const [saved, stored] = React.useState(true);
  const [light, prefer] = React.useState(() => matchMedia("(prefers-color-scheme: light)").matches);
  const [detached, pop] = React.useState<Partial<Record<Panel, Window>>>({});
  const [warning, warn] = React.useState("");
  const openWindows = React.useRef(new Set<Window>());
  const update = (partial: Partial<Preferences>) => set((v) => ({ ...v, ...partial }));
  React.useEffect(() => {
    const rule = matchMedia("(prefers-color-scheme: light)");
    const change = () => prefer(rule.matches);
    rule.addEventListener("change", change);
    const list = openWindows.current;
    const close = () => {
      for (const w of list) w.close();
      list.clear();
    };
    window.addEventListener("pagehide", close);
    return () => {
      rule.removeEventListener("change", change);
      window.removeEventListener("pagehide", close);
      close();
    };
  }, []);
  React.useEffect(() => {
    const desktop = window.traceDesktop?.layout;
    let live = true;
    const done = (ok: boolean) => { if (live) stored(ok); };
    try {
      if (desktop) void desktop.save(JSON.stringify(prefs)).then(done, () => done(false));
      else {
        localStorage.setItem(key, JSON.stringify(prefs));
        done(true);
      }
    } catch {
      done(false);
    }
    return () => { live = false; };
  }, [prefs]);
  React.useLayoutEffect(() => {
    const mode = prefs.theme === "system" ? (light ? "light" : "dark") : prefs.theme;
    document.documentElement.dataset.scheme = mode;
    for (const child of Object.values(detached))
      if (child && !child.closed) child.document.documentElement.dataset.scheme = mode;
  }, [light, prefs.theme, detached]);
  function dock(id: Panel) {
    detached[id]?.close();
    pop((old) => ({ ...old, [id]: undefined }));
  }
  function detach(id: Panel) {
    const child = window.open("about:blank", "_blank", "popup,width=540,height=720");
    if (!child) {
      warn("Allow pop-ups for this Studio window to detach a panel.");
      return false;
    }
    child.opener = null;
    const doc = child.document;
    doc.title = id === "inspector" ? "Trace · Inspector" : "Trace · Command console";
    for (const style of document.querySelectorAll('head style,head link[rel="stylesheet"]')) {
      const node = style.cloneNode(true);
      if (style instanceof HTMLLinkElement) (node as HTMLLinkElement).href = style.href;
      doc.head.appendChild(node);
    }
    doc.body.className = "workbench detached-pane";
    openWindows.current.add(child);
    child.addEventListener(
      "pagehide",
      () => {
        openWindows.current.delete(child);
        pop((old) => (old[id] === child ? { ...old, [id]: undefined } : old));
      },
      { once: true },
    );
    warn("");
    pop((old) => ({ ...old, [id]: child }));
    return true;
  }
  return { prefs, update, detached, detach, dock, saved, warning };
}

// Moving the portal target preserves command output and the inspector selection
// when a panel goes to a second display or returns to the main window.
export function Pane({
  target,
  dock,
  children,
}: {
  target?: Window;
  dock: () => void;
  children: React.ReactNode;
}) {
  const [root] = React.useState(() => document.createElement("div"));
  const place = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    root.className = "pane-root";
    (target && !target.closed ? target.document.body : place.current!).append(root);
    return () => root.remove();
  }, [root, target]);
  return (
    <div className="pane-slot" ref={place}>
      {createPortal(
        <>
          {target && (
            <button className="btn dock-panel" onClick={dock}>
              <PanelsTopLeft /> Return to workspace
            </button>
          )}
          {children}
        </>,
        root,
      )}
    </div>
  );
}

export function LayoutDialog({
  layout,
  close,
  apply,
  nav,
  consoleOpen,
}: {
  layout: ReturnType<typeof useLayout>;
  close: () => void;
  apply: (p: Preset) => void;
  nav: boolean;
  consoleOpen: boolean;
}) {
  const { prefs, update, detached, detach, dock } = layout;
  const [name, setName] = React.useState("");
  const trimmed = name.trim();
  const existing = prefs.saved.some((p) => p.name === trimmed);
  const appearance = { light: Sun, dark: Moon, system: Monitor };
  const current = { ...normalize(prefs), navigation: nav, console: consoleOpen };
  return (
    <Modal title="Workspace layout" close={close}>
      <div className="wb-form layout-settings">
        <h2>Appearance</h2>
        <div className="layout-themes">
          {(Object.keys(appearance) as Scheme[]).map((mode) => {
            const Glyph = appearance[mode];
            return (
              <button
                key={mode}
                className="btn"
                aria-pressed={prefs.theme === mode}
                onClick={() => update({ theme: mode })}
              >
                <Glyph />
                {mode}
              </button>
            );
          })}
        </div>
        <h2>Panels</h2>
        <label>
          Navigation · {prefs.left}px
          <input
            type="range"
            aria-label="Navigation width"
            min="204"
            max="320"
            step="4"
            value={prefs.left}
            onChange={(e) => update({ left: +e.target.value })}
          />
        </label>
        <label>
          Inspector · {prefs.right}px
          <input
            type="range"
            aria-label="Inspector width"
            min="292"
            max="480"
            value={prefs.right}
            onChange={(e) => update({ right: +e.target.value })}
          />
        </label>
        <div className="layout-actions">
          <button
            className="btn"
            onClick={() => {
              dock("inspector");
              update({ inspector: !prefs.inspector });
            }}
          >
            {prefs.inspector ? "Hide" : "Show"} inspector
          </button>
          {(["inspector", "console"] as const).map((id) => (
            <button
              className="btn"
              key={id}
              onClick={() => {
                if (detached[id]) dock(id);
                else if (detach(id)) {
                  apply({ ...current, [id]: true });
                  close();
                }
              }}
            >
              {detached[id] ? "Dock" : "Detach"} {id}
            </button>
          ))}
        </div>
        {layout.warning && <p role="alert">{layout.warning}</p>}
        <h2>Saved layouts</h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!trimmed || (!existing && prefs.saved.length >= 12)) return;
            update({
              saved: [{ ...current, theme: prefs.theme, name: trimmed }, ...prefs.saved.filter((p) => p.name !== trimmed)],
            });
            setName("");
          }}
        >
          <input
            aria-label="Layout name"
            placeholder="Name this layout"
            maxLength={36}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button
            type="submit"
            className="btn"
            disabled={!trimmed || (!existing && prefs.saved.length >= 12)}
          >
            {existing ? "Replace" : "Save"}
          </button>
        </form>
        {prefs.saved.map((item) => (
          <div key={item.name}>
            <button
              className="wb-path"
              onClick={() => {
                dock("inspector");
                dock("console");
                if (item.theme) update({theme:item.theme});
                apply(normalize(item));
                close();
              }}
            >
              <Columns2 />
              <span>{item.name}</span>
            </button>
            <Icon
              label={"Delete " + item.name}
              onClick={() => update({ saved: prefs.saved.filter((p) => p !== item) })}
            >
              <Trash2 />
            </Icon>
          </div>
        ))}
        {!layout.saved && (
          <p role="alert">Could not save layout changes. They will last for this window.</p>
        )}
        <small>
          Save up to 12 layouts in this {window.traceDesktop?.layout ? "desktop profile" : "browser"}. Detached windows return to their docks when a layout opens.
        </small>
      </div>
      <footer>
        <button
          className="btn"
          onClick={() => {
            dock("inspector");
            dock("console");
            apply(initial);
            close();
          }}
        >
          Restore default layout
        </button>
      </footer>
    </Modal>
  );
}
