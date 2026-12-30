/**
 * Studio's presentational layer.
 *
 * Every component here takes data and callbacks and renders — no fetching, no
 * subscriptions. State lives in the reducer, transport lives in the client.
 *
 * The two components that make this product what it is are EvidenceRail and
 * Spine. Everything else is a competent transcript; those two are the argument.
 */

import * as React from "react";
import { Bug, Paperclip, ListChecks, Waypoints } from "lucide-react";
import type {
  Checkpoint, ContextEntry, ContextSnapshot, EditProposal, PendingApproval,
  PlanStep, RetrievalTrace, SessionMeta,
} from "../protocol";
import type { Block, Notice, ViewState, Turn } from "../view-model";
import { phaseLabel } from "../view-model";
import { contextQuality } from "../context-quality";
import { parseMarkdown, type MdBlock, type MdNode } from "../markdown";
import { activeToken, applyCompletion, matchCommands } from "../composer";
import {
  basename, budgetSegments, diffStat, duration, edgeLabel, parseDiff,
  retrievalSummary, riskColor, score, scoreColor, tokens, truncate,
} from "../format";

// ─── sessions ────────────────────────────────────────────────────────────────

import type { SessionSummary } from "./transport";
export type { SessionSummary } from "./transport";

/**
 * Parallel sessions, stacked at the top of the spine.
 *
 * Sessions and checkpoints are two different axes — which conversation, and
 * when within it — so they share the gutter but not the same run of dots. A
 * rule separates them. Each session is a chip carrying its branch initial, a
 * dot for "running", and a count of files it has changed, because the question
 * you actually have about a background session is "is it working, and has it
 * touched anything yet".
 */
export function SessionSwitcher({ sessions, onSelect, onCreate, onClose }: {
  sessions: SessionSummary[];
  onSelect: (id: string) => void;
  onCreate: () => void;
  onClose: (id: string) => void;
}) {
  if (sessions.length <= 1) {
    return (
      <div className="sessions">
        <button type="button" className="session-add" title="New parallel session" aria-label="New parallel session" onClick={onCreate}>+</button>
        <span className="sessions-rule" />
      </div>
    );
  }
  return (
    <div className="sessions">
      {sessions.map(s => (
        <button
          key={s.id}
          type="button"
          className="session-chip"
          data-active={s.active}
          data-status={s.status}
          aria-current={s.active}
          title={`${s.title}${s.branch ? ` · ${s.branch}` : ""}${s.error ? ` · ${s.error}` : ""}${s.changedFiles ? ` · ${s.changedFiles} changed` : ""}`}
          onClick={() => onSelect(s.id)}
          onAuxClick={e => { if (e.button === 1) onClose(s.id); }}
        >
          <span className="session-mark">{initialOf(s)}</span>
          {s.running && <span className="session-run" aria-label="running" />}
          {s.changedFiles > 0 && <span className="session-count">{s.changedFiles}</span>}
        </button>
      ))}
      <button type="button" className="session-add" title="New parallel session" aria-label="New parallel session" onClick={onCreate}>+</button>
      <span className="sessions-rule" />
    </div>
  );
}

