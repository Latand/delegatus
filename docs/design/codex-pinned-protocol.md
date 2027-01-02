# Pinned Codex app-server boundary

Delegatus pins the generated app-server schemas for Codex 0.154.0, 0.159.0,
0.162.1, 0.163.0, 0.164.0, 0.165.0, 0.166.0, 0.167.0, 0.168.0, 0.169.0, 0.170.0,
0.171.0, 0.172.0, 0.173.0, 0.174.0, 0.175.0, 0.177.1, 0.178.0, 0.179.0
and 0.180.0.
Each version has the CLI's stable and experimental bundles and their SHA-256 digests under `src/lib/accounts/protocol/`. Each
schema is read and checked against its digest when a protocol check first
needs it, then cached for the process. Production server bundles retain the
small manifests. Next traces the JSON files into standalone releases, and
`build:mcp` copies them beside its bundle in `dist/codex-protocol/` for managed
MCP releases. The generated TypeScript closure for the server-request union and its response
types sits beside 0.162.1 and 0.167.0. The router imports the 0.167.0 closure,
which adds the `humanCommand` approval kind and retains every older variant.

Regenerate with the exact executable being reviewed:

```sh
bun scripts/generate-codex-protocol.ts --codex codex
```

The generator runs `--version` and `app-server generate-json-schema` both with
and without `--experimental`. It also runs `generate-ts --experimental` for
the retained router type pins. Generated schema bundles are retained verbatim.
A new supported version also needs an explicit manifest in `codexVersions.ts`
and a compatibility review. Installing a different CLI cannot silently change
the adapter's wire contract.

## CI coverage

New installs select **0.180.0**. The native CI window covers **0.178.0,
0.179.0 and 0.180.0**. Compatible 0.172.x patches still compare against 0.172.0.
`src/lib/accounts/codexVersions.ts` selects them numerically from the retained
protocol manifests. Adding a reviewed pin automatically rotates the oldest
version out of the window. Historical schemas remain available for exact-version
admission. `resolveCodexProtocol` admits every retained exact pin before
considering fallback. Regression tests prove that **0.165.0 through
0.169.0** retain their own schemas and skip generation. Structured-host tests
take each of them through `thread/start` and `turn/start` with their original
protocol receipts.

The `codex-versions` job in `.github/workflows/bun-runtime.yml` resolves that
window for the native runtime job and manual queue campaign. PRs (including
merge batches), main pushes and dispatches use the same selection. The local
pre-push native phase and protocol admission's supported-version message use
that same window. `scripts/bun-runtime-workflow.test.ts` executes the resolver
and checks both consumers; `codexVersions.test.ts` checks rotation and the
retained schema inventory. The stable `runtime-gate` still requires both runtime
verdicts. Workflow publication uses the GitHub App credential path, which
requests `workflows: write` only when the installation grants it.
The cleaner isolation job also selects the newest reviewed pin.

Codex 0.164.0 changes `ThreadItem.imageGeneration` to accept a durable
`fileId`, an inline `result`, or both. The generated schemas are pinned
verbatim; the additive admission check continues to refuse this change under
an older pin. All 80 retained server-request type files match 0.164.0, so the
request router retains its 0.162.1 imports. Image presentation and fetching
the durable attachment belong to the subsequent UI slice.

## 0.165.0 compatibility review

Generated with `@openai/codex@0.165.0-linux-x64` from the npm registry, checked
against its registry SHA-512 integrity, using the command above. Both stable
and experimental schemas extend 0.164.0 additively. No method, existing field,
required field or server-request contract was removed or changed.

Both bundles add the `gcp` account variant, the `modelNotFound` error enum
value and optional `NetworkRequirements.reviewDomains`. The experimental
bundle also adds `thread/memory/read` and its params/response definitions,
`ThreadForkParams.attachToSource`, `ThreadListParams.attachedToThreadId` and
`ThreadSampleParams.threadSource`. Delegatus's existing calls and server
request router keep their contracts; these additions enable no new call site.

The compatibility checker now matches an untagged enum branch in `anyOf` when its
only change is additional enum values. Untagged `oneOf` changes remain
conservative because growing a branch can overlap another branch and reject
previously valid values. Previously it incorrectly refused the
`CodexErrorInfo` change above. Removal, changed constraints and changes inside
the server-request closure still refuse admission. Tests compare both actual
bundles and admit the 0.165.0 bundle under 0.164.0. Exact 0.165.0 launches
skip generation.

## 0.166.0 compatibility review

Generated with `@openai/codex@0.166.0-linux-x64` from the npm registry (published
2026-10-29), checked against its registry SHA-512 integrity, using the command
above. The change is not additive: the compatibility checker reports three
breaks against 0.165.0 in both bundles, so a Delegatus whose newest pin is
0.165.0 refuses a 0.166.0 CLI. The exact 0.166.0 pin admits it, and no method
Delegatus calls changed.

- `v2.ReviewDelivery` drops `detached`; `review/start` now accepts only
  `inline` delivery. This is the one real narrowing. Delegatus sends no
  `review/start`, and the 0.166.0 pin refuses `detached` before the request
  leaves.
- `v2.HookRunSummary.sourcePath` now references `LegacyAppPathString` in place of
  `AbsolutePathBuf`. Both are plain strings, so accepted values do not change;
  the checker compares references by name and reports it.
- `v2.ThreadItem` gains a top-level `type: object` and two optional nullable
  item timestamps, `startedAtMs` and `completedAtMs`. Every variant stays, and
  the extra keys are optional. Delegatus does not validate thread items against
  the pin; it validates only its own requests, incoming server requests and
  its answers to them. The feed reads items by their `type`.

The additions are client requests `account/gcp/setup`, `accountSession/list`
and `accountSession/switch` (experimental), the `ModelProviderError`,
`AccountSession*` and `Otel*` definitions, and new optional fields. No method
was removed from any request or notification union, the server-request closure
is unchanged, and all 80 generated server-request type files match 0.162.1, so
the router keeps its imports. Tests record the three breaks, show that 0.166.0
is refused under 0.165.0 and admitted under its own pin, and exercise a
synthetic newer launch under the newest pin.

## 0.167.0 compatibility review

Generated with the installed Codex CLI 0.167.0 using the command above. The
serving 0.166.0 pin refuses this executable: `CommandExecutionApprovalKind`
changes from an enum to a union that adds `humanCommand`. That type is part
of an incoming server request, so automatic admission must remain closed.
The exact 0.167.0 pin validates the expanded contract. Of the 80 generated
server-request type files, only this approval-kind file changes from 0.162.1.
The router uses the new closure; decoding and answering still enforce the
specific decisions offered by each request.

