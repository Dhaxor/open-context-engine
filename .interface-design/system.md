# Open Context Engine — interface design system

Surfaces sharing one direction: the marketing site (`web/`) and **Trace**, the
agent workspace — which renders as a browser app (`src/trace/studio/`), a
terminal app (`src/trace/tui/`), and a desktop shell (`desktop/`). Same world,
different jobs; the site argues, the workspace works.

**One view model, three renderers.** `src/trace/view-model.ts` folds the
TraceEvent stream into state; Studio and the TUI both reduce with it. Turn
grouping, streamed-text coalescing, the approval lifecycle, and reconnect
behaviour are decided once. A discrepancy between surfaces has to be a
rendering bug, never a logic one — and the whole fold is testable in Node.

## Direction
"The instrument, not the brochure." An editor at night: the product inherits the
CLI's own world — terminal session as hero, chunk labels on sections, evidence
over adjectives. Dark-only, committed.

## Tokens
**Trace is the source of truth: `src/trace/tokens.ts`.** It generates the
`:root` block that `build-studio.js` inlines into the Studio shell, and it maps
the same values to 24-bit ANSI for the TUI. One file, two renderers — there is
no second copy of a colour anywhere. `web/oce.css` predates it and holds the
same values by hand; `src/trace/tokens.drift.test.ts` fails the suite if the
two ever disagree on a shared token.

- Surfaces (one hue, lightness steps only): `--void #0a0d12` page · `--panel #10151c` · `--lift #161c25` · `--overlay #1b222d`
- Edges: `--edge rgba(219,230,242,.08)` · `--edge-hi .16` · `--edge-faint .05`
- Ink (4 tiers): `--ink #e8edf4` · `--ink-2 #a8b3c0` · `--ink-3 #6e7a88` · `--ink-4 #48525e`
- The one accent: `--prompt #45c4e9` (+ `--prompt-dim` 12% fill). ~10% of any view.
- Semantic only: `--ok #3fb950` · `--warn #e3b341` · `--del #f47067`
- **Score ramp** (`--score-0…4`): `#45c4e9 · #3fa9cc · #358ead · #2c748f · #245a70`.
  One hue, falling luminance. A rainbow would read as five categories; this
  reads as one scale. `scoreColor(n)` is the only way to pick a step.
- **Context buckets**: retrieval takes the live accent because it is the bucket
  a user can act on; files/history/system/tools recede into surface tones.

`src/trace/tokens.test.ts` enforces the rules mechanically — one hue across
surfaces, monotonic ramps, hairline-only borders, every `var()` in the
stylesheet declared, and no hex literal in the CSS.

## Type
IBM Plex Sans (body) + IBM Plex Mono (labels, metrics, paths, terminal).
- Site: 1.25 from 15.5px.
- **Trace: 1.25 from 13px** — 11 / 12 / 13 / 14 / 16 / 18 / 22 / 28. A workbench
  is denser than a page. Weight + colour carry hierarchy at equal sizes.
- Headings tracked −0.016…−0.022em. Every dynamic number is `tabular-nums`.

## Depth strategy
Borders-only (hairline `--edge`), elevation by surface lightness. Two exceptions,
both earned: the site's hero terminal gets one soft drop, and Trace's command
palette gets `0 24px 48px -24px` because it genuinely floats.
Radius scale 6 / 10 / 14. Spacing on an 8px grid. Site width 1104px.

## Trace layout — proportions are the argument
`44px | minmax(0,1fr) | 320px`, with the status bar spanning `1 / -1`.
- **44px spine**: a gutter, subordinate — a margin note about time.
- **320px rail**: near-peer with the transcript, because the claim of this
  product is that the evidence matters as much as the answer.
- Both the grid row and the transcript column are `minmax(0, …)`. Grid tracks
  default to min-content, so one long code line will otherwise widen the whole
  shell instead of scrolling inside its own `<pre>`.

## Signature elements (reuse these)
**Trace**
- **Evidence rail** (`.rail`): segmented budget meter + legend, then ranked
  `.chunk` rows — score (tabular, ramp-coloured) · 22px meter · path:lines ·
  pin/evict on hover. `.edge-chip` under a row names the graph edge that pulled
  it in, with direction preserved ("called by" ≠ "calls").
- **Spine** (`.spine`): hash-chain shas as a vertical timeline. 7px dot, 44px
  hit target, `data-current` / `data-restorable`.
- **Retrieval readout** (`.readout`): replaces the spinner —
  `⟐ retrieved 5 · top 0.94 · graph +2 · 251ms`, plus a `keyword-only` warning
  when ranking is degraded and `−n dropped` when the packer cut results.
- **Patch card** (`.patch`): head with risk score + caller count, diff body
  (`+++`/`---` are `meta`, never add/rem), y/always/n footer with the primary
  focused on mount.
- **Status bar**: model · tokens · chunks/mode · branch · spacer · context · ⌘K · audit ✓ sha · live.
- **Session switcher** (`.sessions`): parallel sessions stack at the TOP of the
  spine, separated from the timeline by a rule. Two different axes — which
  conversation, and when within it — sharing a gutter but not a run of dots.
  Each chip carries the branch initial, a dot while running, and a count of
  files changed: the questions you actually have about a session you are not
  watching. 26px chip, 44px target. The highlighted chip is what THIS window
  shows, not what the server calls active.
- **Sub-agent block** (`.subagent`): a delegation, indented behind a rule,
  quieter than the main thread. Open while it runs — silence is the complaint —
  and collapsed on completion, when the report matters more than the search.
  Nested answers step down one type tier so the main thread stays dominant.

