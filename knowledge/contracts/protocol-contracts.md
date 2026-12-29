---
type: contract
title: Protocol contracts
description: The three external contracts the plugin must honor (bb provider bridge, ZCode native protocol, marketplace catalog), their pinned versions, and the translation rules between them.
status: stable
stale_after: 2027-01-20T00:00:00Z
tags: [contract, protocol, versions]
sources:
  - title: package.json at 3dc639d
    resource: https://github.com/dpolishuk/bb-zcode/blob/3dc639de8e7926b2460059dcf20156950fc7f2d3/package.json
  - title: server.ts at 3dc639d
    resource: https://github.com/dpolishuk/bb-zcode/blob/3dc639de8e7926b2460059dcf20156950fc7f2d3/server.ts
  - title: src/protocol.ts at 3dc639d
    resource: https://github.com/dpolishuk/bb-zcode/blob/3dc639de8e7926b2460059dcf20156950fc7f2d3/src/protocol.ts
  - title: docs/validation.md at 3dc639d (versions and reference snapshots)
    resource: https://github.com/dpolishuk/bb-zcode/blob/3dc639de8e7926b2460059dcf20156950fc7f2d3/docs/validation.md
  - title: bb upstream at 9937c46 (v0.5.0 contract refresh)
    resource: https://github.com/get-bb/bb/tree/9937c46f5c7e369de3563eb864c8cbc4c3b9c231
  - title: ZCode upstream at 0a1fc56 (v0.5.0 contract refresh)
    resource: https://github.com/zai-org/ZCode/tree/0a1fc56d279fd1001f78387bd81aec1c26767411
  - title: Current model identity and context-budget translation
    resource: ../../src/protocol.ts
  - title: Native model identity and budget regression tests
    resource: ../../tests/protocol.test.ts
  - title: Catalog, connectivity, and follow-up regressions
    resource: ../../tests/core-features.test.ts
generated:
  by: zcode-agent/GLM-5.3
  at: 2026-10-20T11:15:00Z
verified:
  - by: zcode-agent/GLM-5.3
    at: 2026-10-20T11:15:00Z
  - by: zcode-agent/GLM-5.3
    at: 2026-10-20T11:23:47Z
  - by: Codex
    at: 2026-10-22T11:22:00Z
  - by: zcode-agent/GLM-5.3
    at: 2026-11-02T09:50:00Z
  - by: zcode-agent/GLM-5.4 (live probe through CodingPlanHost on Linux, managed secret store)
    at: 2026-12-28T13:20:00Z
---

# Protocol contracts

The plugin sits between three contracts. Version drift in any of them is the
most common reason this code needs to change; re-verify this document against
the sources when `stale_after` passes or an upstream release lands.

## Contract parties

