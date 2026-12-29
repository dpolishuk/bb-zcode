# Knowledge log

## 2026-12-29 (large sessions: snapshot frames past the reader limit)

- **Fixed** the session dying on every snapshot reply once a thread's native
  history passed 8 MiB: `session/resume`, `session/setMode` and
  `session/read` return the whole history, and the reader's limit counted a
  complete frame in characters but a partial one in bytes, so the same
  session could resume and still die on its next refresh.
- **Changed** the reader to join chunks once, count bytes with one
  accounting, accept frames up to 256 MiB (`BB_ZCODE_MAX_FRAME_MIB`, 8–511)
  and report the limit, the pending request and the bytes received; malformed
  output, an unexpected frame shape and a failing notification handler are
  separate messages now.
- **Added** bounded-first snapshot requests (`messageLimit: 1`) with a
  per-kind fallback (`src/snapshot.ts`). CLI 0.18.4 accepts the key on
  `session/read` only; the facts and the measured sizes are recorded in
  [Protocol contracts](contracts/protocol-contracts.md#zcode-native-protocol).
- **Updated** [Session invariants](architecture/session-invariants.md) with
  the "Bounded snapshot traffic" section and the frame ceiling, and
  [Diagnostics](runbooks/diagnostics.md) with the new error ownership rows.

## 2026-12-29 (PR #19 review: unsent off-peak prompts during shutdown)

- **Fixed** failure strikes for idle-time tasks when closing the bridge
  rejected a pending `session/resume` or another step before the native
  prompt request. Such tasks return to the queue, including those already
  marked running; cancelled tasks are not restored. Failures after the
  prompt request started and ordinary failures with an open bridge are
  unchanged.

## 2026-12-29 (PR #19 review: shutdown and recoverable off-peak tasks)

- **Fixed** dispatch continuing after the bridge closed during a credential
  read: the scheduler stops claiming tasks, construction checks for closure
  before starting a ZCode child, and an unsent task releases its claim.
- **Changed** dispatch of a bound idle-time task when credentials are missing
  or cannot be read: the task stays queued with backoff and no failure
  strike. Unbound tasks keep the previous permanent failure.
- **Fixed** orphan replacement tickets: cleanup settles them only under the
  issuing account and stores unsettled orphans for a later retry.
- **Fixed** the replacement-ticket test so it reaches the post-take account
  comparison.

## 2026-12-28 (PR #19 review round 5)

- **Fixed** dispatch slots being held by ready tasks whose account is not
  signed in. Those tasks are skipped before a slot is claimed, so later
  ready tasks for the current account can still dispatch. The tasks stay
  queued until their creating account returns.
- **Fixed** bundle plist lookup so backslashes are treated as separators
  only on Windows. A literal backslash in a POSIX directory name no longer
  points the lookup at a different path.
- **Fixed** `/zcode-offpeak` listing the store before it finished loading.

## 2026-12-28 (PR #19 review round 4)

- **Fixed** off-peak binding for a supported sign-in that saved no
  `user_info`: the account id now falls back to a stable JWT user claim,
  or to the plan key when the JWT has none. Only the hash is stored.
- **Fixed** status polling and ticket settlement so the stored binding is
  checked in the same credential read that sends the request. Bound tasks
  are grouped by account before a status batch.
- **Changed** dispatch of a ready bound task during a temporary account
  switch: the task stays queued instead of failing permanently, and it
  dispatches after the creating account returns.
- **Fixed** tests that depended on the wall clock or on POSIX permission
  bits and path separators, so they keep passing after the fixture token
  expiry and on Windows.

## 2026-12-28 (PR #19 review round 3)

- **Fixed** off-peak account binding hashing the whole saved
  `oauth:<family>:user_info` JSON: a profile edit or property-order change
  for the same account produced a different binding and stopped or failed
  existing tasks. The binding now uses the stable account id inside that
  profile, and falls back to the saved text when no id is present.

## 2026-12-28 (PR #19 review round 2)

- **Fixed** launch version discovery for a relocated macOS bundle: the
  plist beside the selected `ZCode.app` is read before cached versions, so
  an older runtime cache no longer replaces that bundle's catalog.
- **Changed** idle-time account binding: a task stores the account id
  reported by the credential read that took its ticket, so the binding and
  the ticket cannot come from different sign-ins. A failed credential read
  fails ticket creation, so no unbound task is stored. Ticket replacement
  passes the stored binding and refuses a ticket issued to another account.
  A sync pass reads the current account once for all tasks.
- **Fixed** `ZCODE_CREDENTIAL_SECRET_FILE` skipping the user-only permission
  check applied to the default `credential-secret` file.

## 2026-12-28 (PR #19 review: catalog version, off-peak account binding)

- **Fixed** `resolveLaunch()` filling `ZCODE_APP_VERSION` from the runtime
  cache when `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` was already set. The version
  is now filled only when the launch picks the catalog, so an explicit
  catalog keeps the version from the plist beside it.
- **Added** account binding for idle-time tasks: creation stores a
  non-secret `accountBinding` hash, and polling, settlement, ticket
  replacement and dispatch refuse to act on a bound task under a different
  Desktop account. See [off-peak protocol](contracts/off-peak-protocol.md).
- **Clarified** the GLM Coding Pro quota observation in
  [quota usage protocol](contracts/quota-usage-protocol.md): the
  `usageWindows()` result is confirmed, while raw-response details
  (`level`, `CREDIT_LIMIT` rows, no MCP row) are marked unverified.

## 2026-12-28 (Linux managed secret store, credit-plan quota windows)

- **Added** `enc:v2:env` support to `CodingPlanHost`. ZCode keys these values
  with `SHA-256` of a managed secret (`ZCODE_CREDENTIAL_SECRET`,
  `ZCODE_CREDENTIAL_SECRET_FILE`, or the user-only `credential-secret` beside
  `credentials.json`), which is where a Linux desktop lands when it has no
  keyring to bind to - a store the PR #17 keyring lookup never reads. The
  reader keeps the first source whose fingerprint matches the value and
  refuses a managed file other users could read. Recorded the derivation and
  source order in [protocol contracts](contracts/protocol-contracts.md) and
  the Ubuntu live verification in
  [change verification](runbooks/change-verification.md).
- **Fixed** quota windows missing on credit-metered plans. GLM Coding Pro
  (`level: "pro"`) reports its 5-hour and weekly limits as `CREDIT_LIMIT`
  rows; the mapping accepted only `TOKENS_LIMIT`, so `provider/usage`
  returned a plan label without windows. Both types now match the same
  unit/number identity. Updated the window table in
  [quota usage protocol](contracts/quota-usage-protocol.md).
- **Verified** live on Ubuntu 24.04 with ZCode Desktop 4.2.1 (CLI 0.18.4)
  and bb 0.52.0 against GLM Coding Pro: managed-secret sign-in, project
  token, and both windows (5-hour and weekly) with real reset timestamps.
- **Fixed** bridge tests reaching the developer's real ZCode account. The
  harness spread `process.env` into the bridge, so once the desktop sign-in
  is readable (keychain, or the managed secret after the change above) the
  real account host exchanged it for project tokens during `npm test`. The
  harness now drops ambient `ZCODE_*` variables and points
  `ZCODE_DATA_BASE_DIR` at an empty directory; a connection trace of
  `tests/bridge.test.ts` went from one connection to the account API to
  none.

## 2026-12-22 (context-budget variants opt-out)

- **Added** `contextBudgetVariantsEnabled` plugin setting (default true).
  Turning it off removes plugin-generated context-budget variants (for example
  `GLM-5.3 (256K)`) from `model/list`; saved variant selections keep resolving,
  and their reported window stays capped by the saved budget while the base
  model's native window is known. The setting is omitted from the native
  `session/requestRuntimePreferences` reply. Updated the protocol contract and
  configuration docs.

## 2026-12-14 (Linux Secret Service sign-in, PR #17 review)

- **Added** Linux support for OS-backed desktop sign-in: `CodingPlanHost`
  reads the `ZCode Credential Encryption` key with `secret-tool` from the
  Secret Service keyring, and when `ZCODE_APP_VERSION` is unset the desktop
  version and catalog come from ZCode's runtime cache. Recorded the keyring
  backends and the cache-selection rules in
  [protocol contracts](contracts/protocol-contracts.md), and the Ubuntu live
  verification with its limits in
  [change verification](runbooks/change-verification.md).
- **Fixed** review findings in `src/launch.ts`: a known desktop version
  without its own runtime cache no longer falls back to an older cached
  catalog (the app-bundled JSON and the known version are kept), and version
  ordering now sorts a release above its prereleases (`4.1.2` above
  `4.1.2-beta.1`). Both cases have regressions in `tests/protocol.test.ts`.

## 2026-11-23 (Desktop 4.0 runtime model catalog)

- **Fixed** remotely enabled models missing from bb. Desktop showed GLM-5.4
  from runtime catalog revision 48 while the plugin forced the older app-bundled
  JSON, whose account allowlist contained only GLM-5.3 variants. Launch
  resolution now selects the native version/platform/endpoint-scoped runtime
  catalog and passes its app version to account setup. The launch regression
  failed before the fix; the real native snapshot now selects GLM-5.4 and lists
  GLM-5.3 and Flash without plugin-side model hardcodes.

## 2026-11-23 (Desktop 4.0 OS credential store)

- **Fixed** empty bb model catalogs with a working Desktop 4.0 sign-in. Native
  `credential-source` is now `os` and saved values use `enc:v2:os`; the old
  reader only understood `enc:v1`. `CodingPlanHost` now reads the native macOS
  Keychain entry, validates its fingerprint and decrypts values in memory with
  sanitized failures. The regression failed before implementation and passes
  with the synthetic v2 payload.
- **Verified** the real MacBook account path after reconnecting Coding Plan:
  `GLM Coding Max`, `GLM-5.3` and `GLM-5.3-Flash` appear in the native snapshot.
  The full suite (303 tests), typecheck, build and real-CLI loopback smoke pass.
  Updated configuration, validation, protocol and roadmap records.

## 2026-11-23 (Desktop 4.0 stale model compatibility)

- **Fixed** saved model selections that disappeared from the native catalog in
  Desktop 4.0.0 / CLI 0.18.0. The real failure was
  `Provider Registry 中不存在 Model: account:zai-individual-coding-plan/GLM-5.3`.
  `selectionForTurn` now falls back to the snapshot's current model only when
  the requested native identity or budget alias is absent; prompt dispatch and
  context reporting share the result. Regression tests failed on the stale ID
  before the fix and pass afterward, alongside valid explicit/alias coverage.
- **Verified** the installed 4.0.0 / 0.18.0 bundle with `npm run test:live`:
  `RUNTIME_VERIFIED`, protocol version 1, 27 loopback model requests and the
  existing resume/background/Coding Plan/extension checks. This closes the
  pending live passes in roadmap stages 10 and 11; paid production inference
  was not rerun.

## 2026-11-22 (appControl read-only)

- **Implemented** roadmap stage 12 as a read-only, off-by-default subset:
  the `appControlEnabled` setting flows into runtime preferences, the CLI's
  twelve closed `appControl/*` reverse RPCs get host answers (list/read of
  this worker's live sessions; `session/messages` mapped onto the
  `{id, role, text}` wire; mutations rejected with `unavailable`; caller
  binding tied to the live connection). Wire semantics extracted from
  upstream `packages/shared/src/app-control` + `@zcode/session-control`
  contracts at `fec9759`. Live CLI verification pending (local Desktop
  3.17.2 has no appControl surface); fixture-level only.

## 2026-11-22 (context composition snapshot)

- **Implemented** roadmap stage 11: `contextSnapshot()` in
  `src/usage.ts` maps the native `v4/conversation/contextComposition`
  measurement onto the contextWindow delta's rich snapshot (11 fine
  categories -> used/reserved/deferred kinds, entries capped at the wire
  limits, synthetic free bucket recomputed from the bridge-supplied
  reporting window so budget variants stay consistent; only request-phase
  measurements map). `finishTurn` queries it after `session/read` behind a
  2 s read-only bound (a slow read drops the snapshot, never the child)
  with a per-session revision guard; older CLIs keep the plain meter, and
  a snapshot-less projection can still emit the meter from the
  composition's own numbers. Local Desktop remains 3.17.2 - live 3.18.x
  verification pending the app update.