**TUI** (`src/trace/tui/`) — the same five zones, at a terminal's proportions
- Layout `[5 gutter][transcript][34 rail]`, header above, composer + status below.
  The rail appears at ≥100 columns and is togglable with ctrl+r down to 60.
- The spine compresses to a 5-column gutter: the checkpoint sha printed beside
  the prompt that opened its turn, accent-coloured on the current turn.
- Score ramp and budget meter carry over exactly — the meter is drawn with `█`
  runs in bucket colours, the scores use the same five cyan steps.
- Truecolor when `COLORTERM` says so, the 16-colour palette otherwise, nothing
  under `NO_COLOR` / a pipe / `TERM=dumb`.

**Site**
- Terminal window (`.term`), chunk label (`.chunk`), ranked results (`.result`),
  hash-chain divider (`.hashchain`), plan spec-sheet (`.plan`), wordmark `oce`.

## Component measurements
- `.btn` — 32px min-height · 6/12 padding · 6px radius · 11px · `scale(.97)` active
- `.icon-btn` — 20px glyph, hit area extended to 40px with `::after { inset:-10px }`
- `.chunk` — 5px vertical padding · 27px score column · 22px meter · faint rule
- `.chunk-score` / any score — always `toFixed(2)`, so the column never reflows
- Token counts — one rule everywhere (`format.ts: tokens()`), rounded *before*
  the unit is chosen so 9,950 and 10,000 do not render at different widths

## Motion
Trace: 180ms popovers, 220ms panels, ease `cubic-bezier(.23,1,.32,1)`, 40ms
stagger. The transcript stream itself does not animate — it is watched a hundred
times a day. Site: 420ms reveal, 60ms stagger, progressive enhancement so no-JS
always sees content. Press feedback `scale(.97)`. `prefers-reduced-motion` kills
movement and carets everywhere.

## Content voice
Evidence-dense, no adjectives-as-claims: real metrics (recall@10 0.977, 251ms,
450 tests), real commands, real session output. Sentence case. Empty states say
what the panel is *for*, not that it is empty.

## Hard-won details
- Serve Studio assets with `no-cache` + ETag **and** stamp the bundle URLs with a
  content hash. Stable filenames plus any positive `max-age` means an upgraded
  `oce` can serve a new API to a cached Studio — which presents as mysteriously
  missing data, not as an error.
- A fresh subscriber must receive session state **and** the whole retained
  buffer. Anything less shows an empty transcript beside a "live" badge.
- Flex children in a status bar need `min-width: 0`; otherwise the bar is what
  scrolls the page.
- Every TUI frame line is padded to exactly the terminal width. That single
  invariant is what makes row-diffed redraw safe: a shorter line can never leave
  the tail of a longer one behind, which is the usual cause of a terminal UI
  that slowly fills with debris. Resize discards the frame cache and repaints,
  so "resize the window to fix the rendering" is the repair path rather than a
  workaround for one.
- Style helpers are bound arrow properties, not prototype methods. Renderers
  naturally write `const c = warn ? theme.warn : theme.ink3`, and an unbound
  method throws at call time.
- Never restore a desktop window onto a display that is no longer attached —
  opening off-screen is indistinguishable from failing to start.
- Notify on exactly three things: an approval is waiting, a turn finished while
  the window was in the background, or an error. Notifying on progress teaches
  people to ignore the app.
- Switching session clears the view model completely. Everything is
  per-session, the cursor included; carrying any of it across splices two
  conversations into one transcript.
- A sub-agent's work never touches the context ledger. The child works in its
  own window, and counting it would make the rail lie about the main thread's.

## Studio workspace and review

Design for the developer who returns to an agent mid-task. Keep the active
branch visible, the draft recoverable and the evidence for landing beside the
diff. Use the shared Plex scale and surface tokens above. Keep 8px as the
rhythm, with 4px half steps for tight controls.

- **Workspace header** — align `.taskbar` and `.rail-title` on a 56px minimum
  row with 8px by 16px padding and a single bottom hairline. Use 16px/600 for
  identity, 12px Mono for the session name. Truncate the name first so Review
  stays reachable.
- **First task** — center a 520px maximum column. The 28px heading leads into
  52px minimum action rows separated by hairlines. Use `--lift` on hover
  and `--prompt` on press. Keep task starters editable before sending.
- **Composer** — 12px inset, 14px corners, `--edge-hi` at rest and `--prompt`
  on focus within. Keep separate in-memory drafts by session until page reload.
  Revise in composer brings a plan back for editing without sending a turn.
  Taskbar, rail, composer and review buttons use a 40px minimum height.
- **Evidence** — show source or pinned/excluded state with the token count
  in 11px Mono using `--ink2`. Cap the plan at 24vh and scroll it locally
  so a long plan leaves room to inspect the supporting chunks.
- **Review** — use a native modal dialog. Keep the title and file totals
  above the checks, the diff on `--void` and the landing consequence beside
  the action. Cap the panel at 90dvh and checks at 36dvh. Reveal the diff
  in 600-line increments. Leave the primary checkout review-only.
- **Verification** — announce status in a polite live region. Show the commands
  before execution. Pair each result symbol with its command and duration in a
  12px Mono summary, with wrapped output inside native details. Distinguish
  Git-only checks from project tests. Keep failure, changed files and a stale
  target actionable through refresh and rerun. Enable landing only for a
  passing result on the current snapshot of a landable session.
