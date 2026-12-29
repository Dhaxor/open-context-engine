import * as React from "react";
import { ArrowLeft, ArrowUpRight, Check, Cloud, HardDrive, Plug, ShieldCheck } from "lucide-react";
import type { AccountList } from "../accounts";
import type { HubData } from "./desk";
import type { TraceTransport } from "./transport";
import { Modal } from "./workbench";
import "./accounts.css";

type Listing = AccountList & { hub: HubData };
type Props = {
  client: TraceTransport;
  set: (data: HubData) => void;
  close: () => void;
  back: () => void;
  disabled: boolean;
};
export function Accounts({ client, set, back, close, disabled }: Props) {
  const [data, show] = React.useState<Listing>();
  const [id, pick] = React.useState("");
  const [pending, wait] = React.useState(true);
  const [error, fail] = React.useState("");
  const [ok, agree] = React.useState(false);
  const selected = data?.choices.find((item) => item.id === id) ?? data?.choices[0];
  const local = selected?.billing === "local";
  const connected = selected?.connected;
  const cli =
    data?.hub.engines.filter(
      (e) => e.id !== "trace" && e.id !== "ollama" && !e.id.includes(":") && e.available,
    ) ?? [];
  const send = React.useCallback(
    async (params: Record<string, unknown>, signal?: AbortSignal) => {
      wait(true);
      fail("");
      agree(false);
      try {
        const answer: Listing = await client.workspace!("accounts", params, signal);
        if (signal?.aborted) return;
        show(answer);
        set(answer.hub);
        if (params.scan) {
          const first = answer.choices.find((a) => a.billing === "local");
          if (first) pick(first.id);
          else fail("No compatible local models found. Load a model on your server and scan again.");
        }
      } catch (e) {
        if (!signal?.aborted)
          fail(
            params.scan
              ? "Could not reach a local model server. Start llama.cpp on port 8080 or use the approved local endpoint."
              : (e as Error).message,
          );
      } finally {
        if (!signal?.aborted) wait(false);
      }
    },
    [client, set],
  );
  React.useEffect(() => {
    const c = new AbortController();
    void send({}, c.signal);
    return () => c.abort();
  }, [send]);
  return (
    <Modal title="Accounts" close={close}>
      <div className="wb-form account-room">
        <div className="account-tools">
          <button autoFocus className="btn" onClick={back}>
            <ArrowLeft /> Agent hub
          </button>
          <small role="status">
            {pending
              ? "Reading host…"
              : data?.zeroCost
                ? "$0 mode · local only"
                : data?.enabled
                  ? "Hosted connections allowed"
                  : "Hosted connections off"}
          </small>
        </div>
        <h2>Choose where your code goes</h2>
        <small>
          Access lasts for this project and its worktrees until Trace quits. Keys stay on the host. Nothing is
          sent when you connect.
        </small>
        <button className="wb-path" disabled={pending || disabled} onClick={() => void send({ scan: true })}>
          <HardDrive /> Find local API models <ArrowUpRight />
        </button>
        {error && <p role="alert">{error}</p>}
        {data && selected && (
          <>
            <label>
              Provider account
              <select
                disabled={pending}
                value={selected.id}
                onChange={(e) => {
                  pick(e.target.value);
                  agree(false);
                  fail("");
                }}
              >
                {(["local", "free-tier", "paid"] as const).map((key) => {
                  const rows = data.choices.filter((choice) => choice.billing === key);
                  return (
                    rows.length > 0 && (
                      <optgroup
                        key={key}
                        label={
                          key === "local"
                            ? "Local API"
                            : key === "paid"
                              ? "Paid"
                              : "Free tiers · limits apply"
                        }
                      >
                        {rows.map((choice) => (
                          <option key={choice.id} value={choice.id}>
                            {choice.label}
                            {choice.connected ? " · connected" : choice.available ? " · available" : ""}
                          </option>
                        ))}
                      </optgroup>
                    )
                  );
                })}
              </select>
            </label>
            <section aria-label="Account access" className="account-entry">
              <strong>
                {local ? <HardDrive /> : <Cloud />}
                {selected.label}
              </strong>
              <code>{selected.model}</code>
              <small>{local ? "Local endpoint" : "Environment variable"}</small>
              <code>{selected.source}</code>
              {!local && (
                <small>
                  {selected.billing === "free-tier"
                    ? "This provider offers a free tier. Check current limits and billing."
                    : "Provider charges apply."}{" "}
                  {selected.setup && (
                    <a href={selected.setup} target="_blank" rel="noreferrer">
                      Provider details
                    </a>
                  )}
                </small>
              )}
              {connected ? (
                <small>
                  <Check size={14} /> Connected · choose Use in Agent hub to switch
                </small>
              ) : !local && data.zeroCost ? (
                <small>
                  <ShieldCheck size={14} /> Hosted providers are disabled in $0 mode.
                </small>
              ) : !local && !data.enabled ? (
                <small>
                  Launch with <code>oce trace --accounts</code> to connect hosted providers.
                </small>
              ) : !selected.available ? (
                <small>
                  Configure this provider on the host, then restart Trace. Do not paste a key in chat.
                </small>
              ) : (
                <label className="desk-dependency">
                  <input
                    type="checkbox"
                    checked={ok}
                    disabled={pending || disabled}
                    onChange={(e) => agree(e.target.checked)}
                  />
                  {local
                    ? "Allow this local model for project tasks"
                    : "Allow this provider for project tasks, including shared code and potential charges"}
                </label>
              )}
              {(selected.available || connected) && (
                <button
                  className={connected ? "btn" : "wb-primary"}
                  disabled={pending || disabled || (!connected && !ok)}
                  onClick={() =>
                    void send({
                      change: {
                        id: selected.id,
                        model: selected.model,
                        action: connected ? "disconnect" : "enable",
                        confirm: true,
                      },
                    })
                  }
                >
                  <Plug />
                  {connected ? "Disconnect" : "Connect for this project"}
                </button>
              )}
            </section>
            <details>
              <summary>Installed assistants · {cli.length}</summary>
              <small>
                Command-line tools manage their own accounts. Installation does not confirm a sign-in.
              </small>
              {cli.map((c) => (
                <p key={c.id}>
                  {c.label} · {c.enabled ? "Enabled" : "Off"}
                </p>
              ))}
            </details>
          </>
        )}
      </div>
    </Modal>
  );
}
