import * as React from "react";
import type { Inspection } from "../browser";
import { comparePixels, type PixelDelta } from "../visual-review";
import type { sourcesForTarget } from "../visual-source";
import type { TraceTransport } from "./transport";
import { ArrowUpRight, MousePointer2 } from "lucide-react";
import "./visual.css";
export type OpenSource = (file: string, line: number, revision: string) => void;

export function VisualCompare({ before, after }: { before: Inspection; after: Inspection }) {
  const [result, set] = React.useState<PixelDelta>();
  const [problem, fail] = React.useState("");
  const [limit, tolerance] = React.useState("0.5");
  React.useEffect(() => {
    let live = true;
    set(undefined);
    fail("");
    comparePixels({ width: after.width, height: after.height, before: before.image, after: after.image })
      .then((data) => {
        if (live) set(data);
      })
      .catch(() => {
        if (live) fail("Cannot compare these images.");
      });
    return () => {
      live = false;
    };
  }, [before, after]);
  const valid =
    !!limit.trim() && Number.isFinite(Number(limit)) && Number(limit) >= 0 && Number(limit) <= 100;
  return (
    <div className="visual-compare">
      <label>
        Allowed change (%)
        <input
          type="number"
          value={limit}
          onChange={(e) => tolerance(e.target.value)}
          step="0.1"
          min="0"
          max="100"
        />
      </label>
      {problem ? (
        <span role="alert">{problem}</span>
      ) : !result ? (
        <span role="status">Comparing pixels…</span>
      ) : (
        <span role="status" data-excess={valid && result.percent > Number(limit)}>
          {result.percent.toFixed(3)}% changed · {result.pixels.toLocaleString()} px ·{" "}
          {!valid ? "Choose 0–100%" : result.percent > Number(limit) ? "Above tolerance" : "Within tolerance"}
        </span>
      )}
      {result?.bounds && (
        <small>
          Bounds · {result.bounds.width}×{result.bounds.height} at {result.bounds.left}, {result.bounds.top}
        </small>
      )}
    </div>
  );
}

export function Sizes({
  images,
  current,
  open,
}: {
  images: Inspection[];
  current?: Inspection;
  open: (capture: Inspection) => void;
}) {
  if (images.length < 2) return null;
  return (
    <div className="visual-sizes" role="group" aria-label="Responsive previews">
      {images.map((image) => (
        <button key={image.width} aria-pressed={image === current} onClick={() => open(image)}>
          <img alt="" src={"data:image/jpeg;base64," + image.image} />
          <span>
            {image.width} × {image.height}
            <small>{(image.diagnostics?.length ?? 0) + image.problems.length} flags</small>
          </span>
        </button>
      ))}
    </div>
  );
}
type SourceReport = ReturnType<typeof sourcesForTarget>;
export function ElementSources({
  image,
  client,
  open,
  annotate,
  active,
  select,
}: {
  image: Inspection;
  client: TraceTransport;
  open: OpenSource;
  annotate: (label: string) => void;
  active: number;
  select: (target: number) => void;
}) {
  const chosen = image.targets[active];
  const [report, load] = React.useState<SourceReport>();
  const [error, fail] = React.useState("");
  const [pending, wait] = React.useState(false);
  const [expanded, expand] = React.useState(false);
  React.useEffect(() => {
    fail("");
    load(undefined);
    if (!expanded || !chosen || !client.workspace) return;
    const controller = new AbortController();
    wait(true);
    const { tag, label, id, testId, source } = chosen;
    client
      .workspace("target-source", { target: { tag, label, id, testId, source } }, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) load(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) fail("Source lookup failed. Refresh the index and try again.");
      })
      .finally(() => {
        if (!controller.signal.aborted) wait(false);
      });
    return () => controller.abort();
  }, [client, chosen, expanded]);
  return (
    <>
      <details className="visual-issues">
        <summary>Layout and accessibility · {image.diagnostics?.length ?? 0} flags</summary>
        <small>
          Visible controls, names, alternate text, headings and viewport boundaries. Confirm these hints with
          a full audit.
        </small>
        {image.diagnostics?.map((item, i) => (
          <div key={i}>
            <span>{item.description}</span>
            <code>{item.selector}</code>
          </div>
        ))}
        {!!image.diagnostics?.length && (
          <button
            className="wb-path"
            onClick={() =>
              annotate(
                "Investigate these visual findings:\n" +
                  image
                    .diagnostics!.slice(0, 10)
                    .map((v) => [v.description, v.selector].filter(Boolean).join(" · "))
                    .join("\n"),
              )
            }
          >
            Draft investigation
          </button>
        )}
      </details>
      <details className="visual-sources" open={expanded} onToggle={(e) => expand(e.currentTarget.open)}>
        <summary>Locate source · {image.targets.length} elements</summary>
        {chosen ? (
          <>
            <label>
              <MousePointer2 /> Rendered element
              <select value={active} onChange={(e) => select(+e.target.value)}>
                {image.targets.map((item, i) => (
                  <option key={i} value={i}>
                    {item.description} · {i + 1}
                  </option>
                ))}
              </select>
            </label>
            <code>{chosen.selector}</code>
            {pending ? (
              <small role="status">Looking for source…</small>
            ) : error ? (
              <small role="alert">{error}</small>
            ) : (
              report && (
                <>
                  <small>
                    {report.inspected} indexed files inspected{report.limited ? " · partial" : ""} · Confirm
                    the source before editing.
                  </small>
                  {!report.results.length && (
                    <p>
                      No matching code. Add a stable data-testid or a data-trace-source attribute with a
                      project path and line number.
                    </p>
                  )}
                  {report.results.map((r) => (
                    <div key={r.file + r.line}>
                      <button className="wb-path" onClick={() => open(r.file, r.line, r.revision)}>
                        <ArrowUpRight />
                        <span>
                          {r.file}:{r.line}
                          <small>
                            {r.component ? r.component + " · " : ""}
                            {r.reason}
                          </small>
                        </span>
                      </button>
                      <button
                        className="btn"
                        onClick={() =>
                          annotate(
                            chosen.description +
                              "\nSelector: " +
                              chosen.selector +
                              "\nLikely source: " +
                              r.file +
                              ":" +
                              r.line +
                              " (" +
                              r.reason +
                              ")",
                          )
                        }
                      >
                        Draft edit
                      </button>
                    </div>
                  ))}
                </>
              )
            )}
          </>
        ) : (
          <p>No visible controls or headings in this capture.</p>
        )}
      </details>
    </>
  );
}
