import * as React from "react";
import { ArrowLeft, Cpu, Download, RotateCw } from "lucide-react";
import type { LocalSnapshot, ModelTransfer, modelInfo } from "../local-models";
import type { SampleEdit } from "../model-readiness";
import type { TraceTransport } from "./transport";
import type { HubData } from "./desk";
import { ModelGrades } from "./benchmarks";
import { modelSize as size } from "../format";
import { Icon, Modal } from "./workbench";

type Job = ReturnType<ModelTransfer["status"]>;
type Snapshot = LocalSnapshot & { hub: HubData; transfer: Job; desktopReview?: boolean };

function timing(value: { ms: number; tokens?: number }) {
  const elapsed = value.ms < 1000 ? value.ms + " ms" : (value.ms / 1000).toFixed(1) + "s";
  return elapsed + (value.tokens === undefined ? "" : " · " + value.tokens + " tokens");
}

const sampleOutcome = {
  read: "The model did not request the sample file. Try a model with tool support.",
  replace: "The model read the file but did not propose one valid replacement. Try a stronger coding model.",
  verify: "The edit missed the target or changed other text. Review this model’s changes manually.",
  passed: "Only pageSize changed from 12 to 24. Run a task suite to measure broader reliability.",
};

function SampleResult({ value }: { value: SampleEdit }) {
  const steps = ["read", "replace", "verify"] as const;
  const at = steps.findIndex((s) => s === value.sample);
  return (
    <div className="sample-result" role="status">
      <div className="model-line">
        <strong>{at === -1 ? "Sample edit passed" : "Sample edit stopped"}</strong>
        <code>{timing(value)}</code>
      </div>
      <ol aria-label="Sample edit steps">
        {steps.map((s, i) => {
          const state = at === -1 || i < at ? "passed" : i === at ? "failed" : "skipped";
          return (
            <li key={s} data-step={state} aria-label={s + " " + state}>
              {state === "passed" ? "✓" : state === "failed" ? "×" : "·"} {s[0].toUpperCase() + s.slice(1)}
            </li>
          );
        })}
      </ol>
      <small>{sampleOutcome[value.sample]}</small>
    </div>
  );
}

