export type LLMProvider = "openai" | "anthropic" | "google" | "ollama" | "custom";

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Handler receives the parsed arguments and (optionally) the run's abort
   *  signal — long-running tools should observe it. */
  handler: (args: any, signal?: AbortSignal) => Promise<string>;
  /** Marks tools with side effects (file edits, shell). Mutating tools run
   *  strictly in call order; read-only tools from one assistant turn run
   *  concurrently. Default: false (read-only). */
  mutates?: boolean;
  /** Validate before requesting approval. Handlers must also check rewritten arguments. */
  validate?: (args: unknown) => string | undefined;
  /** Distinguish a tool's own error protocol from the contents of a file. */
  failed?: (result: string) => boolean;
  /** Only local, side-effect-free workspace inspection tools opt in. */
  inspection?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, any>;
  /** Opaque token some providers attach to a call and require back with it
   *  (Gemini's thoughtSignature). Saved with the conversation, never shown. */
  signature?: string;
}

export interface AgentMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface RunStats {
  exhaustedBudget?: boolean;
  /** Reasoning steps taken (assistant turns). */
  steps: number;
  /** LLM API calls made (≥ steps when retries happened). */
  llmCalls: number;
  /** Tool invocations executed. */
  toolCalls: number;
  /** Tool invocations that returned an error. */
  toolErrors: number;
  inspectionOnly?: boolean;
  usage: TokenUsage;
  durationMs: number;
}

export interface StreamEvent {
  type: "text" | "tool_call" | "tool_result" | "step_start" | "step_end" | "error" | "edit_proposed" | "history_compacted" | "retry" | "model_selected" | "usage" | "run_end";
  text?: string;
  toolCall?: ToolCall;
  toolResult?: { id: string; name: string; result: string; error?: boolean };
  step?: number;
  error?: string;
  edit?: EditProposal;
  retryAttempt?: number;
  retryDelayMs?: number;
  retryReason?: string;
  droppedMessages?: number;
  /** For history_compacted: true when the evicted middle was summarized by
   *  the model rather than dropped. */
  summarized?: boolean;
  /** Emitted once per run when a ModelRouter picked the tier for this query. */
  tier?: { name: string; provider: string; model: string };
  /** Emitted after each LLM call that reported token usage. */
  usage?: TokenUsage;
  /** Emitted once per run() just before it returns. */
  stats?: RunStats;
}

export interface EditProposal {
  id: string;
  kind: "str-replace" | "create" | "remove";
  path: string;
  oldContents?: string;
  newContents?: string;
  diff: string;
  replacedOccurrences?: number;
}

/** A fresh object identifies each attempt. Never pass a provider config to observers. */
export type ModelAttempt = Readonly<{ provider: LLMProvider; model: string }>;

export interface AgentRunOptions {
  /** A concrete implementation turn rather than an ordinary chat message. */
  implementation?: boolean;
  /** Transient input on the first model request. Never part of saved messages. */
  references?:import("./references").ReferenceFile[];
  /** Session-scoped adapter, decided before the turn starts. */
  caller?: import("./providers").LLMCaller;
  /** Runs synchronously after approvals and validation, just before the handler. */
  beforeToolDispatch?: (name: string) => void;
  beforeModelCall?: (attempt?: ModelAttempt) => void;
  onModelResponse?: (usage: TokenUsage | undefined, estimate: number, source?: "summary", attempt?: ModelAttempt) => void;
  onStream?: (event: StreamEvent) => void;
  signal?: AbortSignal;
  /** Fired once per turn when remembered context was injected into the system
   *  prompt. The Trace evidence rail consumes this — memories belong in the
   *  window's ledger like every other input the model saw. */
  onMemoryInjected?: (entries: import("./session-memory").MemoryEntry[]) => void;
}

/** Decision returned by a preToolCall hook. */
export type PreToolCallDecision =
  | { behavior: "allow"; arguments?: Record<string, any> }
  | { behavior: "deny"; reason: string };

export interface AgentHooks {
  /** Runs before every tool call. Return deny to block (the model sees the
   *  reason as the tool result) or allow with replacement arguments. */
  preToolCall?: (call: ToolCall) => PreToolCallDecision | Promise<PreToolCallDecision>;
  /** Runs after every tool call. A returned string REPLACES the stored result
   *  (e.g. redaction); return nothing to keep it. */
  postToolCall?: (call: ToolCall, result: string, isError: boolean) => string | void | Promise<string | void>;
}

export interface AgentConfig {
  provider: LLMProvider;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  systemPrompt?: string;
  maxSteps?: number;
  /** Output cap per model call. Default: defaultMaxTokens(model). */
  maxTokens?: number;
  /** How to pick another model on this surface, one sentence. Shown when the
   *  provider no longer serves the configured one. */
  changeModelHint?: string;
  tools: ToolDefinition[];
  historyTokenBudget?: number;
  maxToolResultChars?: number;
  maxRetries?: number;
  /** Max read-only tool calls executed concurrently within one step. Default 4. */
  maxParallelTools?: number;
  /** How to reclaim context when history exceeds historyTokenBudget:
   *  "summarize" (default) has the model condense the evicted middle into a
   *  context note — one extra LLM call, far better continuity; "drop" evicts
   *  oldest messages silently (the pre-existing behavior, zero extra calls). */
  compaction?: "summarize" | "drop";
  guidelinesProvider?: (query: string) => string | null;
  /** Appended to the system prompt each run — platform/git/index facts.
   *  See environmentProvider() in agent/env.ts for the standard one. */
  environmentProvider?: () => string;
  hooks?: AgentHooks;
  /** Route each query to a cost-appropriate model tier (fast/standard/
   *  reasoning). When set, provider/model act as a fallback only and each
   *  run() picks its caller via the router. Inline import type — no cycle. */
  router?: import("./model-router").ModelRouter;
  /** Persistent cross-session memory. When set, relevant remembered facts are
   *  injected into the system prompt per query and new codebase insights are
   *  extracted from final answers. */
  memory?: import("./session-memory").SessionMemory;
  /** Label recorded as the source of extracted memories (default "agent"). */
  memorySource?: string;
  /** Fired whenever remembered context is injected into the system prompt —
   *  the agent-level twin of AgentRunOptions.onMemoryInjected, for wiring that
   *  is fixed when the agent is built (the Trace evidence rail) rather than
   *  per run. Both fire when both are set. */
  onMemoryInjected?: (entries: import("./session-memory").MemoryEntry[]) => void;
  /** Memories to keep out of the system prompt (true = leave out) — the ones a
   *  user evicted from the context window. They stay in the store. */
  memoryFilter?: (entry: import("./session-memory").MemoryEntry) => boolean;
  /** Tamper-evident audit logger. When set, run starts/ends and every tool
   *  call are appended to the audit log. Inline import type — no cycle. */
  audit?: import("../core/audit").AuditLogger;
}
