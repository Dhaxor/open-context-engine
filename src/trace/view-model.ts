/**
 * The view model — a pure fold over the TraceEvent stream, shared by every
 * renderer.
 *
 * Studio (browser) and the TUI (terminal) both reduce with this. That is what
 * keeps them from drifting: turn grouping, streamed-text coalescing, the
 * approval lifecycle, and reconnect behaviour are decided once, in one place,
 * and a discrepancy between the two surfaces would have to be a rendering bug
 * rather than a logic one.
 *
 * Free of React and of the DOM on purpose. The whole contract is
 * `(state, event) => state`, so all of the above is testable in Node — a UI bug
 * here is a failing assertion, not something you have to notice by eye.
 */

import type {
  Checkpoint, ContextSnapshot, EditProposal, PendingApproval, PlanStep, RetrievalTrace,
  RunPhase, RunStats, SessionMeta, TokenUsage, TraceEnvelope, TraceEvent,
} from "./protocol";

export type Block =
  | { kind: "text"; text: string }
  | { kind: "retrieval"; trace: RetrievalTrace }
  /** `args` is what makes a collapsed tool line self-describing (which file,
   *  which query, which command); `result` arrives only for direct `!` shell. */
  | { kind: "tool"; id: string; name: string; args?: Record<string, unknown>; ok?: boolean; ms?: number; chars?: number; result?: string }
  | { kind: "edit"; edit: EditProposal }
  /** A delegation, with the child's own activity nested inside it. */
  | {
    kind: "subagent";
    id: string;
    task: string;
    blocks: Block[];
    done?: { ok: boolean; chars: number; ms: number };
  };

export interface TurnMark {
  at: number;
  after: number;
  kind:"decision"|"repair"|"action";
  title:string;
  detail:string;
  failed?:true;
}
export interface Turn {
  turn: number;
  began?: number;
  recorded?: number[];
  marks?: TurnMark[];
  replayed?: true;
  prompt: string;
  blocks: Block[];
  stats?: RunStats;
  checkpoint?: Checkpoint;
}

export interface Notice {
  id: number;
  level: "info" | "warn" | "error";
  message: string;
}

export interface ViewState {
  meta: SessionMeta | null;
  phase: RunPhase;
  phaseDetail: string;
  turns: Turn[];
  context: ContextSnapshot | null;
  beforeTurn?: ContextSnapshot | null;
  checkpoints: Checkpoint[];
  plan: PlanStep[];
  approval: PendingApproval | null;
  notices: Notice[];
  usage: TokenUsage;
  /** Last seq applied — the cursor a reconnect resumes from. */
  cursor: number;
  connected: boolean;
}

export const initialState: ViewState = {
  meta: null,
  phase: "idle",
  phaseDetail: "",
  turns: [],
  context: null,
  checkpoints: [],
  plan: [],
  approval: null,
  notices: [],
  usage: { inputTokens: 0, outputTokens: 0 },
  // -1, not 0: the session snapshot a fresh subscriber receives is numbered 0,
  // and starting at 0 would make the dedupe guard drop it.
  cursor: -1,
  connected: false,
};

export type ViewAction =
  | { type: "event"; envelope: TraceEnvelope }
  | { type: "connection"; connected: boolean }
  | { type: "dismiss-notice"; id: number }
  /** Now viewing a different session. Everything is per-session, including the
   *  cursor — carrying any of it across would splice two conversations. */
  | { type: "switch-session" }
  /** A client-side problem (a failed POST). Kept off the event path so it
   *  cannot disturb the cursor the stream depends on. */
  | { type: "local-error"; message: string }
  /** A client-side confirmation ("Remembered."), same path as local-error. */
  | { type: "local-info"; message: string };

let localNoticeId = -1;