- **Narrow screens** — at 800px and below, reserve 48px for connection status
  and controls. At 600px and below, use 8px panel padding, 4px gaps and a 22px
  starter heading. Wrap review actions and long output before hiding text.

Exercise the built workspace with `node scripts/check-studio.cjs` in Chromium.
Check both desktop and narrow layouts, failed checks, correction, landing
and draft isolation across sessions.

### Studio 3.0 · project workspace

- Align the project sidebar and inspector with the 60px task header. Reserve
  224px for project navigation and 332px for the inspector. Drag or use the
  arrow keys to adjust the inspector between 292px and 480px. Collapse it
  into an overlay at 1080px and collapse project navigation at 900px.
- Keep all three panes on graphite `--void`. Separate them with `--edge`.
  Use `--panel` for the composer and dialogs. The active branch and selected
  inspector view use cyan on `--prompt-dim`. Use amber for a pending approval.
  Bundle Plex Sans and Mono locally. Retain the compact spine for embedded hosts.
- Show the task goal and proposed scope before starting. Keep progress beside
  the current task, with attempts, reported tokens and explicit pause and cancel
  buttons. Logs expand in place. Show passing results for the exact snapshot
  inside Review. Keep the final merge under human control.
- Trace a file from its source node to indexed references, dependencies and
  candidate tests. Use 40px minimum hit areas for file and symbol links, show
  why a test matched and distinguish a file name match from an indexed edge.
  Open the source in a large native dialog. Save only on request and surface a
  stale revision before overwriting a user's edits.
- Exercise the new controls in `scripts/check-studio.cjs` with the real CLI
  server, temporary worktrees, a deterministic local model and Chromium.

### Studio 4.0 · from source to verified change

- Keep the existing 224px navigation, resizable evidence pane and 60px header.
  Graphite surfaces share the same background. Use borders for depth and the
  4px spacing unit. Use 8px between related controls and 16–24px between areas.
  Retain Plex Sans for the 14px reading layer, 22px view headings and Plex
  Mono for paths, check durations, model usage and revision identifiers.
- Give the active task or draft the central pane. Put the next-turn agent at
  the composer and show the selected engine in cyan. A handoff retains the
  conversation. Disclose shared context before the first request.
- Connect sources, dependencies, proposed tests and changed files with thin
  branches. Each file row has a 40px minimum target. Keep predictions separate
  from checks that ran. Show estimates with ~ and verified results in green.
- Show queue stages along a single path. Put blocking reasons, attempts,
  evidence and advisory reviews under the relevant job. On small screens
  wrap actions and let approvals take priority over the queue.
- Use native dialogs for local preview, terminal and agent choice. Preview
  annotations and diff comments create drafts. Require confirmation for hunk
  reversal and external delivery. Invalidate old checks after a revision changes.
  Keep the shell transcript visible while Close or Escape drains input. Use the
  existing footer as a live status and keep End shell separate from detach.

### Studio 5.0 · project inbox and inspection

- Keep approvals first across projects. Identify the originating branch and
  session before any action. A row opens the session for review. Keep the
  inbox, report or active draft as the single focal view.
- Reuse the 4px grid, 40px targets, 14px Plex Sans and tabular Plex Mono
  evidence. Use the same cyan accent and graphite borders in every panel.
  Light mode maps those roles to paper, ink and deeper cyan. System mode
  follows the OS, including the editor and detached surfaces.
- Store named panel widths and theme together. Detached panels share the
  current session and its actions. Restore them when their windows close.
- Put captured evidence beside its source, viewport and time. Compare only
  like sizes. Use a keyboard-operable divider for before and after. Annotations
  and speech add to a draft for explicit review before sending.
- Use monospace for exact revisions and measurements. Distinguish estimated
  tokens, unknown prices, inferred tests and executed checks. Keep historical
  reports separate from the controls that authorize delivery.
- In worktree recovery, lead with the repair instruction. Group the saved
  branch and copyable path in a graphite inset with wrapping Plex Mono,
  16px section gaps and 12px inset padding. Keep the cyan 40px Reattach
  action separate from Resume. Show failed retries inline and return focus
  to the originating task control on Escape.
- Keep scheduled execution permissions by the start time. Use an unchecked
  40px label row, name the behavior, and state when it expires. Show recovery
  state and the action that revokes it beside the waiting task.
- In Architecture, center the selected module between incoming and outgoing
  links. Show the numbered project alongside its name so clones stay distinct.
  Keep the two source paths beside the exact relationship. Identify inferred
  package links explicitly. Collapse navigation below 960px and turn the
  dependency flow vertically to preserve source labels.
- Keep Git and PR diffs in the same reading order. The left list groups files,
  the dominant panel shows the selected patch, and the bottom row names the
  local commit or external review. Retain the 40px hit targets on hunk and
  comment controls. Below 740px, put file selection behind a Files button.
  Show both conflict sides before any write and keep staging separate.
  After a commit, put any warning immediately above the file list on the same
  surface. Use --warn, 12px vertical and 16px horizontal spacing, role=alert
  and eight characters of the commit ID when known. Keep the draft on a veto.
  Clear it on completion and hide Undo if the staged files or history differ.
  If a merge needs inspection, keep review open and disable repeat landing.
  Show one inline warning above the diff. Hide hunk actions and checks until
  Refresh loads the current review. Keep the same warning on phone widths.
