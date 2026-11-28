# Antigravity CLI (`agy`) as a Delegatus Engine

> **Status.** Slices 1 to 4 below are shipped on `main` (PRs #4323, #4400, #4403 and #4407). The sign-in check and the Antigravity account section came later (#4473 and the account route under `src/app/api/accounts/antigravity/`). This file keeps the original proposal and was corrected on 2026-11-29 where the shipped code differs. Each place that differs is marked **Shipped:**. Section 3.6 is the account boundary that `src/lib/accounts/antigravity.ts` and `src/components/AntigravityFooterRow.tsx` cite. Section 5 lists what is still not built. One helper exists without a production caller: `refreshAntigravityModelsFromCli` (§3.4).

## 1. Originating requirement and scope

Delegatus needs Antigravity CLI (`agy`, measured at version `1.5.13`, installed at `$HOME/.local/bin/agy`) as a launchable structured engine on par with Claude, Codex, and GitHub Copilot, including conversation control through the HTTP and MCP APIs.

Priority order for delivery:

1. **Launch (Slice 1):** `engine: "antigravity"` through `POST /api/spawn`, the MCP `spawn_agent` tool, and pipeline stages. Models and reasoning effort come from `agy models` and ACP `configOptions` (for example `gemini-4-neon` / `gemini-4-neon-xhigh`, with effort `low` through `max` as accepted by the model). The role registry offers Antigravity models and efforts as choices.
2. **Conversation control through API (Slice 2):** Send, interrupt, kill, and resume through `/api/conversation-host` with durable delivery receipts (`message_receipt`). Mid-turn delivery uses the Copilot interrupt-and-resend contract (`session/cancel`, bounded wait, `session/prompt`) and reports `delivery: "interrupt-then-turn-started"` (never `steered`).
3. **Board rendering and search (Slice 3):** The conversation appears as a board card showing user and assistant messages, tool calls and results, and turn/stop state. Full-text search (`search_transcripts`) and normalized paged reading (`conversation_messages`) read it.
4. **Accounts and quota reporting (Slice 4):** At minimum, a `RESOURCE_EXHAUSTED` (`"Individual quota reached ... Resets in ..."`) failure surfaces in account limits with its computed reset time against the 5-hour per-Google-account window, and the conversation card shows why the agent stopped.
5. **Explicitly deferred:** Read-only detection of `agy` sessions started outside Delegatus (for example interactive terminal or tmux sessions), switching between multiple Google accounts, and `agy remote-control`.

Every slice ships as its own proposal PR with unit tests, concurrency/isolation/mutation tests, and an end-to-end check against a scratch Delegatus instance running under an isolated state root and a non-8898 port.

---

## 2. Evidence discipline and measured `agy 1.5.13` facts

### 2.1 Sources

Two sources were inspected on 2026-11-20:

- This repository at `origin/main` `9de765b69`, including the recent Copilot and OpenClaw engine additions (`docs/design/copilot-engine.md`, `docs/design/copilot-slices-2-4-plan.md`, `docs/design/copilot-stage-engine.md`, `docs/design/openclaw-engine.md`) and the architecture redesign work (`#4280`–`#4290`, PR `#4291`, PR `#4293`, PR `#4297`).
- Direct short probes of `agy 1.5.13` (`$HOME/.local/bin/agy`) executed in throwaway scratch directories under `/tmp` at low effort (`gemini-3.8-flash-low` / `gemini-3.8-flash` + `thought_level: "low"`), with every spawned child process terminated immediately after each probe.

No account email, handle, token, absolute home path, or real conversation UUID from those probes is reproduced here; all identifiers below are abstract placeholders (`<session-id>`, `<tool-call-id>`).

### 2.2 Corrections to initial assumptions

Probing `agy 1.5.13` changed five starting assumptions:

1. **ACP (`agy acp`), not print-mode `stream-json`, is the right structured-host transport.**
   `agy -p --input-format stream-json --output-format stream-json` was probed first:
   - Passing `-p --input-format ...` fails because `-p` consumes `--input-format` as prompt text (`Error: -p took "--input-format" as its prompt`); callers must pass `-p=`.
   - Stdin does not use Claude's `{"type": "user", ...}` envelope; it requires `{"event": "user", "message": {"role": "user", "content": "..."}}`.
   - Stdout emits `init` (`{ event, conversation_id, init: { model, cwd, tools, permission_mode } }`), `step_update` (`{ event, step_update: { conversation_id, step_index, state, step_type, text_delta, duration_seconds, usage } }`), and `result` (`{ event, result: { conversation_id, status, response, duration_seconds, num_turns, usage } }`).
   - Print-mode `stream-json` provides no structured JSON-RPC `session/cancel`, no `session/set_config_option`, no per-session `mcpServers` list without editing global `~/.gemini/config/mcp_config.json`, no interactive `session/request_permission` channel, and no `_meta.antigravity.systemPrompt.append`.
   - By contrast, **`agy acp`** speaks ACP JSON-RPC 2.0 over stdio — the same protocol family `CopilotAcpHost` already implements (`src/lib/runtime/copilotAcpHost.ts`) — and natively supports every one of those capabilities.

2. **`session/new` natively accepts both stdio and HTTP MCP servers.**
   Unlike GitHub Copilot CLI (where ACP `session/new` rejects stdio MCP servers and requires `--additional-mcp-config @file`), `agy acp` accepted a stdio MCP server in `session/new { cwd, mcpServers: [{ name: "viewer", command, args, env }] }` and invoked its tool live (`mcp_viewer_<tool>`). It also accepted HTTP MCP descriptors (`{ type: "http", name, url, headers }`) and `additionalDirectories` in `session/new`.

3. **`session/resume` restores context with zero replay traffic, and resets the active model.**
   - `session/load { sessionId, cwd, mcpServers }` replays the entire prior transcript as `session/update` notifications (`user_message_chunk`, `tool_call`, `agent_message_chunk`, `session_info_update`, `usage_update`) before returning.
   - `session/resume { sessionId, cwd, mcpServers }` restores full conversation memory (verified live across two separate `agy acp` processes) with **0 replay notifications**.
   - Both `session/load` and `session/resume` reset `currentModelId` to the account default (`gemini-4-neon-high`). Therefore **every fresh start and every resume must explicitly call `session/set_config_option`** for `model` and `thought_level`.

4. **Model IDs in `agy models` are combined `<base>-<effort>`, while ACP exposes separate `model` and `thought_level` options.**
   `agy models` prints 23 tab-separated lines `<modelId>\t<displayName>` (with `"Fetching available models..."` on stderr). ACP `session/new` returns the same 23 entries in `models.availableModels` alongside structured `configOptions`:
   - `id: "model"` (category `"model"`): base model IDs (`gemini-4-neon`, `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator-g1-pro`, `gemini-3.8-flash`, `claude-opus-5-5`, `claude-sonnet-5-5`, `gpt-oss-120b-medium`).
   - `id: "thought_level"` (category `"thought_level"`): model-specific ladder (`low`, `medium`, `high`, `xhigh` on `gemini-4-neon`). Requesting `thought_level: "max"` on `gemini-4-neon` returns JSON-RPC error `-32602` (`Thinking level "max" is not offered for model "Gemini 4 Neon"`), even though `agy --help` documents `--effort (low|medium|high|xhigh|max)`.
   - `id: "mode"` (category `"mode"`): `default`, `accept-edits`, `auto`, `plan`.

5. **CLI state isolation vs. Google OAuth credential scope.**
   - Passing an absolute path to `--app-data-dir` fails with `-32603` (`language server failed to start: must not be absolute`). `--app-data-dir` and `--gemini-dir` are relative names under `$HOME`.
   - Running `agy acp` with a fresh scratch `HOME` (plus scratch `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_CACHE_HOME`) isolates all CLI state (`$HOME/.gemini/antigravity-cli/{conversations,brain,cache,log,conversation_summaries.db}`, `$HOME/.gemini/config/`) into the scratch `HOME`, so tests never touch the operator's `~/.gemini/antigravity-cli/`.
   - **Shipped:** the host applies the same confinement to every launch. The child's `HOME` is `<account home>/native-home` (`antigravityNativeHome`), so `agy` keeps its native session databases under `<account home>/native-home/.gemini/` and never writes into the operator's `~/.gemini/`. `session/resume` finds them there. `XDG_CACHE_HOME`, `XDG_DATA_HOME` and `XDG_STATE_HOME` point under the agent sandbox root (`antigravityChildEnv`).
   - However, Google OAuth authentication still resolved to the host machine's signed-in Google account (`Google AI Pro`, `g1-pro-tier`) even under a scratch `HOME`. Because `agy` does not isolate Google OAuth tokens per directory out of the box, v1 models a single host Antigravity account (`"default"`) and defers multi-account Google switching honestly.

### 2.3 Measured `agy acp` protocol surface (`1.5.13`)

Command line:

```text
agy acp --disable-telemetry [--dangerously-skip-permissions] [--add-dir <dir> ...]
```

Verified JSON-RPC 2.0 handshake and lifecycle:

| Step | Method / Direction | Measured payload & result |
|---|---|---|
| Initialize | `initialize` (client → agent) | Params `{ protocolVersion: 1, clientCapabilities: {} }`. Result: `protocolVersion: 1`, `agentInfo: { name: "Antigravity ACP Server", version: "1.5.13" }`, `agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true }, sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} }, auth: { logout: {} }, _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } }`, `authMethods: ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]`. |
| Create session | `session/new` (client → agent) | Params `{ cwd, mcpServers, additionalDirectories?, _meta?: { antigravity?: { systemPrompt?: { append: string } } } }`. Result: `{ sessionId, models: { availableModels, currentModelId }, modes: { currentModeId, availableModes }, configOptions, _meta: { antigravity: { tier: { name, id, upgradeUri } } } }`. |
| Resume session | `session/resume` (client → agent) | Params `{ sessionId, cwd, mcpServers }`. Result: same metadata shape as `session/new`, **0 replayed `session/update` notifications**, conversation memory preserved across process restarts. |
| Configure model / effort / mode | `session/set_config_option` (client → agent) | Params `{ sessionId, configId: "model" \| "thought_level" \| "mode", value }`. Result returns updated `configOptions` (reflecting the newly selected model's `thought_level` options). Invalid values return JSON-RPC error `-32602`. |
| Send turn | `session/prompt` (client → agent) | Params `{ sessionId, prompt: [{ type: "text", text }, { type: "image", mimeType, data } ...] }`. Result: `{ stopReason: "end_turn" \| "cancelled", usage: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens } }`. |
| Stream updates | `session/update` (agent → client notification) | `params.update.sessionUpdate` observed kinds: `config_option_update`, `available_commands_update`, `usage_update` (`{ used, size }`), `session_info_update` (`{ title }`), `agent_message_chunk` (`{ content: { type: "text", text } }`), `tool_call` (`{ toolCallId, name, args, status: "in_progress", kind, title, rawInput }`), `tool_call_update` (`{ toolCallId, name, args, status: "completed", kind, title, rawInput, rawOutput: { output, exit_code }, content: [{ type: "content", content: { type: "text", text } }] }`). Note: `agent_thought_chunk` was not emitted in `1.5.13` even when `usage.thoughtTokens > 0`. |
| Cancel turn | `session/cancel` (client → agent notification) | Params `{ sessionId }`. Measured cancel latency: **14 ms** from `session/cancel` write to `session/prompt` returning `{ stopReason: "cancelled" }`. Immediate follow-up `session/prompt` succeeds with `{ stopReason: "end_turn" }`. |
| Concurrent prompt | 2nd `session/prompt` while 1st in flight | Both settled with `end_turn` without documented steer semantics. Host refuses concurrent `send()` with `stale-turn` and routes mid-turn messages through `interrupt-and-resend`. |
| Close session | `session/close` (client → agent) | Params `{ sessionId }`. Result: `{}`. |
| MCP tool naming | `mcpServers: [{ name: "viewer", ... }]` | Model calls tools named `mcp_viewer_<tool>` (general pattern `mcp_<server>_<tool>`). |

### 2.4 Measured model catalogue (`agy models`, `1.5.13`)

| Base model ID (`configOptions.model`) | Offered `thought_level` values | Combined IDs from `agy models` |
|---|---|---|
| `gemini-4-neon` | `low`, `medium`, `high`, `xhigh` | `gemini-4-neon-{low,medium,high,xhigh}` |
| `gemini-4-argon` | `low`, `medium`, `high` | `gemini-4-argon-{low,medium,high}` |
| `gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` | `gemini-4-hydrogen-{low,medium,high,xhigh}` |
| `gemini-3.8-flash` | `low`, `medium`, `high` | `gemini-3.8-flash-{low,medium,high}` |
| `claude-opus-5-5` | `low`, `medium`, `high` | `claude-opus-5-5-{low,medium,high}` |
| `claude-sonnet-5-5` | `low`, `medium`, `high` | `claude-sonnet-5-5-{low,medium,high}` |
| `gpt-oss-120b-medium` | `medium` (fixed) | `gpt-oss-120b-medium` |
| `gemini-pro-orchestrator-neon` | none (fixed) | `gemini-pro-orchestrator-neon` |
| `gemini-pro-orchestrator-g1-pro` | none (fixed) | `gemini-pro-orchestrator-g1-pro` |

---

## 3. Architecture

### 3.1 Alignment with the `#4280`–`#4290` redesign

Recent architecture work (`ARCHITECTURE-REVIEW-20261120.md`, `#4280`–`#4290`, PR `#4291` `docs/design/unified-owner-facts.md`, PR `#4293` bounded controller jobs, PR `#4297` dead scanner removal) sets strict invariants for every new engine:

- **Record facts once at their owner; read by identity.** `AntigravityAcpHost` records its session identity, host kind (`"antigravity-acp"`), transcript path, active turn ref, and quota observations once through the existing owner boundaries (`AgentRegistry`, `AgentStateService`, `QuotaController`). All new lookups use indexed identity reads (`registryConversationsForEntryKey`, `registryRowsMatching`, `startupHostSnapshot`, `readKeyed`) — **zero new full scans** of `file.conversations`, `file.entries`, `file.heldDeliveries`, or all hosts.
- **No unbounded background work or hidden polling.** Antigravity model discovery runs passively inside a live ACP session: the `session/new` / `session/resume` handshake (ACP `configOptions` plus `models.availableModels`), every `session/set_config_option` response, and every `config_option_update` notification feed `captureModelCatalog` in `src/lib/runtime/antigravityAcpHost.ts`. The bounded `agy models` helper `refreshAntigravityModelsFromCli` (`src/lib/agent/antigravityModels.ts`, strict timeout) is defined but **not wired**: nothing in `src` calls it, so no `agy models` process is spawned by Delegatus today; quota reads inspect at most the newest 5 transcripts backwards with a 16 MiB file cap (`readAntigravityTranscriptLimits`), never spawning `agy` on periodic quota ticks.
- **No dead scanner paths.** Scanner integration wires exclusively into the active scanner pipeline (`roots.ts`, `discover.ts`, `describe.ts`, `activity.ts`, `model.ts`, `effort.ts`, `scanCache.ts`, `index.ts`) — never into removed paths.
- **Caller-safe reads and concurrent SQLite writers.** Every store/cache helper added for Antigravity (model catalog, account registry, quota reader, transcript search migration) returns caller-owned copies (never shared mutable references), uses atomic rename or SQLite transactions for writes, and is tested with concurrent writers and a second SQLite connection.

### 3.2 Host-owned NDJSON transcript (`events.jsonl`)

Native `agy` persists trajectories as protobuf blobs inside `$HOME/.gemini/antigravity-cli/conversations/<sessionId>.db` (`trajectory_meta`, `steps`, `gen_metadata`, `executor_metadata`, `parent_references`, `trajectory_metadata_blob`). Delegatus **does not decode those protobuf tables**.

Instead, `AntigravityAcpHost` writes its own append-only NDJSON transcript at:

```text
<account root>/<accountId>/sessions/<sessionId>/events.jsonl
```

**Shipped:** `<account root>` is `dirname(stateDir())/accounts/antigravity` (`antigravityAccountsRoot()` in `src/lib/accounts/antigravity.ts`). `stateDir()` (`src/lib/configDir.ts`) is `<state dir override>` when `LLV_STATE_DIR` is set, and otherwise `<config root>/<app dir>/state`, where `<config root>` is `XDG_CONFIG_HOME` or `$HOME/.config` and `<app dir>` is `delegatus` on a fresh install and the former `agent-log-viewer` spelling on an install that already has it. The account root is therefore the **parent** of the state directory, not a fixed `agent-log-viewer` directory. Two different `LLV_STATE_DIR` values under one parent directory resolve the same account root and the same `sessions` directory. A test or scratch instance isolates its transcripts and native databases only when its state directory has its own parent (for example `<scratch>/state`), or when `XDG_CONFIG_HOME` points at a scratch root. `agy`'s own `conversations/<sessionId>.db` remains intact for `session/resume`; it lives under `<account home>/native-home/.gemini/antigravity-cli/` (the child's confined `HOME`, see §2.2 item 5), not under the operator's `$HOME`.

Each line is a self-contained JSON object `{ schemaVersion: 1, type, id, timestamp, data }`:

| Record `type` | Written when | Key `data` fields |
|---|---|---|
| `session.start` | `session/new` completes | `{ sessionId, cwd, model, effort, baseModel, agyVersion, tier }` |
| `session.resume` | `session/resume` completes | `{ sessionId, cwd, model, effort, baseModel, agyVersion }` |
| `session.model_change` | `session/set_config_option` changes model or `thought_level` | `{ model, effort, baseModel }` |
| `user.message` | ACP confirms acceptance of a delivery (see "Evidence source" below), not when `session/prompt` is dispatched | `{ turnId, entryId, content, imageCount, acceptedAt }` |
| `assistant.turn_start` | immediately after that `user.message`, in the same acceptance step | `{ turnId, entryId }` |
| `assistant.message` | `agent_message_chunk` accumulated and flushed before a tool call or at turn end | `{ turnId, messageId, content, model, effort }` |
| `tool.execution_start` | `session/update` `tool_call` (`in_progress`) | `{ turnId, toolCallId, toolName, kind, title, arguments }` |
| `tool.execution_complete` | `session/update` `tool_call_update` (`completed` / `failed`) | `{ turnId, toolCallId, toolName, status, exitCode, output, isError }` |
| `assistant.turn_end` | `session/prompt` resolves with `end_turn`, `max_tokens` or `max_turn_requests` | `{ turnId, stopReason, usage }` |
| `abort` | `session/prompt` resolves `cancelled`, or rejects after a local `interrupt()`, or an active turn is cut off by `release()` | `{ turnId, reason }` where `reason` is `"user_initiated"` (cancel) or `"host_release"` (release with a turn in flight); the host writes no `"timeout"` value |
| `session.quota_exhausted` | `session/prompt` rejects with an explicit individual-quota error (see §3.6) | `{ turnId, code, message, resetsAt, windowMinutes: 300, usedPercent: 100, observedAt }` (**Shipped:** `code` is the JSON-RPC error code as a string, or `"RESOURCE_EXHAUSTED"` when the error carries none; there is no `model` field; `message` is redacted) |
| `session.error` | `session/prompt` resolves with any other `stopReason`; rejects with a non-quota error; or the host faults with a turn open, which includes the third consecutive failed interrupt | `{ turnId, code, message }`: `code` is the `stopReason`, the JSON-RPC error code as a string (or `"error"`), or `"host_fault"` |
| `session.shutdown` | `release()` completes while the transcript is open | `{ reason: "released" }` |

**Evidence source and record timing (shipped).** Delivery acceptance lives in the runtime event ledger, keyed by delivery id, and the transcript follows it:

1. `send()` first persists an `antigravity.delivery_dispatched` item to the runtime ledger, then writes `session/prompt`. Dispatch alone writes **no** `user.message` and no `assistant.turn_start` to `events.jsonl`.
2. Acceptance is recorded by `confirmDeliveryAcceptance` when ACP confirms the turn: a `session/update` of kind `user_message_chunk`, `agent_thought_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update` or `usage_update` while the prompt is in flight, or a `session/prompt` result whose `stopReason` is not `cancelled`. A `cancelled` result before any confirmation records the delivery as failed and writes no `user.message`. A passive `config_option_update` is not acceptance.
3. The ledger write (an item carrying a `deliveryEcho` for that delivery id) happens first. Only then does the host append `user.message` and `assistant.turn_start` to `events.jsonl` and mark the delivery `accepted` in memory. If the ledger write fails, the delivery becomes `unavailable` and no transcript line is written.
4. `sessionMaterializationEvidence(deliveryId)` answers `materialized` from that accepted fact, `absent` while ACP has not confirmed, and `failed` or `unavailable` for a rejected, lost or ledger-failed delivery. After the in-memory acceptance map evicts an entry, it reads the ledger (an indexed point read, falling back to the canonical ledger file). It never reads `events.jsonl`, so an older `user.message` cannot satisfy a new delivery id (`antigravityAcpHost.test.ts`, the scripted delivery case that spies on transcript reads).

Why a dedicated host-written NDJSON transcript:

- Zero coupling to unpublished protobuf schemas.
- Deterministic `sessionMaterializationEvidence`, answered from the owner's delivery acceptance fact and never from `events.jsonl` (see "Evidence source" below).
- Deterministic `agentState` turn-boundary reconciliation (`src/lib/agentState/nativeTurnState.ts`): `user.message` / `assistant.turn_start` open a turn; `assistant.turn_end` / `abort` / `session.quota_exhausted` / `session.error` close it, and `session.shutdown` closes it only after an earlier record has opened one (§3.5).
- Every reader (`antigravityNative.ts`, `parse.ts`, `reader.ts`, `transcriptSearch.ts`, `antigravityTranscriptLimits.ts`) skips unknown record types and partial trailing lines tolerantly.

### 3.3 `AntigravityAcpHost` (`src/lib/runtime/antigravityAcpHost.ts`)

Modelled directly on `CopilotAcpHost` (`src/lib/runtime/copilotAcpHost.ts`), implementing `EngineHost` with registry host kind `"antigravity-acp"`:

- **Binary resolution (`src/lib/agent/cli.ts`):**
  - `resolveAntigravityBinary(env)`: `env.LLV_ANTIGRAVITY_BIN?.trim() || resolveBinary("antigravity")` (searching `$HOME/.local/bin/agy` and `PATH` for `agy`).
  - `antigravityBinaryGap(env)`: returns a clear install/override diagnostic if `agy` is missing or not executable.
  - `Dockerfile`: add `make_nsenter_shim agy '$HOME/.local/bin/agy'` beside `claude`, `codex`, and `copilot`.
- **Spawn arguments (`antigravityLaunchArgs`):**
  - `["acp", "--disable-telemetry"]`
  - Add `"--dangerously-skip-permissions"` when `options.allowAll` (bypass launch profile) is true; otherwise `session/request_permission` requests surface as `attention` events answered through `answer()`.
  - Add `"--add-dir", dir` for any configured additional workspace directories.
  - Never pass `--sandbox` or `--remote-control` (deferred).
- **Child environment (`antigravityChildEnv`):**
  - Allowlist (`CHILD_ENV_ALLOWLIST`) mirroring `copilotChildEnv`. Only the listed names are copied from the source environment: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`/`TMP`/`TEMP`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, `COLORTERM`, `NO_COLOR`, the four `XDG_*_HOME`/`XDG_STATE_HOME` roots, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, the TLS certificate variables (`SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`), the proxy variables, and a few `LLV_*` paths. Anything else, including `ANTHROPIC_*`, `OPENAI_*`, `COPILOT_*`, `GH_TOKEN`, `GITHUB_TOKEN` and `LLV_SPAWN_CAPABILITY`, is never copied. Locale is preserved only through `LANG`, `LC_ALL` and `LC_CTYPE`; other `LC_*` names (for example `LC_MESSAGES`) are not forwarded.
  - **Shipped:** the child runs through `withAgentConfigSandbox`, which rewrites `XDG_CONFIG_HOME` to the sandbox config directory and also sets the sandboxed `LLV_STATE_DIR`. The host then overrides `XDG_CACHE_HOME`, `XDG_DATA_HOME` and `XDG_STATE_HOME` to directories under the sandbox root, and `HOME` to `<account home>/native-home`. `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` are forwarded unchanged when set.
  - Repository publication identity (`repositoryPublicationSource`) is resolved before allowlisting, matching `CopilotAcpHost.open`.
- **MCP attachment (`antigravityMcpServers`):**
  - Built from `viewerMcpServerEntry()` / `viewerMcpHttpUrl()` + `grantedMcpServers(allowlist)` and passed directly in `session/new` and `session/resume` `mcpServers`.
  - Granted non-Viewer servers (`registered` descriptors that the allowlist grants) are passed through unchanged: a stdio descriptor becomes `{ name, command, args, env }` from its own configured `env` map, and an HTTP or SSE descriptor becomes `{ type, name, url, headers }` from its own configured `headers`. Delegatus injects **no** Viewer credential into them.
  - Only the `viewer` descriptor receives Viewer credentials, and only the ones that are available. Over stdio, `env` is the Viewer entry's own `env` plus `LLV_SPAWN_CAPABILITY` when the launch has a capability (never in the child process environment or command line). Over HTTP, `headers` is the Viewer HTTP descriptor's headers plus `x-llv-spawn-capability` when the launch has a capability; the descriptor itself carries `x-delegatus-mcp-access` when the access key is configured (`mcpHttpAccessToken()`). Header names are defined in `src/lib/agent/capabilityHeader.ts` and `src/lib/mcp/httpAccess.ts`. Headers and env travel as ACP name/value arrays (`[{ name, value }]`).
- **System prompt append:**
  - Learned rules and role instructions (`learnedRulesForLaunchProfile`) pass through `_meta: { antigravity: { systemPrompt: { append } } }` on `session/new`.
- **Model & effort application on start and resume:**
  - `resolveAntigravityModelAndEffort(model, effort)` handles both combined `agy models` IDs (e.g. `gemini-4-neon-xhigh` → `{ baseModel: "gemini-4-neon", thoughtLevel: "xhigh" }`) and separate base model + effort (`model: "gemini-4-neon", effort: "xhigh"`). Explicit `effort` overrides any effort suffix on `model`.
  - After `session/new` or `session/resume`, call `session/set_config_option` for `model` (if specified) and then for `thought_level` (if specified). **Shipped:** the host sends a resolved `thought_level` as is and performs no local check against the advertised ladder. The CLI is the validator: a refusal such as `-32602` reaches the host as an RPC error, which restores the previous model and effort when the model had just changed, and then propagates without a silent downgrade.
  - Persist discovered models and per-model `thought_level` ladders into the Antigravity model catalog (`statePath("antigravity-model-catalogs.json")`), atomically written and never read at module import time. The host captures from the handshake payload, from each `session/set_config_option` response, and from `config_option_update` notifications.
- **Turn serialization & interrupt-and-resend:**
  - `readonly supportsSteer = false;`
  - `readonly steerFallback = "interrupt" as const;`
  - `send(entry)` while a prompt is in flight returns `{ outcome: "rejected", reason: "stale-turn" }` and writes nothing.
  - `interrupt(turnRef)` records cancel intent, sends `session/cancel { sessionId }`, answers any open `session/request_permission` requests with `{ outcome: { outcome: "cancelled" } }`, and waits up to `10_000 ms` (measured return is **14 ms**) for the in-flight `session/prompt` to settle. After 3 consecutive timed-out interrupts on the same turn, the host faults (`session.error` with `code: "host_fault"` for the open turn) and then releases, so recovery adopts a fresh child (see "Resume & release" for the signalling order).
  - `runtimeSteerCapability("antigravity")` returns `{ steer: false, steerMode: "interrupt" }`, so `structuredDeliveryQueue.ts`, `sendSettlement.ts`, `runtime-host/journal.ts`, and `message_receipt` automatically report `delivery: "interrupt-then-turn-started"` with `interruptedTurnId`, and never `steered`.
- **Automated sender policy:**
  - Following `docs/design/copilot-slices-2-4-plan.md` §5.4, automated senders targeting a busy Antigravity conversation (pipeline relays, seat ticks if ever routed, non-urgent agent messages) default to `policy: "queue"` unless explicitly interrupting, preventing spurious turn cancellations.
- **Resume & release:**
  - `AntigravityAcpHost.adopt(sessionId, options)` starts a fresh `agy acp` child, runs `initialize`, calls `session/resume { sessionId, cwd, mcpServers }` (zero replay noise), re-applies `model` and `thought_level` via `session/set_config_option`, appends `session.resume` to `events.jsonl`, and reconciles `RuntimeEventStore` cursor.
  - **Shipped:** `release()` (`releaseAndReap`) runs in this order: (1) if the child is live and the session id is known, request `session/close { sessionId }` bounded by `SESSION_CLOSE_TIMEOUT_MS` (1 s); (2) reject pending requests; (3) `startTermination`: close stdin and immediately send `SIGTERM` to the managed agent domain when one exists (`signalAgentDomain`), otherwise to the detached process group; (4) wait for the child to be reaped for twice the shutdown grace; (5) send `SIGKILL` the same way and wait one more grace; (6) fail with an error if the leader is still alive, otherwise destroy the pipes. A termination timer also sends `SIGKILL` after the shutdown grace if the child is not reaped by then. Then `finishRelease` writes `abort` (`host_release`, only when a turn was in flight) and `session.shutdown`. The three-strike interrupt path calls `fail()` first, which already closes stdin and sends `SIGTERM` (the session close is skipped because the host is dead), and then runs this same ordinary release.
  - `releaseIfOwned(expected)` is a separate fencing entry point used by recovery. It refuses unless the live child's pid and start identity equal the recorded `ProcessIdentity`, sets a release fence, and then runs the same `release()`; with the fence set, every signal re-verifies the pid and start identity first. Ordinary `release()` has no fence. Neither path kills by process-name pattern.
  - Unknown agent→client JSON-RPC requests (`fs/*`, `terminal/*`, etc.) are answered immediately with JSON-RPC error `-32601` (`Method not found`) so the child never hangs waiting for an unadvertised client capability.
- **In-process live model/effort reconfiguration (`structuredReconfigure.ts`):**
  - When idle, model or effort reconfiguration calls `session/set_config_option` live (or restarts and resumes via `adopt` if the host is unhosted/dead), writes `session.model_change` to `events.jsonl`, and updates the durable launch profile. Account changes are refused with an explicit message (single-account v1).

### 3.4 Models, efforts, and role registry

- **`src/lib/agent/models.ts`:**
  - Widen `ENGINE_MODELS`, `listedModels`, `launchModelIds`, `validateLaunchModel`, `defaultModelFor`, and `modelDisplayName` to include `"antigravity"`.
  - Default launch model: `"gemini-4-neon"` (or `"gemini-4-neon-high"` normalized to base `gemini-4-neon` + effort `high`; curated list contains the measured `agy 1.5.13` models from §2.4).
  - `validateLaunchModel("antigravity", model)` accepts any catalog base model, any combined `<base>-<effort>` model ID from `agy models` (e.g. `gemini-4-neon-xhigh`), and any bounded lowercase token matching `/^[a-z0-9][a-z0-9._-]{0,127}$/` so newly released `agy` models work immediately without waiting for a code change; the CLI remains the final arbiter.
- **`src/lib/agent/efforts.ts`:**
  - Widen `AgentEngineName` to `"claude" | "codex" | "copilot" | "antigravity"`.
  - `ENGINE_EFFORTS.antigravity = ["low", "medium", "high", "xhigh", "max"]` (matching `agy --help`).
  - Per-model scales (`ANTIGRAVITY_MODEL_SCALES` + dynamic catalog overrides from ACP `configOptions` / `agy models`):
    - `gemini-4-neon`, `gemini-4-hydrogen`: `["low", "medium", "high", "xhigh"]`
    - `gemini-4-argon`, `gemini-3.8-flash`, `claude-opus-5-5`, `claude-sonnet-5-5`: `["low", "medium", "high"]`
    - `gpt-oss-120b-medium`: `["medium"]`
    - unknown/future models: `ENGINE_EFFORTS.antigravity` (`low`..`max`).
- **`src/lib/agent/antigravityModels.ts`:**
  - Parses `agy models` TSV output (`<modelId>\t<displayName>`) and ACP `configOptions` + `models.availableModels` into entries. **Shipped:** an entry is `{ id, name, efforts, combinedIds, pickerEnabled }`, where `id` is the base model id, `efforts` is the offered `thought_level` ladder (or `null` when unknown), `combinedIds` lists the `<base>-<effort>` ids and `pickerEnabled` says whether the launch pickers offer it. There is no separate `baseModel` field. A catalog is `{ accountId, capturedAt, source: "acp-config" | "cli-models" | "static", models }`.
  - Persists per-account catalogs atomically at `statePath("antigravity-model-catalogs.json")` and always returns fresh copies to callers. In production the catalog is written from ACP traffic (`source: "acp-config"`). The `agy models` path, `refreshAntigravityModelsFromCli(binary, accountId, timeoutMs)`, exists but has **no production caller and no test**; a catalog with `source: "cli-models"` is not produced by any shipped flow.
- **Role registry and pipeline stages (`src/lib/roles/`, `src/lib/pipelines/`):**
  - Widen `RoleEngine` (`src/lib/roles/types.ts:19`) to `"claude" | "codex" | "antigravity"` (leaving Copilot's deliberate slice-4 boundary untouched unless needed, or keeping clean explicit switches).
  - Update `src/lib/roles/store.ts` (`isPartialConfig`, `isCompatibleConfig`), `src/lib/roles/equivalents.ts` (`ROW_TARGETS`, `equivalentModel`), `src/lib/roles/costHints.ts`, `src/lib/accounts/engineConnection.ts` (`EngineName`, `engineReadiness`, `ENGINE_LABEL`), `src/lib/onboarding/healthCheck.ts`, `src/lib/onboarding/agentInstallCommands.ts`, `src/components/onboarding/AgentMappingTable.tsx`, `src/components/onboarding/EnginesStep.tsx`, and `src/components/onboarding/OnboardingDialog.tsx` so every role row and pipeline stage can select Antigravity, its models, and its efforts cleanly.
  - Widen `create_pipeline` stage engine validation (`src/lib/mcp/server.ts`, `src/lib/pipelines/engine.ts`) and `spawnCommand.ts` pipeline membership/adoption to admit `"antigravity"` stages (refusing with `ENGINE_NOT_CONNECTED` when `agy` is missing, never falling back to another engine).

### 3.5 Board rendering, scanner, and search (Slice 3)

- **Core unions (`src/lib/types.ts`):**
  - `RootKey`: add `"antigravity-sessions"`
  - `Engine`: add `"antigravity"`
  - `Fmt`: add `"antigravity"`
  - `TranscriptEngine`: add `"antigravity"`
- **Scanner (`src/lib/scanner/antigravityNative.ts` + scanner pipeline):**
  - Root layout: `<antigravityHome>/sessions/<sessionId>/events.jsonl`. **Shipped:** only a direct `<sessionId>/events.jsonl` is a transcript; any sibling files are ignored. `<sessionId>` is not required to be a UUID. It must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` and contain no `..` (`isValidAntigravitySessionId`), so `sessions/session-1/events.jsonl` is recognized. A UUID-shaped id is lowercased when the id is derived from the path.
  - `antigravityHeadFromRecords`: reads `sessionId`, `cwd`, `model`, `effort`, `agyVersion`, `firstUserMessage`, `startedAt`.
  - `antigravityTurnState`: **Shipped:** `user.message` / `assistant.turn_start` → `busy` (source `lifecycle`); `assistant.message` → `busy` (source `assistant`); `tool.execution_start` / `tool.execution_complete` → `busy` (source `tool`); `assistant.turn_end` → `terminal`. `abort`, `session.quota_exhausted` and `session.error` → `terminal` even when nothing opened a turn. `session.shutdown` → `terminal` only after an earlier record set a state; a transcript holding only `session.shutdown` stays `unknown`. Records of other types leave the state unchanged.
  - `antigravityStopReason`: extracts the terminal stop reason (quota exhaustion with reset time, or error message) for card status rendering.
  - `antigravityToolName`: normalizes `mcp_viewer_<tool>` → `mcp__viewer__<tool>` so Viewer MCP calls render identically to Claude/Codex/Copilot.
  - **Project / worktree grouping (`AGENTS.md` invariant):** `resolveProjectOverlay` routes `"antigravity-sessions"` through `projectInfoFromCwd(cwd, stateKey)` with persisted `projectInfoFromTranscript` fallback, so live and deleted worktrees group under their parent repository identically (`describe.test.ts` pins the deleted-worktree case).
  - Bump `FILE_SCAN_CACHE_SCHEMA_VERSION` from `12` to `13` in `src/lib/scanner/scanCache.ts` and widen validators in `scanCache.ts`, `projectCatalog.ts`, `conversationCatalog.ts`, and `resourceCollector.worker.ts`.
- **Feed rendering (`src/components/feed/parse.ts` + `tools.ts` + `FeedItem.tsx`):**
  - Add `renderAntigravity` beside `renderCopilot`:
    - `user.message` → `addUserText`
    - `assistant.message` → `addProse`
    - `tool.execution_start` → `registerCall(newToolEvent({ engine: "antigravity", tool: antigravityToolName(...), ... }))`
    - `tool.execution_complete` → `addOutput(toolCallId, output, isError, ...)`
    - `abort` → `push({ kind: "note", text: tr("render.turnInterrupted") })`
    - `session.quota_exhausted` → `push({ kind: "note", text: ... })` showing the quota exhaustion message and computed reset time so the card clearly shows why the agent stopped
    - `session.error` → `push({ kind: "note", text: ... })` showing the turn error stop reason
    - `session.start` / `session.resume` / `session.model_change` → `addSvc(...)`
- **Search and paged reading:**
  - `src/lib/session/reader.ts` + `src/lib/mcp/bindings.ts`: add `normalizeAntigravityLine` and `readAntigravity` so `conversation_messages` and `get_conversation` read Antigravity transcripts cleanly.
  - `src/lib/search/transcriptSearch.ts`: widen `engine` union and SQL `CHECK(engine IN ('claude', 'codex', 'copilot', 'antigravity'))`, bump `TRANSCRIPT_SEARCH_SCHEMA_VERSION` from `5` to `6` with safe transactional table migration (SQLite 3.39 compatible — no 3.42+ syntax!), and index `user.message` and `assistant.message` records for `search_transcripts`.
  - `src/lib/view/snapshot.ts`, `src/lib/view/compactText.ts`, `src/lib/timeline.ts`, `src/hooks/useSwitchboardData.ts`: admit `"antigravity"` so cards appear in waiting buckets, snapshots, and timelines.

### 3.6 Accounts, limits, and `RESOURCE_EXHAUSTED` quota reporting (Slice 4)

- **Account model (`src/lib/accounts/antigravity.ts`):**
  - Models the host's signed-in Antigravity CLI account as `id: "default"`, `label: "Default"`, `kind: "legacy"`, with `home: <account root>/default` and `sessionsDir: <home>/sessions`, where `<account root>` is `dirname(stateDir())/accounts/antigravity` (§3.2). Isolating a scratch instance's account therefore needs a state directory under its own parent, and the auth record below follows `stateDir()` itself.
  - **Shipped:** CLI presence and sign-in state are two separate fields. `cli` (`found` or `missing`) comes from resolving the `agy` binary at the time `GET /api/accounts` or the probe runs. `auth` (`signed_in`, `signed_out` or `unknown`) is read only from the recorded observation in `antigravity-auth-state.json` under `statePath(...)` (`authenticated`, `tierName`, `tierId`, `checkedAt`; never tokens or emails). It does not consult the binary: if `agy` disappears after a successful observation, `auth` still reads `signed_in` until a later observation changes it.
  - **Why one account.** `agy 1.5.13` resolves Google OAuth credentials from the host machine's signed-in account even when `HOME` and `XDG_*` are redirected (§2.2 item 5), and it has no per-profile credential directory. Delegatus therefore models one host account and owns only what it can isolate: the NDJSON transcripts under `<home>/sessions` and the native session databases under `<home>/native-home`. The account id stays `"default"` and every launch resolves it through `antigravityAccountForSpawn`, which refuses any other id with `UnknownAntigravityAccountError`. Switching Google accounts is deferred (§5).
  - **Shipped:** `agy` has no login or status command, so sign-in is observed through ACP traffic. Two writers record it, and each ACP outcome writes or preserves the state as follows:
    - Launch (`AntigravityAcpHost` handshake). A successful `session/new` **or** `session/resume` writes `authenticated: true` with the tier. A failed fresh `session/new` whose error `isAntigravityAuthFailure` classifies as an authentication failure writes `authenticated: false`. A failed `session/resume` writes nothing (the stored session may simply be gone). A failure of `initialize` writes nothing from the launch path.
    - "Check sign-in" probe (`src/lib/accounts/antigravityAuthProbe.ts`, a throw-away directory, no model call). An authentication failure at `initialize` **or** at `session/new` records signed out. A `session/new` that returns a session id records signed in with the tier. A timeout, a crash, an unrelated error or a missing session id is inconclusive: nothing is written, the response carries `inconclusive: true`, and the prior recorded `auth` is returned. A missing binary is answered as `cli: "missing"` without spawning, again returning the prior `auth`.
    - `isAntigravityAuthFailure` treats a quota refusal as still signed in, even when it uses the same `-32000` code: a message matching quota, exhaustion, rate limit or too many requests is never an authentication failure. Otherwise code `-32000` or a message naming auth, sign-in, log-in, credential or OAuth counts.
    - Until a launch or a probe has written a record, `auth` reads `"unknown"`. `src/lib/accounts/antigravityAccountSection.ts` builds the block served by `GET /api/accounts` and the Antigravity route (`cli`, `active`, and per account `auth`, `plan`, `checkedAt`) without starting anything.
  - `AccountEngineName` widens to include `"antigravity"`; `AccountCatalog` gains optional `antigravity`.
- **Quota error parser (`src/lib/limits/antigravityQuota.ts`):**
  - Antigravity enforces a **5-hour (`300`-minute) rolling/reset quota window per Google account**.
  - Parses `RESOURCE_EXHAUSTED` error strings such as:
    - `"RESOURCE_EXHAUSTED: Individual quota reached ... Resets in 4h 12m 30s"`
    - `"Individual quota reached for <model>. Resets in 2h 15m"`
    - `"Resets in 45m"` / `"Resets in 90s"` after an explicit individual or account quota phrase
    - An ISO-8601 reset timestamp (shipped, see below).
  - **Shipped match conditions** (`parseAntigravityQuotaError`), in order:
    1. Any burst-throttle pattern (`per minute`/`per second` limits, RPM/TPM/QPM/QPS, `rate limit`, `too many requests`, burst or throttle wording, `per project`) rejects the message. Burst throttles are never reported as a 5-hour exhaustion; they land in `session.error`.
    2. The message must match one of `QUOTA_ERROR_PATTERNS`: `Individual quota reached|exhausted|exceeded`; `your|account|user|personal|usage|antigravity quota (has been) exhausted|reached|exceeded`; `quota ... for (your) account|user|plan|tier`; `exhausted your capacity|quota`; `your quota will reset`; or the generic phrase `quota (has been) exhausted|reached|exceeded` **only when** the same message also carries a reset marker (`resets in|after|at`, `until <ISO date>T`) or a five-hour marker (`5 hour`, `five-hour`). So `quota exceeded. Resets in 45m` is an exhaustion, while a bare `RESOURCE_EXHAUSTED` or a bare `quota exceeded` returns null, because Google APIs use those words for short per-minute and per-project limits.
    3. The reset time is the duration after `resets in`, `reset after`, `try again in` or `available in` when the whole interval parses (capped at 30 days), and otherwise an ISO-8601 timestamp in the message that lies within 60 s before and 30 days after the observation. With neither, `resetsAt` is `null`.
  - Pure parser `parseAntigravityQuotaError(message, observedAtMs)` computes:
    - `exhausted: true`
    - `resetsAt`: Unix seconds (`Math.floor((observedAtMs + durationMs) / 1000)`) or `null` if no duration/timestamp is present
    - `windowMinutes: 300` (5 hours)
    - `usedPercent: 100`
    - `observedAt`: Unix seconds
  - Maps directly onto `EngineLimits`:
    - `session: { usedPercent: 100, resetsAt, windowMinutes: 300, observedAt, source: "account" }` (while `now < resetsAt`; once `now >= resetsAt`, the stale exhaustion is no longer reported as 100% exhausted — it transitions to expired/unknown until a newer observation arrives)
    - `weekly: null`, `tiers: []`, `plan: tierName ?? null`, `capturedAt: observedAt`.
    - **Shipped:** when `resetsAt` is unknown, the window expires one `windowMinutes` after `observedAt` (`antigravitySessionWindowExpiresAt`). `isAntigravitySessionWindowActive` is the one expiry check that `/api/limits`, `QuotaController`, `accountManager.status`, MCP `account_limits` and `AntigravityFooterRow` share, so every surface drops the exhaustion at the same second. The mapping returns `limits: null` once expired.
- **Quota observation & surfacing:**
  - When `AntigravityAcpHost.send()` catches a `session/prompt` error matching `parseAntigravityQuotaError(...)`:
    1. Writes `session.quota_exhausted` to `events.jsonl` (durable transcript evidence for the card stop reason and `readAntigravityTranscriptLimits`).
    2. Emits `{ kind: "limits", snapshot: { engine: "antigravity", exhausted: true, windowMinutes: 300, resetsAt, observedAt, message: redactedMessage } }` on the runtime event stream.
    3. Records the durable `QuotaObservation` at the owner (`agentRegistry().recordQuotaObservations` / `QuotaController`) with `limitReached: true`, `lastQuotaEventAt` and `provenance: { source: "transcript", ... }` (no process spawn, identity write only). **Shipped:** `lastQuotaEventAt` is the event clock, kept apart from the poll clock so an empty poll never hides an earlier exhaustion (`antigravityObservationEventSec`). The write is best effort: the transcript record and the `limits` event stay authoritative if it fails.
  - `readAntigravityTranscriptLimits(sessionsDir, now)` (`src/lib/limits/antigravityTranscriptLimits.ts`) inspects at most the newest 5 `sessions/<id>/events.jsonl` backwards (bounded at 16 MiB per file, matching `copilotTranscriptLimits.ts`) for the newest `session.quota_exhausted` record. **Shipped:** precedence is by observation time, not by activity. The reader first picks the exhaustion with the latest `observedAt` across the inspected files and only then evaluates whether that record's window is still active. An older record whose window is still open stays superseded by a newer record that has expired: two transcripts holding an older active event and a newer expired event return `data: null`, `source: "unavailable"` and the newer `lastQuotaEventAt`. the reader keeps a bounded per-file result cache and a 30 second directory-scan cache, and carries `lastQuotaEventAt` even when the window has elapsed.
  - **Shipped:** the sidebar footer row (`src/components/AntigravityFooterRow.tsx`) shows the quota line only while `isAntigravitySessionWindowActive` holds, and drops it when the reset window elapses. The row itself appears once the server has answered, whether or not `agy` is installed: a machine without `agy` reads "Not installed", and the flyout carries the install command and the sign-in card, which is the account settings this engine had no entry in.
  - Widen `QuotaEngine`, `QuotaController` (`productionProbe`), `LimitsPayload` (`antigravity`, `antigravityAccountId`, `provenance.antigravity`), `/api/limits`, MCP `account_limits`, and the limits footer / card stop-reason banner.

---

## 4. Slice plan (one proposal PR per slice)

Each slice is delivered on its own branch as a **proposal PR** (never self-merged or deployed).

### Slice 1 — Launch, models/effort, role registry, and pipeline stages

- **Deliverables:**
  1. `AntigravityAcpHost` core (`start`, `send`, `release`, `health`, `attach`, `sessionMaterializationEvidence`, host-written `events.jsonl`, stdio & HTTP MCP attachment, `_meta.antigravity.systemPrompt.append`, `session/set_config_option` for model & `thought_level`).
  2. `src/lib/agent/cli.ts`: `AgentEngine` + `"antigravity"`, `resolveAntigravityBinary`, `antigravityBinaryGap`; `Dockerfile`: `make_nsenter_shim agy '$HOME/.local/bin/agy'`.
  3. `src/lib/accounts/antigravity.ts` + `AccountEngineName` + `AccountManager` routing for the default Antigravity account.
  4. `src/lib/agent/models.ts`, `src/lib/agent/efforts.ts`, `src/lib/agent/antigravityModels.ts`: curated + dynamic ACP `configOptions` catalog (the `agy models` refresh helper exists but is not wired), combined ID (`gemini-4-neon-xhigh`) and base+effort resolution, effort ladder `low`–`max`.
  5. Launch seams: `POST /api/spawn`, `src/lib/agent/spawnCommand.ts`, MCP `spawn_agent`, `src/lib/runtime/structuredSpawn.ts` (`startAntigravityStructuredHost`, `defaultStartHost`), `RuntimeHostKind` (`"antigravity-acp"`), `AgentRegistry` host kind validation.
  6. Role registry & pipeline stages: `RoleEngine`, `src/lib/roles/{store,equivalents,costHints}.ts`, `src/lib/accounts/engineConnection.ts`, `src/lib/pipelines/engine.ts` + MCP `create_pipeline` stage engine admission, and launch/role UI pickers (`AgentLaunchControls`, `AgentMappingTable`).
- **Verification:**
  - Scripted-ACP unit tests (`antigravityAcpHost.test.ts`), model/effort/role-store/pipeline tests, concurrent writer + second SQLite connection + caller-mutation tests.
  - Scratch Delegatus E2E check on a non-8898 port (e.g. `8899`) with isolated `HOME`/`XDG_CONFIG_HOME`/`LLV_STATE_DIR`/`TMPDIR`: spawn an `engine: "antigravity"` conversation via `POST /api/spawn` at `gemini-3.8-flash-low`, verify live completion and clean process teardown.

### Slice 2 — Conversation control through API (`/api/conversation-host`)

- **Deliverables:**
  1. `AntigravityAcpHost.interrupt` (`session/cancel` + 10 s bound + open-permission cancel + 3-strike host release), `answer` (`session/request_permission`), `adopt` (`session/resume` + re-applying `model`/`thought_level` `configOptions` + cursor restore), `reconfigure` (`session/set_config_option` / adopt fallback).
  2. `runtimeSteerCapability("antigravity") -> { steer: false, steerMode: "interrupt" }`, `structuredDeliveryQueue.ts` + `sendSettlement.ts` + `runtime-host/journal.ts` routing (`delivery: "interrupt-then-turn-started"`, `interruptedTurnId`, never `steered`).
  3. `/api/conversation-host` send, interrupt, kill, resume, and `message_receipt` end-to-end wiring, plus automated-sender `queue` policy for busy Antigravity conversations.
  4. `agentState` integration (`AgentFacts.engine`, `service.ts`, `startup.ts`, `startupSnapshot.ts`, `sqliteRegistryStore.ts`, `nativeTurnState.ts`).
- **Verification:**
  - Scripted-ACP tests for send, `stale-turn` refusal, cancel latency & `stopReason: "cancelled"`, 3-strike interrupt failure release, permission attention + answer, `adopt` via `session/resume` re-applying model/effort, concurrent queue writers, second SQLite connection reads, and mutated-copy safety.
  - Scratch Delegatus E2E check on port `8899`: spawn → send follow-up via `/api/conversation-host` → verify `message_receipt` → mid-turn send verifying `interrupt-then-turn-started` → kill → resume via `/api/conversation-host` and verify context preserved (`session/resume`).

### Slice 3 — Board rendering, scanner, and search

- **Deliverables:**
  1. `src/lib/types.ts` (`RootKey`, `Engine`, `Fmt`, `TranscriptEngine`), `src/lib/scanner/antigravityNative.ts`, `roots.ts`, `discover.ts`, `describe.ts` (with `projectInfoFromCwd` overlay), `activity.ts`, `model.ts`, `effort.ts`, `index.ts`, `scanCache.ts` (schema 12 → 13), `projectCatalog.ts`, `conversationCatalog.ts`, `resourceCollector.worker.ts`.
  2. `src/components/feed/parse.ts` (`renderAntigravity`), `tools.ts`, `FeedItem.tsx`, `utils.ts`, `scheme/offscreenClusters.ts`, `useSwitchboardData.ts`, `view/snapshot.ts`, `view/compactText.ts`, `timeline.ts`.
  3. `src/lib/session/reader.ts` (`normalizeAntigravityLine`, `readAntigravity`), `src/lib/mcp/bindings.ts` (`conversation_messages`, `get_conversation`), `src/lib/search/transcriptSearch.ts` (schema 5 → 6, SQLite 3.39 safe migration, `search_transcripts`).
- **Verification:**
  - Unit tests: `antigravityNative.test.ts`, `antigravity.parse.test.ts`, `describe.test.ts` (including **deleted worktree still groups under parent repo** per `AGENTS.md`), `reader.test.ts`, `transcriptSearch.test.ts` (including v5 → v6 migration, second SQLite connection, concurrent writer, caller mutation, and SQLite 3.39 compatibility via `minimumSqlite.preload.ts`).
  - Scratch Delegatus E2E check on port `8899`: spawn and run a tool-calling turn, scan and read back via `/api/files`, `conversation_messages`, and `search_transcripts`, verifying user message, assistant prose, normalized tool call/result, and search hit.

### Slice 4 — Accounts, limits, and `RESOURCE_EXHAUSTED` quota reporting

- **Deliverables:**
  1. `src/lib/limits/antigravityQuota.ts` (`parseAntigravityQuotaError`, `antigravityLimitsFromExhaustion`, 5-hour 300-minute window mapping).
  2. `src/lib/limits/antigravityTranscriptLimits.ts` (bounded reverse scan of newest 5 transcripts, 16 MiB cap).
  3. `AntigravityAcpHost` quota-error interception: write `session.quota_exhausted` record, emit `limits` `RuntimeEvent`, record durable `QuotaObservation` by identity.
  4. `QuotaEngine`, `QuotaController`, `src/lib/limits.ts` (`LimitsPayload`), `/api/limits`, MCP `account_limits` (+ `schemaParity.test.ts`), limits footer row, and card stop-reason display (`session.quota_exhausted` / `session.error` rendered clearly on the card).
- **Verification:**
  - Unit tests: `antigravityQuota.test.ts` (all `"Resets in ..."` formats, expiry after `resetsAt`, non-quota errors untouched), `antigravityTranscriptLimits.test.ts` (bounded reverse read, truncated trailing line, concurrent writer, second SQLite connection, caller mutation), `antigravityAcpHost.test.ts` (scripted `RESOURCE_EXHAUSTED` error emits `limits` event + writes `session.quota_exhausted`), `quotaController.test.ts`, `schemaParity.test.ts`.
  - Scratch Delegatus E2E check on port `8899`: exercise quota-exhaustion reporting through `/api/limits` and card rendering on a scratch conversation.

---

## 5. Deferred — explicitly out of scope for this batch

| Item | Reason deferred | Revisit trigger |
|---|---|---|
| **Read-only detection of external `agy` sessions** (e.g. started in tmux outside Delegatus) | External `agy` writes only protobuf SQLite tables (`~/.gemini/antigravity-cli/conversations/<id>.db`) with unpublished binary schemas (`steps`, `trajectory_metadata_blob`). Delegatus-launched sessions use our clean host-written `events.jsonl` instead. | Upstream `agy` exposes a stable JSONL export or documented read API, or a dedicated read-only protobuf decoder task is scoped. |
| **Multi-account Google OAuth switching** | Probing `agy 1.5.13` showed Google OAuth credentials resolve to the host's signed-in account even when `HOME` and `XDG_*` are redirected; `agy` does not expose a per-home credential directory equivalent to `COPILOT_HOME` or `CODEX_HOME`. | Upstream `agy` adds isolated per-profile OAuth storage or explicit credential-directory flags. |
| **`agy remote-control` and `--remote-agent`** | Requires a separate background daemon and remote project lifecycle unrelated to local structured-host execution. | Operator requests remote Antigravity project hosting. |
| **`agy --sandbox` OS restrictions** | Delegatus already enforces process-group, memory-cell, and workspace boundaries; CLI sandbox interaction with ACP MCP servers is unmeasured. | Explicitly scoped security task. |
| **Orchestrator seat hosting on Antigravity** | Needs full seat-tick, handoff-digest, and context-window validation after Slices 1–4 run in production. | Follow-up PR after Slices 1–4 are reviewed and merged. |
| **Durable reasoning (`agent_thought_chunk`) in the transcript and feed** | `agy 1.5.13` reports `usage.thoughtTokens` on turn completion but emitted zero `agent_thought_chunk` notifications during probes. **Shipped:** the host already handles the live event: a scripted `agent_thought_chunk` with text confirms delivery acceptance and is emitted as a live runtime item (`antigravityAcpHost.ts`, `acceptUpdate`). **Deferred:** nothing appends it to `events.jsonl`, and the Antigravity feed branches in `src/components/feed/parse.ts` have no reasoning record, so neither the durable transcript nor the feed displays it. | A future `agy` release emits `agent_thought_chunk` over ACP, followed by a new transcript record type plus a feed and reader branch for it. |

---

## 6. Risks and mitigations

1. **P1 — Unadvertised ACP server→client requests can wedge a turn.** Mitigation: reply `-32601` immediately to any agent→client JSON-RPC request outside `session/request_permission`, and enforce request timeouts + turn-silence recovery.
2. **P1 — `session/resume` resets model and effort to account default.** Mitigation: always invoke `session/set_config_option` for `model` and `thought_level` on both `start` and `adopt`, pinned by unit and E2E tests.
3. **P1 — `RESOURCE_EXHAUSTED` message phrasing could vary across `agy` releases.** Mitigation (shipped match rules in §3.6): accept an explicit individual or account quota phrase, or the generic `quota exhausted|reached|exceeded` wording when it carries a reset or five-hour marker. A bare `RESOURCE_EXHAUSTED` is deliberately not enough. Parse flexible duration tokens (`Xh`, `Xm`, `Xs`) and bounded ISO timestamps, and retain the redacted error message on the card stop reason even when no reset time can be parsed.
4. **P2 — Two-engine ternaries (`engine === "claude" ? A : B`) silently misroute a new engine.** Mitigation: audit every touched file with `rg` for two-engine ternaries and explicit `"claude" | "codex"` unions before each slice PR.
5. **P2 — SQLite 3.39 compatibility on macOS.** Mitigation: test every SQL change (especially `transcriptSearch.ts` v5 → v6 migration) with `--preload ./src/lib/state/minimumSqlite.preload.ts`.
6. **P2 — Privacy leaks from `agy` output.** Mitigation, scoped to what runs today: `safeError` in `antigravityAcpHost.ts` redacts email addresses and the `ya29.`, `AIza` and `Bearer` token shapes and caps the text at 500 characters. The quota error path has its own redactor (`redactAntigravityQuotaMessage`) that also replaces home-directory paths. A non-quota RPC error is written to `session.error` after `safeError` only, so an absolute home path inside such a message is **not** redacted and can be persisted in the host-written transcript; closing that gap is open work. Separately, the publication rule for this document: it names no account email, handle, token or absolute home path, and `bun scripts/privacy-publication-gate.ts --require-known-values --check-commits --base origin/main` runs before every push.