export function reduce(state: ViewState, action: ViewAction): ViewState {
  if (action.type === "switch-session") return { ...initialState, connected: state.connected };
  if (action.type === "connection") return { ...state, connected: action.connected };
  if (action.type === "dismiss-notice") {
    return { ...state, notices: state.notices.filter(n => n.id !== action.id) };
  }
  if (action.type === "local-error") {
    return pushNotice(state, localNoticeId--, "error", action.message);
  }
  if (action.type === "local-info") {
    return pushNotice(state, localNoticeId--, "info", action.message);
  }

  const { envelope } = action;
  if(envelope.seq===0&&envelope.presentation&&envelope.event.type==="session"){
    const next={...initialState,connected:state.connected,meta:envelope.event.meta,cursor:0};
    return envelope.presentation==="partial"
      ? pushNotice(next,localNoticeId--,"warn","Partial history. Studio could only restore recent activity. Review the checkout before repeating any work.")
      : next;
  }
  // Replay can overlap what we already applied; events are idempotent by seq,
  // so dropping the duplicates is simpler and safer than deduping downstream.
  if (envelope.seq <= state.cursor) return state;
  const next = envelope.agentId
    ? applyNested(state, envelope.event, envelope.agentId)
    : applyEvent(state, envelope.event, envelope.seq);
  const stamped=envelope.agentId ? next : recordMoment(state,next,envelope);
  return { ...stamped, cursor: envelope.seq };
}

// Keep the chronological index separate from the transcript. A plan or a
// permission decision must never become another executable tool call. Keep
// neither command arguments nor a second copy of the approval's raw diff.
function recordMoment(old:ViewState,next:ViewState,{event,ts,replayed}:TraceEnvelope) {
  const turn=next.turns.at(-1);
  if (!turn) return next;
  if (event.type==="turn_start")return mapLastTurn(next,t=>replayed?{...t,replayed:true}:{...t,began:Date.parse(ts)});
  if (replayed) return next;
  if (turn.blocks.length>(old.turns.at(-1)?.blocks.length??0)) {
    return mapLastTurn(next,t=>({...t,recorded:[...(t.recorded??[]),Date.parse(ts)]}));
  }
  if (turn.checkpoint || turn.replayed) return next;
  let mark:Omit<TurnMark,"at"|"after">;
  switch(event.type) {
    case "plan":
      mark={kind:"decision", title:"Plan updated", detail:event.steps.map(s=>s.status.replace("_"," ")+" · "+s.step).join("\n")||"Plan cleared"};
      break;
    case "approval_request":
      mark={kind:"decision",title:"Approval requested · "+event.request.kind,detail:"Risk "+event.request.risk.toFixed(2)+
        (event.request.callers!==undefined?" · "+event.request.callers+" indexed callers":"")};
      break;
    case "approval_resolved":
      if(old.approval?.id!==event.id) return next;
      mark={kind:"decision",title:({allow:"Allowed once",always:"Allowed for session",deny:"Denied"})[event.decision],detail:"Approval for "+old.approval.kind+" · risk "+old.approval.risk.toFixed(2)};
      break;
    case "model":
      mark={kind:"decision",title:"Model selected",detail:event.tier.provider+" · "+event.tier.model};
      break;
    case "retry":
      mark={kind:"repair",title:"Retry "+event.attempt,detail:event.reason+" · "+event.delayMs+" ms delay"};
      break;
    case "notice":
      if(event.level!=="error")return next;
      mark={kind:"action",title:"Error",detail:event.message,failed:true};
      break;
    default:return next;
  }
  const item={...mark,at:Date.parse(ts),after:turn.blocks.length,detail:mark.detail.slice(0,4096)};
  return mapLastTurn(next,t=>({...t,marks:[...(t.marks??[]).slice(-127),item]}));
}

/**
 * Route a sub-agent's event into its delegation block.
 *
 * Nested events are folded with the SAME applyEvent, against a scratch state
 * whose only turn holds the delegation's blocks. One implementation of "what
 * does this event mean", used at both levels — a second copy would drift, and
 * the nested one would be the one nobody notices is wrong.
 */
