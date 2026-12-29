# Changelog

## 0.18.1 — 2026-12-29

- Keep long threads alive (#21). Snapshot replies (`session/resume`,
  `session/setMode`, `session/read`) carry the whole native history, and the
  reader's 8 MiB limit killed the session on every snapshot reply once a
  thread crossed it (observed at 8.5 MiB after one day of heavy use as
  `Invalid or oversized ZCode protocol frame.` on every turn). The reader now
  buffers chunks without recopying them and accepts frames up to 256 MiB,
  overridable with `BB_ZCODE_MAX_FRAME_MIB` (8–511). An oversized frame is
  reported with the limit, the request it was waiting for and the bytes
  received; malformed output, an unexpected frame shape and a failing
  notification handler get their own messages.
- Ask for a bounded snapshot (`messageLimit: 1`) first on each snapshot
  request and fall back to the full one when the CLI rejects the key. CLI
  0.18.4 rejects it on `session/resume` and `session/setMode` and accepts it
  on `session/read`, which turns an 8.5 MiB refresh into about 6 KiB. The
  settlement `session/read` is now read-only, so a slow reply no longer
  fails the shared child process.

## 0.18.0 — 2026-12-29

- Support Linux Coding Plan sign-in through the Secret Service keyring
  (`enc:v2:os`, requires `libsecret-tools` and an unlocked login keyring).
  Discover the ZCode desktop version and provider catalog from ZCode's runtime
  cache when `ZCODE_APP_VERSION` is unset (#17).
- Support Coding Plan sign-in encrypted with ZCode's managed secret
  (`enc:v2:env`), using `ZCODE_CREDENTIAL_SECRET`,
  `ZCODE_CREDENTIAL_SECRET_FILE`, or the user-only `credential-secret` file
  beside `credentials.json`. Show 5-hour and weekly usage windows for
  credit-metered plans such as GLM Coding Pro (#19).
- Bind new idle-time tasks to the Coding Plan account that created them. If a
  different account is signed in, the task waits for the original account
  instead of running under the other one. Tasks whose prompt was not sent
  before the bridge closed return to the queue without counting as a failed
  attempt (#19).
- Add the `contextBudgetVariantsEnabled` setting (default on) to remove the
  plugin-generated context-budget model variants (for example `GLM-5.3 (256K)`)
  from the bb model picker. A variant already selected keeps resolving until
  another model is chosen; its reported window stays capped by the saved
  budget while the base model's native window is known.

## 0.17.1 — 2026-11-23

- Keep existing threads usable after ZCode Desktop 4.0 removes their saved
  model from the native catalog. The bridge now falls back to ZCode's current
  model instead of forwarding the stale provider/model ID; valid explicit
  selections and context-budget aliases are unchanged.
- Restore Coding Plan models with ZCode 4.0's OS-backed credential store. The
  plugin now decrypts `enc:v2:os` credentials in memory through the macOS
  Keychain, so Desktop sign-in works in bb without copying credentials into
  plugin settings or logs.
- Follow ZCode Desktop's downloaded runtime provider catalog instead of pinning
  the older JSON bundled inside the app. Account overlays and CLI sessions now
  share the same revision, so newly enabled models such as GLM-5.4 appear in bb
  without a plugin hardcode or app update.

## 0.17.0 — 2026-11-22

- Add opt-in ZCode session-control tools (roadmap stage 12): with the new
  `appControlEnabled` setting on (default off), a ZCode session on CLI >=
  3.18 gains the native App-control tools, and the bridge answers the
  closed `appControl/*` reverse RPCs - it can list this bb's other live
  ZCode sessions and read their transcripts (summary or messages via the
  native `session/messages` lane), while every mutating or UI action
  (create/fork/send/wait/interrupt/rename/open/archive/pin) is rejected
  with a stable `unavailable` error and the caller binding is checked
  against the live connection. Sessions in other threads become readable
  by any session started with the setting on.

- Show what fills the context window: after a turn settles, the bridge asks
  the CLI's context-composition query (CLI >= 3.18; older CLIs answer
  method-not-found and keep the plain meter) and attaches a rich snapshot to
  the contextWindow delta - native categories mapped onto bb's
  used/reserved/deferred kinds with per-entry token counts, a free bucket
  recomputed against the selected reporting window, the model, and the
  ring-aligned used totals. The query is read-only and bounded (2 s) so a
  slow read drops only the snapshot, and a per-session revision guard drops
  measurements that raced a newer settle.
- Verify the November upstream surface (v3.17.2-v3.18.2): the new
  credential-cipher reverse request and the plugins-degraded notification
  degrade cleanly - the bridge answers the unknown request with a typed
  error and ignores the unknown notification, leaving the session fully
  usable for the next turn.

## 0.16.0 — 2026-11-15

- Stop unanswered ZCode questions from duplicating in the chat. While an
  interaction waits for the user, the CLI re-announces the same protocol
  request about once per second under one business `requestId` (its recovery
  contract for hosts); the bridge registered each re-announcement as a new bb
  interaction, so a question left pending stacked dozens of identical rows
  (observed: 35 copies in one thread). Re-announcements of a pending
  `requestId` now join the existing interaction - one row, one answer settles
  every announced protocol request, and the slot is released once it settles
  so a later question with the same id opens normally. Approvals dedupe
  through the same path.

- Make quota-exhausted turns retry themselves: a failed turn whose error
  matches a rate-limit signature (the CLI's 429 text, "too many requests",
  "rate limit") now emits a `provider.error` with category `rate-limit` plus a
  `provider.rateLimits` subscription-window state (blocked at 100 % window
  usage, warning at 80 %) read from the live quota service with a 3 s bound.
  bb's Provider retry plugin uses the reset timestamp to schedule the retry
  shortly after the window opens instead of leaving the turn failed;
  non-quota failures stay unclassified, failures without a known reset keep
  the classification but get no reset-based retry scheduling (the quota state
  is what schedules it), and a failed quota read only drops the window state,
  never the classification. Account-service failures with explicit HTTP
  statuses stay account errors.
  The windows are scoped to the Coding Plan provider: a rate-limited
  personal-API model keeps the retryable classification but never adopts the
  plan's quota windows, and the separate MCP time allowance never enters the
  retry state (it stays visible in the usage panel).

## 0.15.0 — 2026-11-09

- Make ZCode visible in the **Provider usage** panel: the panel federates over
  the `provider-usage.v1` RPC contract that only builtin provider plugins
  implemented, so the quota windows shipped in the previous change were
  unreachable from it. The plugin now registers a discoverable usage source
  (host-scoped resources, panel window grammar, 60 s measurement cache with
  refresh bypass) whose readings flow through the daemon's `provider/usage`
  path. Disconnected hosts and failed collections report error usage states
  instead of blocking the panel.
- Show real Coding Plan quota usage in bb's usage panel: `provider/usage` now
  reports 5-hour, weekly, and MCP windows with used-percent and reset times
  from the Z.ai/bigmodel quota-remaining endpoint (same account service and
  short-lived project token the bridge already uses). Results are cached for
  60 s so panel refreshes do not respawn a probe; quota failures degrade to
  the previous plan-label-only answer instead of inventing bars.
- Support the CLI 0.17.1 automation stop-condition flow: the automation host
  answers the new `automation/pause` reverse RPC, scheduled runs keep the
  `CronPauseSelf` tool available (pausing their own schedule parks it as
  `paused` until a schedule change resumes it) while still denying schedule
  management, and the tool joins the Cron denylist when the automations
  setting is off. On CLI 0.17.1 the tool was previously dead in both modes.
- Answer the CLI 0.17.1 `workspace/mcp/trust` reverse request with the
  contract's schema-valid "trust store unavailable" result. Verified against
  the installed 0.17.1 bundle that the child never sends it and that the MCP
  servers the bridge injects are exempt from the native workspace trust gate.
- Classify the observed transient Z.ai account failures as typed internal
  provider errors so bb's Provider retry plugin can retry the failed turn up to
  four times with backoff. Retry remains owned by bb; other authentication and
  configuration failures stay terminal.
- Self-heal threads whose ZCode process exits unexpectedly: the bridge now asks
  bb (`provider/recovery` with `restartRecommended`) to restart it and resume
  the thread from its native checkpoint, and the residual `No ZCode session`
  turn error carries the same recovery hint. Previously every later submit on
  such a thread failed permanently until the thread was manually stopped.

## 0.14.1 — 2026-10-28

- Drop the `[Experimental]` label from the plugin's store name and overview
  (the store entry is now **ZCode**) and mark the README status badge stable.
  No behavior change; this is the branding release for the Community
  marketplace submission.

## 0.14.0 — 2026-10-27

- Close roadmap stage 9 with live run tracking and the bb-side surfaces
  (v2). While a dynamic workflow runs, the bridge now emits a native
  `backgroundTask` row (`local_workflow`) instead of leaving the closed
  CreateWorkflow row as the only trace: the run appears in the session
  projection's background jobs (POC-verified on CLI 0.17.0 - `taskKind
"workflow"`, cancellable while running), and per-refresh cursor-paged
  reads of `v4/conversation/workflowRunEvents` fold the run journal into
  bb's workflow snapshot grammar - live per-agent lamps (queued/running/
  done/failed/skipped) with phase titles, and an honest terminal summary
  (`status (stopReason) · N tokens`). The journal is the same source the
  Desktop consumes; if the surface is missing the row degrades to
  run-level status only.
- A workflows hub and a per-thread run pane join the frontend: the sidebar
  `Workflows` panel and the thread panel action both list persisted run
  history (status, tokens, updated time, artifact chips) through a new
  `workflowRuns` RPC. The handler resolves the thread/project checkout via
  the bb SDK and cold-reads `workflows/runs` with a short-lived sessionless
  CLI process - the store outlives any thread, so history lists cross-thread;
  reads are single-flight with a 3 s TTL because a spawn is the cost.
- Verification: POC probes captured mid-run `backgroundJobs` rows and the
  journal event grammar (`run-launched`/`actor-created`/`node-*`/`usage-
updated`/`run-settled`); `v4/conversation/workflowRunWorkspace` returned
  no nodes for ask-only scripts, so lamps fold from journal events instead.
  14 background/foundation tests cover the fold, the degraded path and the
  reader; full `npm run check` and the live CLI smoke (`RUNTIME_VERIFIED`)
  pass. Note: `threadPanelAction` is retired in newer SDK typings (still
  supported); migrating to `experimental_tab` needs an SDK bump and stays
  follow-up work.
- The dynamic-workflow POC script now closes its loopback model server and
  exits on its own after printing the summary; the open listener used to pin
  the Node event loop, so a finished POC process lingered and its surrounding
  background task stayed "running" indefinitely.
- Review fixes (Codex P2 findings): journal pages are drained while
  `hasMore` is true before a settled run can close its row (25-page guard,
  cursor resumes next refresh); an actor's lamp tracks its in-flight nodes,
  so a second ask reactivates a `done` agent instead of lying that it
  finished; the run-history reader keys its single-flight and TTL cache by
  workspace and limit so concurrent hub/pane reads never cross workspaces;
  and a nested workflow row keeps its saved `parentRef` when the result
  event omits the attribution. A second review pass added: journal identity
  keys include the `ordinal` (fan-out runs reuse a siteId across runtime
  instances), and a run discovered already-settled now waits for one journal
  pull before closing, so its row carries lamps and final usage instead of
  an empty fold. A third pass tightened the terminal close to wait for the
  journal's `run-settled` (not merely a pull attempt): a projection that
  reports completion while the fold still shows running agents holds the row
  open one more refresh instead of freezing stale lamps. A fourth pass made
  the degraded close require three consecutive journal failures, so a single
  transient timeout retries on the next refresh instead of closing the row
  without lamps or usage. Because a real transport timeout used to kill the
  whole CLI session (`fail()` + `close()`), `ZCodeClient.request` gained a
  read-only mode: journal and `session/read` polls time out non-fatally
  (the late reply is dropped), while mutating requests keep the fail-fast
  behavior. Follow-ups from the same pass: a closed workflow row drops its
  fold so polling stops serving (and serially blocking on) journals nobody
  reads, and the sessionless run reader rejects reverse host requests
  asynchronously — a synchronous throw escaped the transport's stdout
  handler instead of becoming the denial reply.

## 0.13.0 — 2026-10-27

- Render dynamic workflows in the timeline (roadmap stage 9, v1). The
  bridge now maps `CreateWorkflow` onto the plugin's own extension item
  (`zcode/workflow-graph`): the row opens with the script's title while the
  native tool runs, and closes carrying the `causalityGraph` from the
  `create_workflow` display payload plus the run id and editable script
  path picked out of the result text. Payloads are validated at ingest
  against a declared zod schema (`extensionKinds` registration).
- The plugin's first frontend bundle (`app.tsx`, built into `dist/app.js`)
  registers an `experimental_timelineRenderer` for that kind and draws the
  ZCode timeline language: a rail with phase stations, subagent pills under
  their station, control-flow arcs above the rail (dashed for back edges),
  exit markers and hole diamonds, in `currentColor` so it follows the bb
  theme. An upstream-truncated graph or a missing one keeps the honest
  fallback - the declarative base only - because half a phase picture
  would lie. `react`/`@types/react` are type-only devDependencies (bb
  shims React at runtime).
- Live per-step lamps, the run pane and a workflows hub remain future
  work: they need a native run-status event stream (the bridge's
  `backgroundTask.workflow` snapshot grammar is ready for it).

## 0.12.0 — 2026-10-27

- Open ZCode's native dynamic workflows to plugin sessions (roadmap stage
  8). A new `dynamicWorkflowsEnabled` setting (off by default) sends
  `dynamicWorkflowEnabled: true` on session create and resume;
  with it on, the native `CreateWorkflow` tool family registers inside the
  supervised CLI, the bundled skill gate and the always-ask approval flow
  through bb's normal approval engine, and completed runs wake the session
  through the background `<task-notification>` channel the bridge already
  maps. With it off the param is omitted entirely - the native gate stays
  fail-closed (its workspace policy defaults to off) and older supported
  CLIs (0.16.9), which validate params strictly, never see the field.
- Everything workflow-specific executes inside the CLI process - there is
  no plugin-side workflow host. The wire contract (gate params, approval
  shape, the `causalityGraph` display payload, cross-process run reads) is
  POC-verified on CLI 0.17.0 and pinned in
  `knowledge/contracts/dynamic-workflow-protocol.md`; rich timeline
  visualization (stage 9) is deliberately out of this release.

## 0.11.0 — 2026-10-24

- Host ZCode's native idle-time (off-peak) tasks inside the plugin (roadmap
  stage 6 remainder). A new `offPeakTasksEnabled` setting (off by default)
  registers the native `OffPeakCreate`/`OffPeakList` tools, and the bridge
  answers their reverse RPCs against the Z.ai ticket gateway: creation takes
  a ticket with the upstream failure classification (3101 eligibility, 3103
  quota, session-bound guard before spending quota), a sync loop batch-polls
  ticket states with server-directed intervals, and terminal tasks settle
  through a retrying outbox.
- Ready tasks run unattended in the creating session: the dispatcher passes
  the plan's hidden idle-time provider per run together with the ticket and
  Coding Plan credentials (`modelExecution.requestAuth`), hides
  `CronCreate`/`OffPeakCreate` for the run, and streams the reply into the
  same bb thread. A window expiry mid-run (3102) requeues, re-takes a ticket
  and continues the session with the native continuation prompt; three
  consecutive failures park the task. Busy threads defer with backoff.
- Tasks persist workspace-scoped in a separate store (`offpeak.json`),
  mirroring the native domain separation. `/zcode-offpeak` lists tasks with
  queue states; `/zcode-offpeak-cancel <id>` cancels one. v1 requires an
  explicit model at creation. The gateway wire API is undocumented upstream;
  contracts and risks are pinned in `knowledge/contracts/off-peak-protocol.md`.

## 0.10.1 — 2026-10-23

- Review fixes for the v0.10.0 automation host:
  - A dispatch that races an active turn (or a bb resume that wins the
    thread) now defers instead of burning one of the three failure strikes;
    a busy bound thread was already deferred by the pre-check.
  - Run reservations can no longer freeze a schedule: an unreadable store or
    a record without a session binding releases the reservation and retries
    on the next scheduler tick.
  - A schedule whose next occurrence cannot be computed (damaged or legacy
    cron in the store) is marked `failed` with an `Invalid schedule` error
    instead of redispatching on every tick.
  - Schedules are workspace-scoped like the native per-workspace index:
    `CronList`, `CronUpdate`, `CronDelete`, the binding check and
    `/zcode-automations` only see the invoking session's workspace, and
    cross-workspace ids read as unknown. The scheduler itself still serves
    every workspace's due tasks.
- Documented: runs are at-least-once across bridge-worker restarts (a crash
  between dispatch and run recording can repeat a run after restart).

## 0.10.0 — 2026-10-23

- Host ZCode's native automations inside the plugin (roadmap stage 6). A new
  `automationsEnabled` setting (off by default) lets sessions use the native
  Cron tools: the bridge answers the five `automation/*` reverse RPCs
  (create/update/list/delete/checkTaskBinding) from a local JSON store with
  upstream-matching snapshots, including interval carriers, relative
  one-shots, `maxRuns`, the 20-task create limit, and permanent one-task
  binding per session with fail-closed binding checks on a damaged store.
- Run schedules locally. A scheduler in the bridge worker fires due tasks
  while bb is open: it cold-resumes the bound native session with the saved
  provider options, model and mode, sends the prompt with the native
  `automationId` marker (blocking recursive task creation), streams the run
  into the same bb thread, records run counts/lifecycle, defers busy
  sessions up to ten minutes, and fails a schedule after three consecutive
  run failures. Runs missed while bb is closed are skipped. Off-Peak tasks
  stay unsupported and unregistered.
- Add `/zcode-automations` (list with next runs) and
  `/zcode-automation-delete <id>` management commands. With the setting off
  the Cron tools are hidden from the model instead of erroring.

## 0.9.8 — 2026-10-22

- Use the official Z.ai brand mark in both icons. The store badge is now
  `icons/zai-badge.svg`, a cleaned vector reproduction of Z.ai's own logo
  (the dark rounded square with the white three-stroke Z, path data taken
  from the official favicon asset); the theme-aware provider mark
  (`icons/zcode.svg`) uses the same official Z geometry as a currentColor
  glyph. This replaces the previous hand-drawn Z introduced in v0.9.2 and
  restyled in v0.9.4/v0.9.7. The badge also moves to a new asset URL so
  bb's catalog icon cache refreshes; `icons/zcode-badge.svg` is removed.
  Z.ai and ZCode are trademarks of Z.ai / Zhipu AI, used nominatively to
  identify the integrated product; see `icons/README.md`.

## 0.9.7 — 2026-10-22

- Give the marketplace/store listing the ZCode app-icon look: a full-color
  black rounded square with the white Z mark (icons/zcode-badge.svg). The new
  asset URL also refreshes bb's catalog icon cache. The in-app provider mark
  stays the theme-aware monochrome glyph - bb draws provider marks with
  currentColor by design, like its bundled Claude and Codex marks.

## 0.9.6 — 2026-10-21

- Add context-budget model variants to the bb selector: every model whose
  advertised window exceeds a budget (currently 256K) also lists a
  `GLM-5.3 (256K)`-style entry alongside `GLM-5.3 (1M)`. The variant runs the
  base native model — the registry has no separate ids for smaller windows —
  but caps bb's context meter and usage window to the chosen variant. Only
  catalog-generated aliases map back to the base model on native calls
  (`session/send`, `provider/testModelConnectivity`); native compaction keeps
  the model's own window.
- Preserve real native model IDs ending in `-256k`. Budget aliases use a
  provider-scoped, collision-free ID when the usual suffix is already taken,
  so both the native model and its neighbor's budget remain selectable.
- Retain the selected reporting budget across native background follow-ups
  and cold resume. Rejected prompts do not change it; accepting a new model
  selection replaces it.
- Keep discovered model windows when ZCode 0.17.0's `session/read` replaces
  them with its 200K projection default. New and resumed sessions refresh the
  catalog; projection refreshes preserve each known model's discovered window.

## 0.9.5 — 2026-10-21

- Report the bound model's advertised context window instead of the native
  projection's pre-bind default: GLM-5.3's 1M-token window now sizes bb's
  context meter (both the initial session state and post-turn usage), where
  the projection keeps reporting 200K until the native runtime changes.
- Advertise each model's context window in `model/list` descriptions (e.g.
  "1M token context window"), since bb model entries cannot carry a numeric
  window.

## 0.9.4 — 2026-10-20

- Match the ZCode app mark exactly: both terminal cuts now lean the same way
  (the top-left tip leads on the top bar, the bottom-right tip on the bottom
  bar), and the bars and diagonal carry the reference weights.

## 0.9.3 — 2026-10-20

- Fix the provider mark: the first Z polygon was self-touching, which fill
  rules collapsed into hairline slivers. The mark is now composed of three
  simple overlapping shapes (top bar, diagonal band, sheared bottom bar) and
  renders as a bold Z at every size.

## 0.9.2 — 2026-10-20

- Add a custom provider mark: a bold angular "Z" with slash-cut terminals in
  ZCode's monochrome style, served as an SVG mask so it follows bb's theme.
- The marketplace catalog now carries the icon as a plugin asset URL instead
  of the generic Terminal glyph.

## 0.9.1 — 2026-10-20

- Reject native host-service ports (browser control, automations, Off-Peak
  tasks, topic resources, MCP Apps) with an actionable message pointing to
  ZCode Desktop, instead of a generic capability error or session mismatch.
- Verified against SDK 0.6.49 that bb's provider bridge has no host-service
  channel (`BRIDGE_REQUEST_METHODS`); full browser bridging stays blocked on
  bb and is documented as such in the capability audit roadmap.

## 0.9.0 — 2026-10-20

- Add `/zcode-plugin` provider commands for ZCode's native plugin manager:
  list, install, update, uninstall, enable, disable, and marketplace
  add/update/remove, mapped onto the native `plugins/*` methods.
- Render only the fields native replies actually carry (installed plugins,
  dependency closure, diagnostics) with bounded output; malformed commands
  fail explicitly without native calls.
- These commands mutate ZCode's own plugin configuration inside its trust
  boundary, exactly as if performed from ZCode itself.

## 0.8.0 — 2026-10-20

- Support bb thread archive, unarchive and rename actions. Names and archive
  state are bb-local by design: the native protocol has no title or archive
  API, and ZCode title generation stays off, so nothing is overwritten.
- Bridge `thread/goal/clear` to the native `session/goal` clear action; it
  requires the thread's active ZCode session and propagates native errors.
- Advertise `threadArchive`, `threadRename` and `threadGoalClear` in the
  bridge handshake and provider declaration.

## 0.7.0 — 2026-10-20

- Answer bb's provider usage panel from sessionless discovery: account status
  and the active individual Coding Plan subscription label, with no invented
  usage numbers, quotas or spend.
- Add `/zcode-check [providerId/modelId]` to run ZCode's native model
  connectivity test on demand - one real model request, no session prompt.
- Health guidance now points to `/zcode-check` instead of only stating that
  model connectivity is untested.

## 0.6.0 — 2026-10-20

- Render native coding tools as rich bb rows: file edits and writes with
  old/new text, file reads, content and path search, web search and fetch,
  plan steps translated from TodoWrite statuses, and Task delegations with
  result summaries.
- Keep failures explicit: errored or interrupted tools fall back to the
  generic row so the error stays visible; unknown tools are unchanged.

## 0.5.0 — 2026-10-19

- Track background Bash tasks and agent delegations across foreground turns;
  list tasks, read bounded Bash output and cancel specific native work.
- Prevent idle release while native work remains; cancel on interrupt and
  settle pending task cards on native child failure.
- Enable bb forks and edit-message/rewind through exact native checkpoints,
  including continued and cold forks with isolated child tools and settings.
- Preserve checkpoint identity across native restarts; validate content and
  current revision/epoch, and reject missing/stale/rejected targets explicitly.
- Add native file-rewind preview and explicit apply with a short-lived,
  single-use token, Full Access gate and native file-conflict checks.
- Extend automated, real-CLI and installed bb checks; document that native
  background completion/cancellation can independently trigger model turns.

## 0.4.0 — 2026-10-18

- Add an opt-in bridge for bb plugin tools through a session-scoped authenticated local MCP server,
  preserving schemas, presentation, text/images and failures. Cancel pending
  bridge calls on stop/crash and rebuild tool selection on resume.
- Forward bb skill catalogs with original file paths for native file-tool loading.
- Add validated native subagent snapshots and model overrides, with scoped startup
  callbacks and child questions/approvals routed through the parent session.
- Retain nested tool attribution and render Bash commands with bounded output.
- Expand native CLI and installed bb extension fixtures; document remaining audit gaps.

## 0.3.0 — 2026-10-18

- Queue follow-ups in order, cancel pending inputs on stop, and deduplicate
  replayed accepted inputs.
- Forward local images/files and image data URLs; download HTTPS images with
  size, redirect, credential and timeout limits. Preserve structured mentions
  as model-visible references.
- Expose native token/cache/reasoning usage and estimated context, including
  persisted usage after resume. Preserve other saved model-selection options.
- Enable native manual compaction through bb's normal compact action.
- Inject configured stdio/HTTP/SSE MCP servers at create/resume. Add official
  individual Coding Plan MCP authentication for the default ZCode endpoint.
- Add optional native memory and enhanced-search settings.
- Expand automated and real-CLI fixture coverage. Publish the capability audit
  with an explicit list of remaining host integrations.

## 0.2.0

- Add individual Coding Plan model discovery and scoped runtime authentication.
- Expose each model's native reasoning choices and defaults.