Both bundles also allow audio input by an uploaded file ID alongside the
existing URL form. The existing URL remains valid; tests cover both forms
and reject missing or malformed audio references. Other additions are
`InitializeCapabilities.requiredHumanApproval`, `OtelRequirements.log_sse_deltas`
and the `thread/section/changed` notification. The experimental bundle adds
`thread/guardianReview`, its assessment definitions and
`ThreadSampleParams.interruptOnCancel`. No existing method is removed and
Delegatus enables no new guardian or human-command execution feature.

Tests cover exact-version admission, refusal of this schema under 0.166.0,
the new approval kind, offered-decision enforcement and every retained pin.
The native runtime matrix includes 0.167.0.

## 0.168.0 compatibility review

Installed into scratch with `npm install --prefix <scratch> --no-save
--ignore-scripts @openai/codex@0.168.0`, matching CI. The launcher and native
Linux x64 tarballs were checked against their registry SHA-512 integrity, and
every installed file matched the verified tarballs. Generated with that exact
binary using `bun scripts/generate-codex-protocol.ts --codex <binary>`; stable
and experimental bundles are retained verbatim with SHA-256 manifests.

Before any pin change, real-binary admission under 0.167.0 succeeded as an
additive extension in both bundles. The full
`bun scripts/verify-native-codex-runtime.ts <binary>` passed on the unchanged
base. No launch or native runtime break was reproduced for users of 0.168.0.
The exact 0.168.0 pin now skips fallback generation.

Both bundles add `modelProvider/list`, `modelProvider/config/write`, their
provider settings definitions, and optional list/search/resource fields. The
experimental bundle also adds optional `ThreadItemEntry.outputDeferred` and
optional `ThreadSearchParams.currentAccountOnly`; `ThreadSearchParams` itself
already existed in 0.167.0. Neither addition appears in the stable bundle. No
existing method or required field was removed. All 80 generated
server-request type files are byte-identical to 0.167.0, so the router keeps
that closure and continues enforcing the decisions each request offers.
Delegatus enables no new provider configuration or output-deferral feature.
Tests cover the additive fallback, exact admission, retained pins and offered
approval decisions.

## 0.169.0 compatibility review

Installed and integrity-checked in scratch by the same procedure with
`@openai/codex@0.169.0`. Generated from that exact native binary; both bundles
and their SHA-256 manifests are retained verbatim.

Before the change, real-binary admission refused 0.169.0 under 0.167.0. The
native runtime driver also failed in
`src/lib/runtime/nativeQueueCompaction.integration.test.ts` when its real host
launch reached that refusal. This blocks Codex launches for users who updated
to 0.169.0, including structured stages and account/Voice app-server callers.
The same schemas are refused under 0.168.0. The comparison reports:

- `ClientRequest` methods `account/gatewayOAuth/read` and
  `account/gatewayOAuth/login` change `params` from null to an `anyOf` of an
  options object and null. Each produces `type changed` and `params.anyOf:
  added`. Null remains valid; options select a provider and, for login, device
  authorization. Delegatus calls neither method.
- `v2.FunctionCallOutputContentItem`'s `input_audio` variant moves `audio_url`
  into an `anyOf` alongside `file_id`. Its three paths are `audio_url: removed`,
  `audio_url: became optional` and `anyOf: added`. URL audio remains valid;
  file audio is newly valid. Tests cover both, both together, missing references
  and malformed references.

These preserve the old wire values, while the conservative fallback refuses
those schema transformations. Its three-path diagnostic limit hides the later
paths; tests isolate each OAuth method and the audio definition to cover every
reported change. Exact-version admission uses the reviewed 0.169.0 contract.
Gateway params tests preserve null and reject malformed or unknown options.

Other additions include `account/securitySetup/read`, optional account security,
message display/moderation, model listing, queue metadata and environment
settings fields. The experimental bundle adds `thread/prepareApprovedPlan`.
No existing method was removed. All 80 generated server-request type files
still match 0.167.0 byte for byte. The router retains that closure, and decoding
and answers keep their offered-decision constraints. No new Codex feature is
enabled. The native CI matrix, local pre-push native phase and supported-version
message resolved 0.167.0–0.169.0 when this pin landed.

## 0.170.0 compatibility review

Both schema bundles were generated from the native executable in
`@openai/codex@0.170.0` and retained verbatim with SHA-256 digests.
Before adding the exact pin, production preflight refused the real 0.170.0
binary during fallback to 0.169.0. In both bundles, the object with a required
`action` in `v2.AgentMessageDisplay` becomes a versioned union with
`show`, `hide` and `block` modes. This affects moderation metadata nested
in assistant items. The compatibility check reports `properties: removed`,
`action: became optional` and `type changed`. The schema tests exercise the
legacy and current forms in `item/completed` payloads.

The experimental bundle adds optional, nullable `biometricType` to
`UserVerificationVerifyResponse` and expands the documentation for
`thread/guardianReview`. The request and notification method sets and all 80
generated server-request type files are unchanged. The runtime keeps the same
router and treats moderation metadata as part of the item payload. Exact
admission selects the new schema without changing fallback rules. The native CI
matrix, local pre-push native phase and supported-version message resolved
0.168.0–0.170.0 when this pin landed.

## 0.171.0 and 0.172.0 compatibility review

Both versions were installed into scratch prefixes; 0.172.0 is also the
installed CLI. Each schema pair was generated from the native executable with
`bun scripts/generate-codex-protocol.ts --codex <binary>`. The generator output
layout is unchanged from 0.170.0: `generate-json-schema --out <dir>` still
writes `codex_app_server_protocol.schemas.json`, now beside a v2-only bundle
and per-message files that Delegatus does not read. Regenerating 0.170.0 by the
same procedure reproduced its retained bundles byte for byte.

0.171.0 is not an additive extension of 0.170.0, and 0.172.0 is not an additive
extension of 0.171.0, so each needs its own exact pin:

- **`mcpServer/elicitation/request` gains optional `environmentId`** (0.171.0,
  both bundles). Server-request params are validated closed, so a 0.171.0 CLI
  under the 0.170.0 pin would have its elicitations refused. The exact pins
  accept the field. Verifying this exposed an older defect: the closed-object
  transform closed the shared fields (`serverName`, `threadId`, `turnId`) and
  each mode branch separately, so no elicitation could validate under any pin.
  Each branch is now closed over both field sets; unknown fields, fields from
  another mode and missing shared fields are still refused.
- **`currentTime/read` is removed** (0.171.0, experimental). The CLI no longer
  asks the client for its clock. Its route stays for the 0.170.0 pin, and newer
  pins refuse it at ingress as an absent server request.
