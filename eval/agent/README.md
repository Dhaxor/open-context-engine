# Agent evals

`oce eval` measures what the retrieval engine *finds*; these tasks measure
what the agent *does*. A prompt tweak, tool change, or provider swap can leave
retrieval metrics untouched while quietly breaking the agent's ability to
finish a job — this suite is the canary for that.

## Studio, evidence and recovery

[Inspect the Trace 6 runs](results/trace6/README.md), including the failed attempts.
After building, run `node eval/agent/check-results.cjs` to recompute the saved comparison,
validate context totals and inspect latency and recovery. Run
`node eval/agent/check-results.cjs --pair /tmp/trace-pair-01` on your own
paired output. Use `node eval/agent/check-results.cjs --trace-only /tmp/trace-trial`
for a Trace-only run. The checker separates the metered initial requests from
whole-task usage. It compares the selected task definitions, repair budget,
timeout, run order, model digest, grades and measured usage. It reads JSON
only and never executes commands from a report.

From a source checkout, build the CLI and Studio once. The browser test
uses Playwright 1.58.2, Chromium and axe-core 4.10.3. The CI job named
**Studio outcomes and remote worker recovery** installs these in a separate
directory. Choose new output filenames since the runners refuse to overwrite
previous measurements.

```sh
npm run build
TRACE_BENCH_JSON=context.json npm run bench:context
TRACE_CONTEXT_VALIDATION=1 TRACE_BENCH_JSON=context-validation.json npm run bench:context
TRACE_BENCH_JSON=studio.json npm run bench:studio
TRACE_BENCH_JSON=reconnect.json node eval/agent/recovery.cjs
TRACE_TEST_SESSION=1 node scripts/check-studio6.cjs
```

**Context.** [context.json](context.json) contains 16 development questions
and eight additional cases. `TRACE_CONTEXT_VALIDATION=1` selects a separate
[set of 16 questions](context-validation.json) about features such as
multi-project search and preview navigation. Both sets informed tuning.
Run [context.cjs](context.cjs) on a clean
checkout. It copies top-level TypeScript sources and tests in `src/core`,
`src/agent` and `src/trace` to a disposable directory, normalizes CRLF to LF
and records a digest. Every method sees the same query and keyword-only index.
The expected file, symbol and test are withheld from retrieval. The cases are
public examples from this codebase, so expect tuning on this material.

- `search` uses ordinary traced search with the agent's 24,000-character
  tool limit and truncation behavior.
- `searchAtBudget` requests the same search under a 6,400-character budget.
- `compiled` requests the task plan with source excerpts enabled and a
  1,600-estimated-token budget. The runner checks each cited file revision
  and line range. The source opt-in is deliberate for the comparison.

Each table cell shows whether the intended implementation (I), a symbol
within its cited section (S) and its test (T) were included, then the
estimated token count. A dash means missing. The reduction uses the ratio
of summed prompt estimates. The estimator is the CLI's rounded-up UTF-16
length divided by four. It excludes follow-up reads, answers and tool
definitions. A mention of a test does not establish coverage or a passing
result. Compare digests before comparing numbers across runs.

**Studio.** [experience.cjs](experience.cjs) launches the built CLI against
a scripted loopback model, submits an edit in a real browser, checks the
resulting file and runs five assertions outside the checkout. Timing starts
at CLI launch and includes index creation. The fixture already has a
working endpoint. This isolates UI and harness overhead. Use the agent
suite below for model quality.

The runner cycles through all five modes once cold and 20 times warm. It
times a DOM click through the animation frame following the first frame
showing the active mode and its container. Source timing includes the document read
and the first editable surface, including the native text area when available.
Editor timing always waits for the full syntax editor to render. Frame intervals measure browser animation
callbacks during switching. They do not measure a physical display.
Report the viewport, browser, cold timings, percentiles and slow frames.
Try a quiet machine and several fresh launches before comparing builds.
CI enforces correctness, leaving hardware-dependent latency as a measurement.

**Recovery.** One browser goes offline during a streamed answer longer
than the exact event ring. Then 100 evenly distributed resume cursors
reconnect to that same run over HTTP. Each replay must restore the turn
contents, checkpoint hashes, cursor, phase, approval id and usage observed
by an uninterrupted subscriber. A repeated model call fails the run.
`TRACE_RECOVERY_TRIALS` accepts 2–500. These are cursor checks against one
stream. They do not estimate reliability across independent outages.
`TRACE_TEST_SESSION=1` separately tests another client switching the default
session, an isolated worktree edit after reconnect, a concurrent close,
and recovery of both a message and source changes without resubmission.

