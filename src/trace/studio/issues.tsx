import * as React from "react";
import { FileUp, ArrowDownToLine, RefreshCw, Gitlab, Layers, Diamond } from "lucide-react";
import {
  issuePosition,
  parseIssues,
  issueExcerpt,
  maxIssueBytes,
  type Issue,
  type IssueReceipt,
  type IssueSource,
  type LiveIssue,
} from "../issue-intake";
import type { TraceTransport } from "./transport";
import { Modal } from "./workbench";
import "./issues.css";

export type LinkedIssue = {
  receipt: IssueReceipt;
  text: string;
  tracker: string;
  updated: string;
  included: boolean;
};
export async function verifyIssues(client: TraceTransport, receipts: IssueReceipt[], signal: AbortSignal) {
  const result = await client.workspace?.("issue-feeds", { op: "verify", receipts }, signal);
  if (result?.current !== true) throw Error("Issue verification unavailable. Review the linked issues.");
}

export function IssuePicker({
  goal,
  client,
  links,
  apply,
  close,
}: {
  goal: string;
  client: TraceTransport;
  links: LinkedIssue[];
  apply: (text: string, link?: LinkedIssue) => void;
  close: () => void;
}) {
  const input = React.useRef<HTMLInputElement>(null);
  const lifetime = React.useRef<AbortController | undefined>(undefined);
  const [sources, setSources] = React.useState<IssueSource[]>([]);
  const [source, setSource] = React.useState<IssueSource>();
  const [busy, reading] = React.useState("");
  const [error, fail] = React.useState("");
  const [data, load] = React.useState<ReturnType<typeof parseIssues>>();
  const [query, search] = React.useState("");
  const [selected, choose] = React.useState<Issue>();
  const [body, include] = React.useState(false);
  const [stale, block] = React.useState(false);
  React.useEffect(() => {
    const ctrl = new AbortController();
    lifetime.current = ctrl;
    client
      .workspace?.("issue-feeds", { op: "sources" }, ctrl.signal)
      .then((rows) => {
        if (!ctrl.signal.aborted && Array.isArray(rows)) setSources(rows);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) fail("Live sources unavailable. You can still choose JSON.");
      });
    return () => ctrl.abort();
  }, [client]);
  const read = async (from: File | IssueSource) => {
    const file = from instanceof File;
    const same = !file && from.id === source?.id;
    const signal = lifetime.current!.signal;
    reading(file ? "Reading file…" : same ? "Refreshing…" : "Loading issues…");
    fail("");
    block(false);
    setSource(file ? undefined : from);
    load(undefined);
    choose(undefined);
    include(false);
    search("");
    try {
      let result: ReturnType<typeof parseIssues>;
      if (file) {
        if (from.size > maxIssueBytes) throw Error("Choose a JSON file up to 1 MiB.");
        let raw: string;
        try {
          raw = new TextDecoder("utf-8", { fatal: true }).decode(await from.arrayBuffer());
        } catch {
          throw Error("Could not read the file. Choose UTF-8 JSON.");
        }
        result = parseIssues(raw);
      } else result = await client.workspace!("issue-feeds", { op: "list", source: from.id }, signal);
      if (signal.aborted) return;
      load(result);
      // Never silently substitute a different issue when the previous one closes.
      choose(same ? result.issues.find((i) => i.ref === selected?.ref) : result.issues[0]);
    } catch (e) {
      if (!signal.aborted) fail(e instanceof Error ? e.message : "Could not read the issue list.");
    } finally {
      if (!signal.aborted) reading("");
    }
  };
  const matches =
    data?.issues.filter((i) =>
      (i.tracker + " " + i.ref + " " + i.title).toLowerCase().includes(query.trim().toLowerCase()),
    ) ?? [];
  const current = selected && matches.includes(selected) ? selected : undefined;
  const live = source && current && "version" in current ? (current as LiveIssue) : undefined;
  const text = current ? issueExcerpt(current, body) : "";
  const next = goal ? goal + "\n\n" + text : text;
  const remaining = 12000 - next.length;
  const linked = !!live && links.some((l) => l.receipt.source === source?.id && l.receipt.ref === live.ref);
  const full = !!source && links.length >= 6;
  const add = async () => {
    if (!current || busy || remaining < 0 || stale || full || linked) return;
    if (!source) return apply(next);
    if (!live) return;
    const receipt = { source: source.id, ref: live.ref, version: live.version };
    const signal = lifetime.current!.signal;
    reading("Checking issue…");
    fail("");
    try {
      await verifyIssues(client, [receipt], signal);
      if (!signal.aborted)
        apply(next, { receipt, text, tracker: source.tracker, updated: live.updated, included: body });
    } catch (e) {
      if (!signal.aborted) {
        block(true);
        fail(e instanceof Error ? e.message : "Refresh and review before adding.");
      }
    } finally {
      if (!signal.aborted) reading("");
    }
  };
  return (
    <Modal title="Import issue" close={close} wide={!!data || !!source}>
      <div className="issue-file">
        <input
          type="file"
          hidden
          ref={input}
          accept=".json,application/json"
          aria-label="Issue JSON"
          disabled={!!busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void read(file);
          }}
        />
        <button
          type="button"
          className={data || sources.length ? "wb-path" : "wb-primary"}
          disabled={!!busy}
          onClick={() => input.current?.click()}
        >
          <FileUp />
          {data && !source ? "Change file" : "Choose JSON"}
        </button>
        {sources.map((s) => (
          <button
            type="button"
            key={s.id}
            className="wb-path"
            aria-pressed={s.id === source?.id}
            title={s.label}
            disabled={!!busy}
            onClick={() => void read(s)}
          >
            {s.tracker === "GitLab" ? <Gitlab /> : s.tracker === "Linear" ? <Layers /> : <Diamond />}
            {s.tracker}
          </button>
        ))}
        {!source && (
          <small role="status">
            {busy ||
              (data
                ? data.issues.length + " eligible · " + data.skipped + " skipped"
                : "Up to 200 issues · 1 MiB")}
          </small>
        )}
      </div>
      {source && (
        <div className="issue-source">
          <div>
            <code>
              {source.tracker} · {source.label}
            </code>
            <small role="status">
              {busy ||
                (data
                  ? data.issues.length + " open · " + data.skipped + " skipped · latest 30"
                  : "Read only")}
            </small>
          </div>
          <button type="button" disabled={!!busy} className="btn" onClick={() => void read(source)}>
            <RefreshCw />
            Refresh
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {!data && !source && (
        <section className="issue-help">
          {sources.length > 0 && (
            <>
              <strong>Read open issues</strong>
              <p>
                Choose a source to load its 30 most recently updated open issues. Trace checks the issue again
                when you add it and submit the task.
              </p>
              <dl className="issue-locations">
                {sources.map((s) => (
                  <React.Fragment key={s.id}>
                    <dt>{s.tracker}</dt>
                    <dd>{s.label}</dd>
                  </React.Fragment>
                ))}
              </dl>
            </>
          )}
          <strong>Use a local API response</strong>
          <p>Read the file in this tab. Preview one issue before adding it to the task goal.</p>
          <dl>
            <dt>GitLab</dt>
            <dd>Project issues with project ID and IID</dd>
            <dt>Linear</dt>
            <dd>GraphQL issues with identifier and title</dd>
            <dt>Jira</dt>
            <dd>Search results with key and summary</dd>
            <dt>GitHub</dt>
            <dd>REST issues with number and HTML URL</dd>
          </dl>
        </section>
      )}
      {data && (
        <>
          <div className="issue-split">
            <section className="issue-list">
              <div className="wb-filter">
                <input
                  type="search"
                  placeholder="Filter by ID or title"
                  aria-label="Filter issues"
                  value={query}
                  disabled={!!busy}
                  maxLength={300}
                  onChange={(e) => {
                    search(e.target.value);
                    include(false);
                    choose(undefined);
                  }}
                />
              </div>
              <div role="group" aria-label="Eligible issues">
                {matches.map((i) => (
                  <button
                    key={i.tracker + i.ref}
                    type="button"
                    className="wb-path"
                    aria-pressed={current === i}
                    disabled={!!busy}
                    onClick={() => {
                      if (i !== current) include(false);
                      choose(i);
                    }}
                  >
                    <code>
                      {i.tracker} · {i.ref}
                    </code>
                    <span>{i.title}</span>
                  </button>
                ))}
                {!matches.length && (
                  <p role="status">
                    {data.issues.length ? "No matching issues." : "No eligible open issues."}
                  </p>
                )}
              </div>
            </section>
            <section className="issue-proof" aria-label="Goal preview">
              {current ? (
                <>
                  <strong>Text to add</strong>
                  {live && (
                    <small className="issue-date">
                      Updated <time dateTime={live.updated}>{new Date(live.updated).toLocaleString()}</time>
                    </small>
                  )}
                  <IncludeDescription
                    issue={current}
                    checked={body}
                    disabled={!!busy || stale}
                    choose={include}
                  />
                  <pre tabIndex={0}>{text}</pre>
                  <small>
                    Review for private details. Trace uses added text to estimate scope. Agents receive the
                    goal when you start.
                  </small>
                </>
              ) : (
                <small>Select an issue to preview the text.</small>
              )}
            </section>
          </div>
          <footer className="issue-apply">
            {current && remaining < 0 ? (
              <span role="alert">Over limit by {-remaining}</span>
            ) : (
              <small>
                {linked
                  ? "Already linked to this goal"
                  : full
                    ? "Up to six live issues per task"
                    : stale
                      ? "Refresh required"
                      : current
                        ? remaining.toLocaleString("en-US") + " characters left"
                        : "No selection"}
              </small>
            )}
            <button
              className="wb-primary"
              type="button"
              disabled={!!busy || !current || remaining < 0 || stale || linked || full}
              onClick={() => void add()}
            >
              <ArrowDownToLine />
              Add to goal
            </button>
          </footer>
        </>
      )}
    </Modal>
  );
}
function IncludeDescription({
  issue,
  checked,
  disabled,
  choose,
}: {
  issue: Issue;
  checked: boolean;
  disabled: boolean;
  choose: (next: boolean) => void;
}) {
  if (!issue.description)
    return (
      <small>
        {issue.excluded ? "Description omitted. Check sensitive text, length and format." : "Title only"}
      </small>
    );
  return (
    <label>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => choose(e.target.checked)}
      />{" "}
      Include description
    </label>
  );
}