- In Run a task, group the repeat interval with the extra check count in
  the existing two-column field row. Reveal the count only for repeats.
  Distinguish the first scheduled edit from the next verification in task
  summaries. Include the local time and show the remaining count in details.
- In Task reports, connect “Only inspected files” or “No tools called” to the retry outcome with a
  16px cyan arrow. Carry the existing panel color, 12px by 16px inset and
  2px prompt marker into that row. Keep tool use separate from the check
  results. Only the actual checks have green or red verification symbols.
  Explain the shared repair limit in the direct task and routine forms.
- In benchmark comparisons, keep final verification above first-pass
  outcomes and repairs. Put the input and output rates beside model spend.
  Preserve both runs side by side at phone widths, using tabular figures
  and wrapping long labels. Display unknown totals explicitly.
  In Task comparison, lead with shared passes in cyan. Keep elapsed time
  and usage neutral, and spell out the direction relative to B. Compare
  identical successful tasks only. Use 40px Show and Sort by controls.
  Stack the filters on phones and keep the two outcomes on one row.
  Name the failure in text and align times and token counts underneath.
  Keep the scripted tool access check separate from benchmark timing.
  Use a 44px disclosure and one table for Edit, Shell and Web. Mark actions
  that ran in cyan, pending approval in amber, and absent or untested
  tools in secondary ink. Keep words visible alongside the color signal.
  In Local models, place graded task evidence below the synthetic tool
  check in a disclosure. Show the pass count and short model and suite
  digests on the existing inset surface. Clearing or replacing a file
  must clear the previous grade immediately.
- In Symbol impact, label direct references separately from possible
  upstream paths. Use mono file buttons in dependency order. Keep the
  selected symbol cyan and allow the links to wrap on narrow screens.
- Project memory keeps the source revision and currency beside each note.
  Offer convention suggestions in a disclosure. Send them to the existing
  draft field for review and require Save note before tasks can use them.
  Keep unsaved text visible on a stale-write error.
- Put the optional plan under Execution in Run task. Keep the direct path
  compact. Give review the primary action only while approval is pending.
  Show branch and Git tree, then a numbered dependency list with role,
  assigned agent and instructions. Keep revision controls in a disclosure.
  Disable approval when the goal changes. Replace the old approval when
  the proposal changes. Use the same dialog from Inbox and the task strip.
  Keep role charges distinct in the report and allow long labels to wrap.
- In plan review, keep the original step numbers across execution groups.
  Use one inset group for steps that run at the same time. Show the worker
  count in cyan mono above a two-column grid with 12px gaps. Use 24px step
  markers and a vertical border to relate each assignment to the group.
  Below 560px stack assignments with numbers on the left. Show where files
  combine before subsequent steps. Preserve retained paths on blocked runs.
- Rollback belongs beside the ready state. Use the existing task dialog,
  a 40px row for each affected path and an 80px operation column. Label
  removals in the deletion color. Keep both choices visible on phones.
  After reattachment, keep the paused label and show the verified and
  destination tree IDs in mono above the file list. A fresh review opens
  with both choices enabled. Keep the success checkmark for ready tasks.
  Distinguish verified rollback from the earlier passing check in reports.
- Project conventions live below the memory heading in Impact. Open the
  disclosure to sample files. For each rule, show the fixed phrase, state,
  agreement counts and linked filenames. Use 40px rows, mono paths and the
  existing positive color only while approved and supported. A paused rule
  retains its Forget action. Keep this independent of the file note draft.
  For nested packages, use equal 40px Project and Package buttons above
  the sample. Name the nearest indexed manifest in small mono, preferring
  a language-specific marker when two share a directory. If that marker
  changes, show the paused state and retain Forget. Then show the
  current evidence. Keep acceptance and removal local to the active scope.
- In static preview, keep the configured entry and optional button name
  above the viewport controls. Show the captured tree next to its size.
  Compare matching viewports and interactions using the keyboard slider.
  Label both ends with eight-character tree IDs. Put full IDs, action and
  selector in the editable draft when an element is annotated.

### Review before running a server preview

Give the revision, action and expected result one uninterrupted reading order. Use the existing wide Local preview dialog, 16px padding, 12px field gaps and 40px controls. A 720px review column centers the launch decision. Set Git evidence in the cyan monospaced style and place exact commands in the inset surface. Keep a single primary action. On narrow screens replace the form with the approval summary, then restore it on Cancel. After capture, keep a compact tree and viewport line above the image. Show green only for a confirmed text match. Key comparisons by session, route, viewport, interaction and assertion so incompatible captures stay separate.

For a sequence of up to five steps, keep the route beside the viewport at the top of the setup form. Use 12px Plex Mono step numbers in cyan, 13px body text, 40px paired fields, and the shared 40px icon controls for move and remove. Leave a single empty row available for a plain screenshot. Place **Add step** and **Review launch** at opposing ends of the form. At 740px and below, use the first row for the number and controls and stack the fields below. Preserve keyboard focus in the same render when moving or removing a step. Repeat the same numbered order in launch review, the completed-step disclosure and annotated drafts. Give the disclosure 12px padding on the inset surface. Match every assertion and button in a comparison.

### Callers in Architecture

For referenced classes, show a single 720px maximum column with a 24px Plex Mono class name, 20px on mobile. Keep the method filter and matching count in a single 44px control. Group rows by instance and static dispatch, in source order within each group. Align the cyan method names left and line numbers right. Use a right arrow for moving into a path and the diagonal source arrow for opening a document. Return to the same filter and focused method when the user goes back. Use the quieter forwarding row for a parameter type, declared type or base class. These links explain dispatch without changing the call count.