- **`v2.Project.position` is removed** (0.171.0, both bundles). Delegatus calls
  no `project/*` method and reads no project notification.
- **`v2.ThreadRealtimeItem`'s `sessionEndInputSaved` becomes
  `sessionInputSaved` with a `reason`** (`chunk` or `sessionEnd`) (0.172.0, both
  bundles). Delegatus reads only `transcriptSegment` items from
  `thread/realtime/item/*`; that variant is unchanged and other item types are
  ignored.

Additive changes include `thread/search/stream`, `thread/search/cancel`,
`thread/search/stream/cancel`, `thread/realtime/list`,
`modelProvider/default/set` and the `thread/search/partial` notification
(0.171.0), optional `environmentId` on MCP status, resource, tool-call and
OAuth params, `ThreadListParams.includedThreadIds`,
`AccountUpdatedNotification.reason`, realtime frame and handoff items,
`ThreadStartParams.daybreakProgramPropagationEnrolled`,
`ThreadSampleParams.model` and an optional Bedrock `providerId` (0.172.0).
`CodexErrorInfo` adds `bioPolicy` (0.171.0) and `apiKeySpendLimitExceeded`,
`projectSpendLimitExceeded` and `organizationSpendLimitExceeded` (0.172.0).
The spend limits belong to API-key billing, which Delegatus's Codex accounts do
not use, so the existing usage-limit classifiers are unchanged. Of the 80
retained server-request type files, `ServerRequest.ts`,
`McpServerElicitationRequestParams.ts` and the two `CurrentTimeRead*` files
differ. The router keeps the 0.167.0 closure because it still covers the
0.170.0 pin's `currentTime/read`. No new Codex feature is enabled. The native CI
matrix, local pre-push native phase and supported-version message resolve
0.170.0–0.172.0 from the manifest inventory.

## Codex 0.173.0 and Claude Code 2.1.334

