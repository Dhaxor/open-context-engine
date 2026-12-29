# Trace 6 measurements

These are development measurements on a shared Windows machine running
Ubuntu in WSL. The strongest result is smaller initial context on a public,
tuned set of repository questions. **Neither harness finished any of the
eight graded tasks with Qwen3 0.6B.** A scripted browser run measures Studio
overhead separately.

## Reproduce and inspect

Follow the [agent evaluation guide](../../README.md) in a clean checkout.
After `npm run build`, run `node eval/agent/check-results.cjs` to recompute
the comparison and context totals and print the saved timings. Supply a
directory as its first argument to check another set with the same filenames.
This checks the internal consistency of the reports. It cannot authenticate
the machine that produced them.

Open **Task reports → Compare benchmarks** in Studio and select
[trace.json](trace.json) and [opencode.json](opencode.json). For tool access,
use **Inspect tool access** with [tool-check.json](tool-check.json). These
files contain metrics, tool names and outcomes. Raw model text, terminal
transcripts, file contents and machine paths are excluded.

## Graded programming tasks before shortening tool descriptions

| Harness | Graded | Passed | Failed verification | Timed out |
| --- | ---: | ---: | ---: | ---: |
| Trace | 8 | 0 | 7 | 1 |
| OpenCode 1.19.6 | 8 | 0 | 7 | 1 |

The Trace timeout occurred on `fix-failing-test` and the OpenCode timeout
on `rename-symbol`. All 14 attempts that reached the grader failed the
independent checks. The [paired report](summary.json) includes the order,
idle waits, per-request token observations and outcomes. The two timed-out
attempts lack complete usage. No successful pairs means no defensible
speed or token comparison. A prior attempt at this run stopped after five
unsuccessful grades when the OpenCode version check timed out. The table
uses the complete rerun after extending that startup check.