function initialOf(s: SessionSummary): string {
  const source = (s.branch?.replace(/^trace\//, "") || s.title).trim();
  return (source[0] ?? "?").toUpperCase();
}

// ─── spine ───────────────────────────────────────────────────────────────────

export function Spine({ checkpoints, currentTurn, onRewind, children }: {
  checkpoints: Checkpoint[];
  currentTurn: number;
  onRewind: (hash: string) => void;
  /** The session switcher, stacked above the timeline. */
  children?: React.ReactNode;
}) {
  return (
    <nav className="spine" aria-label="Sessions and timeline">
      {children}
      {checkpoints.length === 0 && <span className="spine-sha" aria-hidden="true">—</span>}
      {checkpoints.map((c, i) => (
        <React.Fragment key={c.hash}>
          <button
            type="button"
            className="spine-node"
            data-current={c.turn === currentTurn}
            data-restorable={c.restorable}
            disabled={!c.restorable}
            onClick={() => c.restorable && onRewind(c.hash)}
            title={
              c.restorable
                ? `Rewind to ${c.short} — turn ${c.turn}, ${c.filesTouched} file${c.filesTouched === 1 ? "" : "s"} changed`
                : `${c.short} — turn ${c.turn}, no file changes to undo`
            }
            aria-label={`Turn ${c.turn}, checkpoint ${c.short}${c.restorable ? ", rewind here" : ""}`}
          >
            <span className="spine-sha">{c.short}</span>
            <span className="spine-dot" />
          </button>
          {i < checkpoints.length - 1 && <span className="spine-thread" />}
        </React.Fragment>
      ))}
    </nav>
  );
}

// ─── transcript ──────────────────────────────────────────────────────────────

export function Transcript({ state, onCite, onApprove, onDraft, empty }: {
  empty?: React.ReactNode;
  onDraft: (text: string) => void;
  state: ViewState;
  onCite: (path: string, line: number) => void;
  onApprove: (id: string, decision: "allow" | "always" | "deny") => void;
}) {
  const endRef = React.useRef<HTMLDivElement>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const pinnedToBottom = React.useRef(true);

  // Follow the stream only while the reader is already at the bottom. Yanking
  // someone back down while they are reading history is the single most
  // irritating thing a streaming transcript can do.
  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      pinnedToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  React.useEffect(() => {
    if (pinnedToBottom.current) endRef.current?.scrollIntoView({ block: "end" });
  }, [state.turns, state.approval]);

  return (
    <div className="transcript" ref={scrollRef}>
      {state.turns.length === 0 && (empty ?? <EmptyTranscript meta={state.meta} onDraft={onDraft} />)}
      {state.turns.map(turn => (
        <TurnView key={turn.turn} turn={turn} onCite={onCite} />
      ))}
      {state.phase !== "idle" && state.phase !== "awaiting-approval" && (
        <div className="readout" aria-live="polite">
          <span className="glyph">⟐</span>
          <span>{phaseLabel(state)}</span>
        </div>
      )}
      {state.approval && <ApprovalCard approval={state.approval} onApprove={onApprove} />}
      <div ref={endRef} />
    </div>
  );
}

const STARTERS = [
  ["Map the architecture", "Trace the entry points and key dependencies in this repository. Cite files and line numbers."],
  ["Plan a change", "Propose a step-by-step plan with affected files and tests. Wait for my approval before editing. Goal: "],
  ["Investigate a failure", "Find the root cause of this failure and the smallest test that reproduces it: "],
];

function EmptyTranscript({ meta, onDraft }: { meta: SessionMeta | null; onDraft: (text: string) => void }) {
  return (
    <section className="start">
      <svg width="148" height="52" viewBox="0 0 148 52" fill="none" aria-hidden="true">
        <path d="M6 26H140 M22 26C38 26 38 6 54 6H74C90 6 90 26 106 26 M44 26C60 26 60 46 76 46H118" stroke="currentColor" strokeWidth="1.5"/>
        {[ [6,26],[22,26],[54,6],[76,46],[106,26],[118,46],[140,26] ].map(([cx,cy]) =>
          <circle key={cx} cx={cx} cy={cy} r="4" fill="var(--void)" stroke="currentColor" strokeWidth="1.5"/>)}
        <circle cx="74" cy="26" r="6" fill="currentColor"/>
      </svg>
      <div className="mono">{meta?.branch ?? "Local workspace"} · {meta?.indexedChunks?.toLocaleString() ?? 0} {meta?.indexedChunks === 1 ? "chunk" : "chunks"}</div>
      <h1>Work in {meta ? basename(meta.workspace) : "this workspace"}</h1>
      <p>{meta?.indexedChunks ? "Start with a question or draft a task below." : "No indexed context yet. Run oce index for code search."}</p>
      {STARTERS.map(([label, text], i) => (
        <button type="button" key={label} onClick={() => onDraft(text)}>
          {i === 0 ? <Waypoints/> : i === 1 ? <ListChecks/> : <Bug/>}{label}<span aria-hidden="true">↗</span>
        </button>
      ))}
    </section>
  );
}

function TurnView({ turn, onCite }: { turn: Turn; onCite: (p: string, l: number) => void }) {
  return (
    <article className="turn">
      {turn.prompt && (
        <h2 className="turn-prompt">
          <span className="caret" aria-hidden="true">›</span>
          <span>{turn.prompt}</span>
        </h2>
      )}
      {turn.blocks.map((block, i) => <BlockView key={i} block={block} onCite={onCite} />)}
      {turn.stats && (
        <p className="toolline">
          {turn.stats.steps} step{turn.stats.steps === 1 ? "" : "s"} ·{" "}
          {turn.stats.toolCalls} tool{turn.stats.toolCalls === 1 ? "" : "s"} ·{" "}
          {tokens(turn.stats.usage.inputTokens)}→{tokens(turn.stats.usage.outputTokens)} tok ·{" "}
          {duration(turn.stats.durationMs)}
        </p>
      )}
    </article>
  );
}

function BlockView({ block, onCite }: { block: Block; onCite: (p: string, l: number) => void }) {
  switch (block.kind) {
    case "text": return <Answer text={block.text} onCite={onCite} />;
    case "retrieval": return <RetrievalReadout trace={block.trace} />;
    case "tool": return <ToolLine block={block} />;
    case "edit": return <EditSummary edit={block.edit} />;
    case "subagent": return <SubagentBlock block={block} onCite={onCite} />;
  }
}

/**
 * A delegation, with the child's own work nested inside.
 *
 * Open while it runs — a sub-agent working in silence for minutes is the thing
 * people complain about — and collapsed once it finishes, because by then the
 * report is what matters and the search it did to get there is detail.
 */
function SubagentBlock({ block, onCite }: {
  block: Extract<Block, { kind: "subagent" }>;
  onCite: (p: string, l: number) => void;
}) {
  const running = !block.done;
  const [open, setOpen] = React.useState(true);
  React.useEffect(() => { if (block.done) setOpen(false); }, [block.done]);

  const tools = block.blocks.filter(b => b.kind === "tool").length;
  return (
    <section className="subagent" data-running={running}>
      <button
        type="button"
        className="subagent-head"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
      >
        <span className="glyph" aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span className="subagent-label">sub-agent</span>
        <span className="subagent-task">{truncate(block.task, 68)}</span>
        <span className="subagent-meta">
          {running
            ? "working…"
            : `${tools} tool${tools === 1 ? "" : "s"} · ${duration(block.done!.ms)}${block.done!.ok ? "" : " · failed"}`}
        </span>
      </button>
      {open && (
        <div className="subagent-body">
          {block.blocks.length === 0 && <p className="empty">Starting…</p>}
          {block.blocks.map((child, i) => <BlockView key={i} block={child} onCite={onCite} />)}
        </div>
      )}
    </section>
  );
}

export function RetrievalReadout({ trace }: { trace: RetrievalTrace }) {
  return (
    <div className="readout">
      <span className="glyph" aria-hidden="true">⟐</span>
      <span>{retrievalSummary(trace.chunks, trace.graphAdded, trace.durationMs)}</span>
      {trace.searchMode === "keyword-only" && (
        <span className="degraded" title="Matched by keyword only. Semantic ranking needs an embedding provider.">
          keyword-only
        </span>
      )}
      {trace.droppedChunks > 0 && (
        <span title={`${trace.droppedChunks} results did not fit the context budget`}>
          −{trace.droppedChunks} dropped
        </span>
      )}
    </div>
  );
}

function ToolLine({ block }: { block: Extract<Block, { kind: "tool" }> }) {
  const pending = block.ok === undefined;
  return (
    <div className="toolline">
      <span className={pending ? "" : block.ok ? "ok" : "fail"} aria-hidden="true">
        {pending ? "◦" : block.ok ? "✓" : "✗"}
      </span>
      <span>{block.name}</span>
      {block.ms !== undefined && <span>{duration(block.ms)}</span>}
      {block.chars !== undefined && <span>{block.chars.toLocaleString()} chars</span>}
    </div>
  );
}

function EditSummary({ edit }: { edit: EditProposal }) {
  const { added, removed } = diffStat(edit.diff);
  return (
    <div className="toolline">
      <span className="ok" aria-hidden="true">±</span>
      <span>{edit.path}</span>
      <span className="ok">+{added}</span>
      <span className="fail">−{removed}</span>
    </div>
  );
}

// ─── answer rendering ────────────────────────────────────────────────────────

export function Answer({ text, onCite }: { text: string; onCite: (p: string, l: number) => void }) {
  const blocks = React.useMemo(() => parseMarkdown(text), [text]);
  return <div className="answer">{blocks.map((b, i) => <MdBlockView key={i} block={b} onCite={onCite} />)}</div>;
}

function MdBlockView({ block, onCite }: { block: MdBlock; onCite: (p: string, l: number) => void }) {
  switch (block.kind) {
    case "heading":
      return <h3><Inline nodes={block.nodes} onCite={onCite} /></h3>;
    case "list":
      return (
        <ul style={{ margin: "var(--s2) 0", paddingLeft: "var(--s4)" }}>
          {block.items.map((nodes, i) => <li key={i}><Inline nodes={nodes} onCite={onCite} /></li>)}
        </ul>
      );
    case "fence":
      return (
        <pre>
          {block.path && <div className="toolline" style={{ marginBottom: 4 }}>{block.path}</div>}
          <code>{block.code}</code>
        </pre>
      );
    case "paragraph":
      return <p style={{ margin: "var(--s2) 0" }}><Inline nodes={block.nodes} onCite={onCite} /></p>;
  }
}

function Inline({ nodes, onCite }: { nodes: MdNode[]; onCite: (p: string, l: number) => void }) {
  return (
    <>
      {nodes.map((node, i) => {
        if (node.kind === "strong") return <strong key={i}>{node.text}</strong>;
        if (node.kind === "text") return <React.Fragment key={i}>{node.text}</React.Fragment>;
        // Inline code that looks like `path:line` becomes a jump to the file.
        const cite = /^([\w./-]+\.\w{1,5}):(\d+)/.exec(node.text);
        if (!cite) return <code key={i}>{node.text}</code>;
        return (
          <code
            key={i}
            role="button"
            tabIndex={0}
            style={{ cursor: "pointer" }}
            onClick={() => onCite(cite[1], Number(cite[2]))}
            onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onCite(cite[1], Number(cite[2])); } }}
          >
            {node.text}
          </code>
        );
      })}
    </>
  );
}