## 2026-11-22 (November upstream verification)

- **Verified** the November upstream surface (v3.17.2-v3.18.2, sync
  `fec9759`): fixture prompts prove the bridge survives the new unknown
  reverse request (`interaction/requestCredentialCipher` - typed error
  reply) and notification (`startup/pluginsDegraded` - ignored) with the
  session fully usable afterwards. The wire surface the plugin speaks
  (create/resume/preferences/v4 commands) is unchanged.

## 2026-11-22 (November upstream plan)

- **Researched** upstream v3.17.2–v3.18.2 (syncs `a9fe401`..`fec9759`):
  five new protocol methods, App Session Control behind
  `appControlEnabled`, per-ask WebSearch budget, and
  `v4/conversation/contextComposition` (revision-guarded, existing-only).
  Wire-compatible with the current bridge (create/resume/preferences and
  v4 commands unchanged; CLI still 0.17.1). Wrote the support plan as
  roadmap stages 10-12: verification pass, context-composition mapping to
  the rich context snapshot (native 11 fine categories -> bb's
  used/reserved/deferred kinds), and a parked appControl decision; the
  App-facing plugin queries stay out of scope. Plan in
  [feature roadmap](decisions/feature-roadmap.md).

## 2026-11-14 (interaction re-announce dedupe)