- Intel Core i7-10510U, four logical CPUs available, three inference threads,
  CPU only. Node 22.22.2, [llama.cpp b13368](https://github.com/ggml-org/llama.cpp/releases/tag/b13368)
  (`b13368-7b923e60a`), [Qwen3-0.6B-Q8_0.gguf](https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/tree/23749fefcc72300e3a2ad315e1317431b06b590a).
  The reports identify the complete model SHA-256 and suite digest.
- One local inference slot, context 12,288, temperature 0, 512 output
  tokens per call, reasoning disabled. Fresh checkouts, tool use restricted
  to reading and editing, network confined to loopback, 180 seconds per
  attempt and zero automatic repairs. The first pair starts with Trace.
  Subsequent pairs alternate the starting harness.
- Use the [dedicated server instructions](../../README.md#run-with-a-dedicated-llamacpp-server)
  with `--alias qwen3:0.6b --threads 3 --threads-batch 3`. Run all eight
  tasks by omitting the task filter. In the following example, set
  `TRACE_LLAMA_GGUF` to the same file and `bin` to the pinned OpenCode binary.

```sh
OLLAMA_BASE_URL=http://127.0.0.1:8088 TRACE_LLAMA_GGUF="$TRACE_LLAMA_GGUF" \
  TRACE_BENCH_TIMEOUT_MS=180000 TRACE_BENCH_REPAIRS=0 \
  node eval/agent/compare-local.cjs "$bin" qwen3:0.6b /tmp/trace-new-run
```

### Second model on the same CPU

A separate [Qwen3-1.7B-Q8_0.gguf](https://huggingface.co/Qwen/Qwen3-1.7B-GGUF/tree/90862c4b9d2787eaed51d12237eafdfe7c5f6077)
trial used the same server build, slot count, thread count, permissions,
generation settings and 180-second limit. The alias was `qwen3:1.7b`.
Compare reports only within the same batch. Each suite digest includes
the selected tasks and their grading commands.

| Task | Trace | OpenCode 1.19.6 |
| --- | --- | --- |
| `fix-failing-test` | Passed in 172.233 s | Timed out |
| `create-module` | Timed out | Failed verification |
| `rename-symbol` | Timed out | Timed out |
| `delete-dead-code` | Timed out | Timed out |
| `add-endpoint` | Failed verification | Timed out |
| `test-driven-feature` | Timed out | Timed out |
| `cross-file-dependency` | Timed out | Timed out |
| `precision-edit` | Timed out | Timed out |

The [first batch](qwen17-first/summary.json) used
`fix-failing-test,create-module` as the task filter. Import
[Trace](qwen17-first/trace.json) and [OpenCode](qwen17-first/opencode.json)
together in Studio. The passing fix used three model requests, 6,413
confirmed tokens and no repair turns. This timing excludes starting the
model server, installing the app and configuring Studio. It cannot establish
the first-run target.

The [second batch](qwen17-rest/summary.json) ran with the filter
`rename-symbol,delete-dead-code,add-endpoint,test-driven-feature,cross-file-dependency,precision-edit`.
Inspect its [Trace](qwen17-rest/trace.json) and [OpenCode](qwen17-rest/opencode.json)
reports together. Each batch started with Trace and alternated the order
for subsequent tasks. Both batches together covered eight distinct tasks.

Trace passed one, failed verification on one and timed out on six.
OpenCode failed verification on one and timed out on seven. No task
passed in both harnesses. Timing out gives no grade for the result
and no dependable token total. These workloads need a different model,
hardware or time budget to establish a useful speed comparison.

A separate two-tool readiness probe stopped at **Read** on 0.6B and
**Verify** on 1.7B. The latter requested the file and submitted a
replacement that did not produce the expected bytes. A small example is
useful for spotting problems, but a failed sample can coexist with a
successful graded task.

### Shorter tool descriptions

During local implementation turns, Trace now summarizes the guidance for
eight built-in tools. The model sees the same tool names, argument types,
required fields and options. The original handlers still validate arguments
and enforce approvals. General chat, custom system prompts, altered tool
definitions and third-party tools retain their usual descriptions.

These are separate runs. The table counts only the first metered input of
each task, including tasks where a later request timed out. The third
column gives the number of independently graded passes. Verification
failures reached the grader. Timed-out attempts did not.

| Run on Qwen3 1.7B | First input, eight tasks | Passed | Failed verification | Timed out |
| --- | ---: | ---: | ---: | ---: |
| Trace before, two batches above | 12,800 | 1 | 1 | 6 |
| [Trace-only experiment](qwen17-probe/trial.json) | 9,272 | 2 | 2 | 4 |
| [Trace after, paired](qwen17-short/summary.json) | 9,283 | 1 | 2 | 5 |
| [OpenCode 1.19.6, paired](qwen17-short/opencode.json) | — | 0 | 1 | 7 |

The matched rerun measured **27.5% fewer first-request input tokens**
for Trace. Whole-task usage is incomplete. Both the
[experiment](qwen17-probe/trace.json) and the
[compiled version](qwen17-short/trace.json) passed `create-module`. Only the
experiment and the earlier version passed `fix-failing-test`. Changed
outcomes between runs, even at temperature zero, are a reason to rerun
tasks before trusting a model with a similar change. There is no measured
increase in pass rate across the paired runs on this model.

To reproduce the paired rerun, use the current build, the same settings as
above, alias `qwen3:1.7b` and its matching weights. Omit the task filter
and choose a fresh output directory. To run only Trace, replace `"$bin"`
with `--trace-only`. Validate that report with
`node eval/agent/check-results.cjs --trace-only <directory>`.

The [paired rerun on Qwen3 0.6B](qwen06-short/summary.json) also measured
**27.5% fewer first-request input tokens** for Trace, down from 12,791 to
9,276. [Trace](qwen06-short/trace.json) failed six verifications, timed
out on one task and failed one run when the agent changed the seeded
`_verify.js` on `rename-symbol`. The runner rejected the altered grader.
[OpenCode](qwen06-short/opencode.json) failed seven verifications and
timed out on one task. Neither harness passed a task with this model.

### Why there is no T3 task score

In [six scripted permission trials](tool-check.json), Trace and OpenCode
both completed an edit with shell and web fetch absent from the offered tools.
T3 Code 0.1.18 in Default mode ran the edit, shell and loopback fetch.
Auto-accept edits waited for approval on shell and fetch in separate runs.
Ask before edits waited for approval on the edit itself. The runner never
granted these requests. The tested T3 settings did not provide equivalent
unattended permissions. These observations apply only to the pinned versions
and tested settings.

## Context selection

In the [latest measurement](context-current.json) on 361 source files
(360 indexed), including tests, 24 queries ran through each method. The
numbers count prompts and matching references. The test column means that
the expected test file was identified. Running a test or proving its coverage
requires a separate check.

| Initial input | Estimated tokens, summed | Implementation | Symbol | Test |
| --- | ---: | ---: | ---: | ---: |
| Search, ordinary 24,000-character limit | 125,424 | 23 | 22 | 17 |
| Search, 6,400-character limit | 37,802 | 19 | 19 | 3 |
| Compiled with excerpts, 1,600-token estimate limit | 24,677 | 24 | 24 | 24 |

The compiled input used **34.7% fewer estimated tokens than search at the
same budget**, and 80.3% fewer than ordinary search. The estimator rounds
UTF-16 length divided by four up to the next integer for each prompt.
This excludes the rest of the conversation, subsequent reads, tool
definitions and output. The cases are public and were used during tuning.
They cannot support a general reduction claim across repositories.

On the same source files, the [previous ranking](context-prior.json)
missed the file filter's implementation, symbol and test. We could also
reproduce the [miss](context-regression.json) and [recovery](context-recovered.json)
on the older source snapshot. The compiler now ranks the original and
focused query separately, discounts their weaker shared vote by half and
uses the import graph to confirm a test's matching implementation.
Giving both votes full weight lost the caller lookup during tuning.

The [second set](context-validation.json) covers 16 more questions. These
also informed tuning. The [previous ranking](context-prior-validation.json)
found fewer implementations but one more test.

| Initial input | Estimated tokens, summed | Implementation | Symbol | Test |
| --- | ---: | ---: | ---: | ---: |
| Search, ordinary limit | 76,789 | 15 | 13 | 12 |
| Search, same budget | 24,853 | 11 | 10 | 7 |
| Compiled before ranking change | 16,848 | 14 | 14 | 15 |
| Compiled after ranking change | 16,721 | 15 | 15 | 14 |

The new compiler used **32.7% fewer estimated tokens** than search with
the same budget and 78.2% fewer than ordinary search. It recovered the
notification quiet hours logic and missed the test for jumping from a
preview element to source. Both compiler versions missed the multi-project
search implementation. `check-results.cjs` verifies that each pair shares a
source digest, query IDs, estimator and per-query search measurements.

A separate experiment used one frozen corpus for the [earlier compiler](context-before.json)
and the [revised compiler](context-deduped.json). Removing duplicate source
headers and redundant dependency references cut estimates from 29,028 to
25,034 tokens while retaining all three reference types in all 24 examples.
Two earlier corpora also show where selection failed. The [first](context-early.json)
missed the references task. The [next](context-interim.json) also missed the
policies symbol. Check the corpus digest before comparing absolute counts.

## Static impact and caller evidence

Use [the CI commands](../../../../.github/workflows/test.yml) for the
**TypeScript caller accuracy and indexed source jumps** job. It runs an
independent TypeScript 5.9.3 compiler against the same source as the
[call site extractor](../../../../scripts/check-call-accuracy.cjs).
The indexed sample covers 32 exported definitions per corpus. These
counts apply to the supported static forms. Dynamic calls, missing
source, depth and fan-out can leave additional callers unresolved.

| Sources | Matched sites | Indexed direct | Indexed indirect | Wider indirect |
| --- | ---: | ---: | ---: | ---: |
| Trace | 4,008 / 4,119 | 57 / 58 | 175 / 197 | 180 / 197 |
| Effect 3.19.4 | 3,498 / 3,531 | 91 / 96 | 118 / 124 | 124 / 124 |
| MSAL browser 5.26.0 | 1,441 / 1,450 | 73 / 74 | 259 / 268 | 259 / 268 |
| MSAL common 16.14.3 | 657 / 662 | 158 / 161 | 93 / 102 | 93 / 102 |
| MSAL Node 7.2.5 | 296 / 302 | 53 / 55 | 135 / 145 | 135 / 145 |
| OpenAI 7.82.1 | 3,293 / 3,355 | 77 / 79 | 177 / 192 | 181 / 192 |
| TanStack Query Core 5.90.12 | 208 / 214 | 76 / 78 | 177 / 193 | 177 / 193 |
| RxJS 7.8.2 | 405 / 417 | 116 / 118 | 200 / 260 | 245 / 260 |
| Zod 4.6.7 | 1,427 / 1,464 | 166 / 170 | 192 / 196 | 192 / 196 |

These runs found no incorrect reported sites. The direct sample in
Trace missed `McpToolHub.status` in `buildSession`. The hub is initialized
through a factory on a dynamically imported class.
Review the cited source and the limits shown on the map before deciding
that a change has no other consumers.

The separate [SDK route check](../../../../scripts/check-sdk-accuracy.cjs)
found 387 of 435 expected OpenAI routes with the default 256-file limit
and all 435 with the wider scan. Both scans found all 32 expected
Anthropic 0.71.2 routes. The numbers refer to the SDK source code.
No provider requests or credentials were used.

## Studio latency and recovery

Playwright 1.58.2, headless Chromium 145.0.7632.6 at 1440 × 900, a scripted
local endpoint and a temporary repository. The first edit includes CLI
startup, indexing, the browser interaction and five external assertions.
Each run measured 100 warm mode changes across the five modes after one
cold pass. Frames are browser animation callbacks during switching.

| Run | First verified edit | Warm switch p95 | Slowest warm switch | Cold editor | Mean callbacks/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Initial](studio-first.json) | 5.360 s | 53.5 ms | 68.3 ms | Unmeasured | 57 |
| [Under load](studio-loaded.json) | 15.108 s | 161.7 ms | 1,892.2 ms | 4,209.7 ms | 33 |
| [Later](studio-warm.json) | 2.196 s | 33.9 ms | 47.3 ms | 899 ms | 60 |
| [Before early editing](studio-current.json) | 2.179 s | 36.2 ms | 54.8 ms | 1,248.2 ms | 59.4 |
| [Progressive editor](studio-early-edit.json) | 1.377 s | 33.6 ms | 37.6 ms | 737 ms | 60 |
| [Repeat](studio-verified.json) | 2.667 s | 34.4 ms | 48.0 ms | 1,048.8 ms | 59.6 |

The last two runs measure first editable source and the full syntax editor
separately. In the repeat, plain text was available at 52.3 ms. The syntax
editor arrived at 1,048.8 ms on the first visit to Build. Warm editor p95
was 43 ms. Two of 299 frame intervals exceeded 20 ms.
A separate browser test blocked the script, delayed a retry and verified
that typing before it arrived preserved the caret, file and draft.

Host load varied. These samples include development changes and do not
isolate their effects. The busy run missed both interaction and frame
targets. A scripted edit cannot establish real model completion in three
minutes.

Each run passed 100 of 100 replay positions, including 18 history resets,
without submitting another model request. Each run included **one** real
browser offline transition. The replay positions come from the same
stream. They cannot establish 99% real-world recovery.

### Forced connection losses

A [separate run](reconnect.json) used ten temporary repositories, CLI
hosts and Chromium processes. A loopback relay severed the browser
connection ten times per session. Of 100 cuts, 50 preceded the write
and 50 followed it. The host finished each edit and answer while the
browser was disconnected. Twenty gaps exceeded the 2,000-event ring.

**100 of 100 cuts recovered.** All edits, transcripts and unsent drafts
matched. Each edit took exactly two scripted model calls. From reopening
the relay to confirming the result and the draft, recovery took 804 ms
at the median, 822 ms at p95 and 865 ms at worst. The cuts within each
session share history. The model endpoint and network were local. These
times exclude the outage and do not cover worker restarts or remote
network conditions.