// ─── approvals ───────────────────────────────────────────────────────────────

export function ApprovalCard({ approval, onApprove }: {
  approval: PendingApproval;
  onApprove: (id: string, decision: "allow" | "always" | "deny") => void;
}) {
  const lines = React.useMemo(() => parseDiff(approval.preview), [approval.preview]);
  const allowRef = React.useRef<HTMLButtonElement>(null);

  // The agent is blocked until this is answered, so the primary action takes
  // focus — y/a/n also work, wired at the app level.
  React.useEffect(() => { allowRef.current?.focus(); }, [approval.id]);

  return (
    <section className="patch" aria-label={`Approve: ${approval.title}`}>
      <header className="patch-head">
        <span>{approval.title}</span>
        <span className="patch-risk">
          {approval.callers !== undefined && approval.callers > 0 && (
            <span title="Indexed references to this file">{approval.callers} caller{approval.callers === 1 ? "" : "s"}</span>
          )}
          <span>risk {approval.risk.toFixed(2)}</span>
          <span className="bar"><i style={{ width: `${approval.risk * 100}%`, background: riskColor(approval.risk) }} /></span>
        </span>
      </header>
      <div className="patch-body">
        {lines.map((line, i) => <div key={i} className={line.kind}>{line.text || " "}</div>)}
      </div>
      <footer className="patch-ask">
        <span>Apply this {approval.kind === "shell" ? "command" : "change"}?</span>
        <button ref={allowRef} type="button" className="btn" data-variant="primary" onClick={() => onApprove(approval.id, "allow")}>
          Yes <kbd>y</kbd>
        </button>
        {!approval.onceOnly && <button type="button" className="btn" onClick={() => onApprove(approval.id, "always")}>
          Always <kbd>a</kbd>
        </button>}
        <button type="button" className="btn" data-variant="danger" onClick={() => onApprove(approval.id, "deny")}>
          No <kbd>n</kbd>
        </button>
      </footer>
    </section>
  );
}