| Boundary            | Contract                                          | Verified baseline                                          | Upstream source                                                                                   |
| ------------------- | ------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| bb ↔ plugin         | Provider bridge protocol 2, delta grammar 3 (SDK) | SDK `@get-bb/plugin-sdk` 0.6.49                            | [bb @ 9937c46](https://github.com/get-bb/bb/tree/9937c46f5c7e369de3563eb864c8cbc4c3b9c231)        |
| plugin ↔ ZCode CLI  | "ZCode Protocol" version 1 over stdio JSON lines  | CLI 0.18.0 (app 4.0.0), macOS; 0.16.9 in the v0.5.0 record | [ZCode @ 0a1fc56](https://github.com/zai-org/ZCode/tree/0a1fc56d279fd1001f78387bd81aec1c26767411) |
| marketplace catalog | bb marketplace schema v2 (generated)              | `marketplace.json` at repo HEAD                            | [docs/marketplace.md](../../docs/marketplace.md)                                                  |

Engine ranges (`package.json`): Node `>=22` (24+ recommended for use), bb
`>=0.46`, SDK `>=0.6.49 <0.7`. The runtime baseline above comes from
[docs/validation.md](../../docs/validation.md), which pins the exact reference
snapshots.

## bb provider bridge

- All request schemas come from the SDK's `provider-bridge` module; plugin code
  must stay on the SDK's public import surfaces (also enforced by a
  public-SDK-only import scan in the test suite).
- Provider capabilities are declared once in [server.ts](../../server.ts):
  `fork: "checkpoint"`, native user questions and manual compaction supported;
  thread archive/rename and service tiers not supported; permission modes
  `accept-edits`, `auto`, `full`.
- The `reasoningLevels` list in the capabilities declaration is only bb's
  coarse validation ladder; `model/list` supplies each model's actual choices
  (comment in `server.ts`).

## ZCode native protocol

- Transport is newline-delimited JSON over stdio. ZCode frames deliberately
  carry **no `jsonrpc` field** (bb's frames do) - `src/client.ts`.
- The child is launched as `app-server --stdio --surface terminal`
  (`src/launch.ts`).
- **Session snapshots grow with the thread.** `session/resume`,
  `session/setMode` and `session/read` answer with the full session snapshot,
  whose `messages` array is the whole native history. Observed 2026-12-29 on
  CLI 0.18.4: 8,499,475 bytes for one thread (1,051 messages, 3,255 parts)
  after a day of heavy use. `session/read` accepts `messageLimit` (and
  `contentProfile: "index"`); `messageLimit: 1` keeps `session`, `settings`
  and `projection` and answered with 5,757 bytes for the same thread.
  `session/resume` and `session/setMode` reject the key with `-32602
Invalid params … Unrecognized key "messageLimit"` before any handler runs:
  a rejected bounded resume leaves nothing resumed and the plain resume right
  after it succeeds. The bridge asks for `messageLimit: 1` first on each of
  the three methods, remembers a rejection per kind and connection, and falls
  back to the plain request (`src/snapshot.ts`). It never reads `messages`
  from a snapshot. The reader accepts any frame below the ceiling in
  [Hard bounds](../architecture/session-invariants.md#hard-bounds); the
  former 8 MiB limit killed the session on every snapshot reply once a
  thread crossed it.
- v0.5.0 uses read-only v4 row queries (`v4/conversation/rowsRange`) and
  compare-and-swap commands for history management, while the legacy session
  stream remains **the only prompt lane** (`src/lifecycle.ts`). No full v4
  fragmented-subscription decoder or physical replay transport is claimed.
- ZCode's own source labels this session API legacy while it migrates its
  desktop protocol; a future CLI may require adapter changes (recorded in
  [docs/validation.md](../../docs/validation.md)).
- **Re-verification 2026-10-20**: the installed app updated to 3.16.2 with CLI
  bundle **0.17.0** (`zcode` no longer on PATH; the plugin's macOS bundle
  fallback resolves it). `npm run test:live` against 0.17.0 reported
  `RUNTIME_VERIFIED`, exit 0, negotiated protocol still version 1, with
  checkpoints/forks, background work, file rollback, Coding Plan, and
  bb-tool/skill/subagent paths passing. Upstream `main` still declares
  `ZCODE_PROTOCOL_VERSION = 1` with the legacy session methods present under
  deletion-boundary comments and v4 wire version 3 coexisting - the legacy
  API has not been removed yet, but the documented migration risk stands. The
  protocol method and v4 command surfaces are unchanged versus the 0a1fc56
  pin (110 methods, none added or removed), so the
  [capability audit](../../docs/capability-audit.md) inventory is current.
- **Re-verification 2026-11-02**: the installed app updated to 3.17.1 with CLI
  bundle **0.17.1** (upstream sync `a60ba6a`, 2026-10-30; read from
  `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`). `npm run
test:live` reported `RUNTIME_VERIFIED`, exit 0; the create/resume,
  runtime-preferences and v4 command schemas are unchanged. Seven methods
  were added upstream: `automation/pause` — now served by
  `src/automations.ts`; it backs the `CronPauseSelf` stop-condition tool a
  scheduled run calls on itself (params `{automationId, workspace?}` → result
  `{paused}`; `paused: false` means already paused/completed/failed/unknown),
  and the dispatch denylist splits into management tools versus the self-pause
  exit — `CronPauseSelf` joins `CRON_TOOL_NAMES` (hidden when the setting is
  off) but not the per-run denylist. `session/lifecycle/{changed,
getState,ensureReady,stop,restart}` — unused for now; they recover a faulted
  session inside a live child (a different axis than the worker-restart crash
  recovery) and 0.16.9 lacks them, so adoption waits on a CLI-floor decision.
  `workspace/mcp/trust` — verified the 0.17.1 child never sends it to a stdio
  host (no sender in the bundle; trust records live in the CLI's user-domain
  store and the session-create-injected `mcpServers` are exempt from the
  workspace trust gate), so the bridge answers the contract's schema-valid
  `{accepted: false, reasonCode: "workspace_mcp_trust_unavailable"}`. Also:
  `usage/stats` and `session/usage` are deprecated upstream (hosts moved to
  `v4/conversation/usage`); `usage/stats` is unused, while `session/usage`
  is still requested on the optional best-effort resume path (usage
  restore in `src/bridge.ts`, failure-tolerant) and remains served in
  0.17.1.
- **Re-verification 2026-11-23**: Desktop 4.0.0 bundles CLI **0.18.0** and
  still negotiates protocol version 1. The isolated real-CLI smoke passed.
  Its catalog no longer contained the previously saved
  `account:zai-individual-coding-plan/GLM-5.3`; forwarding that stale identity
  fails in the native provider registry. `selectionForTurn` therefore accepts
  only a requested identity (or budget alias) present in the current snapshot
  and otherwise uses the snapshot's current model. Prompt dispatch and context
  reporting share this resolver, so they cannot select different fallback
  identities. Valid explicit selections and aliases are unchanged. Desktop 4.0
  also stores credentials as `enc:v2:os:<key fingerprint>:<iv>.<tag>.<data>`.
  `CodingPlanHost` reads the 32-byte key from the OS credential store entry
  `ZCode Credential Encryption` whose account is the SHA-256 hex of the resolved
  credentials path, validates the embedded key fingerprint, and decrypts only in
  memory. The lookup is per platform: `security find-generic-password` on the
  macOS login Keychain, and `secret-tool lookup` against the Linux Secret
  Service keyring (needs `libsecret-tools` and an unlocked login keyring; a
  headless host without `DBUS_SESSION_BUS_ADDRESS` falls back to the per-user
  bus socket `$XDG_RUNTIME_DIR/bus`). Other platforms report that OS-backed
  desktop sign-in is not supported there.
  Without this path Desktop shows models while the bb-launched CLI has an empty
  catalog and no plan binding.
  Keyring errors use sanitized account errors; secrets never enter logs or
  plugin settings. Launch resolution also prefers the downloaded runtime
  catalog at `runtime/provider/<platform>/<app version>/endpoint-<sha256(origin)
prefix>/zcode-builtin.json` over the app-bundled JSON when it exists. This
  keeps the account overlay's `basedOnZCodeBuiltinRevision` identical to the
  CLI's active catalog and exposes remotely enabled models such as GLM-5.4
  without hardcoding them. The resolved app version is passed explicitly because
  it can no longer be inferred from the catalog's relative path.

  Desktop version and cache selection (PR #17, Linux support): the version
  comes from `ZCODE_APP_VERSION`, else the macOS bundle `Info.plist`, else the
  newest version directory in the platform's runtime cache. When the version
  is known from the environment or the plist, only that version's runtime
  catalog is used; if it is absent, the app-bundled JSON stays in effect and
  the known version is still sent, so a catalog cached by an older desktop
  cannot hide newer bundled models or report a stale `clientVersion`. Only
  when the version is unknown does the newest cached catalog stand in for it.
  Cached versions are ordered by numeric core version, and a release sorts
  above its own prereleases (`4.1.2` before `4.1.2-beta.1`); among
  prereleases, dot-separated identifiers compare numerically when both are
  numeric and otherwise lexically. Regressions:
  `tests/protocol.test.ts`.

  Managed secret store (2026-12-28, Linux desktop without a keyring): when
  ZCode has no OS credential store to bind to, it writes no
  `credential-source` pin and stores values as
  `enc:v2:env:<key fingerprint>:<iv>.<tag>.<data>`. The key is
  `SHA-256(secret)` over the first available managed secret -
  `ZCODE_CREDENTIAL_SECRET`, else the file named by
  `ZCODE_CREDENTIAL_SECRET_FILE`, else the user-only `credential-secret`
  beside `credentials.json` (32-4096 bytes, no group/other bits on
  non-Windows) - and the fingerprint is the first 24 hex digits of
  `SHA-256(key)`. `readManagedCredentialKey` tries the three sources in that
  order and keeps the first whose fingerprint matches the value, so one reader
  serves the desktop fallback, wrapper scripts that export
  `ZCODE_CREDENTIAL_SECRET_FILE`, and headless hosts. A managed file other
  users could read is refused with a sanitized error, as ZCode does; when no
  source matches, the usual decrypt failure follows. Regression:
  `tests/coding-plan.test.ts` (managed-secret fixture, fingerprint mismatch,
  permissive file). PR #17's keyring lookup does not reach this store: a
  Linux desktop can fall back to it even with `secret-tool` installed.

## Translation rules

- **Model IDs** cross the bridge as `providerId/modelId`. The sentinel
  `zcode-default` maps to the native current model; anything else without a
  `/` separator is rejected (`src/protocol.ts`).
- **Reasoning fallback**: a requested or saved reasoning level that the
  selected model does not list falls back to the native default level, as
  required by bb's bridge contract (`modelForTurn` in `src/protocol.ts`).
- **Context-budget aliases** are allocated from the native catalog, scoped
  to a provider. The allocator reserves every native identity, including
  disabled entries and the current native selection. `model-256k` is the
  usual alias for a 256,000-token reporting budget; collisions use
  `model-bb-context-256k`, then numbered alternatives. Sorted allocation makes
  aliases independent of native catalog ordering. Listing, prompt dispatch,
  context reporting and connectivity checks use the same mapping; a real or
  unknown suffixed model ID is never stripped just because of its suffix.
- **Reported context windows** prefer positive finite model metadata over
  the native projection's pre-bind default. Windows for known provider/model
  identities come from session creation or resume: CLI 0.17.0's `session/read`
  replaces those values with its 200K projection default, so projection
  refreshes retain the discovered windows. A new/resumed session refreshes
  them from the catalog. Advertised budget variants are
  smaller than the native window and reuse the base model's reasoning
  choices. The `contextBudgetVariantsEnabled` setting (default true) hides
  variants from `model/list` when off; saved variant selections remain
  resolvable, and their reported window stays capped by the saved budget
  while the base model's native window is known (missing base metadata falls
  back to the projection window, and a smaller known native window caps the
  report). The setting is a bb picker preference only and is omitted from the
  native `session/requestRuntimePreferences` reply. A saved variant remains
  resolvable if window metadata shrinks or is missing, and never enlarges a
  known native window. The budget caps bb's
  meter and usage fields; it does not constrain native inference or
  compaction. Selection lifetime is defined by
  [Session invariants](../architecture/session-invariants.md#context-selection-lifetime).
- **Permission modes** (`modeFor` in `src/bridge.ts`):

  | bb side                 | ZCode mode |
  | ----------------------- | ---------- |
  | Plan composer action    | `plan`     |
  | `accept-edits` / `auto` | `build`    |
  | `full`                  | `yolo`     |

- These are agent approval policies, not an OS sandbox; the CLI runs with the
  host account's permissions.
- **Transient failure classification**: the two observed temporary Z.ai account
  failures (inactive API-key status and account-service request/response
  failure) produce a `provider.error` delta with `errorInfo.category:
"internal"` before `turn.boundary(status: "failed")`. This lets bb's Provider
  retry plugin apply its own bounded durable retry policy and accepted-input
  continuation semantics. The bridge never replays the prompt itself and leaves
  other authentication/configuration failures unclassified.
- **Interaction re-announce**: while a permission or user-input request waits
  for the user, the CLI re-sends the same reverse request about once per
  second under one business `requestId` (`interaction-broker.ts`
  `INTERACTION_REQUEST_REANNOUNCE_INTERVAL_MS`) so a recovered host can
  re-register it. Hosts must join re-announcements onto the pending
  interaction instead of opening a new one; the bridge dedupes in `ask()` by
  `providerThreadId:requestId` and releases the slot once the promise
  settles. Verified from a live thread that showed 35 duplicate pending
  questions before the fix.
- **Crash recovery contract**: bb keeps the stored provider-thread claim after
  the `session.ended` delta and only clears it through `thread/stop` semantics,
  so a bridge that silently drops a session strands the thread (every later
  `turn/start` fails with `No ZCode session`). The protocol escape hatch —
  verified against the bb 0.46 daemon (`daemon-bundle.mjs`) — is the
  unsolicited `provider/recovery` notification with
  `kind: "restartRecommended"` plus the failing thread id: the daemon shuts the
  bridge worker down, resumes the named thread via `thread/resume`, then
  resumes idle sibling threads, deferring while a sibling is mid-turn. The
  bridge sends it from the ZCode child-exit handler when the session is
  restorable, and attaches the same hint as `data.recovery` on the residual
  `No ZCode session` `-32602` error so a racing submit also triggers the
  restart. The daemon auto-resumes on its own only when its own session map
  was reset (daemon restart); an in-worker child exit is invisible to it.

## Marketplace catalog contract

`marketplace.json` is generated from `package.json` branding and
`PLUGIN_OVERVIEW.md` by `npm run marketplace:build`; `npm run marketplace:check`
guards against drift and CI enforces it. After changing either source, the
committed catalog must be regenerated in the same change
([docs/marketplace.md](../../docs/marketplace.md)).

## Related knowledge

- Model identity and reporting-window rules were re-verified on 2026-10-22:
  protocol/bridge regressions and the real CLI 0.17.0 loopback fixture passed,
  including cold resume and native background follow-ups. This refresh does
  not change the historical upstream pins above; see the dated
  [validation record](../../docs/validation.md).
- How the modules implement these contracts: [System overview](../architecture/system-overview.md).
- What a contract change must re-verify: [Change verification](../runbooks/change-verification.md).