function applyNested(state: ViewState, event: TraceEvent, agentId: string): ViewState {
  return mapLastTurn(state, turn => {
    const index = turn.blocks.findIndex(b => b.kind === "subagent" && b.id === agentId);
    // A late or orphaned nested event has nowhere sensible to go; dropping it
    // is better than inventing a delegation the session never announced.
    if (index === -1) return turn;
    const block = turn.blocks[index] as Extract<Block, { kind: "subagent" }>;
    const scratch: ViewState = { ...state, turns: [{ turn: 0, prompt: "", blocks: block.blocks }] };
    const folded = applyEvent(scratch, event, 0);
    const blocks = turn.blocks.slice();
    blocks[index] = { ...block, blocks: folded.turns[0].blocks };
    return { ...turn, blocks };
  });
}

function applyEvent(state: ViewState, event: TraceEvent, seq: number): ViewState {
  switch (event.type) {
    case "cleared":
      return { ...initialState, connected: state.connected, meta: state.meta, cursor: state.cursor };
    case "session":
      return { ...state, meta: event.meta };

    case "turn_start":
      return {
        ...state,
        beforeTurn: state.context,
        turns: [...state.turns, { turn: event.turn, prompt: event.prompt, blocks: [] }],
      };

    case "phase":
      return { ...state, phase: event.phase, phaseDetail: event.detail ?? "" };

    case "text":
      // Streamed deltas coalesce into one block; a block per token would make
      // markdown rendering and text selection unusable.
      return appendBlock(state, block =>
        block?.kind === "text"
          ? { ...block, text: block.text + event.text }
          : { kind: "text", text: event.text });

    case "tool_call": {
      const args = event.call.arguments;
      return pushBlock(state, {
        kind: "tool", id: event.call.id, name: event.call.name,
        ...(args && Object.keys(args).length ? { args } : {}),
      });
    }

    case "tool_result":
      return mapLastTurn(state, turn => ({
        ...turn,
        blocks: turn.blocks.map(b =>
          b.kind === "tool" && b.id === event.id
            ? { ...b, ok: event.ok, ms: event.ms, chars: event.chars, ...(event.result !== undefined ? { result: event.result } : {}) }
            : b),
      }));

    case "retrieval":
      return pushBlock(state, { kind: "retrieval", trace: event.trace });

    case "edit":
      return pushBlock(state, { kind: "edit", edit: event.edit });

    case "subagent_start":
      return pushBlock(state, { kind: "subagent", id: event.id, task: event.task, blocks: [] });

    case "subagent_end":
      return mapLastTurn(state, turn => ({
        ...turn,
        blocks: turn.blocks.map(b =>
          b.kind === "subagent" && b.id === event.id
            ? { ...b, done: { ok: event.ok, chars: event.chars, ms: event.ms } }
            : b),
      }));

    case "context":
      return { ...state, context: event.snapshot };

    case "checkpoint":
      return {
        ...state,
        checkpoints: upsertCheckpoint(state.checkpoints, event.checkpoint),
        turns: state.turns.map(t => t.turn === event.checkpoint.turn ? { ...t, checkpoint: event.checkpoint } : t),
      };

    case "plan":
      return { ...state, plan: event.steps };

    case "approval_request":
      return { ...state, approval: event.request };

    case "approval_resolved":
      return state.approval?.id === event.id ? { ...state, approval: null } : state;

    case "usage":
      return {
        ...state,
        usage: {
          inputTokens: state.usage.inputTokens + event.usage.inputTokens,
          outputTokens: state.usage.outputTokens + event.usage.outputTokens,
        },
      };

    case "mode":
      return state.meta ? { ...state, meta: { ...state.meta, mode: event.mode } } : state;

    case "turn_end":
      return mapLastTurn(state, turn => ({ ...turn, stats: event.stats }));

    case "rewound": {
      // Drop the turns the rewind undid. The server is authoritative about how
      // far back it went, so the transcript follows rather than guessing.
      const target = state.checkpoints.find(c => c.hash === event.toHash);
      if (!target) return state;
      return {
        ...state,
        turns: state.turns.filter(t => t.turn <= target.turn),
        checkpoints: state.checkpoints.filter(c => c.seq <= target.seq),
        approval: null,
      };
    }

    case "compacted":
      return pushNotice(state, seq, "info", `Compacted ${event.dropped} message${event.dropped === 1 ? "" : "s"}${event.summarized ? " into a context note" : ""}.`);

    case "retry":
      return pushNotice(state, seq, "warn", `Retrying (${event.reason}) in ${(event.delayMs / 1000).toFixed(1)}s…`);

    case "notice":
      return pushNotice(state, seq, event.level, event.message);

    case "model":
      return pushNotice(state, seq, "info", `Routed to ${event.tier.model}.`);

    default:
      return state;
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────────

/** Events can arrive before any turn exists (a resumed session). Rather than
 *  drop them, open an implicit turn so nothing is invisible. */
function ensureTurn(state: ViewState): ViewState {
  if (state.turns.length) return state;
  return { ...state, turns: [{ turn: 1, prompt: "", blocks: [] }] };
}

function mapLastTurn(state: ViewState, fn: (turn: Turn) => Turn): ViewState {
  const withTurn = ensureTurn(state);
  const turns = withTurn.turns.slice();
  turns[turns.length - 1] = fn(turns[turns.length - 1]);
  return { ...withTurn, turns };
}

function pushBlock(state: ViewState, block: Block): ViewState {
  return mapLastTurn(state, turn => ({ ...turn, blocks: [...turn.blocks, block] }));
}

/** Merge into the trailing block when `fn` returns a modified one, else append. */
function appendBlock(state: ViewState, fn: (last: Block | undefined) => Block): ViewState {
  return mapLastTurn(state, turn => {
    const last = turn.blocks[turn.blocks.length - 1];
    const next = fn(last);
    if (last && next.kind === "text" && last.kind === "text") {
      return { ...turn, blocks: [...turn.blocks.slice(0, -1), next] };
    }
    return { ...turn, blocks: [...turn.blocks, next] };
  });
}

function upsertCheckpoint(list: Checkpoint[], checkpoint: Checkpoint): Checkpoint[] {
  const index = list.findIndex(c => c.hash === checkpoint.hash);
  if (index === -1) return [...list, checkpoint];
  const next = list.slice();
  next[index] = checkpoint;
  return next;
}

const MAX_NOTICES = 4;

function pushNotice(state: ViewState, id: number, level: Notice["level"], message: string): ViewState {
  return { ...state, notices: [...state.notices, { id, level, message }].slice(-MAX_NOTICES) };
}

// ─── derived ─────────────────────────────────────────────────────────────────

/** Entries the rail shows: addressable, evicted last so they read as struck out. */
export function railEntries(state: ViewState) {
  const entries = state.context?.entries ?? [];
  return [...entries].sort((a, b) => Number(a.evicted) - Number(b.evicted));
}

export function budgetPercent(state: ViewState): number {
  const ctx = state.context;
  if (!ctx || !ctx.windowTokens) return 0;
  return Math.min(100, Math.round((ctx.usedTokens / ctx.windowTokens) * 100));
}

/** Human phase label. "thinking…" is what everything else shows; the retrieving
 *  and approval states are the ones worth naming. */
export function phaseLabel(state: ViewState): string {
  switch (state.phase) {
    case "retrieving": return state.phaseDetail ? `retrieving · ${truncate(state.phaseDetail, 48)}` : "retrieving";
    case "calling-tool": return state.phaseDetail ? `${state.phaseDetail}` : "running a tool";
    case "awaiting-approval": return "waiting on you";
    case "interrupted": return "interrupted";
    case "thinking": return "thinking";
    default: return "ready";
  }
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}
