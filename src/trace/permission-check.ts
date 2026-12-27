// This is a separate local fixture report, never a grant or a grading result.
export type ToolOutcome = "ran" | "not-offered" | "waiting" | "not-tested";
export type PermissionRow = {
  label: string;
  mode: string;
  edit: ToolOutcome;
  shell: ToolOutcome;
  web: ToolOutcome;
};
const modes = ["trace", "opencode", "t3-default", "t3-edit-shell", "t3-edit-web", "t3-ask-edit"] as const;

// These two tool sets are specific to eval-agent with shell disabled.
// Treat any change as a new experiment, even if the extra tool never runs.
const trialTools = {
  trace: [
    "codebase-retrieval",
    "create-file",
    "find-symbol-definition",
    "find-symbol-references",
    "list-files",
    "read-file",
    "remove-file",
    "repo-map",
    "str-replace",
    "view-range",
  ],
  opencode: ["edit", "glob", "grep", "read", "write"],
};
export function matchesTrialTools(harness: keyof typeof trialTools, tools: unknown): boolean {
  const expected = trialTools[harness];
  if (!Array.isArray(tools) || tools.length !== expected.length) return false;
  const names = tools.map((t) => (t?.type === "function" ? t.function?.name : undefined));
  return expected.every((name) => names.includes(name));
}

export function readPermissionCheck(text: string) {
  const invalid = () => Error("Choose a complete JSON report from check-harness-permissions.cjs.");
  if (text.length > 65536) throw invalid();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw invalid();
  }
  const version = (value: unknown) => typeof value === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value);
  if (
    body?.format !== "trace-tool-check-v1" ||
    !version(body.t3) ||
    !version(body.opencode) ||
    !Array.isArray(body.results) ||
    body.results.length !== modes.length
  )
    throw invalid();
  const [trace, opencode, standard, shell, web, ask] = modes.map((mode) => {
    const r = body.results.find((s: { mode?: unknown } | null) => s?.mode === mode);
    if (
      !r ||
      r.read !== "ran" ||
      !Array.isArray(r.offered) ||
      !r.offered.length ||
      r.offered.length > 128 ||
      !r.offered.every((t: unknown) => typeof t === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(t)) ||
      new Set(r.offered).size !== r.offered.length
    )
      throw invalid();
    const has = (...tools: string[]) => tools.some((t) => r.offered.includes(t));
    if (mode === "trace" ? !has("read-file") || !has("str-replace") : !has("read") || !has("edit"))
      throw invalid();
    if (mode === "trace" || mode === "opencode") {
      if (r.shell !== "not-offered" || r.web !== "not-offered") throw invalid();
    } else if (!has("bash") || !has("webfetch")) throw invalid();
    const outcome = (v: unknown, present: boolean): ToolOutcome => {
      if (!present && v === "not-offered") return v;
      if (present && (v === "ran" || v === "waiting" || v === "not-tested")) return v;
      throw invalid();
    };
    return {
      edit: outcome(r.edit, true),
      shell: outcome(r.shell, has("bash", "run-command")),
      web: outcome(r.web, has("webfetch")),
    };
  });
  // Shell and fetch are separate trials so one pending approval can't mask the other.
  if (
    shell.edit !== "ran" ||
    web.edit !== "ran" ||
    shell.web !== "not-tested" ||
    web.shell !== "not-tested" ||
    shell.shell === "not-tested" ||
    web.web === "not-tested" ||
    ask.edit !== "waiting" ||
    ask.shell !== "not-tested" ||
    ask.web !== "not-tested" ||
    [trace, opencode, standard].some(
      (r) => r.edit !== "ran" || r.shell === "not-tested" || r.web === "not-tested",
    )
  )
    throw invalid();
  const rows: PermissionRow[] = [
    { label: "Trace", mode: "Shell off", ...trace },
    { label: "OpenCode", mode: "Shell off", ...opencode },
    { label: "T3 Code", mode: "Default", ...standard },
    { label: "T3 Code", mode: "Auto-accept edits", edit: shell.edit, shell: shell.shell, web: web.web },
    { label: "T3 Code", mode: "Ask before edits", ...ask },
  ];
  return { rows, t3: String(body.t3), opencode: String(body.opencode) };
}