For unresolved evidence, keep the selected path first and add a **Why this scan is partial** disclosure. Use native details and summary, a 44px target, cyan chevron, Plex Mono count, 12px horizontal padding and an 8px gap on the graphite panel. Pair each reason with practical guidance in a 2:3 grid above 960px. Stack them at narrower widths. Report counts without exposing rejected paths, text or errors. Clear resolved reasons on refresh. Offer widening only for limits it can change.

When a caller scan reaches a limit, place **Widen scan** next to the path count below the selected route. Use a graphite inset with the standard edge, 12px padding, 8px gap and 40px action. Keep counts in Plex Mono. At phone width allow labels to wrap. Keep the existing list and filter while loading, replace the action with **Cancel scan**, and restore the selected path by its call sites. After success, move focus to the route heading. Use the same scan mode when refreshing or opening evidence.

Keep file impact and static calls distinct. A filtered 24% list on desktop leads into one path with the caller and destination in 24px mono, 20px on mobile. Number steps in call order, use cyan for call spellings and source jumps, and end at the definition. The source row is the control. Keep the project number and path visible, include columns in the list for calls on the same line and revalidate the chain before opening a file. Place the cursor at the chosen call column and compare the loaded editor revision to the evidence revision. Return to the selected symbol with focus on Trace callers.

A re-export or namespace spread explains the spelling of a call. Place its source jump directly below that call without adding a numbered step. Use the same 44px minimum button, mono text in `--ink2`, an inset of `--s4` and the `--prompt` source arrow. Keep the file on the same line at desktop widths and let it wrap below on a phone. Filter by the intermediate files as well as the endpoints. Disable source jumps during revalidation and require a refresh if an intermediate file changed.

### Service map in Architecture

Switch HTTP, GraphQL and gRPC with three 40px buttons above the list. Let the group wrap at phone widths. Reset the filter and selection when the protocol changes. On GraphQL, lead with the root type and field, then show operation, schema and resolver. Put input and output types with the schema. Keep duplicate definitions visible and distinguish empty stages from skipped files.

Keep the binding name searchable alongside the operation or service. Use the cyan 12px mono source label for a generated binding and put the operation or stream direction beneath it in secondary mono. Identify Document or Client stub next to the project number. Keep the whole row clickable with a 44px minimum height. On phones, stack the binding below the file and keep the source arrow to the right.

For GraphQL fragment paths, lead with the operation and follow each spread in order to the selected field. Link each step to its own file and line, and check all source revisions before opening any of them. Use the existing 44px source rows with an 8px inset along a shared rule, cyan Plex Mono spread names and secondary location text. Keep the root field heading dominant. Count unresolved operations in Partial scan.

### gRPC in Architecture

Keep one qualified service and method above the client, Protobuf contract and server registration. Pair request and reply types with the stream direction. Make the method, file and message types searchable. Flag inconsistent streaming modes near the evidence. Keep source line controls available so developers can decide which definition applies.

### HTTP routes in Architecture

Anchor the reading order with one HTTP method and path in 24px mono on desktop, 20px on phones. Reserve cyan for the method, selected route, source arrows and present stages. Put client, OpenAPI contract and handler in that order along a single line. Hollow markers mean missing indexed evidence. Group request, response and status codes with the contract source. Search spans the path, operation, schema and file. Keep project numbers visible for same-named roots. Collapse the route list on mobile after selection. Revalidate the file revision before opening a source line.

Show a file and exact line at every stage, including the OpenAPI verb. Keep the handler name above its route spelling so parameter differences remain visible. Below 740px place the project and source location on a wrapping baseline with an 8px gap, a 4px gap to the operation and 8px between stages. Preserve the 44px minimum target and the line connecting the three stages.

Keep each generated SDK method next to its own path spelling. The heading uses the contract spelling when available. Reuse the caller scan strip for the file, byte or site limit, with 8px vertical and 12px horizontal padding. Widening preserves filter and selection. Keep the previous rows readable, disable stale jumps and let Cancel scan restore the controls. Return focus to the live toolbar count on success. Fold the completed scope into that count so the three evidence stages have room at 375px.

### Verified repairs

In Intelligence, keep failed and passing trees side by side in the existing
500px modal, including at 375px. Pair status icons with text and eight-digit
mono Git IDs. Lead with the diagnostic category, show the inferred change
and original line span, then the verification count and hint ID. Keep reuse
opt-in. Place Pause or Use opposite Forget with 40px targets. Announce changed
decisions in a live region. Keep review-only and in-use labels distinct.
List separated edits individually using the failing file's original coordinates.
Before the decision buttons, reuse the 40px scope disclosure for **Preview
agent hint**. Render the same content the agent receives in a terminal inset
with 12px padding and small Plex Mono. Preserve newlines and wrap long paths
at phone widths. Keep the full preview collapsed until requested.

### Review CI execution

Keep the PR head and base in paired, equal-width columns on the graphite dialog. Use cyan monospace for the commit IDs and a single directional arrow in the 16px gutter. Keep read-only watching as the default. Reveal setup, checks, limits and commit confirmation together when repair is enabled. Group commands with 8px gaps and 12px inset padding. Keep 40px actions reachable on a 375px screen. In the GitHub watch list, pair each state word with its PR number and short head, then show the reason, expiry and next action. Use red for blocked or failed watches and green for passed checks. Replace watch controls with the task link at dispatch.

### Review references