The 0.173.0 Linux x64 package matched its npm SHA-512 integrity. Its executable
reported `codex-cli 0.173.0` and produced both retained bundles with the generator
above. The model catalog and exec event definitions have identical Git blobs
across the two tags. The Linux CLI help for `exec` and `app-server` also matches.
[Codex release](https://github.com/openai/codex/releases/tag/rust-v0.173.0) · [Tag comparison](https://github.com/openai/codex/compare/rust-v0.172.0...rust-v0.173.0)

| Upstream change | Delegatus handling |
| --- | --- |
| Both Codex bundles drop `Config.client_search_provider` and `WebSearchProvider`. Experimental `ThreadGuardianReviewResponse.assessment` becomes required and non-null. | Separate exact pins preserve both contracts. The host reads neither the removed config hint nor this Guardian response. |
| Hook definitions add `onFailure` for command and MCP handlers. File metadata adds nullable, optional `sizeBytes`. Turn start and steer clarify how to keep or clear client context. | Both bundles carry the new shapes. Hook execution stays with Codex. Existing launches omit the optional fields. |
| Config-server OAuth discovery and a `configServer` login target with a dedicated startup notification. | The pin describes the new target. Delegatus omits it on regular connections, where Codex rejects explicit targets. A dedicated startup OAuth client is a follow-up. |
| Shared MCP connections, removal of cumulative MCP attribution, live approval-policy refresh, daemon update policy, WebSocket diagnostics and smaller npm distributions. | Handled by the CLI. The installer and CI use the same npm entry point and native binary layout. Models, service tiers, usage and quota schemas need no adapter change. |
| Status-line layout, previews, terminal Markdown, task mentions, cloud sidebar and image paste changes. | Upstream presentation only. |
| Claude 2.1.333 adds `keep_alive` to stream JSON and tightens multi-tool flag parsing. SDK background work can end after host exit. | A heartbeat leaves the current turn, event cursor and provider retry intact. Launchers already send each tool list as one argument. The broker and CI use native queued delivery for 2.1.334, alongside the previously admitted 2.1.325. Version 2.1.332 retains contained delivery. |
| Claude 2.1.334 adds separate cache-write prices and a Haiku 5.5 long-prompt pricing override. Mods gain prompt-cache telemetry in 2.1.333. | These are settings and mod APIs. Delegatus already lists Haiku 5.5 and prices both cache-write durations. Importing custom gateway prices would be a separate feature. Neither release documents a new usage-window field or model ID. |
| SDK tool declarations drop optional `project_info.local_file` and add optional `changed` on PR actions and `old_cell_type` on notebook edits. Stream input accepts null user UUIDs. | Tool-specific fields pass through. The broker still supplies a concrete UUID for input that needs a delivery receipt. |
| Claude changes automatic compaction, worktree resume, plugin hooks, MCP reconnects and model retries. It adds runner health binding, gateway config checking, desktop controls, mod APIs and editor features. | Runtime fixes apply in the CLI. Runner and gateway administration, terminal and editor interfaces are outside the backend integration. |

Claude findings cover both intermediate changelog sections and the SDK declaration
diff in the published packages. The macOS credential job uses the 2.1.334
platform binary. The Linux job exercises queued delivery, incomplete membership
and process restart with that release against a loopback API.
[Claude changelog](https://github.com/anthropics/claude-code/blob/v2.1.334/CHANGELOG.md) · [2.1.332 package](https://registry.npmjs.org/@anthropic-ai/claude-code/2.1.332) · [2.1.334 package](https://registry.npmjs.org/@anthropic-ai/claude-code/2.1.334)

## Codex 0.174.0 dynamic tool results

The npm Linux x64 archives for 0.172.0, 0.173.0 and 0.174.0 match their
published SHA-512 integrity values. The first two versions regenerate the
retained stable and experimental bundles byte for byte. The 0.174.0 CLI
generates the new bundles unchanged under `src/lib/accounts/protocol/0.174.0/`.

Both 0.174.0 bundles add optional `supportedResultFormat: "structuredContent"`
to `item/tool/call` and change the bundled `DynamicToolCallResponse` reference
to resolve to `DynamicToolCallResult`. The reply has exactly one of
`contentItems`, `structuredContent` or `errorMessage`. The error variant
requires `success: false`. The ordinary host returns the recorded verdict as
structured JSON when the request offers it and sends a failed wait as an
error message. Requests without the offer receive the legacy content items.
Gate receipts retain the exact dispatched reply and digest for recovery.

The experimental realtime start request drops its per-call `voice` override.
The companion sends that field only for pins that declare it. With 0.174.0,
Codex uses the account's voice preference. The companion's tool replies keep
content items, which also carry image attachments. The existing compatibility
check requires a reviewed pin for the new callback contract.
[Codex 0.174.0 release](https://github.com/openai/codex/releases/tag/rust-v0.174.0) · [Dynamic tool changes](https://github.com/openai/codex/pull/63766) · [Voice preference changes](https://github.com/openai/codex/pull/63810)

## Codex 0.175.0 compatibility review

The npm wrapper `@openai/codex@0.175.0` and its aliased Linux x64 package
`@openai/codex@0.175.0-linux-x64` both matched the registry's SHA-512
integrity values. The native executable in the scratch prefix matched the
verified archive and reported `codex-cli 0.175.0`. It generated the retained
stable and experimental bundles and their SHA-256 manifest.

The compatibility checker reports zero breaks from 0.174.0 in both bundles.
The 78 generated TypeScript files shared by the retained router closure and
both CLIs match byte for byte. The two `CurrentTimeRead*` files retained for
older pins are absent from both new generations. The router and the 0.174.0
dynamic-tool reply and realtime voice handling need no changes.

| Wire addition | Delegatus handling |
| --- | --- |
| Both bundles add optional `GetAccountRateLimitsParams.threadId` and `SpendControlLimitSnapshot.unit` (`credit` or `usd`). | Account and voice reads still use the default provider. The usage views consume the existing rate-limit windows and reset credits. They do not display provider spend snapshots. |
| Both bundles add optional `ConfigRequirements.allowLocal`, defaulting to true. | Codex enforces its managed local-session policy. The adapter does not read this field or supply an override. |
| Both bundles describe `thread/sample/textDelta`. The experimental bundle adds optional `ThreadSampleParams.stream`. | Delegatus does not call `thread/sample` or request its provisional output. |

The CLI removes `codex cloud` and `codex apply`, and adds `codex exec --cloud`.
Delegatus uses local `exec` and app-server. The restriction on explicit
`-c` / `--config` overrides exempts app-server. The 0.175.0 legacy key list
covers Delegatus's terminal and local exec overrides, including auth storage,
agent policy, hooks, MCP configuration, shell environment and effort. The
remaining release items concern CLI behavior such as terminal presentation,
plugin hooks, workspace selection, authentication and local exec cancellation.
Delegatus needs no adapter or launch-flag change for this pin.
[Codex 0.175.0 release](https://github.com/openai/codex/releases/tag/rust-v0.175.0) · [Tag comparison](https://github.com/openai/codex/compare/rust-v0.174.0...rust-v0.175.0) · [Config flag change](https://github.com/openai/codex/pull/65357)

## Codex 0.177.1 compatibility review

The npm package `@openai/codex@0.177.1`, installed into a scratch prefix,
reported `codex-cli 0.177.1` and generated the retained stable and
experimental bundles and their SHA-256 manifest. No 0.176 pin exists; the
review compares against 0.175.0.

The compatibility checker reports three breaks from 0.175.0 in each bundle,
so a 0.176.x CLI that already emits these schemas is refused under 0.175.0 and
0.177.1 needs its exact pin:

| Change | Delegatus handling |
| --- | --- |
| `McpElicitationNumberSchema` drops `format: double` from `default`, `minimum` and `maximum` (both bundles). | The elicitation request still carries numbers. Decoding under the 0.177.1 pin accepts the same values. The answer path is unchanged. |
| Experimental `account/voiceSettings/read` params become optional (`NullableAccountVoiceSettingsReadParams`). | Delegatus does not call this method. |

No client request, server request or notification method was removed or
renamed in either bundle. The server-request and server-notification sets are
identical. Additions that the adapter does not use:

| Wire addition | Delegatus handling |
| --- | --- |
| Experimental methods `fs/createUniqueDirectory`, `thread/environment/attach` and `thread/metadata/list`. | Not called. |
| `thread/turns/list` returns `ThreadTurnsListTurn` rows. They have the same required and optional fields as `Turn`. | The history reader, the host's resume probe and the cloud stage client read the same fields. |
| Optional `DynamicToolSpec.outputSchema` and `DynamicToolNamespaceTool.outputSchema`. | Dynamic tool registration still sends the existing fields. The structured reply format negotiated since 0.174.0 is unchanged. |
| Optional `Turn.clientTurnId`, `McpServerStatus.httpUrl`, `ConfigRequirements.allowedModelProviders`, voice option `accent`/`description`/`previewUrl`, new `PlanType` values, and `ImageGenerationInputImage.path` typed as a source-computer path string. | Not read, or read as opaque strings. |

The 0.177.1 `model/list` adds `gpt-6.3-astra` (display name GPT-6.3-Astra,
default effort medium, efforts low through ultra plus `persistent`, Fast
`priority` tier only, text, image and audio input). Delegatus offers the
low…ultra scale and, beside it, the persistent mode described next.

### Persistent mode

`persistent` is a reasoning effort on the wire (`model_reasoning_effort`,
`turn/start.effort`) and a mode in Delegatus: `effortScale` never carries it, so
no default, clamp, account move or fallback can reach it, and only
`acceptsEffort` admits a value somebody chose. It is offered on a model Codex
lists it for (`PERSISTENT_MODELS` in `src/lib/agent/efforts.ts`) when the
account's own `models_cache.json` lists it and the Codex CLI that would run is
0.177.0 or newer (`src/lib/accounts/codexPersistent.ts`,
`codexCliPersistent.ts`): a newer CLI sharing the home may have written the
catalog. The role tables and the maintainer picker do not offer it, because work
that names no effort never runs in it; a row stored with it shows `high` there. A
launch, a stage, a live switch, an account move and the turn itself
each ask, and refuse with a sentence that names the model. The host asks once
more before it starts a process, so a queued launch or a recovery is not run on
an account that lost the mode. A retry of an admitted launch is answered from its
receipt.

Codex gives a root turn a 24-hour budget that refreshes every 12 hours, and the
model may wait on `clock.sleep`. Codex keeps side chats out of the mode, and
Delegatus passes it to no conversation that did not ask for it. Three things are
never a choice: a transcript that shows an earlier turn in the mode, a role row
that holds it (work that names no effort takes the row's model at `high`), and
Codex's own configuration. Where the merged `config.toml` layers say `persistent`,
a launch or a thread without a choice is started at `high`. Codex also starts turns
by itself from its native queue, at the thread's stored settings: before such a turn
can start on a resumed thread, the host sets the thread's effort with
`thread/settings/update`, and holds the queue when that is refused.

The CLI version is read off the event loop and kept per binary. A terminal attach
command and each launch of a relay answer ask again and refuse with the same
sentence.

A switch applies from the next turn. In a pipeline stage too: turning the mode on
or off from the composer waits in the conversation's queue for the running turn to
end and neither stops nor continues it. A steer still reaches that turn, and the
switch's settlement window starts at the turn's end, stamped on its receipt
(`settleBy`). The stage records such a change (`attempt.turnEndChange`) and takes
the new effort when the conversation applies it; a change that fails leaves the
stage's effort as it was and says why. The launch profile keeps the
effort the mode replaced (`effortBeforePersistent`) through a failed or replaced
switch and through a resume.

A silent or sleeping persistent turn is ordinary work. The host records the effort
each turn was accepted with, so a later switch does not change how the running one
is judged, and a host that reconnects to the same process after a restart judges
it the same way. At the silence deadline the host asks Codex for the thread
(`thread/read`): the same active turn gets another window, and a thread that is
idle or runs another turn ends the recorded one. A read without an answer is
retried every 30 seconds, and after ten in a row the turn ends as for any other
effort. An answer that the thread is active, with a history that does not name the
running turn, keeps the turn, marks it unproven and is asked again.

A transcript is read in bounded windows, and a turn that runs for hours leaves its
context far behind them. `src/lib/scanner/codexTurnMode.ts` then reads the file
backwards to the turn's start, off the event loop, once; afterwards only what was
appended. A finished turn shows the effort it ran at and is never a choice. Liveness, the card's activity and the central agent state call the turn
working while its process lives, and retirement does not take a live process with
such a turn for abandoned. The windows for a summary rewrite and for commit and
publication repairs do not count the running time of a persistent producer's turn.
Turns are still ended by an exited process, a stop, a limit the user set and the
usage guard.

Stored records stay readable by a release that predates the mode, which refuses an
effort it does not know. A role row and every stage, attempt and runtime switch of
a pipeline are stored with `high` and a mark beside it; the earlier release skips
the mark and runs them at `high`. That release edits a stage by copying it, mark
included, and writes the stage's role anew. So a stage returns to the mode only when
both it and its role carry the mark; otherwise the earlier release's choice stands.

## Codex 0.178.0 compatibility review

The npm package `@openai/codex@0.178.0` (dist-tag `latest` on 2026-12-16; the
0.180.0 alphas were not taken), installed into a scratch prefix, reported
`codex-cli 0.178.0` and generated the retained bundles with the command above.

The stable bundle extends 0.177.1 additively. The experimental bundle has
three breaks, so a 0.177.x CLI emitting it is refused under 0.177.1 and 0.178.0
needs its exact pin:

| Change | Delegatus handling |
| --- | --- |
| `thread/items/list` returns `ThreadListEntry` rows; `ThreadItemEntry` is removed. An entry's item may be a `ThreadItem` or a flat user message whose images are deferred references (`DeferredImageInput`, read back with `thread/image/read`). | Deferred images appear only when a request sets `deferImages`, which defaults to false. Delegatus never sets it, so the history reader receives the same items. |
| `AccountSessionsSwitchResponse` gains optional `supportsChatgptAccountSwitching`. | Delegatus does not call `accountSession/switch`. |

Additions the adapter does not use: `thread/image/read`, `accountSession/add`,
turn metadata for agent activity, file edits, tool cards and provider credit,
and the automation, site and browser definitions.

**Video Understanding.** 0.178.0 adds no video variant to `UserInput` (text,
image, localImage, audio, localAudio, skill, mention). Video reaches the model
through the account's `codex_apps` server, which serves the Video
Understanding app (`connector_openai_video_tool`) with
`video_understanding.get_metadata` (an absolute local path in, duration,
size, frame rate, audio presence and a `source_ref` out) and
`video_understanding.video_view` (MP4 or WebM by `source_ref`, a time window,
`fps` up to 60, frames and audio). It depends on the account's plan. Codex
serves it under the `apps` feature, which the single-agent launch policy
disables. A GPT-6.3 Astra host now enables `apps` with
`apps._default.enabled=false`, destructive and open-world tools off by
default, and only that connector enabled (`codexVideoAppArgs` in
`src/lib/agent/codexSpawnPolicy.ts`). Under those overrides `app/list`
reports exactly one enabled app. The thread config restates the same
settings (`codexVideoAppThreadConfig`), because its `features` table replaces
the app-server's and would otherwise leave `codex_apps` out of the thread.
Attached videos are described in `src/lib/videoInput.ts`.

**Strict launch overrides.** The 0.178.0 `app-server` subcommand validates
`-c` keys against its config schema and refuses twenty feature names that
`codex features list` still reports, among them `chatgpt_account_switching`
and `pets` ("unknown configuration field"). 0.177.1 accepted them. The host
now disables reported features with `app-server --disable <name>`, which every
supported release accepts after the subcommand and checks against the
inventory. It keeps `-c features.<key>` only for the keys other launch code
sets explicitly (`multi_agent`, `multi_agent_v2`, `plugins`, `memories`,
`apps`, `connectors`; `codexAppServerFeatureArgs`).

## Codex 0.179.0 compatibility review

`@openai/codex@0.179.0` (release of 2026-12-17) and its Linux x64 package
matched the registry's SHA-512 integrity values. The native executable in a
scratch prefix reported `codex-cli 0.179.0` and generated the retained bundles
with the command above.

The compatibility checker reports no breaks from 0.178.0 in either bundle. An
installation without this pin therefore already admits a 0.179.0 CLI under the
0.178.0 contract, after generating the CLI's schemas once per Viewer process.
The exact pin skips that generation. The 196 client requests, 10 server
requests, 88 server notifications and one client notification keep their names.

| Change | Delegatus handling |
| --- | --- |
| Experimental `thread/start` gains `isolatedDynamicTools`: a fresh ephemeral thread without inherited instructions, MCP or built-in tools. The response echoes it. | Not sent. Gate-check and companion dynamic tools keep the ordinary thread, which also needs MCP. |
| A command retried outside the sandbox now asks again on the same `itemId` with its own `approvalId`. The schema changes only that field's description. | Callback identity already includes `approvalId` and the RPC ID, so the retry is a separate request with its own answer. `codexAppServerHost.callbacks.test.ts` covers a late repeat of the first answer. |
| `ConfigRequirements.workspaceAnnouncements` and `WorkspaceAnnouncement`. | Not read. |
| `external_agent_memory_import` becomes stable and on by default; `defer_environment_context` is removed. The other 252 feature rows are unchanged. | A single-agent launch turns the import off with `--disable`, like every unreviewed feature. A launch that allows sub-agents keeps Codex's default. |
| `app-server --log-dir`, `exec --subagents` and `exec --no-subagents` are new. `exec` warns once about `-c agents.enabled=...` and still accepts it. | The launch flags stay as they are, because older supported versions lack the new ones. |

The app-server refuses the same twenty `-c features.<name>` keys as 0.178.0
and accepts `--disable` for every reported feature. The bundled model catalog
is byte-identical, including the `persistent` effort that only
`gpt-6.3-astra` lists. Upstream also reports that MCP servers whose HTTP
startup failed are retried on later turns and that MCP resource tools are
deferred for models that opt in; neither changes the wire contract.

Both 0.178.0 and 0.179.0 keep `daemon_updates` on whatever flag or config
sets it. It updates Codex's own background server and starts no agent.
Delegatus's app-server hosts are private processes, and its terminal launches
pass `--no-daemon`.

**Updating a host.**

1. Deploy a Delegatus release that contains this pin.
2. Update the CLI: `bun add -g @openai/codex@0.179.0` (or the package manager
   that installed it) while no Codex agent runs. The daily updater in
   `codex-cli-updates.md` does the same after its own probe, once every Codex
   process has ended. It may do so before step 1, because 0.179.0 passes the
   additive check under the 0.178.0 pin.
3. Check `codex --version`, then launch one Codex agent and read its first
   reply before starting others. To go back, use the rollback command there or
   install 0.178.0 the same way; it stays supported.

## Codex 0.180.0 compatibility review

`@openai/codex@0.180.0` (release of 2026-12-23) and its Linux x64 package
matched the registry's SHA-512 integrity values. The native executable in a
scratch directory reported `codex-cli 0.180.0` and generated the retained
bundles with the command above.

The compatibility checker reports no breaks from 0.178.0 or 0.179.0 in either
bundle. An installation without this pin therefore already admits a 0.180.0 CLI
under its newest older pin, after generating the CLI's schemas once per Viewer
process. The exact pin skips that generation. The experimental bundle has 197
client requests, one more than before. The 10 server requests, 88 server
notifications and one client notification keep their names. No field is removed
or narrowed.

| Change | Delegatus handling |
| --- | --- |
| **Codex now picks the approval reviewer itself when none is configured.** With the OpenAI provider, `on-request` approval and `workspace-write`, `thread/start` resolves to `auto_review`; 0.179.0 resolved to `user`. | Delegatus names the reviewer itself. See below. |
| New `account/organizationMessages/dismiss`; `GetWorkspaceMessagesResponse.gateway`. | Not sent and not read. |
| `experimentalFeature/list` gains `names` and `compact`, with compact rows in `states`; `config/read` gains `excludeOrigins`. | Not sent. The launch policy reads `codex features list`, whose format is unchanged. |
| `agentMessage` items gain `fileEnvironment`; `functionCallOutput` items and `TurnToolOutput` gain a display `kind`, and the items gain `isSteer`. | Not read. |
| `feedback/upload` gains `modelRequestShare`; `OtelRequirements` gains `resource_attributes`. | Not sent and not read. |
| `daybreakProgramPropagationEnrolled` on `thread/start` is now ignored by the CLI. The schema changes only descriptions. | Never sent. |
| `incremental_exec_tools` and `statsig_gates` become stable and on by default. `mcp_direct_call_mixed_output` and `rollout_image_blobs` are new and off. `analytics_plan_history` is now marked removed, and `incremental_tools_legacy_gcp` is gone. | A single-agent launch turns the first four off with `--disable`, like every unreviewed feature. The names come from the CLI's own list, so the missing one is never passed. A launch that allows sub-agents keeps Codex's defaults. |
| `exec` and `review` gain `--effort`, `--verbosity`, `--reasoning-summary`, `--approvals-reviewer`, `--web-search`, `--service-tier` and `--read-memories`; `app-server` gains `--forced-login-method`. | The launch flags stay as they are, because older supported versions lack the new ones. |

The app-server refuses the same twenty `-c features.<name>` keys as 0.179.0
plus the two new ones, and accepts `--disable` for every reported feature. The
bundled model catalog is byte-identical, with the same effort levels and the
`persistent` effort that only `gpt-6.3-astra` lists. `daemon_updates` stays on
whatever flag sets it, as in 0.179.0.

**Approval reviewer.** Measured with `thread/start` on both versions, without a
turn, over the three sandboxes and the `never`, `on-request` and `untrusted`
policies:

- A launch that denies sub-agents sends `approvals_reviewer="user"`, and
  0.180.0 honours it.
- Delegatus app-server hosts send `never` unless the conversation's profile
  names another policy. With `never` the reviewer stays `user` on both versions.
- The one case that changed was a launch that **allows** sub-agents, runs
  `workspace-write` with `on-request`, and belongs to an account whose Codex
  config names no reviewer. Codex's automatic reviewer answered there instead
  of a person.

A launch that allows sub-agents and may ask for approval now names its reviewer
too: the one in the account's own `config.toml`, or `user` when that file names
none or cannot be read (`codexApprovalReviewer` in
`src/lib/agent/codexSpawnPolicy.ts`). The value is sent even when the account
names one, because a trusted project's `.codex/config.toml` otherwise replaces
it on `thread/start` and `thread/resume`, in either direction. The app-server
host sends it as a process option, in the thread config and as
`approvalsReviewer` on both calls. A terminal launch or resume sends the option.
An app-server host whose policy is `never`, named or by default, and a terminal
resume with `never` send no reviewer. A terminal command without an approval
policy still names one, because Codex then decides from configuration and may
ask.
Codex 0.178.0, 0.179.0 and 0.180.0 accept the key and resolve a started and a
resumed thread to `user`, so it is sent to every version. All three refuse an
unknown value at startup, which shows that they read the key.

**Updating a host.** Follow the 0.179.0 steps above with version 0.180.0. It
passes the additive check under the 0.178.0 and 0.179.0 pins, so the daily
updater may install it before this pin is deployed. 0.179.0 and 0.178.0 stay
supported for a rollback.

## Claude Code 2.1.337 compatibility review

The exact Linux x64 2.1.337 npm archive matched its published SHA-512
integrity, and the installed scratch binary reported `2.1.337 (Claude Code)`.
The 2.1.334 to 2.1.337 diff of `sdk-tools.d.ts` adds optional artifact fields
and limits the documented lifetime of extracted PDF pages. Those are tool
payloads, and the broker does not persist PDF extraction paths.

| Release | Broker and launch implications |
| --- | --- |
| 2.1.335 | The new `Interrupt` hook runs inside Claude. The broker still uses stdio control requests and results for turn state. Managed organizations can now block local MCP outside their allowlist. Headless first-run plugin activation can wait for a later start or SDK reload. Delegatus passes its MCP servers through explicit launch configuration. |
| 2.1.336 | Enterprise settings add hooks and organization selection, and managed hooks, credential helpers and MCP servers stop inheriting an organization-provided `ANTHROPIC_BASE_URL`. The broker continues passing its own provider environment and settings. Fixes to headless resume, SDK cancellation and background restarts are internal to Claude. The `--add-dir` trust behavior affects a flag the broker does not pass. |
| 2.1.337 | Tool-list parsing restores support for stale tool names and bare wildcards. The broker already sends each list as a single argument. In headless and SDK sessions an unchecked auto-mode action can now end with `is_error: true` and exit 1. The broker already records an error result as an unsuccessful turn, so it needs no compatibility override. Stream repair, the optional Desktop MCP hook field and managed settings precedence need no broker flag changes. |

The changelog and SDK tool declarations do not establish that 2.1.337 retains
the ordered input membership and terminal result receipts required for native
queued send. It therefore uses contained delivery. Linux CI runs the existing
contained stream-json loopback cases on 2.1.337 and retains the native
membership and restart cases on the admitted 2.1.334 binary. The macOS
provider identity job uses 2.1.337.
[Claude Code 2.1.335–2.1.337 changelog](https://github.com/anthropics/claude-code/blob/v2.1.337/CHANGELOG.md#21337) · [Claude Code 2.1.337 release](https://github.com/anthropics/claude-code/releases/tag/v2.1.337)

## Claude Code 2.1.358 compatibility review

The Linux x64 2.1.358 npm archive matched its published SHA-512 integrity, and
the binary in a scratch directory reported `2.1.358 (Claude Code)`. The
published changelog says almost nothing about 2.1.355 to 2.1.358, so this
review compares the binaries of 2.1.354 and 2.1.358.

| Compared | Result |
| --- | --- |
| `sdk-tools.d.ts` and `--help` | Byte-identical. |
| Stream-json start with the broker's own flags, with and without `--restricted` | Accepted. The init record has the same fields and values apart from the version, paths, ids and times. The initialize reply and the result record have the same keys. |
| Flags of a one-shot answer (`--safe-mode`, `--json-schema`, `--autocompact` and the rest) | Accepted, with the same init record. |
| Resolved models, for 4 aliases and 8 pinned ids | The same in the init record and in the API request: `opus` is `claude-opus-5-6`, `sonnet` is `claude-sonnet-5-6`, `haiku` is `claude-haiku-5-5`, `fable` is `claude-fable-5-2`, and each pinned id is itself. |
| Effort `low` to `max` on Opus 5.6, offered tools and beta headers | The same in the API request. |

The comparison used a loopback Messages API and synthetic authentication. An
alias that the provider remaps for a signed-in account would not show in it.

`scripts/verify-claude-native-delivery.ts` proves every condition of native
queued delivery on 2.1.358, so the release is admitted
([evidence](../verification/claude-native-delivery-evidence.md#claude-code-21358-checked-2026-12-25)).
Linux CI runs both its contained and its native stream-json cases on 2.1.358,
and the macOS provider identity job uses it too, in place of 2.1.337.

## Fallback generation in the Docker install

In the Docker install `codex` is an nsenter shim, so `generate-json-schema`
runs in the host's mount namespace. Until this review the fallback wrote to a
scratch directory under the container's `/tmp`; the CLI wrote the bundle into
the host's `/tmp` at the same path, the Viewer could not find it (`ENOENT`), and
the directory was never removed. Every CLI above the newest pin failed to launch
this way, starting with 0.169.0 and again with 0.172.0. With
`LLV_DOCKER_NSENTER_SHIMS=1` the scratch directory is created under the cache
root in the home directory, which is mounted at the same path on both sides,
and removed after reading. Other installs keep the process temp directory.

## Requested CLI checks

The packaged tooling can request a check from the serving Viewer:

```sh
bun dist/gate/codex-update.ts check http://127.0.0.1:8898/api/codex-update/check
```

The command validates and pins a loopback address before reading the existing
host controller credential, sends no account or member credentials, and
refuses redirects. The route accepts only that authenticated controller and
refuses a Viewer that no longer owns the serving state. An acknowledgement
means the check was accepted; it does not claim that the CLI was installed.

Explicit checks coalesce with the existing minute scheduler and bypass its
daily wait. They retain pending report delivery, schema and native fixture
probes, compatibility re-probes after release changes, rejected-release
holds, the shared launch lock, final serving-authority and idle checks, and
one-step rollback custody. No manual updater-state edits are needed. The
installed CLI update stays pending until this support is deployed and no
Codex processes remain under the existing admission policy.

The native steering fixture disables `instant_interrupt` only for its
`dropped-after` case, keeping accepted input pending until its explicit
interrupt. Codex 0.162.1 enables sampling preemption by default and can record
that input before the interrupt arrives. The sampling and busy-tool cases keep
the CLI defaults and verify delivery without a second submission.

## An executable without its own pin

The Codex CLI updates itself. On 2026-10-16 an update to 0.163.0 made every
Codex stage refuse at launch until the CLI was pinned back, although that
schema only added to 0.162.1. An unpinned executable is now compared before an
app-server is spawned (`resolveCodexProtocol` in `codexPinnedProtocol.ts`):

1. The pin it is compared with is the newest pin older than the CLI. A CLI
   older than every pin, or a version that does not parse, is refused.
2. The executable generates its own stable and experimental bundles
   asynchronously, into a temporary directory that is removed afterwards.
3. `codexSchemaBreaks` (`codexSchemaCompatibility.ts`) checks that both
   bundles extend the pin additively. Allowed: new definitions, new optional
   properties, new enum values and new union variants. A removed definition,
   property, enum value or variant, a property that became required or
   optional, a changed type, reference or default, and a new server-request
   method all count as breaks. A new server request is refused because Codex
   can hold a turn on a request the adapter was never reviewed to answer.
   For the same reason the server-request union and every definition its
   params reach must stay unchanged apart from descriptions and titles: the
   host decodes each incoming request strictly against the pin, so an added
   optional field, enum value or variant there would make an existing
   approval, question, elicitation or tool call unanswerable. 0.159.0 changed
   that closure (`McpServerElicitationRequestParams`); 0.163.0 left it intact.
4. An additive CLI runs under the pin. Every payload is still validated
   against the reviewed schema, so a method or field that only the newer CLI
   has stays unusable until it is pinned. Errors name both versions
   (`CLI 0.163.4 (under pin 0.163.0)`). The registry keeps the pin as the
   host's protocol version, so a successor reconnects under the same contract,
   and older releases can still read the record. The runtime diagnostics
   report the CLI's own version, and the protocol receipt carries
   `unpinnedCli` with the CLI version and the digest of its generated
   experimental bundle. The admission is also logged once with a
   `[codex protocol]` prefix.
5. A break refuses the launch. The message gives the remedy (pin the CLI to a
   supported version, or regenerate and review), the supported versions and
   the first three breaking paths. It names paths only and never schema values.

Verdicts are cached per CLI version for the life of the process, with at most
eight entries and the oldest evicted. Concurrent launches share one
generation. A failed or timed-out generation (a 30-second execution deadline
for each stable and experimental run) refuses that launch and is not cached,
so the next launch tries again. Each run leads its own process group, and at
the deadline the whole group is sent SIGKILL. Refusal waits for process exit
and verifies that the group has no running members before releasing the launch
guard. Cleanup verification has its own five-second deadline; an unverifiable
cleanup preserves that cause in the refusal. Generation runs under the
`codex.protocol-admission` loop-monitor label. Against the real 0.163.0 and
0.162.1 executables (posing as 0.163.9 and 0.161.0), one admission took
121–136 ms, and the longest event-loop stall during it, sampled by a 1 ms
timer, was 9 ms.

The fallback does not replace review. It keeps lanes running across an
additive update, and it never widens the contract the adapter writes.

The boundary validates outgoing methods, fields and response decisions against
the selected pin. Schema errors name the CLI version, method and field path,
and omit payload values. The protocol test checks digests, methods and literal
request fields in the adapters, plus representative valid and invalid payloads
across the supported versions. Unknown notification methods and unmatched or
late response IDs are quarantined without terminating a healthy transport.
Wire IDs retain their string/number distinction.

Initialize offers one `experimentalApi` boolean in these schemas. Account
probes declare their stable methods; migration clients separately declare the
experimental `thread/resume.path` field; the structured host needs experimental
queue and realtime methods. The boundary records that declaration and rejects
fields absent from the selected schema or experimental fields on a stable
connection. There is no server-advertised general
method catalogue or selective experimental-method switch in this protocol.
The executable's `--version` selects the reviewed contract; `userAgent` has no
part in capability admission.

The host reads `model/list` and, when present, the read-only
`modelProvider/capabilities/read`. Its diagnostics retain the schema version
and digest, experimental declaration, per-model input modalities and the
provider's `webSearch` / `imageGeneration` receipt. Provider faults leave that
receipt unknown. The receipt is bounded to 4 KiB, and `modelsTruncated` records
omitted or shortened catalogue rows. The journal preserves this receipt across
runtime-host restarts. Image input is gated against the selected-model receipt
from thread start/resume and accepted model overrides. The protocol makes an
override apply to the current and subsequent turns. Steering inherits the
running turn's model; provider reroutes are scoped to their turn ID, including
those arriving before the turn-start reply. A completed turn's late reroute
cannot change a newer turn's image admission. Native queue support is confirmed
by its existing read-only list request; method refusals downgrade it.
After a queue method refusal, the host probes stable history separately with a
read-only `thread/turns/list`. An explicit method-not-found selects the legacy
reader; transport or permission faults keep canonical history fail-closed.
Injection has no read-only discovery method, so its pin admits the operation
and a real method-not-found response retires the capability.

## Durable approvals and questions

The host validates every server request against the selected schema before it
exposes answer controls. Answers also pass the response schema and the request's
constraints: offered command decisions and amendments, exact question IDs and
option labels, and permission grants within the requested paths and network
capabilities. Questions retain their custom-answer and secret-input flags.
Malformed or unsupported requests remain visible with their answer controls
unavailable.

The host ledger retains complete requests. Journal projections carry a request
digest and indexed selections instead of copying full option labels, permission
scopes or policy amendments into answer controls. The callback owner expands
each selection against that request before validating and dispatching the native
response. Display text is clipped; the response retains every selected value.
Dispatch receipts retain both the native response digest and, when used, the
selection digest so confirmed retries survive journal and host recovery.
If the question or action structure itself exceeds the projection budget,
the operator sees a pending callback with answer controls unavailable; an
incomplete set of controls cannot submit a partial answer. Later host events
continue through the journal.

A request receipt retains the process generation, thread, turn, item, method,
typed RPC ID and optional approval ID. String and numeric IDs remain distinct.
The attention ID incorporates that identity, so concurrent processes using the
same RPC ID cannot collide in the shared journal.
The request digest detects a conflicting replay. Answer dispatch is fsynced to
the event ledger before the response is written. A separate server-resolution
receipt closes the attention. A concurrent identical answer joins its existing
waiter; a different answer is refused. A confirmed identical retry returns the
existing result. Automatic server resolution never manufactures an answer
receipt, and a late replay cannot reopen a terminal attention.

On every reviewed pin, Unix hosts launch the app-server with its native private Unix
WebSocket listener. Its socket directory lives under the Viewer's home, which
is shared with host CLI processes in the container installation. Directory and
socket permissions, UID, PID, kernel start token and boot epoch are checked
before and after connection. Codex 0.162.1's advertised symlink is resolved to
its digest-named socket in the recorded process's mount namespace; the target
directory and socket receive the same permission and owner checks. A successor
uses the process's retained protocol pin and claims the exact recorded listener
only after the previous writer has relinquished ownership or is proven gone.
A normal Viewer demotion drops the connection while keeping the app-server;
startup also reconnects after a hard Viewer exit. It preserves the surviving
process's MCP credential and thread policy. A failed reconnect handshake closes
its connection and releases the writer claim, keeping the original process
available for another attempt. `thread/resume` replays pending
callbacks, restoring their original attention identity. Reusing an RPC ID in a
new process does not transfer callback ownership.

Windows retains its stdio transport. A runtime
host restart keeps a surviving Viewer's callback owner; replacing a stdio
app-server ends its callbacks. Requests retained from an older release have the
same limitation. The operator sees `callback-unavailable` for an unresolved
request whose callback cannot be recovered. An answer with a dispatch receipt
and no server-resolution receipt is `delivery-uncertain`, including after a
process dies or a timeout expires. It is never dispatched again. A subsequent
resolution notification from the verified original generation can still close
that attention. Replayed dispatches without resolution receipts immediately
retain a durable uncertainty outcome, including when replay precedes the
resume reply. These outcomes retain the original request and its receipts.

The event ledger and runtime journal have separate restart regressions. The
process fixtures kill a Viewer with a pending request and after an answer has
been consumed, then reopen the same durable ledger. Native transport coverage
uses an isolated Codex app-server and a credential-free local Responses fixture
to verify callback replay and resolution. The shared browser driver covers
permission scopes, custom questions and recovery messages at phone and desktop
widths in both interface languages.