**Repeated browser disconnects.** [recovery.cjs](recovery.cjs) launches ten
fresh CLI processes, repositories and browsers by default. Each browser
loses its connection ten times during a sequence of edits. A TCP relay
on loopback interrupts the session before or after a file write. The
host finishes the turn while disconnected. Every fourth response exceeds
2,000 events. The test checks the resume cursor, transcript order, model
request count, exact file bytes and unsent draft. It times restoration
from the relay reopening until the browser shows the result and draft.
An assertion failure stops the run and preserves the partial results.
`TRACE_RECOVERY_SESSIONS` and `TRACE_RECOVERY_TURNS` each accept 1–20.
This exercises browser reconnection to a running host. Process restarts,
network latency and outages across independent users are outside this test.

## Running

```bash
oce eval-agent --tasks eval/agent/tasks.json -p <provider> --llm-model <model> [--only fix-failing-test]
```

Needs an LLM (any provider `oce agent` speaks). Each task runs in its own
throwaway workspace with a fresh index; grading is a verification command
(`node _verify.js`) whose exit code decides pass/fail. `--keep` preserves the
workspaces, `--json` emits the full report.

Use trusted task files. The grading command runs on this machine. Trace
gives the agent edit tools inside the temporary checkout. Each task must
explicitly set `allowShell: true` for command access, and personal MCP
servers stay disconnected. The runner checks the seeded `_verify.js` before
and after grading. This detects grader changes and does not sandbox code.

## Compare runs in Studio

Save the output from `oce eval-agent --json --tasks eval/agent/tasks.json`
for each run. Open **Task reports → Compare benchmarks** and choose both
files. The comparison stays in the browser and accepts at most 1,000 tasks
per report and 2 MB per file. Avoid sharing raw reports without reviewing
grader output and error messages for sensitive information.

The `suite` digest covers the ordered task IDs, instructions, seed contents,
grading commands, shell permission, agent timeouts and the repair limit. Compare the same
model and suite on equivalent machines. A report names the `harness` and
`model` and contains `results` with `id`, `ok`, `durationMs`, `reportedTokens`
and `estimatedTokens`. The viewer recomputes totals including failures.
Any missing or estimated usage makes the token total unknown. These are
self-reported measurements. A matching digest does not prove that a runner
used the declared settings or that the grader is sufficient.

After `npm run build`, `node scripts/check-eval.cjs` runs two controlled
CLI tasks with a local model fixture and checks the actual edits, shell
permissions, grading results and token counts.

Use **Show** to isolate disagreements or failed tasks. Sort by the largest
absolute time gap to inspect outliers. The time and usage changes compare A
with B on the same tasks that **both** passed. If there are no shared
passes, the viewer withholds both changes. Missing token counts for a
shared pass suppress the token comparison. Older reports without failure
categories can only identify an unsuccessful task.

## Check unattended tool access