Use the composer's 40px paperclip and the same review for local captures, pasted images and file drops. The 560px modal leads with the selected model, endpoint origin and accepted formats. Show the prepared image beside its pixel dimensions and size. Expand into a wide dialog for native-size inspection. Keep the message in the session draft. Names and contents wait in memory for the explicit file-count action. Use 12px row gaps on desktop, 8px at 560px and below. Keep the status and decision above the bottom edge at 375×812 with one image and one short brief.

### Local models and routing

Lead with the selected tag and host memory in Agent hub. Use a graphite track for total RAM, cyan fill for available memory and a light tick for the estimate. Pair the bar with available bytes and a fit warning. Keep loaded memory and GPU memory separate from the download estimate. Use Plex Mono for sizes, tool latency and token counts. Keep the review and cancel actions in the transfer row, with a 40px minimum hit area and 8px gaps. Share the existing modal and focus handling. Show elapsed time only after a verified tool response. In Run task, put the receiving agent above the comparison, show ready counts alongside median time and cost, and keep Pin beside each candidate. Place consent directly below the suggested change. Stack the evidence on narrow screens.

### Task spending

In Task reports, keep the daily total and UTC date above the full-width 8px track. Use the prompt color for reported charges, warning for open reservations and the graphite track for the available balance. Name amounts in text. Keep per-request overrides in a native disclosure and outstanding amounts visible. Pair wrapping model IDs with right-aligned tabular USD values on an inset panel, using 8px vertical and 12px horizontal padding. Keep the 40px disclosure action and stack long labels on narrow screens. Report charges smaller than $0.0001 as <$0.0001 so they remain distinct from free calls.

In Run task and Task reports, use the same 40px Tool prices disclosure. Show the number of prices and name missing rates in warning text. Use Plex Mono for exact tool IDs and right-aligned tabular prices with 2–8 decimals. Keep the inset graphite rows on the 8px by 12px grid. Wrap long names and keep each amount together. Distinguish free calls from missing rates. In daily and task totals, pair the human-readable server and tool with the dispatch count and amount. Omit empty charge groups and keep arguments out of reports.

### Worker conflict review

Keep the decision in the existing graphite dialog. Cap it at 940px wide and 88dvh tall, with a scrolling body between the file header and footer. Show the shared original and adjacent lines in Plex Mono above equal A and B choices. Name the worker and step in each option. Use the cyan edge, check mark and pressed state together. Keep the progress count visible beside the review action. At 640px and below, stack the options and wrap metadata. Preserve 40px hit areas. Show the reconstructed file before the single-use confirmation. Closing the dialog postpones the decision.

### Profiles and skills

Keep the goal first in Run a task. The selected profile replaces the manual assignment fields until cleared. Use the same assignment summary in the library and task form, with a cyan execution heading, 84px role column and wrapping Plex Mono values. Display task limits before the skill text. Give each skill a 2px cyan marker and a plain-text preview. Use a separate review step for imports. The 820px library has a 212px project list, 16px body padding and a fixed action footer. At 680px and below, switch the list to a full-width 40px native selector. In reports, label the exact profile version and show rollbacks alongside the task count.

Place the stage picker between the skill name and instructions. Use a 4px grid gap, 40px targets, cyan foreground and an inset 2px selection mark. At 680px and below use three columns. Keep the last selected stage focusable. A separate All stages action restores the default. Put reference previews directly below the text, with mono filenames, character counts and a remove action. Reuse the scope label in the library and Run task. Keep cancellation next to Save on narrow screens.

### Project plugins

For checks that inspect source, name the files and read scope in the grant. Keep limits in the numbered rule above it. Put failed checks first and expand the first failure so its location is visible on a phone. Verification leads with the outcome and affected count, followed by one path and line per issue. Keep source text out of diagnostics.

Use the shared graphite dialog, capped at 892px by 684px and 88dvh. The 260px catalog keeps a search field and refresh button above 44px rows. The selected check leads with provenance, ID and version in Plex Mono. Show the installed rules beside the proposed version in a disclosure. Number each rule in an inset row. Use native checkboxes with 40px label targets and mark newly requested access explicitly. Keep install, update, disable and confirmed removal in the fixed footer. Reset consent on selection or refresh. At 700px and below use a native selector and 16px gutters. In task setup, separate project checks from commands. In Review, show each outcome beside the version that ran.

### SDK access

Fit observer consent into a 548px graphite dialog with a 16px inset. Keep the session and time remaining in view together. Display the comparison code as two groups of three digits in 28px Plex Mono on the inset surface. Separate the required phase and turn number from optional metrics. Start every optional checkbox unchecked, use labels at least 40px high and reset all selections for each new invitation. Require explicit code comparison. Show the exact approved metrics and expiry after connection. Keep the cyan status strip in the workspace until disconnection. Under 580px, use 12px padding and give a single footer action the full row.

### Recurring tasks

Use a 640px graphite dialog with a scrollable body, 16px inset and persistent actions. At phone widths reduce the inset to 12px and stack the three timing cues. Keep the branch next to the name. The inset schedule shows the first start, total runs and a 6px segmented strip with a 4px gap. Reserve cyan for the next occurrence and pair the strip with the issued count. Expose instructions, limits, trusted commands and explicit consent before scheduling. In history, pair the run number with its eight-character base commit and task state. Keep cancellation of future work separate from stopping an active worker.

### Peer review

