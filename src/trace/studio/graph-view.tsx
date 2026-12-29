import * as React from "react";
import { ArrowUpRight, ArrowLeft, FileCode, Folder, Network } from "lucide-react";
import { folderLabels, type Location, type Neighbor, type viewAt } from "../graph-view";
import { basename } from "../format";
import "./graph-view.css";

type Point = { x: number; y: number };
function link(a: Point, b: Point, stack: boolean) {
  const cx = (a.x + b.x) / 2,
    cy = (a.y + b.y) / 2;
  const bend = stack ? [a.x, cy, b.x, cy] : [cx, a.y, cx, b.y];
  const { x, y } = b;
  const tip = stack ? [x - 3, y - 6, x + 3, y - 6] : [x - 6, y - 3, x - 6, y + 3];
  return {
    path: "M" + [a.x, a.y] + " C" + bend + " " + [x, y],
    tip: "M" + tip.slice(0, 2) + " L" + [x, y] + " " + tip.slice(2),
  };
}

function cuts(graph: HTMLDivElement) {
  const frame = graph.getBoundingClientRect();
  const c = graph.querySelector(".arch-node")!.getBoundingClientRect();
  const stack = getComputedStyle(graph).flexDirection === "column";
  const lines = [];
  for (const edge of graph.querySelectorAll<HTMLElement>("[data-edge]")) {
    const box = edge.getBoundingClientRect(),
      into = edge.dataset.side === "in";
    const start = into ? box : c,
      end = into ? c : box;
    const anchor = (r: DOMRect, first: boolean) =>
      stack
        ? { x: r.left - frame.left + r.width / 2, y: (first ? r.bottom : r.top) - frame.top }
        : { x: (first ? r.right : r.left) - frame.left, y: r.top - frame.top + r.height / 2 };
    // In the stacked layout align a single spine with the entire list, outside its buttons.
    if (stack) {
      const x = frame.width - 14;
      const left = into ? box.right - frame.left : c.right - frame.left;
      const right = into ? c.right - frame.left : box.right - frame.left;
      const a = start.top - frame.top + start.height / 2,
        b = end.top - frame.top + end.height / 2;
      lines.push({
        id: edge.dataset.edge,
        path: "M" + left + "," + a + " H" + (x - 6) + " q6,0 6,6 V" + (b - 6) + " q0,6 -6,6 H" + right,
        tip: "M" + (right + 5) + "," + (b - 3) + " l-5,3 5,3",
      });
    } else lines.push({ ...link(anchor(start, true), anchor(end, false), false), id: edge.dataset.edge });
  }
  return lines;
}

export function Connections({
  map,
  center,
  visited,
  files,
  name,
  title,
  open,
  focus,
  back,
  zoom,
  canZoom,
}: {
  map: ReturnType<typeof viewAt>;
  center: Location;
  visited: Location[];
  files: number;
  name: (id: number) => string;
  title: (node: Location) => string;
  open: () => void;
  focus: (node: Location) => void;
  back: (index: number) => void;
  zoom: () => void;
  canZoom: boolean;
}) {
  const graph = React.useRef<HTMLDivElement>(null);
  const [paths, draw] = React.useState<ReturnType<typeof cuts>>([]);
  const [hot, highlight] = React.useState<string>();
  const [limits, show] = React.useState({ in: 4, out: 4 });
  const [hasFocus, setFocus] = React.useState(false);
  const count = map.related.length;
  React.useLayoutEffect(() => {
    const pane = graph.current!;
    const paint = () => draw(cuts(pane));
    const observer = new ResizeObserver(paint);
    for (const item of [pane, ...pane.querySelectorAll(".arch-node,.arch-side,[data-edge]")])
      observer.observe(item);
    paint();
    if (visited.length && !hasFocus) {
      pane.querySelector<HTMLElement>(".arch-node")!.focus({ preventScroll: true });
      pane.scrollIntoView({ block: "nearest" });
      setFocus(true);
    }
    return () => observer.disconnect();
  }, [limits, visited.length, hasFocus]);
  function side(rows: Neighbor[], dir: "in" | "out") {
    const label = dir === "in" ? "Used by" : "Depends on";
    const limit = limits[dir];
    const folders = folderLabels(rows);
    return (
      <section className="arch-side" aria-label={label}>
        <h3>
          {label} <small>{rows.length}</small>
        </h3>
        {rows.slice(0, limit).map((row, i) => {
          const key = dir + i;
          const project = name(row.id);
          const origin = project === name(center.id) ? "" : project;
          const caption = row.file
            ? [folders.get(row.file), origin].filter(Boolean).join(" · ")
            : origin || row.kinds.join(" · ");
          const countLabel = row.count + (row.count === 1 ? " link" : " links");
          return (
            <button
              data-edge={key}
              data-side={dir}
              key={key}
              onClick={() => focus({ id: row.id, file: row.file })}
              onFocus={() => highlight(key)}
              onBlur={() => highlight(undefined)}
              onPointerEnter={() => highlight(key)}
              onPointerLeave={() => highlight(undefined)}
              title={project + " · " + title(row) + " · " + row.kinds.join(", ")}
              aria-label={project + " · " + title(row) + " · " + countLabel + " · " + row.kinds.join(", ")}
            >
              <span>
                <small>{caption}</small>
                {row.file ? basename(row.file) : title(row)}
              </span>
              <small>{row.count}</small>
            </button>
          );
        })}
        {rows.length === 0 && <small>No indexed links</small>}
        {rows.length > limit && (
          <button className="graph-more" onClick={() => show({ ...limits, [dir]: limit + 8 })}>
            More · {rows.length - limit}
          </button>
        )}
      </section>
    );
  }
  return (
    <>
      {visited.length > 0 && (
        <nav className="graph-trail" aria-label="Dependency path">
          {visited.slice(-4).map((loc, i, arr) => {
            const item = visited.length - arr.length + i;
            return (
              <button
                key={item}
                className="btn"
                onClick={() => back(item)}
                title={name(loc.id) + " · " + title(loc)}
              >
                {i === 0 ? <ArrowLeft /> : "/"} {loc.file ? basename(loc.file) : title(loc)}
              </button>
            );
          })}
        </nav>
      )}
      <div ref={graph} className="graph-canvas" role="group" aria-label="Interactive dependency map">
        <svg aria-hidden="true" width="100%" height="100%">
          {paths.map((p) => (
            <g key={p.id} data-lit={p.id === hot}>
              <path d={p.path} />
              <path d={p.tip} />
            </g>
          ))}
        </svg>
        {side(map.inbound, "in")}
        <div className="arch-node" tabIndex={-1} aria-label={title(center)} role="group">
          {center.file ? <FileCode /> : <Network />}
          <small>{name(center.id)}</small>
          <strong>{title(center)}</strong>
          <span>
            {!center.file && (
              <>
                {" "}
                {files} {files === 1 ? "file" : "files"} ·{" "}
              </>
            )}
            {count} {count === 1 ? "link" : "links"}
          </span>
          {canZoom && (
            <button className="btn" onClick={zoom}>
              {center.file ? (
                <>
                  <Folder /> Module
                </>
              ) : (
                "File map"
              )}
            </button>
          )}
          {center.file && (
            <button className="btn" onClick={open}>
              Source <ArrowUpRight />
            </button>
          )}
        </div>
        {side(map.outbound, "out")}
      </div>
    </>
  );
}