// ─── evidence rail ───────────────────────────────────────────────────────────

export function EvidenceRail({ open, context, beforeTurn, entries, plan, onContext, onCite, onEditPlan, onDismiss, children, prompt }: {
  prompt?: string;
  children?: React.ReactNode;
  beforeTurn?: ContextSnapshot | null;
  onEditPlan?: () => void;
  onDismiss?: () => void;
  /** Narrow viewports collapse the rail; this opens it as an overlay. */
  open?: boolean;
  context: ContextSnapshot | null;
  entries: ContextEntry[];
  plan: PlanStep[];
  onContext: (action: "pin" | "unpin" | "evict" | "restore", id: string) => void;
  onCite: (path: string, line: number) => void;
}) {
  const segments = budgetSegments(context);
  const quality = React.useMemo(()=>contextQuality(entries,prompt??""),[entries,prompt]);
  const percent = context && context.windowTokens
    ? Math.min(100, Math.round((context.usedTokens / context.windowTokens) * 100))
    : 0;

  return (
    <aside className="rail" data-open={open ? "true" : "false"} aria-label="Context">
      <header className="rail-title">Evidence
        {onDismiss && <button type="button" className="btn rail-toggle" onClick={onDismiss}>Close</button>}
      </header>
      <div className="rail-section">
        <div className="label">
          <span>context</span>
          <span className="num">{context ? percent + "% of " + tokens(context.windowTokens) : "Awaiting first turn"}</span>
        </div>
        <div
          className="budget"
          role="img"
          aria-label={`Context window ${percent} percent full`}
          title={segments.map(s => `${s.bucket} ${tokens(s.tokens)}`).join(" · ")}
        >
          {segments.map(s => (
            <i key={s.bucket} style={{ width: `${s.percent}%`, background: s.color }} />
          ))}
        </div>
        <div className="legend">
          {segments.map(s => (
            <span key={s.bucket}>
              <i className="sw" style={{ background: s.color }} />
              {s.bucket} {tokens(s.tokens)}
            </span>
          ))}
          {!segments.length && <span>nothing retrieved yet</span>}
        </div>
      </div>

      {!!(quality.files || quality.requested) && <details className="rail-quality">
        <summary>Context quality <span>{quality.missing.length?quality.missing.length+" missing":quality.uniqueness!==null?quality.uniqueness+"% unique lines":quality.files+" sources"}</span></summary>
        {!!quality.requested&&<p>{quality.matched}/{quality.requested} mentioned files in the active ledger</p>}
        {quality.missing.map(file=><p key={file}>Missing · {file}</p>)}
        {quality.meanRelevance!==null&&<p>Mean retrieval score · {score(quality.meanRelevance)}</p>}
        {!!quality.total&&<p>{quality.repeated} of {quality.total} retrieved lines repeat a file and line number. Contents can change across turns.</p>}
        {quality.overlaps.map(file=><button type="button" className="wb-path" key={file} onClick={()=>onCite(file,1)}>{file}</button>)}
      </details>}
      {context && beforeTurn && <ContextChanges current={context} before={beforeTurn}/>}
      {plan.length > 0 && (
        <div className="rail-section">
          <div className="label"><span>Plan · {plan.filter(s => s.status === "completed").length}/{plan.length}</span>
            {onEditPlan && <button className="btn" type="button" onClick={onEditPlan}>Revise in composer</button>}
          </div>
          <div className="plan">
            {plan.map((step, i) => (
              <div key={i} className="plan-step" data-status={step.status}>
                <span className="glyph" aria-hidden="true">
                  {step.status === "completed" ? "✔" : step.status === "in_progress" ? "▸" : "○"}
                </span>
                <span>{step.step}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="rail-scroll">
        <div className="label" style={{ marginBottom: "var(--s2)" }}>
          <span>in the window now</span>
          <span className="num">{entries.filter(e => !e.evicted).length}</span>
        </div>
        {entries.length === 0 && (children ?? (
          <p className="empty">
            Search results appear here in ranked order. Pin a source to keep it across turns.
          </p>
        ))}
        {entries.map(entry => (
          <ChunkRow key={entry.id} entry={entry} onContext={onContext} onCite={onCite} />
        ))}
      </div>

      <div className="rail-section" style={{ borderBottom: 0, borderTop: "1px solid var(--edge)" }}>
        <div className="legend"><span>◆ pinned · ✕ evict · select to cite</span></div>
      </div>
    </aside>
  );
}

function ChunkRow({ entry, onContext, onCite }: {
  entry: ContextEntry;
  onContext: (action: "pin" | "unpin" | "evict" | "restore", id: string) => void;
  onCite: (path: string, line: number) => void;
}) {
  const startLine = Number(entry.lines?.split("-")[0] ?? 0);
  const hasScore = typeof entry.score === "number";
  const color = hasScore ? scoreColor(entry.score!) : "var(--ink4)";

  return (
    <>
      <div className="chunk" data-evicted={entry.evicted} data-pinned={entry.pinned}>
        <span className="chunk-score" style={{ color }}>{hasScore ? score(entry.score!) : "—"}</span>
        <span className="chunk-meter" aria-hidden="true">
          <i style={{ width: `${Math.round((entry.score ?? 0) * 100)}%`, background: color }} />
        </span>
        <button
          type="button"
          className="chunk-path"
          title={`${entry.label}${entry.lines ? `:${entry.lines}` : ""} · ${tokens(entry.tokens)} tokens${entry.via ? ` · via ${entry.via}` : ""}`}
          onClick={() => onCite(entry.label, startLine)}
        >
          {basename(entry.label)}
          {entry.lines && <span className="lines">:{entry.lines}</span>}
        </button>
        <span className="chunk-actions">
          <button
            type="button"
            className="icon-btn"
            data-active={entry.pinned}
            aria-label={entry.pinned ? `Unpin ${entry.label}` : `Pin ${entry.label}`}
            title={entry.pinned ? "Unpin — stops surviving compaction" : "Pin — survives compaction"}
            onClick={() => onContext(entry.pinned ? "unpin" : "pin", entry.id)}
          >
            ◆
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={entry.evicted ? `Restore ${entry.label}` : `Evict ${entry.label}`}
            title={entry.evicted ? "Restore to the context window" : "Evict — removes it from the model's next request"}
            onClick={() => onContext(entry.evicted ? "restore" : "evict", entry.id)}
          >
            {entry.evicted ? "↺" : "✕"}
          </button>
        </span>
      </div>
      <div className="provenance mono">{entry.evicted ? "Excluded" : entry.pinned ? "Pinned" : entry.via ?? entry.bucket} · {tokens(entry.tokens)} tokens</div>
      {entry.edges?.length ? (
        <div className="edge-chip" title="Why this chunk was pulled in">
          {edgeLabel(entry.edges[0])}
        </div>
      ) : null}
    </>
  );
}

// ─── composer + status ───────────────────────────────────────────────────────

export function Composer({ attach, disabled, onSubmit, onInterrupt, running, onLookupFiles, value, setValue }: {
  value: string;
  setValue: (value: string) => void;
  disabled: boolean;
  running: boolean;
  attach?: (files:File[])=>void;
  onSubmit: (text: string) => void;
  onInterrupt: () => void;
  /** Ranked indexed paths for the `@` menu. */
  onLookupFiles: (query: string) => Promise<string[]>;
}) {
  const listId = React.useId();
  const [focused, setFocused] = React.useState(false);
  const [caret, setCaret] = React.useState(0);
  const [options, setOptions] = React.useState<{ value: string; hint?: string }[]>([]);
  const [highlight, setHighlight] = React.useState(0);
  const ref = React.useRef<HTMLTextAreaElement>(null);

  const token = React.useMemo(() => activeToken(value, caret), [value, caret]);

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.3)}px`;
  }, [value]);

  // Menu contents follow the token under the caret. File lookup is async and
  // can land out of order, so a stale response is discarded rather than
  // flashing the wrong list.
  React.useEffect(() => {
    let live = true;
    if (!token || !focused) { setOptions([]); return; }
    setHighlight(0);
    if (token.trigger === "/") {
      setOptions(matchCommands(token.query).map(c => ({ value: c.name, hint: c.summary })));
      return;
    }
    setOptions([]);
    void onLookupFiles(token.query).then(files => {
      if (live) setOptions(files.slice(0, 8).map(f => ({ value: f })));
    }).catch(() => { if (live) setOptions([]); });
    return () => { live = false; };
  }, [token, onLookupFiles, focused]);

  const sync = (el: HTMLTextAreaElement) => {
    setValue(el.value);
    setCaret(el.selectionStart ?? el.value.length);
  };

  // Return focus from the list now. Position the caret as soon as React
  // commits the text, before the user can move on to another control.
  const completion = React.useRef<ReturnType<typeof applyCompletion> | null>(null);
  React.useLayoutEffect(() => {
    const next = completion.current;
    if (!next) return;
    completion.current = null;
    const field = ref.current;
    if (field && field.ownerDocument.activeElement === field && field.value === next.text)
      field.setSelectionRange(next.caret, next.caret);
  });

  const accept = (choice: string) => {
    if (!token) return;
    const next = applyCompletion(value, token, choice);
    ref.current?.focus();
    completion.current = next;
    setValue(next.text);
    setCaret(next.caret);
    setOptions([]);
  };

  const submit = () => {
    const text = value.trim();
    if (!text || disabled) return;
    setValue("");
    setOptions([]);
    onSubmit(text);
  };

  const open = focused && options.length > 0 && !!token;
  const activeId = open ? listId + "-" + highlight : undefined;
  React.useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const leave = (next: EventTarget | null) => {
    if (next && (next === ref.current || next === document.getElementById(listId))) return;
    setFocused(false);
    setOptions([]);
  };
  const navigate = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const count = options.length;
      setHighlight(h => (h + count + (e.key === "ArrowDown" ? 1 : -1)) % count);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      ref.current?.focus();
      setOptions([]);
      return true;
    }
    return false;
  };

  return (
    <div className="composer-wrap">
      {open && (
        <ul id={listId} className="completions" role="listbox" tabIndex={0}
          aria-label={token!.trigger === "@" ? "Files" : "Commands"}
          aria-activedescendant={activeId}
          onBlur={e => leave(e.relatedTarget)}
          onKeyDown={e => {
            if (navigate(e)) return;
            if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); ref.current?.focus(); return; }
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              accept(options[highlight].value);
            }
          }}>
          {options.map((option, i) => (
            <li
              key={option.value}
              id={listId + "-" + i}
              role="option"
              aria-selected={i === highlight}
              data-selected={i === highlight}
              onMouseDown={e => e.preventDefault()}
              onClick={() => accept(option.value)}
              onMouseEnter={() => setHighlight(i)}
            >
              <span className="completion-value">{token!.trigger}{option.value}</span>
              {option.hint && <span className="completion-hint">{option.hint}</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="composer"
        onDragOver={e=>{if(attach && e.dataTransfer.types.includes("Files"))e.preventDefault();}}
        onDrop={e=>{if(attach && e.dataTransfer.files.length){e.preventDefault();if(!disabled)attach(Array.from(e.dataTransfer.files));}}}
        onPaste={e=>{if(attach && e.clipboardData.files.length){e.preventDefault();if(!disabled)attach(Array.from(e.clipboardData.files));}}}>
        {attach?<button className="wb-icon ref-clip" type="button" aria-label="Attach reference files" title="Attach reference files" disabled={disabled} onClick={()=>attach([])}><Paperclip/></button>:<span className="caret" aria-hidden="true">›</span>}
        <textarea
          ref={ref}
          rows={1}
          value={value}
          placeholder={running ? "Running — Esc interrupts" : "Ask, or @file, !shell, /command"}
          aria-label="Message"
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-activedescendant={activeId}
          onFocus={() => setFocused(true)}
          onChange={e => sync(e.currentTarget)}
          onKeyUp={e => setCaret(e.currentTarget.selectionStart ?? 0)}
          onClick={e => setCaret(e.currentTarget.selectionStart ?? 0)}
          onBlur={e => leave(e.relatedTarget)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (open) {
              // While the menu is up it owns the arrows, Tab, and Enter —
              // otherwise Enter would send a half-typed mention.
              if (navigate(e)) return;
              if (e.key === "Tab") {
                e.preventDefault();
                if (e.shiftKey) document.getElementById(listId)?.focus();
                else accept(options[highlight].value);
                return;
              }
              // Enter still submits when the highlighted entry is already what
              // was typed — otherwise every complete command needs two presses.
              if (e.key === "Enter" && options[highlight].value !== token!.query) {
                e.preventDefault();
                accept(options[highlight].value);
                return;
              }
            }
            // Enter sends; Shift+Enter is a newline. Reversing these is a
            // reliable way to make a chat feel wrong.
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
          }}
        />
        {running
          ? <button type="button" className="btn" onClick={onInterrupt}>Stop <kbd>esc</kbd></button>
          : <button type="button" className="btn" data-variant="primary" disabled={disabled || !value.trim()} onClick={submit}>Send</button>}
      </div>
    </div>
  );
}

export function StatusBar({ state, awaitingAgent, onCycleMode, onOpenPalette, onToggleRail }: {
  awaitingAgent?: boolean;
  state: ViewState;
  onCycleMode: () => void;
  onOpenPalette: () => void;
  onToggleRail: () => void;
}) {
  const meta = state.meta;
  const checkpoint = state.checkpoints[state.checkpoints.length - 1];
  return (
    <footer className="statusbar">
      <span>{awaitingAgent ? "Search only" : meta ? `${meta.provider}/${meta.model}` : "connecting…"}</span>
      <span>
        <b>{tokens(state.usage.inputTokens)}</b> in · <b>{tokens(state.usage.outputTokens)}</b> out
      </span>
      {meta && (
        <span title={meta.searchMode === "hybrid" ? "Semantic + keyword ranking" : "Matched by keyword only. Semantic ranking needs an embedding provider."}>
          <b>{meta.indexedChunks.toLocaleString()}</b> {meta.indexedChunks === 1 ? "chunk" : "chunks"} · {meta.searchMode}
        </span>
      )}
      {meta?.branch && (
        <span title={`This session works in ${meta.workspace}`}>
          <b>{meta.branch}</b>
        </span>
      )}
      <button type="button" className="mode-btn" onClick={onCycleMode} title="Cycle approval mode">
        {meta?.mode ?? "suggest"}
      </button>
      <span className="spacer" />
      {/* Below the breakpoint the rail is hidden, and it is the whole point of
          this product — it needs a visible way back, not just a palette entry. */}
      <button type="button" className="mode-btn rail-toggle" onClick={onToggleRail} title="Show the evidence rail">
        context{state.context ? ` ${state.context.entries.filter(e => !e.evicted).length}` : ""}
      </button>
      <button type="button" className="mode-btn" onClick={onOpenPalette}>⌘K</button>
      {meta?.auditing && checkpoint && <span className="audit" title="Tamper-evident audit chain">audit ✓ {checkpoint.short}</span>}
      <span className={state.connected ? "live" : "offline"}>
        {state.connected ? "live" : "reconnecting…"}
      </span>
    </footer>
  );
}

export interface SessionReview {
  impact?: import("../intelligence").ChangeImpact;
  revision?: string;
  commands?: string[];
  canLand?: boolean;
  behind?: boolean;
  verification?: {
    checks: { name: string; passed: boolean; output: string; duration: number }[];
    passed: boolean;
    stale: boolean;
  };
  files: string[];
  untracked: string[];
  diff: string;
  stat: { files: number; added: number; removed: number };
}

/**
 * What a parallel session changed, before it lands.
 *
 * Parallel sessions are only half a feature without this: work isolated in a
 * worktree has to be reviewable and mergeable, or it is stranded. The diff is
 * read-only on purpose — landing is one decision about the whole session, and
 * a per-hunk staging UI here would duplicate what git already does better.
 */
export function ReviewPanel({ title, review, busy, onLand, onClose, checking, onVerify, onRefresh, error, publish, annotate, revert, peer, needsRefresh }: {
  needsRefresh?: boolean;
  peer?:()=>void;
  revert?:(index:number)=>void;
  publish?:()=>void; annotate?:(line:string)=>void;
  checking: boolean;
  onVerify: () => void;
  onRefresh: () => void;
  error: string;
  title: string;
  review: SessionReview | null;
  busy: boolean;
  onLand: () => void;
  onClose: () => void;
}) {
  const dialogRef = React.useRef<HTMLDialogElement>(null);
  const [limit, setLimit] = React.useState(600);
  const lines = React.useMemo(() => (review ? parseDiff(review.diff, limit) : []), [review, limit]);
  const [split, compare] = React.useState(false);
  const result = review?.verification;
  const locked = checking || busy;
  const dismiss = () => { if (!locked) onClose(); };

  React.useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const empty = review && !review.files.length && !review.untracked.length;

  return (
    <dialog ref={dialogRef} className="review-backdrop" onCancel={e => { if (locked) e.preventDefault(); }} onClose={onClose} onClick={e => { if (e.target === dialogRef.current) dismiss(); }}>
      <section className="review" onClick={e => e.stopPropagation()} aria-label={`Review ${title}`}>
        <header className="review-head">
          <span className="review-title">{title}</span>
          {review && (
            <span className="review-stat">
              {review.stat.files} file{review.stat.files === 1 ? "" : "s"}
              {" · "}<span className="ok">+{review.stat.added}</span>
              {" "}<span className="fail">−{review.stat.removed}</span>
            </span>
          )}
          <button className="btn split-toggle" aria-pressed={split} onClick={() => compare(v => !v)}>{split ? "Inline" : "Split"}</button>
          <button type="button" className="icon-btn" aria-label="Close" disabled={locked} onClick={dismiss}>✕</button>
        </header>

        {(review?.revision || needsRefresh) && review && <section className="checks" aria-label="Verification">
          <div className="check-head">
            <strong aria-live="polite">{needsRefresh ? "Review out of date" : checking ? "Checking…" : result?.stale ? "Changed during checks" :
              result ? result.passed ? "Checks passed" : "Checks failed" : "Not checked"}</strong>
            {peer&&<button className="btn" disabled={locked} onClick={peer}>Peer review</button>}
            {publish&&review.canLand&&result?.passed&&<button className="btn" disabled={locked} onClick={publish}>Open draft PR</button>}
            <button className="btn" disabled={locked} onClick={onRefresh}>Refresh</button>
            {!needsRefresh && <button className="btn" disabled={locked} onClick={onVerify}>Run checks</button>}
          </div>
          {needsRefresh ? <p role="alert" className="landing-warning">{error}</p> : <>
          {review.impact && review.files.length > 0 && <details className="review-impact">
            <summary>Impact · {review.impact.callers.length} referencing {review.impact.callers.length === 1 ? "file" : "files"} · {review.impact.tests.length} candidate {review.impact.tests.length === 1 ? "test" : "tests"}</summary>
            <p>Analyzed {review.impact.analyzed} of {review.files.length} changed files using the index. Matches do not prove coverage.</p>
            {review.impact.tests.map(t => <p key={t.path}>{t.path} · {t.via}</p>)}
            {!!review.impact.callers.length && <p>Referenced by {review.impact.callers.join(", ")}</p>}
            {!!review.impact.dependencies.length && <p>Depends on {review.impact.dependencies.join(", ")}</p>}
          </details>}
          {!result || checking ? <p className="mono">{["git diff --check", ...review.commands ?? []].join(" · ")}</p> :
            [...result.checks].sort((a, b) => Number(a.passed) - Number(b.passed)).map((check, i) => (
            <details key={check.name + ":" + i} open={!check.passed && i === 0}>
              <summary data-passed={check.passed}>{check.passed ? "✓" : "×"} {check.name} · {duration(check.duration)}</summary>
              <pre>{check.output}</pre>
            </details>))}
          {!review.commands?.length && <p>Git checks only. Start Trace with --check "npm test" to require tests.</p>}
          {review.behind && <p>Update this branch with the target branch before landing.</p>}
          {error && <p role="alert">{error}</p>}
          </>}
        </section>}
        <div className="review-body">
          {!review && <p className="empty">Reading the worktree…</p>}
          {empty && <p className="empty">This session has not changed anything yet.</p>}
          {review?.untracked.length ? (
            <p className="toolline" style={{ padding: "var(--s2) var(--s3)" }}>
              new: {review.untracked.join(", ")}
            </p>
          ) : null}
          {split ? <SplitDiff lines={lines}/> : lines.map((line, i) => <div key={i} className={line.kind}>{revert && review?.canLand && line.text.startsWith("@@ ") && <button className="btn" disabled={locked} onClick={()=>revert(i)}>Revert hunk</button>}{annotate && (line.kind==="add"||line.kind==="rem")&&<button type="button" className="desk-comment" aria-label={"Comment on diff line "+(i+1)} disabled={locked} onClick={()=>annotate([...lines.slice(0,i)].reverse().find(l=>l.text.startsWith("+++ "))?.text+"\n"+line.text)}>+</button>}{line.text || " "}</div>)}
          {review && review.diff.split("\n").length > limit &&
            <button type="button" className="btn" onClick={() => setLimit(n => n + 600)}>Show more lines</button>}
        </div>

        <footer className="review-foot">
          <span className="empty" style={{ padding: 0 }}>
            {needsRefresh ? "Refresh to see the current diff." : review?.canLand === false ? "Review only" : "Landing commits all changes, merges the branch and closes the session."}
          </span>
          <button type="button" className="btn" disabled={locked} onClick={dismiss}>Close</button>
          {review && review.canLand !== false && <button type="button" className="btn" data-variant="primary" disabled={locked || !!empty || !!error || (!!review.revision && !result?.passed)} onClick={onLand}>
            {busy ? "Landing…" : "Land changes"}
          </button>}
        </footer>
      </section>
    </dialog>
  );
}

export function Notices({ notices, onDismiss }: { notices: Notice[]; onDismiss: (id: number) => void }) {
  if (!notices.length) return null;
  return (
    <div className="notices" role="status" aria-live="polite">
      {notices.map(n => (
        <div key={n.id} className="notice" data-level={n.level}>
          <span>{n.message}</span>
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => onDismiss(n.id)}>✕</button>
        </div>
      ))}
    </div>
  );
}

function SplitDiff({ lines }: { lines: ReturnType<typeof parseDiff> }) {
  const rows: React.ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (line.kind !== "rem" && line.kind !== "add") {
      if (line.kind === "ctx" && line.text.startsWith(" ")) {
        rows.push(<div className="wb-split" key={i}><div>{line.text}</div><div>{line.text}</div></div>);
      } else rows.push(<div className={line.kind} key={i}>{line.text}</div>);
      i++;
      continue;
    }
    const removed = [], added = [];
    while (lines[i]?.kind === "rem") removed.push(lines[i++].text);
    while (lines[i]?.kind === "add") added.push(lines[i++].text);
    for (let j = 0; j < Math.max(removed.length, added.length); j++) {
      rows.push(<div key={i + "-" + j} className="wb-split">
        <div className={removed[j] ? "rem" : ""}>{removed[j]}</div>
        <div className={added[j] ? "add" : ""}>{added[j]}</div>
      </div>);
    }
  }
  return <>{rows}</>;
}

function ContextChanges({ before, current }: { before: ContextSnapshot; current: ContextSnapshot }) {
  const labels = (snapshot: ContextSnapshot) => new Set(snapshot.entries.filter(e => !e.evicted)
    .map(e => e.lines ? e.label + ":" + e.lines : e.label));
  const prev = labels(before), now = labels(current);
  const added = [...now].filter(label => !prev.has(label));
  const dropped = [...prev].filter(label => !now.has(label));
  const change = current.usedTokens - before.usedTokens;
  if (!added.length && !dropped.length && !change) return null;
  return <details className="rail-section context-delta"><summary>
    This turn · {change > 0 ? "+" : ""}{change.toLocaleString()} tokens
  </summary>
    <span>{added.length} sources added · {dropped.length} removed</span>
    {added.map(label => <div key={label}>+ {label}</div>)}
    {dropped.map(label => <div key={label}>− {label}</div>)}
  </details>;
}