Reuse the diff’s Plex Mono text and numbered gutter. Keep the selection dialog at most 800px wide. Each selectable line is at least 40px tall. Mark selected rows in prompt cyan, use green and red for the change signs, and show omitted line ranges with a muted gap. Place the exact selection before the save action. In the offline viewer, keep the code and notes side by side up to 1104px overall, with a 32% note column. At 760px or below, move notes under a scrollable excerpt pane. Keep the quoted line and the reviewer’s words visually separate. Previous revisions never borrow current source lines.

### Live peer review

Anchor replies to the selected line. Keep its path, before or after side, number and source visible above the discussion. Use the same excerpt markup and line selection in Studio and the companion. Mark threads with a filled speech icon and the active line with a cyan inset. Put **Next open** beside the unresolved count. Preserve separate drafts per line and let people resolve or reopen a thread without switching views.

Keep the wide view within 1104px. Use a 36% discussion column with a 320px minimum and a 16px gap. At 800px or below, move discussion below a scrollable excerpt pane capped at 31dvh. Keep messages and time labels separate, using Plex Sans for words and Plex Mono for timestamps. Use 12px insets, a 4px spacing grid, 40px minimum actions, graphite surfaces and quiet borders. Keep revocation visible in the author’s dialog footer. Never show the reviewer’s challenge in the author’s view.

For a group, keep the audience choice beside the excerpt preview and default it to private. Disclose the visibility of earlier replies before joining. Place the online count in a native disclosure above the diff. Expanded rows use a minimum width of 248px where space permits, falling back to one column on narrow screens. Each reviewer keeps a permanent number in Plex Mono. Repeat it beside their messages, even after removal. Keep invitations separate from the thread and individual removal separate from ending the whole review.

### Phone access

Use the 548px observer dialog for one phone and one session. Give the invitation its own QR with a quiet border. Use the same six digits grouped in threes on both devices. Keep comparison, duration and the two optional grants together, with all boxes clear on each request. A persistent strip leads back to revocation.

The phone view uses a single column up to 560px wide, 16px gutters and 48px controls. Lead with the current phase and remaining time. Place one complete before-and-after replacement above the counters and six most recent activity labels. Wrap code in Plex Mono. Reserve prompt cyan for connection state and the primary action. Require a second tap for approval. While disconnected, hide source text and decisions. Reconnecting starts a fresh confirmation.

### Imported conversations

Keep the import library separate from resumable history. In a 736px modal, use a 16px inset, 12px list rows and a 40px minimum control height. At 540px or below use a 12px inset and a full-width primary action. The role and original position precede each plain-text message. Pair a cyan tint with a checked box. Search keeps selections outside the current results. Show all selected messages for confirmation and the exact quote in Plex Mono before adding to the draft. Keep the local preview, saved copy and count distinct.

### Issue intake

Open from the task form. A compact file picker expands into an 848px review dialog. At desktop widths use 40% for issue selection and 60% for the exact quoted text. Put the ticket ID in Plex Mono over the title. A cyan tint and pressed state identify the selection. Use a 2px prompt rule for the text entering the goal and a separate opt-in for the description. Keep the remaining character count and Add to goal together. At 700px and below stack the panes in 92dvh, with one third of the working area for filtering and selection. Keep task submission separate.

Show configured trackers as optional 40px controls beside Choose JSON. Opening the picker loads only their labels. On selection, pair the source scope and eligible count with Refresh. Keep the quote readable after a failed check and disable Add to goal until the user reviews refreshed data. Reset description consent on each refresh or source change.

For **Review linked issue**, split the 848px dialog evenly between the saved and proposed quotes. Align the timestamp and description controls above both excerpts. Use Plex Mono and the existing deletion and prompt colors for removed and added lines, with persistent column labels. Stack the two excerpts at 700px. Preserve freehand changes. Offer Remove quote only for an exact, unique paragraph match. Show Unlink when removing the link would otherwise change the user's writing.

### Completion lists and saved layouts

Keep suggestions in the composer's multiline editing context. Link the visible list and selected option to the input. Allow Shift+Tab to enter the list and Escape to restore text focus. Use 40px rows with 8px insets and secondary ink for hints. Keep the selected row in view when navigating by keyboard.

Preserve theme, panel widths and visibility across named layouts. The browser owns layouts per origin. Electron owns them per desktop profile so a port change keeps the same layout. Store up to 12 names of 36 characters. Keep document contents, command drafts and window handles out of saved preferences.

### Verification environment

In Run task, put the execution setting beside the setup and check list. Use a single inset group on `--void` with a 1px `--edge` outline, 8px radius, 12px padding and 8px row gaps. Lead with the environment name, followed by a short explanation of access. Use `--ink-2` and the mono micro size for metadata. Keep command text selectable, preserve whitespace and wrap long paths. Disabled starts must show the reason in words and use `--warn` for emphasis. Allow the heading and detail to wrap independently on phones.

### Setup and verification lifetime

In Run task, keep the operator’s commands in Plex Mono above the muted permissions and worker cleanup note. Use the existing 12px inset, 8px gaps and 8px corners on the terminal surface. Describe detached worker cleanup only when the host reports support. Keep the disabled and sandbox states specific to the actual check policy.

### Desktop verification command

In Run task, keep the goal first and place command approval directly below it when the desktop project has no launch checks. Use a native select with Plex Mono for the literal command and a cyan Review check action. Give both controls a 40px minimum height, an 8px gap and a 12px inset. Stack them at 520px and below. Keep the scope note visible. The native prompt repeats the workspace and command, defaults to Cancel and leaves the draft intact. Keep Start task disabled until the backend reports an approved command.