- **Fixed** unanswered questions stacking duplicate rows in bb threads. The
  native interaction broker re-announces a pending reverse request about once
  per second under one business `requestId`
  (`INTERACTION_REQUEST_REANNOUNCE_INTERVAL_MS` in `interaction-broker.ts`;
  the recovery contract expects hosts to re-register from re-announcements).
  The bridge treated every re-announcement as a fresh interaction - observed
  35 identical pending questions in `thr_74f4yy9yhf` over nine minutes.
  `ask()` now keys unanswered interactions by
  `providerThreadId:native requestId`; re-announcements join the pending
  promise, one bb interaction is shown, and every announced protocol request
  settles with the same answer. Approvals ride the same dedupe. Recorded in
  [protocol contracts](contracts/protocol-contracts.md).

## 2026-11-09 (rate-limit retry state)

- **Implemented** the push half of the quota feature: rate-limited failed
  turns (CLI 429 classifier text and explicit HTTP-status 429 forms;
  context-window/auth/account failures excluded) emit `provider.error` with
  `category: "rate-limit"` and a `provider.rateLimits` subscription-window
  state from one bounded live quota read (blocked >=100 %, warning >=80 %,
  silent without a known reset; the 3 s deadline is enforced - a review pass
  caught the first version's timer arm never settling, fixed in the same PR).
  bb-side semantics are **statically checked** from the installed daemon
  bundle and the builtin provider-retry plugin (`decideRetry` schedules the
  retry at the blocked window's reset + 15-30 s spread, declined as
  `no-rate-limit-state` without the delta); not exercised against a live
  quota exhaustion. Deliberately no `rateLimited` recovery-hint fast-fail at
  submit: it would block legitimate in-session switches to personal API
  models. Wire semantics in
  [quota usage protocol](contracts/quota-usage-protocol.md).

## 2026-11-09 (quota usage research and implementation)

- **Found** why the quota windows were invisible in the Provider usage panel
  after the first merge: the panel never calls `provider/usage`. It federates
  over the `provider-usage.v1` RPC contract that only builtin provider
  plugins (codex, claude-code, acp) implemented server-side; a provider
  bridge answering `provider/usage` alone is not a panel source, and
  `maintenance.usage`/`providers.list({capability:"usage"})` is display
  metadata only. The production worker was verified end-to-end first (spawned
  exactly as the daemon does; it returned GLM Coding Max with all three
  windows), isolating the gap to the missing federation registration.
  Implemented the source in `src/usageSource.ts` (discoverable
  `provider-usage.v1.listResources`/`getResource`, host-scoped resources,
  panel window grammar, 60 s cache with refresh bypass, error states);
  federation semantics recorded in
  [quota usage protocol](contracts/quota-usage-protocol.md). Confirmed in an
  installed bb run the same day: after merge + plugin update the Provider
  usage panel lists ZCode with live windows, closing the verification ladder
  for the feature.
- **Researched** how to show real ZCode usage in bb. The per-turn `usage` and
  `contextWindow` deltas already flow; the gaps are `provider/usage` windows
  (answered with `windows: []` since v0.7.0) and the untouched
  `provider.rateLimits` delta + `rateLimited` recovery kind. Upstream sync
  `a60ba6a` documents the Z.ai/bigmodel quota-remaining endpoint
  (`GET /api/monitor/usage/quota/limit`, raw Coding Plan key auth, same origins
  `src/coding-plan.ts` already uses) with 5-hour/weekly/MCP windows
  (used-percent + `nextResetTime`), plus a 5h/weekly reset-opportunity API.
- **Implemented** the pull side: `CodingPlanHost.usageWindows()` fetches the
  quota endpoint with the short-lived project token, `quotaWindows()` maps the
  three windows in a fixed order (finite 0..100 percentage required, future
  `nextResetTime` only), and `provider/usage` serves them behind a 60 s
  single-slot cache so panel refreshes do not respawn the sessionless probe;
  quota failures degrade to the previous plan-label-only answer. Verified live
  through the real Desktop sign-in (GLM Coding Max: 5-hour 75%, weekly 19%,
  MCP 1%, real reset timestamps); bigmodel covered by fixtures. Wire contract:
  [quota usage protocol](contracts/quota-usage-protocol.md).

## 2026-11-01 (crash self-healing)

- **Fixed** threads stranded by an unexpected ZCode process exit. `session.ended`
  does not clear bb's stored provider-thread claim, so every later `turn.submit`
  failed forever with `No ZCode session; start or resume the thread first.`
  (observed on `thr_8htvmki9xm` and `thr_d6pdiigxzx`; the bb 0.46 daemon keeps
  its own session map and cannot see an in-worker child exit). The bridge now
  sends an unsolicited `provider/recovery` `restartRecommended` notification
  when a restorable session crashes — bb restarts the bridge worker and resumes
  the thread and idle siblings from native checkpoints — and attaches the same
  recovery hint to the residual no-session turn error for submits that race the
  restart. Non-restorable sessions (no turn ever started) still just end.
  Recorded the daemon-side contract in
  [protocol contracts](contracts/protocol-contracts.md); three focused
  regressions cover both paths; 254 tests green.

## 2026-10-29 (transient provider retry)

- **Fixed** ZCode turns ending permanently on the two observed temporary Z.ai
  account failures. The bridge now emits typed `provider.error` before the
  failed boundary, allowing bb's Provider retry plugin to schedule its normal
  four-attempt backoff rather than adding a plugin-side replay loop. Regression
  coverage includes both transient messages, delta ordering, and a terminal
  reasoning-configuration error; full `npm run check` passes with 251 tests.

## 2026-10-27 (v0.13.0, feat/workflow-visualization branch)

- **Added** timeline rendering for dynamic workflows (roadmap stage 9 v1):
  `CreateWorkflow` maps to the plugin's `zcode/workflow-graph` extension
  item (payload = the native `causalityGraph` plus run id/script path;
  zod-validated at ingest via `extensionKinds`), and the plugin's first
  frontend bundle renders it with `experimental_timelineRenderer` (rail,
  stations, pills, arcs, holes; `currentColor` theming; honest truncated
  fallback). React is a runtime shim (type-only devDeps). 2 timeline
  regressions assert the delta shapes against the SDK grammar; 230 tests
  green, check exit 0 incl. the new `dist/app.js` build. bb's
  `backgroundTask.workflow` snapshot grammar is the identified landing
  zone for future live per-step status.

## 2026-10-27 (v0.12.0, feat/dynamic-workflows branch)

- **Added** `dynamicWorkflowsEnabled` setting (off by default): sending
  `dynamicWorkflowEnabled: true` on session create and resume opens the
  native fail-closed dynamic-workflow gate (roadmap stage 8). The param is
  sent only when enabled - the native workspace policy defaults to off and
  the bridge never syncs one, and older supported CLIs (0.16.9) validate
  params strictly (Copilot review catch). 4 focused tests (parsing, create on/off,
  resume); `npm run check` 228 green and `test:live` RUNTIME_VERIFIED
  against CLI 0.17.0 with the new param on the wire.

## 2026-10-27 (dynamic workflow POC)

- **Verified** end-to-end dynamic workflow launch against the installed CLI
  0.17.0 via a new loopback POC
  ([scripts/poc-dynamic-workflow.ts](../scripts/poc-dynamic-workflow.ts)):
  one `dynamicWorkflowEnabled: true` on `session/create` registers the full
  10-tool family; the bundled-skill gate, `CreateWorkflow` with a two-phase
  script, the `interaction/requestPermission` approval (input carries
  `adjustable_settings` for model/parallelism controls), the
  `causalityGraph` display payload on the plain tool-result event, the
  `<task-notification>` wake turn, and a `completed` run all observed.
  Cross-process `workflows/runs` reads work from a cold CLI against the
  persisted store (rows carry `parentSessionId`+`toolCallId` deep links).
  No host service beyond reverse RPCs the bridge already answers.
- **Added** [workflow contract](contracts/dynamic-workflow-protocol.md)
  (draft: one happy path; amend/resume/holes/live-lamps open) and roadmap
  stages 8 (gate+launch) / 9 (visualization via bb
  `experimental_timelineRenderer` + thread panel + `workflows/runs` hub).

## 2026-10-27 (v0.11.0 merged and activated)

- **Merged** PR #2 (Off-Peak host) into main at `e2cc253` after thirteen
  bot-review waves (Codex / CodeRabbit / Copilot); the final Codex pass on
  `d0fb44b` returned a clean 👍 with zero inline findings. Every fixed
  finding from the earlier waves carries a regression test (224 tests
  green).
- **Verified** post-merge activation in the installed bb (0.47.1):
  `bb marketplace refresh` + `bb plugin update zcode` moved the running
  plugin 0.10.1 → 0.11.0 at the merge commit, and `npm run test:live`
  on main reported `RUNTIME_VERIFIED` (exit 0). The live Z.ai off-peak
  gateway itself was not exercised — the wire contract stays
  [draft](contracts/off-peak-protocol.md) until a real idle-time run.
- **Updated** [feature roadmap](decisions/feature-roadmap.md): stages 6
  (automations + Off-Peak) now shipped plugin-side; only MCP Apps / Gen UI
  remains blocked on a host channel.

## 2026-10-24 (v0.11.0, feat/off-peak branch)

- **Added** Idle-time (off-peak) task host, completing roadmap stage 6:
  `src/offpeak.ts` implements the Z.ai ticket-gateway flow (take/batch
  status/settle with double auth = desktop JWT + individual Coding Plan key,
  both already read by `CodingPlanHost`), a workspace-scoped `offpeak.json`
  store separate from automations (native domain separation), upstream
  failure classification (3101/3103/session-bound before spending quota),
  server-directed polling, a settle outbox, and dispatch that passes the
  hidden idle-plan provider per run through `modelExecution.requestAuth`
  (no reverse-RPC auth needed - key architectural finding) with
  `toolDenylist: [CronCreate, OffPeakCreate]` and `offPeakRunType`
  init/resume including the native continuation prompt on 3102. Setting
  `offPeakTasksEnabled` gates both the tools (`offPeakToolEnabled` on
  create/resume) and the host. Contract pinned in
  [off-peak protocol](contracts/off-peak-protocol.md) (draft: live gateway
  behavior unverified - fixtures only). 9 focused tests incl. dispatch-level
  and the 3102 continuation loop.

## 2026-10-24

- **Verified** Live end-to-end automation run on the installed bb (v0.10.1,
  real individual Coding Plan inference): scheduler start on the first
  post-setting session construct, busy-turn deferral, dispatch with the
  native `automationId` marker into the bound thread, and `maxRuns: 1`
  lifecycle (`runCount: 1` → `completed`, `nextRunAt` cleared). First
  non-synthetic model request verified through the plugin. Tool-driven
  `CronCreate` from a model turn remains unverified live (the creating
  session predated the setting); store CRUD, the limit and workspace
  scoping carry automated coverage. Recorded in
  [validation](../docs/validation.md).

## 2026-10-23 (v0.10.1 review fixes)

- **Fixed** Four defects found in a full review of the v0.10.0 automation
  host: (1) a dispatch racing an active turn deferred instead of counting a
  failure strike (three strikes killed schedules of users who typed at fire
  time); (2) run reservations could freeze a schedule forever when the store
  became unreadable or a record lacked its session binding - early-exit
  paths now release via `retryRun`; (3) `completeRun` computes `nextRunAt`
  defensively: a schedule whose cron no longer parses is marked `failed`
  with `Invalid schedule` instead of redispatching every tick; (4) the store
  is workspace-scoped like the native per-workspace index - list/update/
  delete/binding-check/`/zcode-automations` see only the invoking session's
  workspace, cross-workspace ids read as unknown, while the scheduler still
  serves all workspaces. Also documented: runs are at-least-once across
  bridge-worker restarts (native records `claimed` before executing; ours
  records after completion). Regression coverage in
  tests/automations.test.ts (15 tests).

## 2026-10-23 (v0.10.0)

- **Added** Plugin-side automation host (roadmap stage 6 done):
  `src/automations.ts` answers the five `automation/*` native reverse RPCs
  from a JSON store in `BB_BRIDGE_DIR` (host daemon's per-plugin
  `bridge-data` dir), mirroring the upstream schemas pinned 2026-10-23
  (interval carriers → `scheduleRule`, relative one-shots, `maxRuns`,
  20-task limit with `AUTOMATION_CREATE_LIMIT_REACHED`, permanent
  one-task-per-session binding, fail-closed on an unparsable store). The
  bridge-worker scheduler cold-resumes the bound session with saved
  provider options/model/mode and the `session/send` `automationId` marker;
  settle() reports run outcome. Gate: `automationsEnabled` (default off)
  also denylists `CronCreate/CronList/CronUpdate/CronDelete` at
  create/resume when off. Constraint learned: the CLI attaches
  `automationPort` unconditionally for local sessions, so the tools were
  already model-visible before this change. Off-Peak stays unregistered
  (`offPeakToolEnabled` never passed). Focus: tests/automations.test.ts
  (store + dispatch-level). [Feature roadmap](decisions/feature-roadmap.md)
  and [capability audit](../docs/capability-audit.md) updated.

## 2026-10-23

- **Amended** [ZCode Desktop host boundary](decisions/zcode-desktop-host-boundary.md)
  after a user-reported gap: the first version missed the open server
  surface. `zcode --web` (specs/zcode-unified-distribution.md) runs a local
  HTTP/WS server hosting its own `app-server --stdio` Agent, and the host
  side of the protocol is open in `packages/services`
  (`zcodeAgentService` handlers, `AutomationService`/`OffPeakTaskService`).
  Assembly is host-injected: `browserControlExecutor` and the scheduler
  wake-up come from a Desktop-grade host, so `zcode --web` without Desktop
  still lacks browser/scheduler. Corrected the "only bb#6008 or a Z.ai API"
  claim: plugin-side assembly of the open implementations is a real third
  path for automation/Off-Peak (browser stays on the stage 5 CDP decision);
  attaching to `zcode --web` as a client is a fourth, architectural option.
  [Feature roadmap](decisions/feature-roadmap.md) stage 6 now references the
  open implementations.
- **Added** [ZCode Desktop host boundary](decisions/zcode-desktop-host-boundary.md):
  rejected the "attach to the running Desktop over RPC" alternative for
  host-service features. Evidence from the installed Desktop 3.16.2 bundle
  and live sockets: host/scheduler processes bind ephemeral loopback ports
  (`listen(0, "127.0.0.1")`), addresses are handed only to Desktop-launched
  sessions via launch-scoped handles (`pluginAuthority`/`bundleId`/`pid`),
  and peers are validated (`MACH_PORT_RENDEZVOUS_PEER_VALIDATION`,
  `ZCODE_CUA_BROKER_ALLOW_ANY_PEER` exists only as a dev override). The only
  externally shared surface remains files (`~/.zcode` sign-in,
  `~/.zcode/cli/config.json` MCP inheritance), which the plugin already
  consumes. Unblock paths stay [get-bb/bb#6008](https://github.com/get-bb/bb/issues/6008)
  or a documented Z.ai host API; [Feature roadmap](decisions/feature-roadmap.md)
  stage 5 now links the decision.

## 2026-10-22

- **Added** Icon provenance in v0.9.8: `icons/README.md` records that both
  marks reproduce the official Z.ai logo
  (<https://z-cdn.chatglm.cn/z-ai/static/logo.svg>, path data verbatim) and
  why the badge filename must change with artwork: bb caches catalog icons
  by asset URL, so only a new URL refreshes the store listing. The v0.9.2
  hand-drawn Z and its v0.9.3/v0.9.4 geometry fixes are superseded; the
  provider mark keeps the currentColor convention (bb inlines provider
  marks, so `<img>`-style currentColor loss does not apply).

- **Updated** [Protocol contracts](contracts/protocol-contracts.md): context
  budgets use a deterministic provider-scoped alias table that reserves native
  model identities; suffixes alone never authorize rewriting a model ID.
- **Updated** [Session invariants](architecture/session-invariants.md): reporting
  selections survive settlement and resume for native background follow-ups,
  change only after accepted submissions, and do not enforce native budgets.
  Regression coverage is linked from both documents.
- **Verified** The isolated CLI 0.17.0 fixture returns 1M model metadata from
  `session/create`, then 200K for the same identity from `session/read`.
  Discovery windows must survive projection refreshes; both base and budget
  reporting have focused regressions for this native behavior.
- **Verified** PR #1's candidate passed 175 automated tests, its direct CLI
  fixture and a fresh disposable-bb installation fixture. The latter verified
  installed 1M reporting, checkpoint fork/rewind and background controls with
  synthetic inference; see [validation](../docs/validation.md) for scope.
- **Updated** [Change verification](runbooks/change-verification.md): mocked
  sessionless probes must supply an executable explicitly, because launch
  resolution runs before client injection. Local ZCode discovery can otherwise
  hide a dependency absent on Linux CI.

## 2026-10-20

- **Added** Initial OKF v0.2 bundle: this index,
  [system overview](architecture/system-overview.md) and
  [session invariants](architecture/session-invariants.md),
  [protocol contracts](contracts/protocol-contracts.md), and the
  [change verification](runbooks/change-verification.md) and
  [diagnostics](runbooks/diagnostics.md) runbooks.
- **Verified** All documents were cross-checked against commit `3dc639d`; at
  that commit `npm run typecheck`, `npm test` (138 tests, 11 files),
  `npm run format:check`, and `npm run marketplace:check` passed (2026-10-20).
- **Verified** Compatibility re-check with ZCode: the installed app updated to
  3.16.2 (CLI bundle 0.17.0, `zcode` off PATH, plugin bundle fallback works);
  `npm run test:live` returned `RUNTIME_VERIFIED` / exit 0 with protocol
  version 1; upstream `main` still keeps the legacy session API. Updated
  [protocol contracts](contracts/protocol-contracts.md) and
  [change verification](runbooks/change-verification.md).
- **Updated** Recorded the upstream no-drift re-check (110 methods unchanged
  versus 0a1fc56) and the confirmed remaining feature gaps in
  docs/capability-audit.md; noted surface stability in
  [protocol contracts](contracts/protocol-contracts.md).
- **Added** [Feature roadmap](decisions/feature-roadmap.md): the installed bb
  SDK 0.6.49 is wider than the plugin used (archive/rename/goal bridge
  methods, rich item shapes, a desktop browser host, plugin UI), with a
  staged plan to close the audited gaps.
- **Updated** v0.6.0 rich tool rows implemented in `src/timeline.ts`
  (Edit/Write/Read/Grep/Glob/WebSearch/WebFetch/TodoWrite/Task mapped to
  rich bb rows; failures fall back to generic rows). Baseline updated in
  [change verification](runbooks/change-verification.md) (144 tests, full
  `npm run check`, live smoke green); new text caps recorded in
  [session invariants](architecture/session-invariants.md).
- **Updated** v0.7.0 honest provider maintenance: `provider/usage` answered
  from sessionless discovery (status + Coding Plan label, no invented
  numbers) and `/zcode-check` added to run the native connectivity test on
  demand. Stage 2 marked done in the
  [feature roadmap](decisions/feature-roadmap.md); baseline and bounds
  updated.
- **Updated** v0.8.0 lifecycle parity: bb-local archive/unarchive/rename acks
  and `thread/goal/clear` → native `session/goal` clear. Stage 3 marked done
  in the [feature roadmap](decisions/feature-roadmap.md) with the bb-0.46.1
  runtime finding; baseline updated to 151 tests.
- **Updated** v0.9.0 native plugin management: `/zcode-plugin` family mapped
  onto `plugins/*` with explicit errors, bounded honest rendering and the
  trust boundary documented. Stage 4 marked done in the
  [feature roadmap](decisions/feature-roadmap.md); baseline 155 tests.
- **Updated** v0.9.1: native host-service ports (browser, automation,
  Off-Peak, topics, MCP Apps) now fail with actionable messages; stage 5 of
  the [feature roadmap](decisions/feature-roadmap.md) recorded as blocked on
  bb with SDK evidence (no host-service channel in the bridge protocol).
- **Added** Upstream feature request
  [get-bb/bb#6008](https://github.com/get-bb/bb/issues/6008): a host-service
  channel in the provider bridge, with SDK evidence and the concrete native
  ports. Stages 5-7 of the [feature roadmap](decisions/feature-roadmap.md)
  now track this issue as their unblock condition.
- **Added** Custom provider mark in v0.9.2: `icons/zcode.svg` - a bold
  angular Z with slash-cut terminals in ZCode's monochrome style, rendered as
  a themed currentColor mask; the marketplace catalog carries it as a plugin
  asset URL instead of the Terminal glyph.
- **Fixed** v0.9.3 provider mark: the initial Z polygon was self-touching
  (a vertex lay on its own edge), so fill rules rendered only hairline
  slivers. Rebuilt as three simple overlapping shapes; verified at 512 px
  and 64 px.
- **Fixed** v0.9.4 provider mark geometry: terminal cuts are now parallel and
  lean the same way as the ZCode app mark (top-left and bottom-right tips
  lead), with reference-matched bar and diagonal weights.
- **Added** Stage 9 v2 live-status sources to the
  [dynamic workflow contract](contracts/dynamic-workflow-protocol.md),
  POC-verified mid-run on CLI 0.17.0: dynamic runs surface in
  `session/read` `projection.backgroundJobs` (`taskKind: "workflow"`,
  taskId = runId, cancellable while running), and
  `v4/conversation/workflowRunEvents` exposes the run journal with a
  sequence cursor (`run-launched`/`actor-created`/`node-*`/`usage-updated`/
  `run-settled`) - the same feed the Desktop lamps consume.
  `v4/conversation/workflowRunWorkspace` returned no nodes for ask-only
  scripts, so lamps fold from journal events. Also pinned: bb's
  `backgroundTask.workflow` grammar is 1-based (index/attempt ≥ 1).
- **Updated** v0.14.0 closed roadmap stage 9: `BackgroundWork` maps workflow
  jobs to a `local_workflow` `backgroundTask` row with journal-fed agent
  lamps and an honest terminal summary; the sidebar Workflows hub and the
  thread run pane list persisted history via a `workflowRuns` RPC
  (sessionless cold `workflows/runs` read, single-flight 3 s TTL). Baseline:
  238 tests, full `npm run check`, live smoke `RUNTIME_VERIFIED`; follow-ups
  recorded (installed-bb eyeball of the workflow snapshot rendering;
  `threadPanelAction` → `experimental_tab` migration needs an SDK bump).
- 2026-10-27: hardened the journal fold after review (drain `hasMore` pages
  before terminal close; actor lamps track in-flight nodes instead of going
  terminal on the first settle) — recorded as invariants in
  contracts/dynamic-workflow-protocol.md; also keyed the run-history reader
  cache by workspace+limit.
- 2026-10-28: submitted the plugin to the bb community marketplace
  (get-bb/marketplace#724, entry `zcode`, source ^0.14.1, CI validate
  green) after removing the Experimental label (v0.14.0/v0.14.1);
  procedure + the expanded-row graph rendering constraint recorded in
  runbooks/marketplace-submission.md.
- 2026-11-02: closed the two CLI 0.17.1 gaps from the drift analysis —
  `automation/pause` host support makes the `CronPauseSelf` stop-condition
  tool live (dispatch denylist keeps the self-pause exit while still denying
  schedule management; the tool joins the setting-off denylist), and
  `workspace/mcp/trust` was verified never-sent by the 0.17.1 child
  (bridge-injected MCP servers are exempt from the native workspace trust
  gate) so the bridge answers the contract's unavailable result; the audit
  gained the 2026-11-02 re-verification section and
  contracts/protocol-contracts.md the 0.17.1 drift record.
