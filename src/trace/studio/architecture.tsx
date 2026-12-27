import { CallerExplorer } from "./callers";
import {ServiceExplorer} from "./services";
import * as React from "react";
import { ArrowLeft, ArrowRight, ArrowUpRight, Network, RotateCw, Search } from "lucide-react";
import type { Architecture, Link } from "../architecture";
import { references, symbolPaths, type Reference } from "../symbol-paths";
import type { EvidenceAnchor, TraceTransport } from "./transport";
import { basename } from "../format";
import { Icon } from "./workbench";

export function ArchitectureView({
  client,
  open,
  back,
}: {
  client: TraceTransport;
  open: (project: number, path: string, line: number, anchor?: EvidenceAnchor) => void;
  back: () => void;
}) {
  const [caller, trace] = React.useState<Reference>();
  const trigger = React.useRef<HTMLButtonElement | null>(null);
  const [services,showServices]=React.useState(false);
  const [data, load] = React.useState<Architecture>();
  const [selection, select] = React.useState<number>();
  const [query, filter] = React.useState("");
  const [version, refresh] = React.useReducer((n) => n + 1, 0);
  const [error, fail] = React.useState("");
  const [limit, more] = React.useState(30);
  const [modulesShown, expand] = React.useState(false);
  const [sort, by] = React.useState<"all" | "package">("all");
  const location = React.useRef(0);
  React.useEffect(() => {
    let live = true;
    load(undefined);
    fail("");
    select(undefined);
    by("all");
    more(30);
    filter("");
    client.workspace!("architecture")
      .then((result: Architecture) => {
        if (live) load(result);
      })
      .catch((e) => {
        if (live) fail(e.message);
      });
    return () => {
      live = false;
      location.current++;
    };
  }, [client, version]);
  const ordered = React.useMemo(
    () => data?.modules.slice().sort((a, b) => b.degree - a.degree || a.folder.localeCompare(b.folder)) ?? [],
    [data],
  );
  const current = data?.modules[selection ?? ordered[0]?.id];
  const name = (project: number) => {
    const root = data?.projects.find((p) => p.index === project)?.workspace;
    return project + 1 + " · " + (root ? basename(root.replaceAll("\\", "/")) : "Project");
  };
  const folder = (id: number) => (data!.modules[id].folder === "." ? "Root" : data!.modules[id].folder);
  function focus(id: number) {
    location.current++;
    if (!results.some((item) => item.id === id)) filter("");
    select(id);
    more(30);
    expand(false);
    fail("");
  }
  async function jump(id: number, file: string, symbol?: string) {
    const request = ++location.current;
    fail("");
    const index = data!.modules[id].project;
    try {
      const { line } = await client.workspace!("architectureLocation", { index, file, symbol });
      if (request === location.current) open(index, file, line);
    } catch (e) {
      if (request === location.current) fail((e as Error).message);
    }
  }
  const links =
    sort === "all" ? (data?.links ?? []) : (data?.links.filter((l) => l.kind === "package") ?? []);
  const visible = new Set(links.flatMap((l) => [l.from, l.to]));
  const results = ordered.filter(
    (m) =>
      (sort === "all" || visible.has(m.id)) &&
      [name(m.project), m.folder, ...m.files].some((text) =>
        text.toLowerCase().includes(query.trim().toLowerCase()),
      ),
  );
  // Keep the selected destination in view even in a very large map.
  const selectedIndex = current ? results.indexOf(current) : -1;
  const shown = selectedIndex >= 150 ? [results[selectedIndex], ...results.slice(0, 149)] : results.slice(0, 150);
  const evidence = links.filter((l) => l.from === current?.id || l.to === current?.id);
  function side(input: boolean) {
    const others = new Map<number, Link[]>();
    for (const link of evidence) {
      const id = input ? link.from : link.to;
      if (id === current!.id) continue;
      const rows = others.get(id) ?? [];
      rows.push(link);
      others.set(id, rows);
    }
    return (
      <section className="arch-side">
        <h3>
          {input ? "Used by" : "Depends on"} · {others.size}
        </h3>
        {[...others]
          .sort((a, b) => b[1].length - a[1].length)
          .map(([id, rows]) => (
            <button key={id} onClick={() => focus(id)}>
              <span>
                <small>{name(data!.modules[id].project)}</small>
                {folder(id)}
              </span>
              <small>{rows.length}</small>
            </button>
          ))}
        {!others.size && <small>No mapped modules</small>}
      </section>
    );
  }
  if(services)return <ServiceExplorer client={client} open={open} name={name} back={()=>showServices(false)}/>;
  return (
    <>
    {caller && data && <CallerExplorer client={client} file={caller.target} symbol={caller.symbol}
      index={data.modules[caller.to].project} project={name(data.modules[caller.to].project)} open={open}
      back={() => { trace(undefined); requestAnimationFrame(() => trigger.current?.focus()); }} />}
    <div className="arch" hidden={!!caller}>
      <div className="arch-toolbar">
        <button className="btn" onClick={back}>
          <ArrowLeft /> Search
        </button>
        <span>
          {data ? data.projects.length + " projects · " + data.modules.length + " modules" : "Reading index…"}
        </span>
        <button className="btn" disabled={!data} onClick={()=>{location.current++;showServices(true);}}>Service map</button>
        <Icon label="Refresh architecture" onClick={refresh}>
          <RotateCw />
        </Icon>
      </div>
      {error && <p role="alert">{error}</p>}
      {data &&
        (!current ? (
          <p>No indexed files. Index a project to see its architecture.</p>
        ) : (
          <div className="arch-grid">
            <button
              className="btn arch-toggle"
              aria-expanded={modulesShown}
              onClick={() => expand(!modulesShown)}
            >
              Browse modules · {results.length}
            </button>
            <aside data-expanded={modulesShown}>
              <label className="desk-query">
                <Search />
                <input
                  autoFocus
                  type="search"
                  placeholder="Module or file"
                  aria-label="Filter modules"
                  value={query}
                  onChange={(e) => filter(e.target.value)}
                />
              </label>
              <div className="arch-modules">
                {shown.map((m) => (
                  <button key={m.id} aria-pressed={current.id === m.id} onClick={() => focus(m.id)}>
                    <span>
                      <small>{name(m.project)}</small>
                      {folder(m.id)}
                    </span>
                    <small>{m.files.length}</small>
                  </button>
                ))}
                {!results.length && <p>No matching modules.</p>}
                {results.length > 150 && <small>Showing 150 modules. Filter to narrow the list.</small>}
              </div>
            </aside>
            <section className="arch-body" key={current.id + sort}>
              <div className="arch-toolbar">
                <strong>Dependency map</strong>
                <button
                  className="btn"
                  aria-pressed={sort === "package"}
                  disabled={!data.links.some((l) => l.kind === "package")}
                  onClick={() => {
                    if (sort === "all") {
                      const edge = data.links.find((l) => l.kind === "package")!;
                      focus(edge.from);
                      by("package");
                      filter("");
                    } else by("all");
                  }}
                >
                  Package links
                </button>
              </div>
              {data.partial && (
                <p>
                  Partial map. Some files, manifests or references were outside the sample or out of date.
                </p>
              )}
              {sort === "all" && <SymbolImpact data={data} module={current.id} jump={jump} trace={(ref,button) => {
                location.current++;
                trigger.current = button;
                trace(ref);
              }} />}
              <div className="arch-flow">
                {side(true)}
                <ArrowRight aria-hidden="true" data-empty={!evidence.some((l) => l.from !== current.id)} />
                <div className="arch-node" aria-live="polite">
                  <Network />
                  <small>{name(current.project)}</small>
                  <strong>{folder(current.id)}</strong>
                  <span>
                    {current.files.length} {current.files.length === 1 ? "file" : "files"} · {evidence.length}{" "}
                    {evidence.length === 1 ? "link" : "links"}
                  </span>
                </div>
                <ArrowRight aria-hidden="true" data-empty={!evidence.some((l) => l.to !== current.id)} />
                {side(false)}
              </div>
              <h3>Source evidence · {evidence.length}</h3>
              {evidence.some((row) => row.kind === "package") && (
                <p>
                  Inferred from package names and dependency declarations. Installed versions and runtime use
                  are unverified.
                </p>
              )}
              <div className="arch-rows">
                {evidence.slice(0, limit).map((l, i) => (
                  <div key={i}>
                    <button title={name(data.modules[l.from].project)} onClick={() => jump(l.from, l.source)}>
                      <span>
                        {l.kind === "package" && <small>{name(data.modules[l.from].project)}</small>}
                        {l.source}
                      </span>
                      <ArrowUpRight />
                    </button>
                    <small>
                      {l.kind === "package" ? "Inferred package" : l.kind}
                      {l.symbol && " · " + l.symbol}
                    </small>
                    <button
                      title={name(data.modules[l.to].project)}
                      onClick={() => jump(l.to, l.target, l.kind === "package" ? undefined : l.symbol)}
                    >
                      <span>
                        {l.kind === "package" && <small>{name(data.modules[l.to].project)}</small>}
                        {l.target}
                      </span>
                      <ArrowUpRight />
                    </button>
                  </div>
                ))}
                {!evidence.length && <p>No indexed connections for this module.</p>}
              </div>
              {evidence.length > limit && (
                <button className="btn" onClick={() => more(limit + 30)}>
                  Show more links
                </button>
              )}
              <details open={!evidence.length}>
                <summary>Files in this module · {current.files.length}</summary>
                {current.files.slice(0, limit).map((file) => (
                  <button className="wb-path" key={file} onClick={() => jump(current.id, file)}>
                    {file}
                    <ArrowUpRight />
                  </button>
                ))}
                {current.files.length > limit && (
                  <button className="btn" onClick={() => more(limit + 30)}>
                    More files
                  </button>
                )}
              </details>
            </section>
          </div>
        ))}
    </div>
    </>
  );
}