For desktop session names and inline comments, reuse the Studio modal and its focus behavior. Use a single-line field for session names and a five-row textarea for comments. Preload existing review text, keep Cancel adjacent to the primary action and return focus to the original context.

### Studio 6.0 · from goal to evidence

The person returning to a long-running task needs to identify the active checkout, the last meaningful change and the next decision without rereading a conversation. Keep the project and active sessions on the left, the current work in the middle and inspectable evidence on the right. Put the next action next to its target. Reserve the command palette for discovery and shortcuts.

**Visual language.** The five linked positions on the home route, evidence strip, checkpoint spine, architecture graph and comparison views represent real branches, stages or relationships. Give the current position a cyan fill or outline with a name. Use green for passed checks, amber for decisions, exceptions or stale inputs and red for failures. Always pair status with a symbol or text. Reuse the IBM Plex Sans 13px body, Plex Mono 11–12px for evidence and tabular figures, and 18/22/28px headings with tighter tracking. Use the graphite surface levels and 1px edge tokens for depth. Controls take a 6px radius, groups 10px and dialogs 14px. Work on the 8px grid with 4px half steps. Keep motion to existing focus, press and dialog behavior.

- **Mode bar**. Focus, Build, Review, Explore and Fleet switch in place with Alt+1–5. Use 40px minimum targets and 8px by 12px padding. Remove icons at a taskbar width of 797px and use the native selector at 566px. The selected mode retains its color under the pointer. Preserve drafts across mode and project changes.
- **Focus**. The initial project area is at most 540px wide. Lead with the branch, actual project and linked code/test pair. Use 48px action rows with one verb each. Keep the composer available. When a task starts, replace setup with its goal, progress and next decision. While connecting, wait for the session and workspace to load before showing setup. Provide retry for an interruption and fresh-link instructions for a missing access key.
- **Build**. Above a container width of 727px give the editor and running application a 1.2 to 1 split. Stack them below that width. Place working files and agent activity underneath. Render verified source in a native editor as soon as it arrives. Use Plex Mono at 13px with 12px by 16px padding on desktop, 16px for touch. Keep the focused editor in place if syntax support arrives late. Keep unsaved text tied to the original project, session, file and revision. Recover closed-session drafts through a read-only copy dialog with explicit discard. The desktop quit dialog defaults to keeping the work open.
- **Execution timeline**. Show Goal, Evidence, Work, Checks and Result for the current turn or task. A checkpoint provides a replay position. A response, saved change or checkpoint alone earns no passing mark. Distinguish accepted exceptions from measured passes. The replay dialog is at most 1040px wide. Its event list takes 32% with a 200px minimum. Use 48px rows, 12px insets and a separate playback strip. At 680px viewport width place the list above details. Keep the active event visible through rotation and announce the event name with its position on the playback slider. Freeze the event sequence during playback. At narrow widths preserve accessible labels when the visible text drops away.
- **Review**. Pair each criterion with the evidence that could settle it. Keep baseline, replay and candidate distinct. Make failed checks and unresolved conditions easy to locate. Display alternatives side by side with the same fields and stack at 660px. Keep review, acceptance, publishing and landing separate actions. A changed test or runner gets a visible path in `--warn` alongside the affected criterion. Keep it after the decision. Use words as well as color.
- **Explore**. Center the selected file or module between consumers and dependencies. Use 48px column gaps, then 32px below 621px of available width. At 480px and below, switch to a vertical path with 16px gaps. Draw the connectors from measured elements and keep source links reachable by keyboard. Preserve the trail when moving between graph and source. Give each file its parent folder in wrapping mono text. Expand matching folder and file names to their full paths. Name a single project once above its modules.
- **Fleet**. Group sessions by project. Show decisions, interruptions and results before idle history. A report identifies the reviewed revision, sources and checks. Keep model suggestions and proposed write-backs behind separate confirmation. The alerts dialog groups interruption type, local quiet hours and snooze.
- **Launch memory guidance**. For a developer choosing a local model, keep the 13px Plex Sans recommendation in Focus on the graphite canvas. Lead with RAM free at launch and the smallest known estimate, using the same decimal units as the model picker. Missing sizes get a separate explanation. Keep the next action in cyan, the explanation in secondary ink and the 44px controls on the existing 8px grid. Use the existing section divider for depth.
- **Local models**. Pair hardware fit with the installed tag. Separate a single tool-call check, a built-in sample edit and an independent evaluation. The sample uses three named steps in Plex Sans 13px with a 16px gap. Align measured time and complete token counts in Plex Mono. Keep the result between 1px dividers with 12px vertical padding and 8px row gaps. Changing the model clears the previous result. Keep the full setup tag and size visible at 320px. Use an 8px inline inset in the native select. Label the setup default separately from memory guidance. Desktop downloads use a system dialog with the exact tag, host and size. Cancel gets initial focus. Preserve the draft across review and model selection.
- **Handsets**. Derive surfaces and status colors from the shared palette with `mobile/theme.cjs`. Use native text scaling, scrollable single-column sections, 44px or larger controls and a visible expiry. Prioritize the decision over counts. Invitations and authorization codes stay distinct from message text. Background notifications use generic status only.

Test the route, active focus, keyboard return, long paths and narrow dialogs at 320px, 375px, 1024px and 1440px. Give modal forms 8px block scroll padding. Keep the focused control visible when the dialog resizes. Check both themes and reduced motion. Inspect a real stale revision and disconnected session. Keep the five positions understandable even when accent colors are removed.
