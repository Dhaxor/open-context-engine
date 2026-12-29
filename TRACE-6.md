# Trace 6 development and verification

This implementation builds on `20023fe` (0.13.0). Use this guide to take a goal from a first draft to a verified patch. A passing check always refers to a particular revision. Live accounts, device runs and release signing require separate evidence.

The npm package includes this guide and the sample catalog. The [source repository](https://github.com/Dhaxor/open-context-engine) contains the linked platform guides, earlier release notes, benchmarks and test scripts. Use a checkout matching your build to reproduce the measurements.

## Acceptance ledger

| Area | Demonstrate |
| --- | --- |
| Studio 6 | Switch between Focus, Build, Review, Explore and Fleet. Resume a draft, inspect a task timeline, compare events, branch from a checkpoint and review a verified result on desktop and phone widths. |
| Visual development | Associate a selection with source, compare responsive captures, surface layout, accessibility, console and request failures, review visual changes and use approved references including Figma. |
| First run | Discover frameworks, commands, local models, agents and execution environments. Reach a useful, reviewable first task. |
| Autopilot 2 | Review criteria before execution. Reproduce in an isolated checkout. Record baseline and candidate results, distinguish regressions, require explicit review of exceptions, compare two solutions under spending limits. |
| Continuous engineering | Review scoped event rules for issues, bug reports, CI, PRs, conflicts, dependencies, performance, missing tests, release notes and deployments. Prove deduplication, cost limits and approval boundaries. |
| Workers | Operate a persistent worker locally or via SSH or containers. Reconnect, recover work, review captured environment and handle notifications. |
| Intelligence 4 | Compile task context with measured costs, project memory, historical and current evidence. Inspect predicted impact, dependencies, callers, test targets, APIs and migrations before editing. Correct, export and forget memories. |
| Inference | Route from verified outcomes by repository and role. Keep inference local under an enforced zero-cost policy. Check free provider discovery, hardware fit, model setup and identity. |
| Product surfaces | Validate desktop installers and update controls, VS Code actions, native mobile clients, collaboration, encrypted exchange, notifications and voice drafts. |
| Integrations | Review issue write-back, architecture exploration, repository questions, development servers, profiles, skills, plugins, organization policy and audit export. |
| Measurement | Compare matched conditions and include failures. Measure elapsed time, usage, recovery, verified completion and interaction latency. |

## Targets

The first configured task should succeed within three minutes. Measure 30% lower context use, 25% less time and 90% independently verified completion against a matched baseline. Target 99% interruption recovery, interactions under 100 ms, smooth 60 fps rendering, and zero unauthorized actions or paid inference in zero-cost mode. These are targets. See the [measured results and failure cases](eval/agent/results/trace6/README.md). Keep the [previous comparison and its limitations](TRACE-5.md#local-comparison-conditions) visible.

## First run

Run from a trusted Git project using the CLI built from this checkout. The examples use `oce`. Substitute `node /absolute/path/to/dist/cli/index.js` after `npm ci && npm run build` when testing the development build. Use Node 22 or 24.

```sh
oce trace
oce trace --zero-cost --manage-models
oce trace --offline --check "node --test"
```

Choose **one** command. Set the last check to a trusted command for your own project.

1. With no model choice, Studio looks for an installed, tool-capable Ollama model on loopback. It checks estimated free memory and favors coding models. A project with an existing provider, model, base URL or applicable environment setting can use that configuration. Launch with `--zero-cost` when cloud fallback is unacceptable.
2. Start with **Focus**. For a detected model, open **Check edit support** and choose **Try sample edit** to test two tool calls on built-in data. Model metadata alone cannot establish edit quality. Inspect the current branch, framework and suggested first actions. Ask a repository question or search the indexed source. If no installed model fits, Focus compares free RAM at launch with the lowest known estimate. Unknown model sizes need a manual check. The local model picker refreshes the estimates. You can still explore the repository and keep your draft.
3. Open **Agent hub → Local models**. Review host RAM, device memory where available and model capabilities. In the desktop app, choose **Review download** and confirm the model, disk space and Ollama address in the native dialog. For browser Studio, launch with `--manage-models` to review and confirm a download. This contacts the registry. The Ollama setup default [qwen2.5-coder:7b](https://ollama.com/library/qwen2.5-coder:7b) is approximately 4.7 GB. The suggested model can differ depending on available memory. Cancel during transfer or unload a model to release memory. Actual usage depends on context length, quantization, other processes and GPU offload.
4. **Test model** tests one function call. **Try sample edit** tests a read followed by a precise change to a built-in settings file. Both use local inference and neither executes model-supplied tools. Read, Replace and Verify indicate where an attempt stopped. A pass covers a single example. For stronger evidence, attach a graded task report for the same model digest.
5. Before the first change, choose a task with objective success criteria and start with one reviewed check. A command can run arbitrary project code. Check its contents, the selected model and the console output it may receive. Start the task in an isolated checkout, review its result and land only the revision you verified.

### Models, accounts and privacy

- Use `oce trace --accounts` to connect a provider already configured in the launch environment. In **Agent hub → Accounts**, inspect the destination, billing type and access. A separate account may use an environment variable such as `OPENAI_API_KEY_TRACE_STUDIO`. The suffix is a visible label. Connection grants are scoped to this project and its worktrees for the process lifetime. Disconnect revokes future access. External CLI login stays in each program.
- **Find local API models** reads the model list from a loopback OpenAI-compatible runtime. Use the local setup command below for a persistent llama.cpp endpoint. Choose **Use** to change recipients. A handoff can share the current conversation, references and earlier tool results on the next request. Verify current quotas before choosing a free-tier provider. It may bill once its allowance runs out.
- `oce --zero-cost --print "Explain the entry point"` uses a local runtime for one session. `oce setup --zero-cost` saves a user-level inference policy, defaulting to Ollama and keyword search. For a trusted llama.cpp server use `oce setup --zero-cost -p custom --llm-model local --llm-base-url http://127.0.0.1:8080/v1` with the served model name. Choose `--embeddings local` with downloaded embedding weights or `--embeddings ollama` with the local service. Restart clients after changes. `oce setup --allow-paid` removes the saved restriction.
- In local-only mode, the default keyword search keeps an existing vector index intact. Trace builds a separate `keyword/context.db` under the store. Shared sessions, memory and audit history stay in the original directory. With the policy saved, `oce status` lists both paths. `oce clean` requires an explicit `--store-path` in this case. Opting out returns to your regular configuration. A deliberate reindex with an explicit embedding provider can still replace an index.
- `--offline` also requires isolated checks and disables remote providers, external agents, tracker access, previews, downloads, pairing and other network integrations. Prepare the runtime and weights first. A local proxy can itself forward requests and a trusted program can use the network. Trace cannot enforce a machine-wide network or billing policy. Keep model endpoints on a host you control.

## Studio

Open a Git project with `oce trace`. Switch with Alt+1 through Alt+5 or the top bar. Narrow screens use a selector. Focus keeps the draft and conversation for each session. Build shows recent files, agent activity and the configured local preview. Review shows recorded changes, check results and checkpoints. Explore opens the project graph and its source evidence. Fleet groups pending work by project, including approvals and disconnected sessions. Project setup suggests questions, environments and commands based on local manifests. Detected commands are never automatically authorized.

The execution timeline replays recorded observations and agent responses without billing or repeating actions. Select a checkpoint to compare recorded file edits, rewind, or branch. A branch copies the retained conversation to a separate checkout at the commit shown in the preview. Opt in to replaying recorded agent edits after reviewing their diff. Trace checks file contents and policy first. When Git converts LF to CRLF in the new checkout, Trace verifies the conversion against the pinned commit and checks every expected byte before replaying the reviewed edits. Shell changes, unrelated working files and the original undo chain stay behind. Incomplete, conflicting, or oversized histories may only support a message fork. Neither replay nor comparison counts as verification.

### Editing and recovery

Build opens the current file in a plain editor while syntax support loads. Selecting or editing keeps that control active so the caret and undo history survive. Use **Reload source** to retry syntax support. Drafts stay attached to their original file and revision until saved or explicitly discarded.

**Build** keeps the file, recent activity and configured application preview together. Choose a file or follow a source link. Desktop widths use the bundled editor. Compact widths use a plain text editor. A saved revision must match the on-disk file. After a conflict, recover the draft and compare it with the newer version before saving. The saved text becomes a working-tree change for review.

The browser removes the access key from the address bar on first use. If a reload asks for access, reopen the complete Studio link from the running process. Trace retries temporary connection failures automatically. Replaying the conversation sends no model request.

Unsent prompts and file drafts belong to their project, session and revision. After a disconnect, reconnect to the same worker. If another client closed the checkout, copy the remaining draft from the recovery view. Closing a tab or quitting the desktop app can lose in-memory drafts. Studio warns before unloading where supported.

**Dictate a message** accepts an editable transcript. For example, say “Plan offline reading. Verify that bookmarks still work.” Choose **Review task** to edit the proposed steps and manual checks, or add text to the draft. Search and navigation have separate actions. Check the speech processing option before using a microphone. In local-only mode, voice recognition requires on-device support and installed language data. Typing works without microphone access.

### Editor integration

In a trusted VS Code workspace, **Open Context: Open Agent in Editor** shares the active sessions with the sidebar. The extension uses its own authenticated editor bridge without a Studio HTTP listener. Open a citation in VS Code, inspect impact, review memories, follow a timeline and run a checked task. Choose an allowed check, review the command and folder in the native prompt, and allow it for that window. Save the affected editor buffers before verification and landing. The extension uses the editor's own browser preview for a loopback app. Use browser Studio for full model administration, live sharing and multi-project controls.

To test a packaged build, extract a trusted, locally built VSIX **outside** the checkout. Set `OCE_TEST_EXTENSION_DIR` to the absolute path of the extracted `extension` directory. Set `OCE_TEST_VSCODE` to an installed executable for an offline test, then run `npm --prefix extension run test:e2e` (use `xvfb-run -a` on headless Linux). The runner checks the package identity, uses a temporary editor profile and runs the real extension against a scripted server. CI exercises the source build on the oldest supported editor and the VSIX on stable.

### Visual development

- With Playwright installed, start with `oce trace --inspect-app http://127.0.0.1:3000` for an app you trust. **All sizes** opens fresh isolated pages for desktop, tablet and phone. Each inspection can trigger the app's own requests. Check console and request logs, compare to an in-memory baseline and inspect layout hints.
- **Locate source** ranks current indexed code by explicit `data-trace-source="src/Button.tsx:24"` markers, test IDs, DOM IDs and visible text. Confirm candidates in the editor. Dynamic components and generated pages can have no match.
- Attach a screenshot or [Figma frame](integrations/figma/README.md), inspect the destination and prepared references, then draft implementation instructions. Exporting from Figma does not send data to a model.
- Record a trusted local baseline with `oce browser-test http://127.0.0.1:3000 --record-visual /private/example.json`. Compare the same scenario with `--compare-visual /private/example.json --max-change 0.5`. Use `--mobile` or `--tablet` on both runs. The default allows 0.5% of pixels to change, with a 24-level per-channel noise allowance for JPEG. Protect the baseline like a screenshot. `--audit-ui` adds heuristics for visible controls, overflow and labels. These hints do not certify accessibility.

## Autopilot and intelligence

- Draft success criteria with a task. An explicit approval binds them to the configured command list. For a bug, name a check and the expected failure text. Trace runs the baseline in the isolated checkout before editing and compares final check outcomes. If a passing repair also edits, removes or renames an existing test, review its original assertion before confirming the result. For both repairs and new regression tests, inspect any changed runner. The evidence view retains the first detected path after your decision. This check compares the Git trees, uses common test names, runner configuration names and direct script paths, and cannot identify every wrapper or generated test. A new test alone does not require extra approval. A human decision or a documented exception can resolve a manual criterion. Failed commands always block landing. Review decisions are revision-specific.
- Choose **Compare two solutions** with two eligible agents. Each works from the same Git commit in its own checkout with a separate share of the approved budget. Review results, costs, test changes and dependencies before choosing which diff to inspect. Comparison never merges a branch. Spending reservations use known rates and are not invoice guarantees.
- Inspect the compiled context estimate, stale evidence, likely consumers, test candidates, API and migration risks. Short code excerpts are opt-in. Classify a note, mark its confidence, approve it for task prompts, correct it or forget it. Private notes stay out of compiled prompts. The adaptive route needs independent evidence from successful runs of similar tasks.

## Workers and environments

- Use `oce environment --save /absolute/path/build.json` to capture the Trace and Node versions, native ABI, platform, architecture and hashes of supported root-level dependency and toolchain inputs. Compare on the target with `oce environment --compare /absolute/path/build.json`. Use `oce trace --environment /absolute/path/build.json` to require a match at startup and before task execution, including a resumed task. The record neither installs dependencies nor proves what is in an actual dependency directory.
- Run `oce worker start -w /srv/app --model qwen2.5-coder:7b --check "node --test"` for a supervised local Ollama worker. Use `--environment` to pin a record, `--sandbox-shell` to require supported OS isolation, and `--auto-edit` if you approve edits. For other configurations, start `oce trace --background --no-open` on the target directly with its usual options. No credentials are copied between machines.
- Use `oce worker connect -w /srv/app` and open the private URL on the same device. Add `--ssh <trusted-host>` to any worker command to use an existing [SSH configuration](https://man.openbsd.org/ssh_config) with working noninteractive access, verified host keys and oce on PATH. For self-hosted Docker use `--container <id>` and an absolute path in the running container. See [disposable environments](integrations/docker/README.md) for a reviewed, temporary copy.
- Studio stays on the target. A local loopback gateway provides a fresh, short-lived browser link for this connection. Keep the URL private. The [multiplexed connection](https://nodejs.org/docs/latest-v22.x/api/http2.html#http2performserverhandshakesocket-options) only transports Studio requests. Closing the local connection leaves the worker running. Reconnect with the same command. A lost link reconnects to the same supervisor without replaying actions. If the supervisor is replaced, explicitly attach again. Check the queue before resubmitting work with an uncertain result.
- Use `oce worker status` and `oce worker stop` with the same target and workspace to manage the service. Target sign-out, a stopped container or loss of power can stop the service. Only explicitly approved schedules resume on restart. See [background recovery](TRACE-5.md).
- With `--inspect-server`, check **Keep server running for 30 minutes** during launch review. Reuse is bound to the process, checkout and approved files. The temporary app can retain state between captures. Select **Stop server** to discard it before switching branches or editing the snapshot. Only run trusted server commands. These run with host access.

## Events and tracker updates

Open **Fleet → Engineering rules**. Choose a source, event kind, instructions, limits and approval policy. Optionally match literal text in the title or reference, ignoring case. The filter is applied before storing the event or counting a run. Review the current repository and check commands. For automatic work use a trusted local event and an eligible priced or zero-cost model. Connected sources require approval. The host rechecks the event before creating a task, remembers handled versions and can pause a rule. Rules are local to the project. Reopen the panel after restart or opt in to scheduled recovery with `--resume-scheduled`. A deployment event runs configured checks. It does not publish a release.

For project check history, the performance rule looks for a check taking over 500 ms and more than 1.5 times its recent median. It needs three comparable passing timings. It uses the same Git base, command list, check position and plugin names, with up to eight earlier runs. This is a prompt to reproduce under controlled conditions. Legacy reports without a suite fingerprint are excluded.

Live issue feeds are read-only by default. Add `--issue-comments` alongside a connected tracker to enable **Fleet → Issue comment** in authenticated loopback Studio with one project. Choose a recent open issue, write a short update, review its destination and text, then confirm. Approvals expire in two minutes. Trace checks the issue version again and submits at most once per ticket. Check the tracker directly after a network interruption. Never paste secrets. Review the issue's visibility before posting. The tracker decides who can see the comment.

Supported connections use [GitHub comments](https://docs.github.com/en/rest/issues/comments) via gh and `--github owner/repo`, [GitLab notes](https://docs.gitlab.com/api/notes/) with `--gitlab-issues <project-id>`, [Linear GraphQL](https://linear.app/developers/graphql) with `--linear-issues <team-id>`, and [Jira Cloud comments](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/) with `--jira-issues <cloud-id>/<project-key>`. Use your existing scoped tracker access with comment permission. Anonymous GitLab access remains read-only.

## Alerts, collaboration and device sync

- **Inbox → Alerts** can notify you of decisions or a wider set of updates across open projects, including blocked work and verified results. Configure quiet hours, snooze and an optional reminder after ten minutes. Notifications contain generic status. Browser and desktop alerts require a running client and operating system permission.
- For a temporary discussion, launch with `--review-port 4872` and configure `--review-origin` when using a dedicated private HTTPS forward. Share only the single-use collaboration invitation. Compare the code, confirm the guest and approve the short brief. A 15-minute room shares that brief, progress and discussion. Guests can propose a prompt. Only the owner can move it to the draft, send it, authorize a tool or land work. Use [live review](README.md#review-a-diff-together) to share a specific diff.
- For a long-running task use `--phone-port 4871` and a separate private route to that port. Connect a [native companion](mobile/README.md) or phone browser. A **progress-only** grant allows reconnects within its lifetime, including background checks, without any approval or answer rights. Ordinary sessions expire after 25 seconds without contact. OS scheduling can delay background alerts. Keep the worker awake and revoke unneeded grants. The Studio URL grants substantially more access than either companion link. Never share it.
- **Device sync** creates a portable encrypted file for selected saved layouts, task profiles and approved, current project memories. Move it using a drive you control. Open a copy on another device, review each difference, confirm profile recipients and apply the intended items. Memory sources must match local files. Edit the file draft separately from local changes. Browsers with writable file handles can update a connected file after a freshness check. With other browsers, download a new copy.
- Encryption and decryption use Web Crypto in the window. The v1 format uses AES-256-GCM with a fresh salt and IV and derives its key using PBKDF2-SHA-256 with 600,000 iterations. Keep a unique passphrase of at least 14 characters separately. Trace cannot recover lost passphrases. The limit is 2 MiB and 200 items. Selected items can include sensitive instructions. Applied profiles and memories are sent to the current Trace host. Sync excludes account secrets, sessions, running tasks and tool authorizations.

## Desktop and extensions

See the [desktop guide](desktop/README.md#signed-desktop-distribution) for installer targets, channel verification and the manual signing workflow. Portable development builds stay on manual installation. Official builds require protected signing material, platform checks and a reviewed channel manifest. Check for updates from the desktop menu, opt in to automatic downloads and restart after saving work. Packaging and verification are separate from publication.

In **Plugin marketplace**, choose **Verification checks** or **Agent skills**. Inspect the version, digest, access and full content before enabling an item. `--plugin-catalog` accepts a trusted [local catalog](examples/trace-market.json). Skills supply text to selected stages. Adding a skill to a profile takes a copy. Review and update existing profiles individually after an upgrade or removal. The catalog grants no shell or account access.

## Project controls

**Project setup → Workspace controls** records or compares the environment on the running worker. Keep a known-good record outside the repository. `oce environment --save <file>` and `oce environment --compare <file>` do the same from a terminal. Launch with `oce trace --environment <file>` to require matching inputs. This compares selected dependencies, runtime details and configuration. It does not install dependencies or prove that two machines are identical.

Use `oce trace --require-org-policy` for work that requires an organization's verified, locked policy. Recheck before task execution. An administrator should protect the launcher and policy separately. The switch alone cannot enforce machine-wide restrictions. Inspect the active policy and download a summary from the host. `oce audit --export-summary <file>` verifies the available chain before writing an aggregate. Keep the original log locally to investigate individual actions. Summaries leave prompts, raw tool arguments and paths out.

## Architecture, planning and regression evidence

In **Explore** select a module, then follow its callers or imports. The center shows the currently inspected module. **File map** switches to its busiest connected file. Follow a path back using the previous destinations above the graph. Source evidence opens the indexed file or declaration, with a freshness check. An isolated folder with internal links starts at file level. File paths are scoped to each project. Package links are inferences from manifests.

When a task mentions an indexed symbol or an API implementation, the planner can follow actual call chains and match HTTP, gRPC or GraphQL clients, handlers and contracts within the checkout. The task pass prioritizes the selected paths, with up to 64 files, 1 MiB and 120 service sites per protocol, plus a time limit. Partial results, dynamic dispatch, unresolved imports and ambiguous endpoints warrant manual review. Use Explore for broader scans.

Use **Reproduce first, then pass** for an existing failing command. For a passing suite that lacks coverage choose **Replay a new regression test**, name one new test file, pick a check that discovers it and enter distinct failure and success messages. Trace checks the untouched baseline, runs the normal checks on the patch and replays that test file from the candidate Git tree on a temporary checkout of the original commit. A passing proof includes the test blob ID, the expected failure in the replay and the expected success on the candidate. The setup command runs again when configured. The test must be a regular UTF-8 source file under 128 KiB. A blocked, timed out or interrupted baseline cannot establish a failure. Command output is bounded. Use focused checks and stable messages. This measures the behavior of the chosen test. Review test quality and runner changes before landing.

## Reproduction

Build with `npm run build`. Browser exercises need Playwright, Chromium and axe-core. Use isolated test profiles and local fixtures. No provider credentials are required by the following checks.

| Test | Observable result |
| --- | --- |
| `node scripts/check-worker.cjs` | A real background service continues during a disconnect. SSH and Docker transports use local test processes. |
| `node scripts/check-live-issues.cjs` | Intercepted issue reads and reviewed Jira write-back, stale issue checks and mobile accessibility. |
| `node scripts/check-server-preview.cjs` | Build once, repeat a capture, stop and clean up, inspect files on mobile and verify request contents. |
| `node scripts/check-zero-cost.cjs` | Check redirect refusal and saved cloud defaults. Exercise a populated vector store, keyword search, shared memory, cleanup and byte-for-byte preservation after opting out. |
| `node scripts/check-visual.cjs` | Unchanged and changed captures, layout audit, mismatched viewport and refusal to overwrite. |
| `node scripts/check-studio6.cjs` | 320, 375, 1024 and 1440 pixel modes, retained drafts, criteria, responsive inspection, source navigation and isolated branch replay. |
| `TRACE_TEST_BUILD=1 node scripts/check-studio6.cjs` | Delayed or unavailable editor assets, typing before syntax support, caret, file editing, conflict checks and undo. |
| `TRACE_TEST_SESSION=1 node scripts/check-studio6.cjs` | Worktree scope, disconnect, external close and recovery of both kinds of draft. |
| `TRACE_TEST_PAIRS=1 node scripts/check-studio6.cjs` | Independent patches, a changed existing test, review after a viewport resize, new regression tests replayed in disposable checkouts, deliberate decisions and spending guards. |
| `TRACE_TEST_VOICE=1 node scripts/check-studio6.cjs` | Simulated speech, localized drafts and explicit task review. |
| `TRACE_TEST_REPORT=1 node scripts/check-studio6.cjs` | Simulated PR review, changed-input refusal, local verification and report export. |
| `TRACE_TEST_ALERTS=1 node scripts/check-studio6.cjs` | Permission, reminders and generic notification content. |
| `TRACE_TEST_START=bare node scripts/check-studio6.cjs` | First-run discovery, transient listing failure, lost authorization, return to the retained conversation and local model checks. Repeat with `empty`, `memory`, `unknown` and `offline`. These startup tests set RAM readings in the test CLI so available memory on the runner cannot change the expected choice. |
| `node scripts/check-models.cjs` | Local inventory, cancellation, sample editing, recipient selection and routing with a fixture. |
| `node scripts/check-live-review.cjs --collaboration --forwarded` | Separate owner and guest, invitation, scope, proposed draft and revocation. |
| `node scripts/check-device-sync.cjs` | Independent browser profiles, private file, conflict handling and revalidation. |
| `npm --prefix desktop run check:updates` | Stage the same updater used in release builds. Check consent, eligibility, failure handling and download behavior with local fixtures. Requires root and desktop dependencies. |
| `npm --prefix desktop run test:pack -- --dist` | Build the native package, launch with a temporary profile and test the native download prompt against a loopback fixture, model selection, draft retention, approval, verification and workspace switching. See [desktop setup](desktop/README.md). |
| `node eval/agent/recovery.cjs` | Cut the browser connection before and after writes, including gaps beyond 2,000 events. Verify the unsent draft, ordered transcript, file bytes and call count. |
| `node --test eval/agent/check-results.test.cjs` | Validate paired and Trace-only runs and reject alterations to the stored measurements. |
| `npm run check:mobile` | Java and Swift protocol checks against a real temporary phone listener. See [native build prerequisites](mobile/README.md). |

Launch each exercise separately. Keep the credentials and home directories of real users out of test environments. See [local agent evaluations](eval/agent/README.md) for the task definition, permission comparisons and instructions for `npm run bench:context` and `npm run bench:studio`.