function SymbolImpact({
  data,
  module,
  jump,
  trace,
}: {
  trace: (ref: Reference, button: HTMLButtonElement) => void;
  data: Architecture;
  module: number;
  jump: (id: number, file: string, symbol?: string) => void;
}) {
  const [query, filter] = React.useState("");
  const [selected, choose] = React.useState<Reference>();
  const choices = React.useMemo(() => references(data.links, module), [data, module]);
  const matches = choices.filter((ref) =>
    (ref.symbol + " " + ref.target).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const finding = React.useMemo(() => selected && symbolPaths(data.links, selected), [data, selected]);
  return (
    <details className="symbol-impact">
      <summary>
        Symbol impact · {choices.length} referenced {choices.length === 1 ? "symbol" : "symbols"}
      </summary>
      {selected && finding ? (
        <>
          <div className="arch-toolbar">
            <button className="btn" onClick={() => choose(undefined)}>
              <ArrowLeft /> Symbols
            </button>
            {/\.(?:[cm]?[jt]s|[jt]sx|py)$/.test(selected.target) && (
              <button className="btn" onClick={(event) => trace(selected, event.currentTarget)}>
                <Network /> Trace callers
              </button>
            )}
            <button className="btn" onClick={() => jump(selected.to, selected.target, selected.symbol)}>
              {selected.symbol}
              <ArrowUpRight />
            </button>
          </div>
          <small>Target file · {selected.target}</small>
          <p>
            Only direct references name this symbol. Upstream files may be affected through imports or calls.
            Showing one path per file, up to three links.
          </p>
          {finding.partial && <small>Showing the first 100 paths.</small>}
          {[true, false].map((direct) => {
            const rows = finding.paths.filter((chain) => (chain.length === 1) === direct);
            return (
              <section key={String(direct)}>
                <h3>
                  {direct ? "Direct references" : "Upstream files"} · {rows.length}
                </h3>
                {rows.map((chain, i) => (
                  <div className="symbol-path" key={i}>
                    {chain.map((edge) => (
                      <React.Fragment key={edge.source}>
                        <button className="btn" onClick={() => jump(edge.from, edge.source)}>
                          {edge.source}
                        </button>
                        <small>{edge.kind} →</small>
                      </React.Fragment>
                    ))}
                    <button
                      className="btn"
                      onClick={() => jump(selected.to, selected.target, selected.symbol)}
                    >
                      {selected.symbol}
                    </button>
                  </div>
                ))}
              </section>
            );
          })}
        </>
      ) : choices.length ? (
        <>
          <input
            type="search"
            value={query}
            onChange={(e) => filter(e.target.value)}
            placeholder="Symbol or target file"
            aria-label="Filter referenced symbols"
          />
          <div className="arch-modules">
            {matches.slice(0, 100).map((ref) => (
              <button key={JSON.stringify(ref)} onClick={() => choose(ref)}>
                <span>
                  {ref.symbol}
                  <small>{ref.target}</small>
                </span>
                <ArrowRight />
              </button>
            ))}
          </div>
          {!matches.length && <p>No matching symbols.</p>}
          {matches.length > 100 && <small>Showing 100 results. Filter to narrow the list.</small>}
        </>
      ) : (
        <p>No named references to this module in the indexed map.</p>
      )}
    </details>
  );
}
