import { ChevronRight } from "lucide-react";
import type { ModelReserve, ModelCharge, ToolCharge } from "../spend";
import { modelUSD } from "../format";

type Amount = ModelReserve & Partial<ModelCharge>;
const exactUSD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 8,
}).format;

export function SpendRows({
  label,
  rows,
  prices = false,
}: {
  label: string;
  rows?: Amount[];
  prices?: boolean;
}) {
  if (!rows?.length) return null;
  return (
    <dl className="model-amounts" aria-label={label}>
      {rows.map((row) => (
        <div key={row.key}>
          <dt>
            {!prices && row.key.startsWith("mcp__") ? (
              <code title={row.key} className="tool-label">
                <span>{row.key.slice(5).split("__")[0]} · </span>
                {row.key.slice(5).split("__").slice(1).join("__")}
              </code>
            ) : (
              <code>{row.key}</code>
            )}
            {row.calls !== undefined && (
              <small>
                {row.calls} {row.calls === 1 ? "call" : "calls"}
              </small>
            )}
          </dt>
          <dd>
            {row.unknown && row.unknown === row.calls ? (
              "Cost unknown"
            ) : (
              <>
                {prices ? exactUSD(row.usd) : modelUSD(row.usd)}
                {row.unknown ? " + " + row.unknown + " unpriced" : ""}
              </>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ToolPrices({ rates = [], missing = [] }: { rates?: ModelReserve[]; missing?: string[] }) {
  if (!rates.length && !missing.length) return null;
  return (
    <details className="tool-prices">
      <summary>
        <ChevronRight />
        Tool prices · {rates.length} set
        {missing.length > 0 && <span className="tool-unpriced">{missing.length} unpriced</span>}
      </summary>
      <small>Fixed USD per call. Denied calls are free. Calls that start count even if they fail.</small>
      <SpendRows label="Price per tool call" rows={rates} prices />
      {missing.length > 0 && (
        <>
          <small>
            These tools stop a task with a spend limit or tool prices. Set <code>--tool-rates</code> at
            launch. Use 0 for free calls.
          </small>
          <ul aria-label="Tools without prices">
            {missing.map((key) => (
              <li key={key}>
                <code>{key}</code>
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}

export function ToolTotals({ rows, day }: { rows?: ToolCharge[]; day?: boolean }) {
  if (!rows?.length) return null;
  const calls = rows.reduce((s, c) => s + c.calls, 0);
  const total = rows.reduce((s, c) => s + c.usd, 0);
  return (
    <details className="tool-prices" open={!day}>
      <summary>
        <ChevronRight />
        Tool charges · {calls} {calls === 1 ? "call" : "calls"}
        <strong>{modelUSD(total)}</strong>
      </summary>
      <SpendRows label={day ? "Tools charged today" : "Tools charged for this task"} rows={rows} />
    </details>
  );
}