function QuoteLines({
  text,
  compare,
  original = false,
}: {
  text: string;
  compare: string;
  original?: boolean;
}) {
  const other = compare.split("\n");
  const Mark = original ? "del" : "ins";
  return (
    <pre tabIndex={0}>
      {text.split("\n").map((line, i) => (
        <React.Fragment key={i}>
          {i > 0 ? "\n" : ""}
          {!compare || other[i] === line ? line : <Mark>{line}</Mark>}
        </React.Fragment>
      ))}
    </pre>
  );
}

export function IssueReview({
  client,
  prior,
  goal,
  close,
  replace,
}: {
  client: TraceTransport;
  prior: LinkedIssue;
  goal: string;
  close: () => void;
  replace: (text: string, next: LinkedIssue) => void;
}) {
  const [fresh, show] = React.useState<LiveIssue>();
  const [busy, wait] = React.useState("Checking issue…");
  const [error, fail] = React.useState("");
  const [body, include] = React.useState(false);
  const [revision, refresh] = React.useState(0);
  const active = React.useRef<AbortController | undefined>(undefined);
  React.useEffect(() => {
    const ctrl = new AbortController();
    active.current = ctrl;
    wait("Checking issue…");
    show(undefined);
    fail("");
    include(false);
    (async () => {
      try {
        const result = await client.workspace!(
          "issue-feeds",
          { op: "list", source: prior.receipt.source },
          ctrl.signal,
        );
        if (ctrl.signal.aborted) return;
        const found = result?.issues?.find(
          (i: LiveIssue) => i.tracker === prior.tracker && i.ref === prior.receipt.ref,
        );
        if (!found)
          throw Error("This issue is no longer in the feed. Check the tracker before removing the quote.");
        show(found);
      } catch (e) {
        if (!ctrl.signal.aborted) fail(e instanceof Error ? e.message : "Could not refresh the issue.");
      } finally {
        if (!ctrl.signal.aborted) wait("");
      }
    })();
    return () => ctrl.abort();
  }, [client, prior, revision]);
  const at = issuePosition(goal, prior.text);
  const text = fresh ? issueExcerpt(fresh, body) : "";
  const next = goal.slice(0, at) + text + goal.slice(at + prior.text.length);
  const changed = !!fresh && (text !== prior.text || fresh.version !== prior.receipt.version);
  const ready = !busy && !error && at >= 0 && changed && next.length <= 12000;
  async function update() {
    if (!ready || !fresh || !active.current) return;
    const signal = active.current.signal;
    const receipt = { ...prior.receipt, version: fresh.version };
    wait("Checking issue…");
    try {
      await verifyIssues(client, [receipt], signal);
      if (!signal.aborted) replace(next, { ...prior, receipt, text, updated: fresh.updated, included: body });
    } catch (e) {
      if (!signal.aborted) fail(e instanceof Error ? e.message : "Refresh and review the issue.");
    } finally {
      if (!signal.aborted) wait("");
    }
  }
  return (
    <Modal title="Review linked issue" wide close={close}>
      <div className="issue-source">
        <div>
          <code>
            {prior.tracker} · {prior.receipt.ref}
          </code>
          <small role="status">
            {busy ||
              (error
                ? "Review required"
                : fresh?.version !== prior.receipt.version
                  ? "New revision"
                  : "Current revision")}
          </small>
        </div>
        <button className="btn" type="button" disabled={!!busy} onClick={() => refresh((v) => v + 1)}>
          <RefreshCw />
          Refresh
        </button>
      </div>
      <div className="issue-split issue-compare">
        <section className="issue-proof" aria-label="Current quote">
          <strong>In your draft</strong>
          <small className="issue-date">
            Updated <time dateTime={prior.updated}>{new Date(prior.updated).toLocaleString()}</time>
          </small>
          <small className="issue-original">{prior.included ? "Title and description" : "Title only"}</small>
          <QuoteLines original text={prior.text} compare={text} />
        </section>
        <section className="issue-proof" aria-label="New quote">
          <strong>Replacement</strong>
          {error ? (
            <p role="alert">{error}</p>
          ) : (
            fresh && (
              <>
                <small className="issue-date">
                  Updated <time dateTime={fresh.updated}>{new Date(fresh.updated).toLocaleString()}</time>
                </small>
                <IncludeDescription issue={fresh} checked={body} disabled={!!busy} choose={include} />
                <QuoteLines text={text} compare={prior.text} />
              </>
            )
          )}
        </section>
      </div>
      <footer className="issue-apply">
        {at < 0 ? (
          <span role="alert">Draft edited. Unlink it to keep your text.</span>
        ) : next.length > 12000 ? (
          <span role="alert">Over limit by {next.length - 12000}</span>
        ) : (
          <small>{changed && !error ? "Only this quote will change." : "Your draft is unchanged."}</small>
        )}
        <button type="button" className="wb-primary" disabled={!ready} onClick={() => void update()}>
          <ArrowDownToLine />
          Update quote
        </button>
      </footer>
    </Modal>
  );
}