export function LocalModels({
  client,
  set,
  close,
  back,
  disabled,
}: {
  client: TraceTransport;
  set: (data: HubData) => void;
  close: () => void;
  back: () => void;
  disabled: boolean;
}) {
  const [data, load] = React.useState<Snapshot>();
  const [name, pick] = React.useState("");
  const [pending, wait] = React.useState("");
  const [error, fail] = React.useState("");
  const [job, track] = React.useState<Job>(null);
  const [review, confirm] = React.useState(false);
  const [version, refresh] = React.useReducer((n) => n + 1, 0);
  const [info, describe] = React.useState<Awaited<ReturnType<typeof modelInfo>>>();
  const [tested, mark] = React.useState("");
  const [measurement, measure] = React.useState<{ ms: number; tokens?: number }>();
  const [sample, score] = React.useState<SampleEdit>();
  const probe = React.useRef<AbortController | null>(null);
  const [retry, retryPoll] = React.useReducer((n) => n + 1, 0);
  const [lost, disconnect] = React.useState(false);
  const alive = React.useRef(false);
  const running = job?.state === "running";
  const installed = data?.models.find((m) => m.name === name);
  const choice = installed ?? data?.choices.find((c) => c.name === name);
  const active = "ollama:" + name === data?.hub.selected;
  React.useEffect(() => {
    const c = new AbortController();
    alive.current = true;
    wait("scan");
    fail("");
    confirm(false);
    disconnect(false);
    mark("");
    score(undefined);
    describe(undefined);
    client.workspace!("localModels", {}, c.signal)
      .then((value: Snapshot) => {
        if (c.signal.aborted) return;
        set(value.hub);
        load(value);
        track(value.transfer);
        const configured = value.hub.engines.find(
          (engine) => engine.id === value.hub.selected && engine.provider === "ollama",
        )?.label;
        pick((prev) =>
          [...value.models, ...value.choices].some((m) => m.name === prev)
            ? prev
            : value.transfer?.state === "running"
              ? value.transfer.name
              : (value.models.find(
                  (m) =>
                    value.hub.selected === "trace" &&
                    m.name === value.hub.firstModel?.model &&
                    m.digest === value.hub.firstModel.digest,
                )?.name ??
                value.models.find((m) => m.loaded)?.name ??
                value.models[0]?.name ??
                value.choices.find((m) => m.fits && m.name === configured)?.name ??
                value.recommended ??
                value.choices[0].name),
        );
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      })
      .finally(() => {
        if (!c.signal.aborted) wait("");
      });
    return () => {
      alive.current = false;
      probe.current?.abort();
      probe.current = null;
      c.abort();
    };
  }, [client, set, version]);
  React.useEffect(() => {
    if (!installed) return;
    const c = new AbortController();
    describe(undefined);
    client.workspace!("modelInfo", { name }, c.signal)
      .then((result) => {
        if (!c.signal.aborted) {
          describe(result);
          if (result.hub) set(result.hub);
        }
      })
      .catch(() => {
        if (!c.signal.aborted) fail("Model details unavailable. Refresh the inventory before use.");
      });
    return () => c.abort();
  }, [installed, client, name, set]);
  React.useEffect(() => {
    if (!running) return;
    const c = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const update: Job = await client.workspace!("modelTransfer", { control: "status" }, c.signal);
        if (c.signal.aborted) return;
        if (!update || update.id !== job.id) {
          refresh();
          return;
        }
        track(update);
        if (update.state === "running") timer = window.setTimeout(poll, 600);
        else if (update.state === "complete") refresh();
      } catch {
        if (!c.signal.aborted) disconnect(true);
      }
    };
    timer = window.setTimeout(poll, 400);
    return () => {
      c.abort();
      window.clearTimeout(timer);
    };
  }, [client, running, job?.id, retry]);
  async function act(action: "start" | "cancel" | "probe" | "edit" | "handoff" | "unload") {
    const request = action === "probe" || action === "edit" ? new AbortController() : null;
    if (request) probe.current = request;
    wait(action);
    fail("");
    confirm(false);
    try {
      if (action === "start" || action === "cancel") {
        const native = action === "start" && data?.desktopReview;
        const result = await client.workspace!("modelTransfer", {
          control: native ? "review" : action,
          id: job?.id,
          name,
          approved: action === "start" && !native,
        });
        if (alive.current) {
          track(result);
          disconnect(false);
          retryPoll();
        }
      } else if (request) {
        const editing = action === "edit";
        if (editing) score(undefined);
        else mark("");
        const updated = await client.workspace!(
          "modelProbe",
          { name, digest: installed?.digest, ...(editing ? { sample: true, approved: true } : {}) },
          request.signal,
        );
        if (request.signal.aborted || !alive.current) return;
        if (
          !updated.online ||
          !updated.models.some(
            (row: Snapshot["models"][number]) => row.name === name && row.digest === installed?.digest,
          )
        )
          throw Error("Model changed during the test. Refresh the list.");
        load(updated);
        set(updated.hub);
        if (editing) score(updated.probe);
        else {
          measure(updated.probe);
          mark(name);
        }
      } else if (action === "unload") {
        await client.workspace!("modelUnload", { name, digest: installed?.digest, approved: true });
        if (alive.current) refresh();
      } else {
        const updated: HubData = await client.workspace!(action, { agent: "ollama:" + name });
        if (!alive.current) return;
        set(updated);
        close();
      }
    } catch (e) {
      if (alive.current && !request?.signal.aborted) fail((e as Error).message);
    } finally {
      if (alive.current && (!request || probe.current === request)) {
        probe.current = null;
        wait("");
      }
    }
  }
  return (
    <Modal title="Local models" close={close}>
      <div className="wb-form desk model-room">
        <div className="model-tools">
          <button autoFocus className="btn" onClick={back}>
            <ArrowLeft />
            Agent hub
          </button>
          <small role="status">
            {pending === "scan"
              ? "Checking host…"
              : !data?.enabled
                ? "Discovery off"
                : data.online
                  ? "Ollama connected"
                  : "Ollama offline"}
          </small>
          <Icon label="Refresh local models" disabled={!!pending} onClick={refresh}>
            <RotateCw />
          </Icon>
        </div>
        {error && <span role="alert">{error}</span>}
        {data && choice && (
          <>
            <small>
              {choice.gpu
                ? choice.gpu.device +
                  " · " +
                  size(choice.gpu.required) +
                  " estimated for GPU · " +
                  (choice.gpu.fits ? "likely fits" : "CPU offload likely")
                : "GPU memory unknown · recommendations use available RAM"}
            </small>
            <label>
              Model on this host
              <select
                aria-label="Local model"
                disabled={!!pending || running}
                value={name}
                onChange={(e) => {
                  if (e.target.value === name) return;
                  pick(e.target.value);
                  describe(undefined);
                  mark("");
                  score(undefined);
                  fail("");
                  confirm(false);
                }}
              >
                {!!data.models.length && (
                  <optgroup label="Installed">
                    {data.models.map((row) => (
                      <option key={row.name} value={row.name}>
                        {row.name}
                        {row.loaded ? " · loaded" : ""}
                      </option>
                    ))}
                  </optgroup>
                )}
                <optgroup label="Download options">
                  {data.choices
                    .filter((c) => !data.models.some((m) => m.name === c.name))
                    .map((row) => (
                      <option key={row.name} value={row.name}>
                        {row.name} ({size(row.size)})
                        {row.name === data.setupModel
                          ? " default"
                          : row.name === data.recommended
                            ? " suggested"
                            : ""}
                      </option>
                    ))}
                </optgroup>
              </select>
            </label>
            <section className="model-memory" aria-label="Memory estimate">
              <small>
                <Cpu /> {data.host.cores} CPU threads · {data.host.platform} / {data.host.arch} ·{" "}
                {size(data.host.total)} RAM
              </small>
              <h2>
                {choice.size ? size(choice.required) : "Unknown"} <small>estimated RAM</small>
              </h2>
              <div className="model-bar" aria-hidden="true">
                <i style={{ width: Math.min(100, (data.host.free / data.host.total) * 100) + "%" }} />
                <b style={{ left: Math.min(99.5, (choice.required / data.host.total) * 100) + "%" }} />
              </div>
              <div className="model-line">
                <strong>{size(data.host.free)} available</strong>
                <small>{installed?.loaded ? "Loaded" : choice.fits ? "Fits estimate" : "Check memory"}</small>
              </div>
              <small>
                {installed?.loaded
                  ? size(installed.loaded) + " loaded · " + size(installed.vram ?? 0) + " in GPU memory"
                  : "Estimate includes 25% overhead and 2 GB headroom. Long contexts can use more."}
              </small>
            </section>
            {job && job.state !== "complete" && (running || job.name === name) && (
              <section className="model-progress" role="status">
                <div className="model-line">
                  <strong>{job.name}</strong>
                  {running && (
                    <button disabled={!!pending} className="btn" onClick={() => act("cancel")}>
                      Cancel download
                    </button>
                  )}
                </div>
                <small>
                  {job.phase}
                  {running && job.received > 0 ? " · " + size(job.received) + " of " + size(job.total) : ""}
                </small>
                {running && (
                  <progress
                    aria-label="Download progress"
                    max={job.total}
                    value={job.received || undefined}
                  />
                )}
                {lost && (
                  <button
                    className="btn"
                    onClick={() => {
                      disconnect(false);
                      retryPoll();
                    }}
                  >
                    Reconnect to download
                  </button>
                )}
              </section>
            )}
            {!data.enabled || !data.online ? (
              <section className="model-guidance">
                <h2>{data.enabled ? "Start Ollama on the Trace host" : "Enable model discovery"}</h2>
                <small>
                  {data.enabled
                    ? "Install Ollama for this operating system, run the command below, then refresh. Trace checks the configured loopback address."
                    : "Launch Studio with the local hub. Add --manage-models to review downloads here."}
                </small>
                <code>{data.enabled ? "ollama serve" : "oce trace -p ollama --hub ollama"}</code>
                <a href="https://ollama.com/download" target="_blank" rel="noopener noreferrer">
                  Ollama download page ↗
                </a>
              </section>
            ) : installed ? (
              <section className="model-guidance">
                <div className="model-line">
                  <strong>{tested === name ? "Tool check passed" : active ? "Selected" : "Installed"}</strong>
                  <code>
                    {[installed.parameters, installed.quant, installed.size ? size(installed.size) : ""]
                      .filter(Boolean)
                      .join(" · ")}
                  </code>
                </div>
                {info && (
                  <small>
                    {[
                      info.context ? info.context.toLocaleString() + " max context" : "",
                      info.tools ? "Tools" : "No tools",
                      info.vision ? "Vision" : "",
                      info.chat ? "Chat" : "No chat",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                )}
                {tested === name && measurement ? (
                  <code role="status">Tool call verified · {timing(measurement)}</code>
                ) : (
                  <small>
                    Test model checks one tool call. Try sample edit checks a replacement in a built-in file.
                  </small>
                )}
                <small>Up to two local requests. No project content or disk edits.</small>
                <div className="model-line">
                  <div className="sample-actions">
                    <button
                      className="btn"
                      disabled={!!pending || disabled || !info?.chat || !info.tools}
                      onClick={() => act("probe")}
                    >
                      {pending === "probe" ? "Testing…" : "Test model"}
                    </button>
                    {installed.digest && (
                      <button
                        className="btn"
                        disabled={!!pending || disabled || !info?.chat || !info.tools}
                        onClick={() => act("edit")}
                      >
                        {pending === "edit" ? "Checking edit…" : "Try sample edit"}
                      </button>
                    )}
                  </div>
                  {(pending === "edit" || pending === "probe") && (
                    <button className="btn" onClick={() => probe.current?.abort()}>
                      Stop test
                    </button>
                  )}
                </div>
                {sample && <SampleResult value={sample} />}
                {installed.digest && (
                  <ModelGrades key={name + ":" + installed.digest} name={name} digest={installed.digest} />
                )}
                <small>Switching shares the conversation and tool output on your next turn.</small>
                <div className="model-line">
                  {data.managed && !!installed.loaded && !!installed.digest && !review && (
                    <button className="btn" disabled={!!pending || disabled} onClick={() => confirm(true)}>
                      Unload
                    </button>
                  )}
                  {!active && !review && (
                    <button
                      className="wb-primary"
                      disabled={!!pending || disabled || !info?.tools || !info.chat}
                      onClick={() => act("handoff")}
                    >
                      Use model
                    </button>
                  )}
                </div>
                {review && (
                  <>
                    <small>
                      Release this model from Ollama memory? Other apps may need to reload it. The files stay
                      installed.
                    </small>
                    <div className="model-line">
                      <button className="btn" onClick={() => confirm(false)}>
                        Back
                      </button>
                      <button
                        className="wb-primary"
                        disabled={!!pending || disabled}
                        onClick={() => act("unload")}
                      >
                        Release memory
                      </button>
                    </div>
                  </>
                )}
              </section>
            ) : (
              !running && (
                <section className="model-guidance">
                  <strong>
                    {choice.name === data.setupModel
                      ? "Ollama setup default"
                      : choice.name === data.recommended
                        ? "Suggested for this host"
                        : "Download size"}{" "}
                    · {size(choice.size)}
                  </strong>
                  <small>
                    Check disk space on the Ollama host. Suggestions use available memory. Try a sample edit
                    after download to check coding ability.
                  </small>
                  {!data.managed && !data.desktopReview ? (
                    <code>ollama pull {choice.name}</code>
                  ) : review ? (
                    <>
                      <small>
                        Download {choice.name} from the Ollama registry? The transfer continues if you close
                        this panel. Your active model stays selected.
                      </small>
                      <div className="model-line">
                        <button className="btn" onClick={() => confirm(false)}>
                          Back
                        </button>
                        <button className="wb-primary" onClick={() => act("start")}>
                          Confirm download
                        </button>
                      </div>
                    </>
                  ) : (
                    <button
                      className="wb-primary"
                      disabled={!!pending}
                      onClick={() => (data.desktopReview ? act("start") : confirm(true))}
                    >
                      <Download />
                      Review download
                    </button>
                  )}
                </section>
              )
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
