import * as React from "react";
import { ArrowLeft, ArrowRight, ArrowUpRight, ChevronRight, RotateCw, Search } from "lucide-react";
import type { CallerReport } from "../call-paths";
import type { EvidenceAnchor, TraceTransport } from "./transport";
import { Icon } from "./workbench";

const gapLabels = {
  changed: [
    "file changed since indexing",
    "files changed since indexing",
    "Update the project index, then refresh callers.",
  ],
  unavailable: ["file unavailable", "files unavailable", "Check project access and which files are indexed."],
  syntax: [
    "file could not be parsed",
    "files could not be parsed",
    "Check for unsupported syntax or an unusually large source file.",
  ],
  imports: [
    "file with unresolved imports",
    "files with unresolved imports",
    "Check for missing modules or multiple files matching one import.",
  ],
  calls: [
    "unresolved call",
    "unresolved calls",
    "Trace couldn't confirm a destination. These calls may be unrelated to this symbol.",
  ],
  fanout: [
    "module at the importer limit",
    "modules at the importer limit",
    "Trace checks up to 500 importing files per module. Trace an importer separately to continue.",
  ],
  depth: [
    "path reached five calls",
    "paths reached five calls",
    "Trace the first function on a five-call path to look further upstream.",
  ],
} as const satisfies Record<keyof CallerReport["gaps"], readonly [string, string, string]>;

function ScanGaps({ data }: { data: CallerReport }) {
  if (!data.partial) return null;
  const reasons = (Object.keys(gapLabels) as (keyof typeof gapLabels)[]).filter((k) => data.gaps?.[k] > 0);
  if (!reasons.length)
    return data.reached.length ? null : <p role="status">Partial scan. Some links could not be verified.</p>;
  return (
    <details className="caller-gaps">
      <summary>
        <ChevronRight size={16} aria-hidden="true" />
        <span>Why this scan is partial</span>
        <small>
          {reasons.length} {reasons.length === 1 ? "reason" : "reasons"}
        </small>
      </summary>
      <dl>
        {reasons.map((key) => {
          const count = data.gaps[key];
          const [one, many, advice] = gapLabels[key];
          return (
            <div key={key}>
              <dt>
                <b>{count.toLocaleString("en-US")}</b> {count === 1 ? one : many}
              </dt>
              <dd>{advice}</dd>
            </div>
          );
        })}
      </dl>
    </details>
  );
}

