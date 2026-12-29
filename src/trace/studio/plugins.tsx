import * as React from "react";
import { Check, ListFilter, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import type { Access, Marketplace, Package, PluginChange } from "../check-plugins";
import type { TraceTransport } from "./transport";
import { SkillBrowser } from "./skill-market";
import { Modal, Icon } from "./workbench";
import "./plugins.css";

const scope: Record<Access, string> = {
  summary: "File and line counts",
  paths: "Changed paths and deletion status",
  additions: "Added text lines",
  syntax: "Changed source paths and full file contents for local parsing",
};
const metric = {
  files: "changed files",
  added: "added lines",
  deleted: "deleted lines",
  churn: "added and deleted lines combined",
};
function Rules({ pkg }: { pkg: Package }) {
  return (
    <ol className="market-rules">
      {pkg.manifest.rules.map((r, i) => (
        <li key={i}>
          {r.type === "limit" ? (
            <>
              At most <b>{r.max}</b> {metric[r.metric]}.
            </>
          ) : r.type === "companion" ? (
            <>
              When changing <code>{r.when.join(", ")}</code>, add or edit at least one{" "}
              <code>{r.require.join(", ")}</code> file.
            </>
          ) : r.type === "syntax" ? (
            <>
              Parse up to <b>64</b> changed source files locally. Limit each file to <b>128&nbsp;KiB</b> and
              the total to <b>2&nbsp;MiB</b>. Report the first error line in each file.
            </>
          ) : (
            <>
              Block added lines containing <code>{r.literals.map((s) => JSON.stringify(s)).join(", ")}</code>.
            </>
          )}
        </li>
      ))}
    </ol>
  );
}

export function PluginMarket({
  client,
  close,
  initial = "checks",
}: {
  client: TraceTransport;
  close: () => void;
  initial?: "checks" | "skills";
}) {
  const [section, pick] = React.useState(initial);
  return (
    <Modal wide title="Plugin marketplace" close={close}>
      <div className="market-section" role="group" aria-label="Package type">
        <button aria-pressed={section === "checks"} onClick={() => pick("checks")}>
          Verification checks
        </button>
        <button aria-pressed={section === "skills"} onClick={() => pick("skills")}>
          Agent skills
        </button>
      </div>
      {section === "checks" ? <CheckBrowser client={client} /> : <SkillBrowser client={client} />}
    </Modal>
  );
}

function CheckBrowser({ client }: { client: TraceTransport }) {
  const [state, set] = React.useState<Marketplace>();
  const [error, fail] = React.useState("");
  const [busy, wait] = React.useState(false);
  const [notice, say] = React.useState("");
  const [query, filter] = React.useState("");
  const [id, pick] = React.useState("");
  const [grants, grant] = React.useState<Access[]>([]);
  const [removing, remove] = React.useState(false);
  const request = React.useRef<AbortController | null>(null);
  const clear = () => {
    grant([]);
    remove(false);
    say("");
  };
  const load = React.useCallback(
    async (change?: PluginChange) => {
      request.current?.abort();
      const ctrl = (request.current = new AbortController());
      wait(true);
      fail("");
      say("");
      grant([]);
      remove(false);
      try {
        const next: Marketplace = await client.workspace!("plugins", change ? { change } : {}, ctrl.signal);
        if (ctrl.signal.aborted) return;
        set(next);
        if (change)
          say(
            {
              install: "Installed",
              enable: "Enabled",
              update: "Updated",
              remove: "Removed",
              disable: "Disabled",
            }[change.op] + " · Run checks again before landing.",
          );
        else say("Catalog refreshed");
      } catch (e) {
        if (!ctrl.signal.aborted) fail(e instanceof Error ? e.message : "Plugin list unavailable.");
      } finally {
        if (!ctrl.signal.aborted) wait(false);
      }
    },
    [client],
  );
  React.useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);
  const installed = state?.installed ?? [];
  const pkgs = new Map([...(state?.catalog ?? []), ...installed].map((p) => [p.manifest.id, p]));
  const rows = [...pkgs.values()].filter((p) =>
    [p.manifest.title, p.manifest.id, p.manifest.description, p.source]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const selected = rows.find((p) => p.manifest.id === id) ?? rows[0];
  const current = installed.find((p) => p.manifest.id === selected?.manifest.id);
  const available = state?.catalog.find((p) => p.manifest.id === selected?.manifest.id);
  const update = !!(
    current &&
    available &&
    current.source === available.source &&
    available.manifest.version > current.manifest.version
  );
  const pkg = update && !removing ? available : selected;
  const op = removing
    ? "remove"
    : update
      ? "update"
      : !current
        ? "install"
        : current.enabled
          ? "disable"
          : "enable";
  const labels = {
    install: "Install and enable",
    enable: "Enable",
    disable: "Disable",
    remove: "Confirm removal",
    update: current?.enabled ? "Update" : "Update and enable",
  };
  const approval = op !== "remove" && op !== "disable";
  const select = (id: string) => {
    pick(id);
    clear();
  };
  function apply(action: PluginChange["op"]) {
    const p = action === "disable" || action === "remove" ? current : pkg;
    if (!state || busy || !p) return;
    void load({
      op: action,
      id: p.manifest.id,
      digest: p.digest,
      revision: state.revision,
      grants: action === "remove" || action === "disable" ? [] : grants,
    });
  }
  const status = (item: Package) => {
    const saved = installed.find((p) => p.manifest.id === item.manifest.id);
    if (!saved) return item.source === "local" ? "Local" : "Bundled";
    if (
      state?.catalog.some(
        (p) => p.manifest.id === item.manifest.id && p.manifest.version > item.manifest.version,
      )
    )
      return "Update";
    return saved.enabled ? "Enabled" : "Disabled";
  };
  return (
    <>
      <div className="market" aria-busy={busy}>
        <nav aria-label="Verification plugins">
          <div>
            <label>
              <ListFilter size={16} />
              <input
                type="search"
                aria-label="Filter plugins"
                placeholder="Filter plugins"
                value={query}
                onChange={(e) => {
                  filter(e.target.value);
                  select("");
                }}
              />
            </label>
            <Icon label="Refresh catalog" disabled={busy} onClick={() => void load()}>
              <RefreshCw />
            </Icon>
          </div>
          <small>
            {installed.filter((p) => p.enabled).length} enabled · {installed.length} installed
          </small>
          <select
            aria-label="Choose plugin"
            value={selected?.manifest.id ?? ""}
            disabled={!rows.length}
            onChange={(e) => select(e.target.value)}
          >
            {rows.map((p) => (
              <option key={p.manifest.id} value={p.manifest.id}>
                {p.manifest.title} · {status(p)}
              </option>
            ))}
          </select>
          {rows.map((p) => (
            <button
              type="button"
              className="wb-path"
              key={p.manifest.id}
              aria-pressed={p === selected}
              onClick={() => select(p.manifest.id)}
            >
              <span>{p.manifest.title}</span>
              <small>{status(p)}</small>
            </button>
          ))}
        </nav>
        <section key={pkg?.digest} tabIndex={0} aria-label="Plugin details">
          {state?.warning && <p role="alert">{state.warning}</p>}
          {!pkg ? (
            <p>{!state ? (busy ? "Loading checks…" : "Refresh to retry.") : "No matching plugins."}</p>
          ) : (
            <>
              <div className="market-origin">
                <span>{pkg.source === "local" ? "Local catalog" : "Bundled with Trace"}</span>
                <code>
                  {pkg.manifest.id} · {update && !removing ? "v" + current!.manifest.version + " → " : ""}v
                  {pkg.manifest.version}
                </code>
              </div>
              <h2>{pkg.manifest.title}</h2>
              <p>{pkg.manifest.description}</p>
              {current && !available && (
                <p>Using the installed copy. The catalog no longer lists this plugin.</p>
              )}
              {current && available && !update && available.digest !== current.digest && (
                <p role="alert">
                  Catalog version differs. The installed rules stay pinned until a newer version is available.
                </p>
              )}
              {update && !removing && (
                <details>
                  <summary>Installed rules · v{current!.manifest.version}</summary>
                  <Rules pkg={current!} />
                </details>
              )}
              <strong>{update && !removing ? "Proposed rules" : "Review rules"}</strong>
              <Rules pkg={pkg} />
              <strong>
                <ShieldCheck size={16} /> {approval ? "Allow access for this project" : "Project access"}
              </strong>
              {pkg.permissions.map((a) =>
                approval ? (
                  <label key={a}>
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={grants.includes(a)}
                      onChange={(e) =>
                        grant(e.target.checked ? [...grants, a] : grants.filter((g) => g !== a))
                      }
                    />
                    {scope[a]}
                    {update && !current?.permissions.includes(a) && <small>New</small>}
                  </label>
                ) : (
                  <div className="market-grant" key={a}>
                    {current?.enabled && <Check size={16} />}
                    {scope[a]}
                    {!current?.enabled && " · off"}
                  </div>
                ),
              )}
              <p>
                {removing
                  ? "Remove this pinned copy? To reinstall it, you’ll need its catalog."
                  : "Trace evaluates these rules locally on the review snapshot. Plugins cannot run code or access the network. A failure blocks landing and pauses Autopilot."}
              </p>
              <details>
                <summary>Package SHA-256</summary>
                <code>{pkg.digest}</code>
              </details>
            </>
          )}
        </section>
      </div>
      <footer>
        <span role={error ? "alert" : "status"}>{error || (busy ? "Working…" : notice)}</span>
        {current &&
          (removing ? (
            <button className="btn" onClick={clear}>
              Cancel
            </button>
          ) : (
            <Icon
              label="Remove plugin"
              disabled={busy}
              onClick={() => {
                clear();
                remove(true);
              }}
            >
              <Trash2 />
            </Icon>
          ))}
        {current?.enabled && update && !removing && (
          <button className="btn" disabled={busy} onClick={() => apply("disable")}>
            Disable
          </button>
        )}
        {pkg && (
          <button
            type="button"
            className={approval ? "wb-primary" : "btn"}
            disabled={busy || (approval && !pkg.permissions.every((a) => grants.includes(a)))}
            onClick={() => apply(op)}
          >
            {labels[op]}
          </button>
        )}
      </footer>
    </>
  );
}
