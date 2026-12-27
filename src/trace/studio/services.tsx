import * as React from "react";
import { ArrowLeft, ArrowUpRight, RotateCw } from "lucide-react";
import type { ServiceMap, ServiceSite, ServiceProtocol } from "../service-map";
import type { EvidenceAnchor, TraceTransport } from "./transport";
import { Icon } from "./workbench";

type Endpoint = ServiceMap["endpoints"][number];
const protocols = [
  ["http", "HTTP routes"],
  ["graphql", "GraphQL"],
  ["grpc", "gRPC"],
] as const;
const rpcStages = [
  ["client", "Client"],
  ["contract", "Protobuf contract"],
  ["handler", "Server registration"],
] as const;
const schemaStages = [
  ["client", "Operation"],
  ["contract", "Schema"],
  ["handler", "Resolver"],
] as const;
const stages = [
  ["client", "Client"],
  ["contract", "OpenAPI contract"],
  ["handler", "Handler"],
] as const;
const key = (ep: Endpoint) => ep.method + " " + ep.route;
const identity = (ep: Endpoint) => key(ep).replace(/\{\w+\}/g, "{}");
function matches(ep: Endpoint, term: string) {
  const q = term.toLowerCase().trim();
  return (
    !q ||
    key(ep).toLowerCase().includes(q) ||
    ep.sites.some((s) =>
      [
        s.operation,
        s.symbol,
        s.file,
        s.input,
        s.output,
        s.route,
        ...(s.via ?? []).flatMap((h) => [h.fragment, h.file]),
      ].some((v) => v?.toLowerCase().includes(q)),
    )
  );
}
export function ServiceExplorer({
  client,
  name,
  open,
  back,
}: {
  client: TraceTransport;
  name: (project: number) => string;
  open: (project: number, file: string, line: number, anchor?: EvidenceAnchor) => void;
  back: () => void;
}) {
  const [protocol, setProtocol] = React.useState<ServiceProtocol>("http");
  const graphql = protocol === "graphql",
    grpc = protocol === "grpc";
  const unit = grpc ? "methods" : graphql ? "fields" : "routes";
  const prompt = grpc
    ? "Find an RPC or message type"
    : graphql
      ? "Find a field or operation"
      : "Find a route or schema";
  const [version, refresh] = React.useReducer((n) => n + 1, 0);
  const [data, load] = React.useState<ServiceMap>();
  const [error, fail] = React.useState("");
  const [term, filter] = React.useState("");
  const [selected, select] = React.useState("");
  const [limit, more] = React.useState(60);
  const [narrow, collapse] = React.useState(false);
  const location = React.useRef<AbortController | undefined>(undefined);
  const wide = React.useRef(false);
  const scan = React.useRef<AbortController | undefined>(undefined);
  const [widening, setWidening] = React.useState(false);
  const scope = React.useRef<HTMLSpanElement>(null);
  React.useEffect(() => {
    const controller = new AbortController();
    load(undefined);
    setWidening(false);
    fail("");
    more(60);
    client.workspace!("services", { protocol, wide: wide.current }, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) load(result);
      })
      .catch((err) => {
        if (!controller.signal.aborted) fail(err.message);
      });
    return () => {
      controller.abort();
      scan.current?.abort();
      location.current?.abort();
    };
  }, [client, version, protocol]);
  const filtered = React.useMemo(() => data?.endpoints.filter((ep) => matches(ep, term)) ?? [], [data, term]);
  const current = filtered.find((ep) => identity(ep) === selected) ?? filtered[0];
  function choose(value: string) {
    select(value);
    fail("");
    location.current?.abort();
  }
  async function widen() {
    if (widening) {
      scan.current?.abort();
      setWidening(false);
      return;
    }
    const controller = new AbortController();
    scan.current = controller;
    if (current) select(identity(current));
    location.current?.abort();
    setWidening(true);
    fail("");
    try {
      const result = await client.workspace!("services", { protocol, wide: true }, controller.signal);
      if (controller.signal.aborted) return;
      wide.current = true;
      load(result);
      requestAnimationFrame(() => scope.current?.focus({ preventScroll: true }));
    } catch (err) {
      if (!controller.signal.aborted) fail((err as Error).message);
    } finally {
      if (!controller.signal.aborted) setWidening(false);
    }
  }
  async function jump(site: ServiceSite, target: Pick<ServiceSite, "file" | "revision" | "line"> = site) {
    location.current?.abort();
    const controller = new AbortController();
    location.current = controller;
    fail("");
    try {
      // A field may be unchanged while the operation no longer spreads it.
      // Recheck each distinct source, prioritizing the selected line.
      const sources = new Map([site, ...(site.via ?? []), target].map((s) => [s.file, s]));
      const checked = await Promise.all(
        [...sources.values()].map(async (source) => {
          const { line } = await client.workspace!(
            "architectureLocation",
            {
              index: site.project,
              file: source.file,
              line: source.line,
              revision: source.revision,
            },
            controller.signal,
          );
          return { file: source.file, line };
        }),
      );
      if (!controller.signal.aborted)
        open(site.project, target.file, checked.find((s) => s.file === target.file)!.line, {
          revision: target.revision,
        });
    } catch (err) {
      if (!controller.signal.aborted) fail((err as Error).message);
    }
  }
  return (
    <div className="arch">
      <div className="arch-toolbar">
        <button className="btn" onClick={back}>
          <ArrowLeft />
          Modules
        </button>
        <span className="service-count" ref={scope} tabIndex={-1} role="status">
          {widening
            ? "Widening scan…"
            : data
              ? (data.wide ? "Wider scan · " : "") +
                data.endpoints.length +
                " " +
                unit +
                " · " +
                data.scanned +
                " files"
              : error
                ? "Scan failed"
                : "Reading indexed sources…"}
        </span>
        <Icon label="Refresh services" onClick={refresh}>
          <RotateCw />
        </Icon>
      </div>
      <div className="arch-toolbar service-choices" role="group" aria-label="Service protocol">
        {protocols.map(([kind, label]) => (
          <button
            key={kind}
            className="btn"
            aria-pressed={protocol === kind}
            onClick={() => {
              if (protocol === kind) return;
              choose("");
              filter("");
              load(undefined);
              collapse(false);
              wide.current = false;
              setProtocol(kind);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          {(data.stale > 0 || data.skipped > 0 || !!data.fragmentGaps) && (
            <div className="caller-scope service-scope">
              <div role="status">
                <strong>
                  {data.reached.length
                    ? data.wide
                      ? "Wider scan limit reached"
                      : "Scan limit reached"
                    : "Partial scan"}
                </strong>
                <small>
                  {data.reached
                    .map((k) =>
                      k === "bytes" ? data.limits.bytes / (1024 * 1024) + " MiB" : data.limits[k] + " " + k,
                    )
                    .join(" · ")}
                  {data.reached.length ? " per project · " : ""}
                  {[
                    data.skipped
                      ? data.skipped + (data.skipped === 1 ? " file" : " files") + " skipped or limited"
                      : "",
                    data.fragmentGaps
                      ? data.fragmentGaps +
                        (data.fragmentGaps === 1 ? " operation has" : " operations have") +
                        " unresolved fragments"
                      : "",
                    data.stale ? data.stale + " stale · Refresh the index" : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
              </div>
              {!data.wide && data.reached.length > 0 && (
                <button className="btn" onClick={widen}>
                  {widening ? "Cancel scan" : "Widen scan"}
                </button>
              )}
            </div>
          )}
          <div className="arch-grid service-map">
            <button className="btn arch-toggle" aria-expanded={!narrow} onClick={() => collapse(!narrow)}>
              {narrow ? "Browse " + unit : "Hide " + unit} · {filtered.length}
            </button>
            <aside data-expanded={!narrow}>
              <label className="desk-query">
                <input
                  value={term}
                  type="search"
                  placeholder={graphql ? "Field, operation or fragment" : prompt}
                  aria-label={prompt}
                  title={graphql ? "Search fields, operations, fragments, types or files" : prompt}
                  onChange={(e) => {
                    filter(e.target.value);
                    choose("");
                    more(60);
                  }}
                />
              </label>
              <div className="arch-modules">
                {filtered.slice(0, limit).map((ep) => (
                  <button
                    key={key(ep)}
                    aria-pressed={ep === current}
                    onClick={() => {
                      choose(identity(ep));
                      collapse(true);
                    }}
                  >
                    <span>
                      <strong>{ep.method}</strong> {ep.route}
                      <small>
                        {ep.ambiguous
                          ? "Multiple definitions"
                          : ep.mismatch
                            ? "Streaming mismatch"
                            : ep.roles + " of 3 stages"}
                      </small>
                    </span>
                  </button>
                ))}
                {filtered.length > limit && (
                  <button className="btn" onClick={() => more(limit + 60)}>
                    More {unit}
                  </button>
                )}
              </div>
            </aside>
            <section className="arch-body service-body">
              {!current ? (
                <p>
                  {grpc
                    ? term
                      ? "No matching methods. Try a message type, service or file."
                      : "No indexed RPC declarations, client stubs, literal calls or Python server registrations found."
                    : graphql
                      ? term
                        ? "No matching fields. Try an operation, type or file."
                        : "No root fields found in indexed GraphQL documents, static templates or generated documents."
                      : term
                        ? "No matching routes. Try a method, source path or schema."
                        : "No supported HTTP routes found in the indexed JavaScript, TypeScript, Python or OpenAPI JSON files."}
                </p>
              ) : (
                <>
                  <h2>
                    <span>{current.method}</span> {current.route}
                  </h2>
                  <p>
                    {current.ambiguous
                      ? "Multiple definitions match. Check which service owns this " +
                        (grpc ? "method." : graphql ? "field." : "route.")
                      : grpc
                        ? "Candidates share an exact RPC path. Confirm which server the client connects to."
                        : graphql
                          ? "Matches share a root type and field name. Check service ownership and schema configuration."
                          : "Matched by method and path. Check the service and mount prefix in the source."}
                  </p>
                  {current.mismatch && (
                    <p className="service-mismatch">
                      Streaming mismatch · compare the request and response streams at each stage.
                    </p>
                  )}
                  {(grpc ? rpcStages : graphql ? schemaStages : stages).map(([role, title]) => {
                    const sites = current.sites.filter((s) => s.role === role);
                    return (
                      <section key={role} data-empty={!sites.length}>
                        <h3>
                          {title} · {sites.length}
                        </h3>
                        {!sites.length && <small>No indexed match</small>}
                        {sites.map((site, i) => (
                          <React.Fragment key={i}>
                            {site.via && (
                              <div
                                className="service-spreads"
                                role="group"
                                aria-label={"Fragment path for " + (site.operation ?? site.route)}
                              >
                                {site.via.map((hop, step) => (
                                  <button key={step} disabled={widening} onClick={() => jump(site, hop)}>
                                    <span>
                                      <small>
                                        {step
                                          ? (site.via?.[step - 1].fragment ?? "Inline fragment")
                                          : name(site.project) + " · " + (site.operation ?? "Anonymous")}
                                      </small>
                                      <code>
                                        {hop.file}:{hop.line}
                                      </code>
                                    </span>
                                    <code className="service-symbol">
                                      {hop.fragment ? "..." + hop.fragment : "Inline fragment"}
                                    </code>
                                    <ArrowUpRight />
                                  </button>
                                ))}
                              </div>
                            )}
                            <button disabled={widening} onClick={() => jump(site)}>
                              <span>
                                <small>
                                  {name(site.project)}
                                  {site.via
                                    ? " · Field"
                                    : site.symbol && (grpc ? " · Client stub" : " · Document")}
                                </small>
                                <code>
                                  {site.file}:{site.line}
                                </code>
                              </span>
                              <span>
                                {role === "contract" ? (
                                  <>
                                    <strong>
                                      {graphql
                                        ? site.method + "." + site.route
                                        : (site.operation ?? "OpenAPI 3")}
                                    </strong>
                                    {(site.input || site.output) && (
                                      <small>
                                        {[
                                          site.input && "In · " + site.input,
                                          site.output && "Out · " + site.output,
                                        ]
                                          .filter(Boolean)
                                          .join("  /  ")}
                                      </small>
                                    )}
                                    {!!site.codes?.length && (
                                      <small>Responses · {site.codes.join(", ")}</small>
                                    )}
                                  </>
                                ) : (
                                  <>
                                    {site.symbol ? (
                                      <>
                                        <code className="service-symbol">{site.symbol}</code>
                                        <small>{site.operation ?? site.route}</small>
                                      </>
                                    ) : (
                                      <code>{site.via ? site.route : (site.operation ?? site.route)}</code>
                                    )}
                                    {protocol === "http" && site.operation && <small>{site.route}</small>}
                                  </>
                                )}
                              </span>
                              <ArrowUpRight />
                            </button>
                          </React.Fragment>
                        ))}
                      </section>
                    );
                  })}
                </>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