export function CallerExplorer({
  client,
  index,
  project,
  file,
  symbol: exported,
  back,
  open,
}: {
  client: TraceTransport;
  index: number;
  project: string;
  file: string;
  symbol: string;
  back: () => void;
  open: (index: number, file: string, line: number, anchor?: EvidenceAnchor) => void;
}) {
  const [member, select] = React.useState("");
  const [methodFilter, findMethod] = React.useState("");
  const symbol = exported + member;
  const lastMethod = React.useRef("");
  const [version, refresh] = React.useReducer((n) => n + 1, 0);
  const [data, load] = React.useState<CallerReport>();
  const [error, fail] = React.useState("");
  const [query, filter] = React.useState("");
  const [choice, choose] = React.useState<number>();
  const [browse, expand] = React.useState(false);
  const [checking, check] = React.useState(false);
  const [widening, setWidening] = React.useState(false);
  const wide = React.useRef(false);
  const heading = React.useRef<HTMLHeadingElement>(null);
  const jump = React.useRef<AbortController | undefined>(undefined);
  function cancel() {
    jump.current?.abort();
    setWidening(false);
    check(false);
  }
  React.useEffect(() => {
    const controller = new AbortController();
    setWidening(false);
    load(undefined);
    fail("");
    choose(undefined);
    check(false);
    client.workspace!("callPaths", { index, file, symbol, wide: wide.current }, controller.signal)
      .then((report) => {
        if (!controller.signal.aborted) load(report);
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message);
      });
    return () => {
      controller.abort();
      jump.current?.abort();
    };
  }, [client, index, file, symbol, version]);
  const methods = data?.target.methods;
  const matches = methods?.filter((m) =>
    (m.dispatch + " " + m.member).toLowerCase().includes(methodFilter.trim().toLowerCase()),
  );
  React.useEffect(() => {
    if (!data || !lastMethod.current) return;
    if (member) heading.current?.focus({ preventScroll: true });
    else if (methods) {
      const selected = Array.from(
        heading.current?.closest(".method-list")?.querySelectorAll<HTMLButtonElement>("[data-method]") ?? [],
      ).find((b) => b.dataset.method === lastMethod.current);
      (selected ?? heading.current)?.focus();
      lastMethod.current = "";
    }
  }, [data]);
  function changeMethod(suffix: string) {
    cancel();
    if (suffix) lastMethod.current = suffix;
    wide.current = false;
    filter("");
    expand(false);
    load(undefined);
    select(suffix);
  }
  const visible = (data?.chains ?? [])
    .map((chain, id) => ({ chain, id }))
    .filter(({ chain }) =>
      chain.some((s) =>
        [s.name, s.file, s.spelling, ...(s.via ?? []).flatMap((v) => [v.file, v.name])].some((value) =>
          value.toLowerCase().includes(query.trim().toLowerCase()),
        ),
      ),
    );
  const current = visible.find((c) => c.id === choice) ?? visible.at(-1);
  async function widen() {
    if (!data || data.wide || checking) return;
    cancel();
    const controller = (jump.current = new AbortController());
    fail("");
    setWidening(true);
    try {
      const next: CallerReport = await client.workspace!(
        "callPaths",
        { index, file, symbol, wide: true },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      // Wider scans can insert additional paths before the selected one.
      const identity = JSON.stringify(current?.chain);
      const position = next.chains.findIndex((chain) => JSON.stringify(chain) === identity);
      choose(position < 0 ? undefined : position);
      wide.current = true;
      load(next);
      requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
    } catch (e) {
      if (!controller.signal.aborted) fail((e as Error).message);
    } finally {
      if (!controller.signal.aborted) setWidening(false);
    }
  }
  async function visit(chain: number, hop: number, forward?: number) {
    if (!data) return;
    cancel();
    const controller = (jump.current = new AbortController());
    fail("");
    check(true);
    try {
      const result = await client.workspace!(
        "callLocation",
        { index, file, symbol, wide: data.wide, revision: data.revision, chain, hop, forward },
        controller.signal,
      );
      if (!controller.signal.aborted)
        open(index, result.file, result.line, { column: result.column, revision: result.revision });
    } catch (e) {
      if (!controller.signal.aborted) fail((e as Error).message);
    } finally {
      if (!controller.signal.aborted) check(false);
    }
  }
  const links = (via: CallerReport["via"] | undefined, chain: number, hop: number) =>
    via?.map((source, i) => (
      <button className="caller-via" key={i} disabled={checking} onClick={() => visit(chain, hop, i)}>
        <code>
          {source.declared
            ? "declared type"
            : source.parameter
              ? "parameter type"
              : source.extends
                ? "extends"
                : source.spread
                  ? "spreads"
                  : "re-exports"}{" "}
          {source.name}
        </code>
        <code>
          {source.file}:{source.line}
          {(source.parameter || source.extends || source.declared) && ":" + source.column}
        </code>
        <ArrowUpRight />
      </button>
    ));
  return (
    <div className="arch callers">
      <div className="arch-toolbar">
        <button autoFocus className="btn" onClick={member ? () => changeMethod("") : back}>
          <ArrowLeft />
          {member ? "Class methods" : "Symbol impact"}
        </button>
        <span role="status">
          {widening
            ? "Widening scan…"
            : checking
              ? "Checking sources…"
              : data
                ? data.scanned + (data.scanned === 1 ? " file checked" : " files checked")
                : error
                  ? "Scan failed"
                  : "Tracing callers…"}
        </span>
        <Icon label="Refresh callers" onClick={refresh}>
          <RotateCw />
        </Icon>
      </div>
      {error && <p role="alert">{error}</p>}
      {data && methods && (
        <section className="arch-body service-body method-list" aria-label="Class methods">
          <small>
            {project} · {data.target.file}
          </small>
          <h2 ref={heading} tabIndex={-1}>
            class <span>{data.target.name}</span>
          </h2>
          <p>
            {methods.length
              ? "Choose a method to trace its callers."
              : "No named method bodies found in this class."}
          </p>
          {methods.length > 0 && (
            <>
              <label className="method-search">
                <Search aria-hidden="true" />
                <input
                  type="search"
                  value={methodFilter}
                  placeholder="Filter methods"
                  aria-label="Filter methods"
                  onChange={(e) => findMethod(e.target.value)}
                />
                <small role="status">
                  {matches!.length} / {methods.length}
                </small>
              </label>
              {!matches!.length && <p>No matching methods. Try a name, static or instance.</p>}
              {(["instance", "static"] as const).map((dispatch) => {
                const group = matches!.filter((m) => m.dispatch === dispatch);
                if (!group.length) return null;
                return (
                  <section key={dispatch}>
                    <h3>{dispatch === "instance" ? "Instance" : "Static"} methods</h3>
                    {group.map((m) => {
                      const suffix = (dispatch === "instance" ? ".prototype." : ".") + m.member;
                      return (
                        <button
                          key={suffix}
                          data-method={suffix}
                          disabled={checking}
                          onClick={() => changeMethod(suffix)}
                        >
                          <code>
                            <strong>{m.member}()</strong>
                          </code>
                          <code>Line {m.line}</code>
                          <ArrowRight aria-hidden="true" />
                        </button>
                      );
                    })}
                  </section>
                );
              })}
            </>
          )}
          <section>
            <h3>Class definition</h3>
            <button disabled={checking} onClick={() => visit(-1, 0)}>
              <code>{data.target.name}</code>
              <code>
                {data.target.file}:{data.target.line}
              </code>
              <ArrowUpRight />
            </button>
            {links(data.via, -1, 0)}
          </section>
        </section>
      )}
      {data && !methods && (
        <div className="arch-grid service-map">
          <button className="btn arch-toggle" aria-expanded={browse} onClick={() => expand(!browse)}>
            {browse ? "Hide callers" : "Browse callers"} · {visible.length}
          </button>
          <aside data-expanded={browse}>
            <label className="desk-query">
              <input
                type="search"
                value={query}
                placeholder="Filter callers"
                aria-label="Filter callers"
                onChange={(e) => {
                  cancel();
                  filter(e.target.value);
                  choose(undefined);
                }}
              />
            </label>
            <div className="arch-modules">
              {visible.map(({ id, chain }) => (
                <button
                  key={id}
                  aria-pressed={id === current?.id}
                  onClick={() => {
                    cancel();
                    choose(id);
                    expand(false);
                  }}
                >
                  <span>
                    {chain[0].name}
                    <small>
                      {chain[0].file}:{chain[0].line}:{chain[0].column}
                    </small>
                  </span>
                  <small>{chain.length === 1 ? "Direct" : chain.length + " calls"}</small>
                </button>
              ))}
            </div>
          </aside>
          <section className="arch-body service-body">
            <small>
              {project} ·{" "}
              {data.target.method
                ? data.target.method.dispatch === "static"
                  ? "Static method"
                  : "Instance method"
                : "Static callers"}
            </small>
            <h2 ref={heading} tabIndex={-1}>
              {current && <>{current.chain[0].name} → </>}
              <span>{data.target.name}()</span>
            </h2>
            <p>
              {current
                ? "Open a step to inspect the exact call in source."
                : query
                  ? "No matching callers. Try a different function or file."
                  : "No direct calls found in the indexed function bodies checked."}
            </p>
            {(data.reached.length > 0 || data.wide) && (
              <div className="caller-scope">
                <div>
                  <strong>
                    {data.wide
                      ? data.reached.length
                        ? "Wider scan limit reached"
                        : "Wider scan"
                      : "Scan limit reached"}
                  </strong>
                  <small>
                    {data.chains.length} {data.chains.length === 1 ? "path" : "paths"}
                    {data.reached.some((k) => k !== "paths") &&
                      " · " +
                        data.reached
                          .filter((k) => k !== "paths")
                          .map(
                            (key) =>
                              data.limits[key].toLocaleString("en-US") +
                              " " +
                              { files: "files", mib: "MiB", paths: "paths", calls: "calls" }[key],
                          )
                          .join(", ") +
                        " limit"}
                  </small>
                </div>
                {!data.wide && (
                  <button className="btn" disabled={checking} onClick={widening ? cancel : widen}>
                    {widening ? "Cancel scan" : "Widen scan"}
                  </button>
                )}
              </div>
            )}
            <ScanGaps data={data} />
            {current?.chain.map((site, hop) => (
              <section key={hop}>
                <h3>
                  {String(hop + 1).padStart(2, "0")} · {site.name}
                </h3>
                <button disabled={checking} onClick={() => visit(current.id, hop)}>
                  <code>
                    calls <strong>{site.spelling}()</strong>
                  </code>
                  <code>
                    {site.file}:{site.line}
                  </code>
                  <ArrowUpRight />
                </button>
                {links(site.via, current.id, hop)}
              </section>
            ))}
            <section>
              {data.via.length > 0 && !current && (
                <>
                  <h3>Selected export</h3>
                  {links(data.via, -1, 0)}
                </>
              )}
              <h3>Definition</h3>
              <button disabled={checking} onClick={() => visit(-1, 0)}>
                <code>
                  <strong>{data.target.name}()</strong>
                </code>
                <code>
                  {data.target.file}:{data.target.line}
                  {data.target.column && ":" + data.target.column}
                </code>
                <ArrowUpRight />
              </button>
            </section>
            <small>
              Up to five calls through named functions and methods. Shared paths expand once. Declared types
              may differ at runtime. Dynamic calls and callbacks may be missing.
            </small>
          </section>
        </div>
      )}
    </div>
  );
}