Use Linux x64 with Bubblewrap, user namespaces and trusted, unpacked builds
of [T3 Code 0.1.18](https://github.com/pingdotgg/t3code/releases/tag/v0.1.18)
(the native distribution with its sibling directories) and OpenCode
1.19.6. The Linux job in `.github/workflows/test.yml` pins the archive
checksum and OpenCode package. From a built checkout run

```bash
node scripts/check-harness-permissions.cjs /path/to/t3 /path/to/opencode > access.json
```

Choose the file in **Task reports → Compare benchmarks → Inspect tool access**.
The file stays in the browser. It contains versions, tool names and observed
outcomes. It has no signature, so only rely on reports from a trusted run.

Each of the six trials gets a fresh filesystem view and loopback network.
The fixture supplies scripted model replies, checks the read result, verifies
file contents and observes a marker file and a local HTTP endpoint. It never
approves requests. Shell and fetch approvals in auto-accept mode need separate
threads so a pending approval cannot hide the next action. The final trial
stops at the edit prompt. An absent tool is a property of that model request,
not a guarantee of OS isolation. These checks measure neither speed nor coding
quality. T3 uses OpenCode as its provider in this test.

## Compare Trace and OpenCode locally

The relay checks the full set of function names for the selected harness
before forwarding each request. Missing, additional, duplicate or malformed
tools invalidate the trial. Discard partial files from an interrupted run.
Only the shell-free Trace and OpenCode configurations are supported here.

Use a disposable Linux, WSL or macOS environment with Node 22+, the native
OpenCode 1.19.6 executable and a local model with tool support.
The runner checks the executable's version. Only use a binary and task
suite you trust. Both agents and the grading commands run as your user.
The temporary directories and tool permissions provide no OS sandbox.

From the repository root, build once and run the deterministic fixture
before measuring a model. Substitute your executable path and exact
installed model tag. The last argument selects tasks. Omit it to run all
eight. Choose a new output directory each time.

```sh
npm run build
bin=/absolute/path/to/opencode
node scripts/check-opencode.cjs "$bin"
node eval/agent/compare-local.cjs "$bin" qwen3:0.6b /tmp/trace-pair-01 fix-failing-test,create-module
```

Use **Compare benchmarks** to open `trace.json` and `opencode.json` from
the output directory. The numbered files contain raw diagnostics and may
include local paths and code. Review them before sharing. `summary.json`
records the model digest, request counts, usage and order. The loopback
relay discards prompt and response bodies. The runner checks the installed model digest at both ends of the run. Studio rejects comparisons between different digests or between a pinned report and an unpinned one. In **Agent hub → Local models → Coding task results**, load either report to see its grade alongside the tool check for that exact build. The paired reports omit grader
output, error messages and unconfirmed token counts.

The runner defaults to `http://127.0.0.1:11434`. Set `OLLAMA_BASE_URL`
for another loopback port. Use a local server with cloud models disabled.
The runner alternates which agent starts each task, beginning with Trace.
Each receives a fresh workspace with identical files, instructions and
verification. Shell tools and extra repair attempts are off. Each agent
gets 90 seconds for its turn. Time includes setup and grading, so elapsed
time can exceed that limit. Both agents retain their own system prompts
and tool schemas. The relay requests streaming completions at temperature
zero, up to 512 output tokens per call, with reasoning effort set to
`none`. Model support for these settings varies. The relay compares
server counts with each CLI's report. The zero token price excludes
electricity, hardware and hosting. Repeat with a warm model on an idle
host before drawing performance conclusions.

### Run with a dedicated llama.cpp server

Start a single-model `llama-server` on loopback with an absolute GGUF
path, a matching alias and a tool-capable chat template. Use a trusted
local model on a private host. This example uses four CPU threads.

```sh
llama-server --host 127.0.0.1 --port 8088 --model /absolute/path/model.gguf \
  --alias qwen3:1.7b --threads 4 --threads-batch 4 --ctx-size 12288 \
  -np 1 -ngl 0 --jinja --reasoning off --no-ui --slots
```

In another terminal, use the same OpenCode executable as above.

```sh
OLLAMA_BASE_URL=http://127.0.0.1:8088 TRACE_LLAMA_GGUF=/absolute/path/model.gguf \
  TRACE_BENCH_TIMEOUT_MS=180000 node eval/agent/compare-local.cjs "$bin" \
  qwen3:1.7b /tmp/trace-gguf-01 fix-failing-test,create-module
```

Before each trial, the runner waits up to three minutes for two idle
samples from `/slots`. This wait appears as `idleWaitMs` in the summary
and stays outside the task deadline.

The runner requires `/props` and `/v1/models` to identify the alias, model
path, llama.cpp ownership and tool template. It hashes the local file at
both ends of the trial. Use only a trusted server. These checks cannot
prove what another process loaded into memory. A GGUF file digest and
an Ollama manifest digest identify different things.

For either runtime, set `TRACE_BENCH_FIRST=opencode` to reverse the
alternating order, `TRACE_BENCH_TIMEOUT_MS` to 1000–600000 for each
task, or `TRACE_BENCH_REPAIRS` to 0–3 for both agents. Repairs feed
grader output into the next request within the same deadline. Treat
grader output as untrusted input. Changing the repair limit or deadline
changes the suite digest. Record runtime settings and machine load
alongside the reports.

### Run one harness

To diagnose Trace with the same relay settings, shell restrictions,
model identity checks and independent grader, substitute `--trace-only`
for the OpenCode executable. Leave `TRACE_BENCH_FIRST` unset.

```sh
TRACE_BENCH_TIMEOUT_MS=180000 node eval/agent/compare-local.cjs \
  --trace-only qwen3:1.7b /tmp/trace-solo-01 create-module
```

This saves a redacted `trace.json` and a `trial.json` with the model
identity and usage checks. Keep numbered files private. A solo trial
cannot establish a comparison with another harness.

To produce a single OpenCode report using the original task deadlines,
run the following command. This path does not run the relay or validate
usage against server counts.

```sh
oce eval-agent --tasks eval/agent/tasks.json --opencode "$bin" \
  --llm-model qwen3:0.6b --llm-base-url http://127.0.0.1:11434 --json
```

OpenCode gets a fresh home for each task. It can read, edit, write, glob
and grep. Only tasks with `allowShell: true` get Bash. Project configuration,
external directories, personal providers and sharing are disabled. Repairs
continue the same isolated session. The adapter rejects unsupported tools,
duplicate responses, mixed sessions and unfinished model steps. Unknown
usage remains unpriced.

## Repairs and spend

`--repairs 1` allows one follow-up turn after failed verification in the same
workspace. The default is zero and the maximum is three. The total time
available to start and finish agent turns is shared. Each grading command
has its own 60-second limit. Consecutive repairs stop when an earlier failure
output repeats. Up to 800 trailing characters of grader output go into the
repair prompt. When the previous turn reports zero tool calls, the repair
also asks the agent to inspect and apply the change using the available
file tools. The grader still runs on each attempt and the same repair limit
applies. Keep private data out of grading logs.

Add `--rates trace=1=3` to price reported input at USD 1 per million tokens
and output at USD 3 per million. Replace these examples with the model's
actual rates for each run. Use the same option for an adapter. This estimates
model spend only, excluding external tools and any provider discounts.
Missing usage on any turn makes that task's total unknown. The comparison
shows first-pass successes, all repair attempts, final passes and costs
including failed tasks. Older reports without these fields show unknown.

## Run another harness

Use a trusted local Node script to connect a second harness. For example,
after writing an adapter for your installed harness, run the following.

```sh
oce eval-agent --tasks eval/agent/tasks.json --adapter ./baseline.cjs \
  --harness "Local baseline" --llm-model my-model --repairs 1 --rates trace=1=3 --json
```

The runner launches the script once per attempt, with the temporary
workspace as the working directory. It sends a single JSON object on stdin
with `id`, `instruction`, `model`, `allowShell` and zero-based `attempt`.
Apply the edits in that directory and write exactly one JSON object on stdout.

```json
{"model":"my-model","allowShell":false,"usage":{"inputTokens":234,"outputTokens":85}}
```

Return the actual model and shell permission used. Abort the adapter if
it cannot honor the request. Supply usage for that attempt alone, omitting
it when unavailable. Exit nonzero on error. Only the seeded grader awards
a pass. The script runs with your user permissions and inherits your
environment. It must enforce the stated policy, disable unrelated integrations
and clean up child processes. Review it before use.

## Task format

```json
{
  "id": "fix-failing-test",
  "instruction": "what the agent is told",
  "files": { "calc.js": "…seed contents…", "_verify.js": "grader" },
  "verify": { "command": "node _verify.js" },
  "allowShell": false,
  "timeoutMs": 300000
}
```

- `files` seed the workspace; `_verify.js` is the grader and ships with the
  task (the agent may read it — spec-by-test is how real work happens).
- `verify.command` runs with the workspace as cwd; exit 0 passes. Keep
  commands shell-portable — `node <file>` is the canonical form.
- Shell access is off by default: tasks should be solvable with
  read/search/edit, and shell makes grading noisy.

## The suite

| id | exercises |
|---|---|
| `fix-failing-test` | localizing and fixing an off-by-one under a spec |
| `create-module` | writing a new module to an exact behavioral contract |
| `rename-symbol` | consistent multi-file refactor, no stragglers |
| `delete-dead-code` | removal without breaking the live path |
| `add-endpoint` | extending an existing pattern in place |
| `test-driven-feature` | reading a test file as the spec; injectable-clock design; pass/fail under a real test suite |
| `cross-file-dependency` | callback→promise refactor across a module and two call sites, error paths preserved |
| `precision-edit` | fixing one behavior while an unrelated output contract and a minimal-diff constraint hold |

The suite runs nightly in CI (`.github/workflows/nightly.yml`): retrieval evals
always, agent tasks whenever an `OCE_NIGHTLY_LLM_KEY` secret is configured.

## Adding a task

Keep it deterministic (no network, no clocks), small enough for one sitting,
and graded by behavior rather than diff-matching — the point is that the job
got done, not that the edit looks like yours. The runner itself is
model-agnostic (`src/eval/agent-runner.ts` takes an injected agent), which is
what lets its own tests run without an LLM.
