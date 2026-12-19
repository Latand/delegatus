# A deploy grant for the deployer Delegatus launches

## Originating requirement

Board task 03614379, recorded on 2026-11-28 at 06:21 UTC from the project
seat's deploy attempts that morning. The same day the operator directed that
deployments run without waiting on the operator. Until this is fixed, the
operator's terminal runs them by hand.

Paraphrased: a deployer agent launched by Delegatus is refused with HTTP 401
"sign in required" when it runs `scripts/rebuild.sh`, because its isolated
state directory has no host control key. A deployment that an agent requests
must go through without a manual run from the terminal.

Lane class: normal. The lane touches credentials and the deploy path, so it is
high risk and takes three review rounds.

Acceptance, from the pinned specification:

- **A.** A deployer launched with `confirm: "deploy"` by the project's
  designated seat or by the operator's own session can request a deployment
  through `scripts/rebuild.sh` or the documented deployer procedure. The
  request is admitted and attributed to that deployer's launch.
- **B.** The credential is deploy-scoped and granted, never copied. The
  deployer never reads the operator's state directory, and no other spawned
  agent gains the credential. The sandbox is not widened for every agent. Any
  other caller still gets the current refusal.
- **C.** Secrets stay inside the HTTP client process and out of arguments,
  logs and output.
- **D.** Regression tests run the real command against an isolated port-0
  server. A granted deployer is admitted. An ungranted agent and a deployer
  from another project are refused. The grant cannot be replayed outside its
  launch.
- **E.** Public text names no people, accounts, hosts or private paths.

## 1. What main does today

All references are to main at `b7af7e1a`, read on 2026-11-28.

### 1.1 How `scripts/rebuild-http.ts` authenticates

| Step | Code |
| --- | --- |
| The client takes the controller service tag from `existingInternalServiceHeaders("controller")`. | `scripts/rebuild-http.ts:43` |
| That function sends a tag only when the operator spawn capability already exists. The tag is an HMAC of the service name under that key. | `src/lib/agent/callerClaims.ts:76-79`, `bin/internalService.mjs:23-25` |
| The key is the file `operator-spawn-capability` under `statePath(...)`. | `src/lib/agent/operatorCapability.ts:20-22`, `:63-65` |
| The bearer comes from `viewerBootGateKey(process.env)`. It reads `LLV_TOKEN`, or the key file under `XDG_CONFIG_HOME` when a phone-access flag or a links gate exists under `LLV_STATE_DIR`. | `scripts/rebuild-http.ts:45-46`, `bin/viewerGateKey.mjs:57-76` |
| The client never sends a member cookie or a conversation's spawn capability. | `scripts/rebuild-http.ts:41-42` |

### 1.2 What the deployer's sandbox contains

| Fact | Code |
| --- | --- |
| Every structured host runs the child environment through `withAgentConfigSandbox`. It sets `XDG_CONFIG_HOME` and `LLV_STATE_DIR` to the sandbox root and deletes `LLV_STATE_OWNER`. | `src/lib/runtime/agentConfigSandbox.ts:86-118`, `src/lib/runtime/claudeStreamBrokerHost.ts:720` |
| A pipeline uses its ledger-owned attempt root. Other launches use a temp-root directory keyed by account home. Neither path derives from the operator's installation. | `src/lib/runtime/agentConfigSandbox.ts:58-63` |
| The child allowlist passes `LLV_SPAWN_CAPABILITY`. It does not pass `LLV_TOKEN`. | `src/lib/runtime/claudeStreamBrokerHost.ts:535-553`, `src/lib/runtime/structuredSpawn.ts:214-217` |
| The real state directory reaches only the Viewer MCP server definition. It never reaches the agent's shell. | `src/lib/runtime/agentConfigSandbox.ts:28-30` |

The sandbox therefore holds neither the operator spawn capability nor the
access key. The deployer's own launch capability (`LLV_SPAWN_CAPABILITY`) is
present.

### 1.3 Why the answer is 401 `member_required`

| Layer | Behaviour | Code |
| --- | --- | --- |
| Perimeter | When `LLV_TOKEN` is set, a request without the cookie or bearer goes to `teamPerimeter`. On a team install with an owner, that answers 401 `member_required`. | `src/proxy.ts:110-150`, `src/lib/team/gate.ts:107-134` |
| Identity gate | The gate admits a valid agent capability or a valid service tag. A bearer opens reads only. Everything else gets 401 `member_required`. | `src/lib/team/gate.ts:173-177`, `:184`, `:208` |
| Route | It has no member check of its own. | `src/app/api/runtime/deployments/route.ts:118-199` |

### 1.4 The seat's analysis, checked

**Confirmed.** The client builds the controller header from the operator
spawn capability file. The sandboxed `LLV_STATE_DIR` holds no such file, so no
tag is sent and the request has no identity.

**Addition.** The access key is missing from the sandbox too, because
`viewerBootGateKey` reads it under the sandboxed `XDG_CONFIG_HOME`. On an
install with an access key, the same request is refused at the perimeter with
the same 401, before the identity gate runs.

**Correction (06:17 and 06:19).** The task says both runs came from a checkout
at main with `scripts/rebuild-http.ts`. Only the 06:19 run did; its checkout was
at `4f916118`. The 06:17 run came from a checkout at `6072e5492` (2026-08-08).
That revision is not an ancestor of `4f916118`, and its `rebuild.sh` posted
with plain `curl` and no credential. Both runs got 401, and the 06:19 run is
the one that shows the sandbox cause.

**Answer to the open question (03:16).** A deployer requested
`deploy_b8348b6f` (`8be3c2ec`) from a sandboxed launch, and both of the seat's
guesses (an environment older than the sandbox, a terminal run) are ruled out.
Its own transcript shows the command it ran at 03:15:52 UTC. Before calling
`scripts/rebuild.sh`, the command re-exported
`XDG_CONFIG_HOME`, `LLV_STATE_DIR` and its `DELEGATUS_` alias to point at the
operator's own installation, and it set its own idempotency key. The ledger
record carries that key; the script's default key looks different. The
deployer's report says an earlier run from its assigned checkout had returned
401. So the only admitted agent deploy that day used the path that acceptance
B forbids: the deployer read the operator's state directory itself. It also
shows that the sandbox only sets environment defaults: the agent runs as the
operator's OS user and can point a command back at the installation. `rebuild-http.ts` claims the `tool`
owner (`scripts/rebuild-http.ts:1`), and a state directory the caller chose is
admitted untouched (`src/lib/stateOwnership.ts`, rule 1).

### 1.5 Defects found on the way (pre-existing)

1. **The HTTP deploy route admits any agent capability.** The identity gate
   admits a valid capability (`src/lib/team/gate.ts:173`). The route then
   applies only the proactive-task fence to an agent caller
   (`src/app/api/runtime/deployments/route.ts:174-183`). On an install without
   an access key, any spawned agent can therefore `POST
   /api/runtime/deployments` with its own `LLV_SPAWN_CAPABILITY` and be
   admitted. The MCP door refuses the same agent
   (`src/lib/mcp/bindings.ts:4057-4110`). The proactive design treats this
   branch as a fence over "an already authorized project deploy"
   (`docs/design/proactive-autonomy.md`, the paragraph on what the permission
   must never change), so the branch holds a fence with no authority check. No
   in-tree caller sends an agent capability there. MCP deploys carry the `mcp`
   service tag (`src/lib/mcp/bindings.ts:450-460`), and `rebuild-http.ts` sends
   none. This contradicts acceptance B today.
2. **`/api/spawn` does not apply the deployer caller rule.** Only the MCP
   binding refuses a deployer launch from anyone other than the target
   project's seat or the operator's own session
   (`src/lib/mcp/bindings.ts:1883-1899`). An agent that posts `/api/spawn`
   directly with its own capability can launch a deployer. The route checks
   only `confirm` (`src/lib/agent/spawnCommand.ts:460`,
   `src/lib/roles/registry.ts:249-251`). A registry row with role `deployer`
   therefore proves nothing about who launched it, so the grant has to be
   attested at the moment the launch is admitted.

Note: the comment at `src/lib/runtime/agentConfigSandbox.ts:115-117` says that
a command the agent runs cannot resolve the real directories even if it points
itself back at them. Section 1.4 shows that this is false for a command that
sets `LLV_STATE_DIR` explicitly. This design removes the reason to do that and
leaves the sandbox as it is.

## 2. Options

The grant itself is the same in every option. It is a record that the Viewer
writes on the deployer's spawn receipt when it admits the launch, following
`SpawnReceipt.telegramSeatGrant` (`src/lib/agent/registry.ts:415`,
`src/lib/agent/spawnCommand.ts:752-790`, `src/lib/agent/mcpAllowlist.ts:376-395`)
and the Computer Use precedent (`docs/design/computer-use-grant.md`, "decided
once, at spawn, and stored on the durable launch profile"). The options differ
in how the deployer presents the grant.

| | O1. Relay through the deployer's Viewer MCP link | O2. `rebuild.sh` sends the launch capability | O3. A minted deploy token in the deployer's environment |
| --- | --- | --- | --- |
| Deployer's command | `deploy_exact_sha`, then `deployment_status` | `scripts/rebuild.sh` | `scripts/rebuild.sh` |
| New secret | None | None (reuses `LLV_SPAWN_CAPABILITY`) | One per launch, plus a digest on the receipt |
| Perimeter on an install with an access key | Already passed. The MCP server holds the bearer, or `/api/mcp` has its own access credential. | Needs a new perimeter exemption for the deploy routes that consults the registry from the proxy bundle. | Needs a new perimeter exemption. |
| Identity gate | Unchanged (the `mcp` service tag) | Unchanged (a valid capability) | Needs a new header verifier |
| Authority model | Same as the seat: server-attributed identity (`docs/design/issue-795-designated-agent-deploys.md`) | A second authority check in the HTTP route | A second authority check in the HTTP route |
| Idempotency, admission fence, reconciliation | Already in the binding (`src/lib/mcp/bindings.ts:4112-4300`) | `rebuild.sh` key only | `rebuild.sh` key only |
| Contract change | None for `rebuild-http.ts` | `rebuild-http.ts` starts sending an agent identity (AGENTS.md says it sends none) | Same as O2, plus a token lifecycle |
| Main risk | The deployer's procedure changes from `rebuild.sh` to the MCP tool. | Opens the access-key perimeter to a second credential kind. | Same as O2, and a second launch-bound secret that adds no power the capability lacks |

**Choice: O1.** It is the smallest mechanism and the lowest risk. The
deployer's Viewer MCP link already passes the perimeter and the identity gate
on every install shape. It keeps every credential inside a Viewer-owned
process. It derives authority the way the seat's deploys already do. It adds
no secret, header or perimeter rule. The specification accepts "the
documented deployer procedure", and the seat's note proposed that the Viewer
"relays the request on its behalf". O3 is O2 with an extra secret, so it is
cut. O2 is deferred (section 8).

## 3. Design

### 3.1 The grant and where it lives

The grant is one optional field on the deployer's spawn receipt in the agent
registry. The receipt already binds the launch credential
(`spawnCapabilityDigest`, `src/lib/agent/registry.ts:383`):

```ts
interface DeployerGrant {
  /** Canonical project of the Viewer this launch may deploy. */
  project: string;
  /** Lowercase 40-hex commit the launch was approved to deploy (roleParams.sha). */
  revision: string;
  /** Who launched it, re-verified at admission. */
  grantedBy: { kind: "seat" | "operator-session"; conversationId: ViewerConversationId };
  /** The receipt's createdAt. */
  issuedAt: string;
  /** issuedAt + DEPLOYER_GRANT_TTL_MS. */
  expiresAt: string;
}
// SpawnReceipt
deployGrant?: DeployerGrant | null;
```

- Only a fresh receipt with `purpose: "launch"` can carry a grant. Resume and
  migration successors are written with `null`, the same way `launcher` is
  limited to fresh launches (`src/lib/agent/registry.ts:8733`). An idempotent
  replay of the same spawn attempt returns the receipt it already wrote.
- The grant is never copied into the launch profile, the agent's environment,
  the MCP definition or any file the agent can read. Nothing in the deployer's
  shell changes.
- The registry normalizer keeps a well-formed grant and drops anything else,
  the same way it treats `telegramSeatGrant` (`src/lib/agent/registry.ts:5086`).
  The grant lives in the stored receipt document. Lookup uses the existing
  `spawnCapabilityDigest` index, so it needs no new column, index or SQL; the
  oldest-supported macOS SQLite constraint does not apply.
- `DEPLOYER_GRANT_TTL_MS` is 6 hours. The seven ledger deployments on
  2026-11-28 took 7 to 32 minutes from admission to a terminal phase. Six
  hours covers preflight, a busy holder and several retries. A deployer that
  needs longer is relaunched.

### 3.2 Issuing the grant at spawn admission

A new module, `src/lib/orchestrator/deployerGrant.ts`, holds the type, the
TTL, the issue predicate and the use predicate. The Viewer's own-project
resolver moves out of `src/lib/mcp/bindings.ts:1213-1217` into this module, so
the spawn route, the deploy binding and the tests share one definition.

1. **The MCP binding names the verified launcher.** `requireMcpDeployerCaller`
   (`src/lib/mcp/bindings.ts:1883-1899`) already establishes that the caller
   is the target project's designated seat, or the operator's own session
   (attribution `gateway`), and not a deputy. It returns that caller. The
   spawn dispatch then adds `deployerLauncher: { kind, conversationId }` to
   the body, on the first dispatch and on recovery
   (`src/lib/mcp/bindings.ts:1972`, `:9079`). `spawnDispatchBody` strips
   `deployerLauncher` from caller arguments, as it strips
   `launcherConversationId` (`src/lib/mcp/bindings.ts:1827-1835`). The field
   is needed because `mcpSpawnLauncher` sends no launcher for the operator's
   session or for a natively attributed caller
   (`src/lib/mcp/bindings.ts:4931-4941`).
2. **The spawn route attests the grant.** In `executeParsedSpawnRequest`,
   beside the Telegram seat grant (`src/lib/agent/spawnCommand.ts:752-790`),
   the route calls `attestDeployerGrant`. A grant is written only when all of
   these hold:
   - `deployerLauncher` arrived on a request whose `mcp` service tag is valid.
     This is the same rule that admits `launcherConversationId`
     (`src/lib/agent/spawnCommand.ts:369-377`).
   - The resolved role is `deployer` and `roleParams.mode` is `deploy`. A
     release-mode deployer never deploys production. Every deployer receipt
     already implies `confirm: "deploy"`, because `resolveSpawnRole` refuses a
     deployer without it (`src/lib/roles/registry.ts:249-251`).
   - `roleParams.sha` is a 40-hex SHA. The grant stores it in lowercase.
   - The launch's target project, from the request's `project` or its `cwd`
     and canonicalized as `spawnTargetProject` resolves it for the binding, is
     one of the Viewer's own projects.
   - The launcher still qualifies. For `seat`, `authorizedManagerSeats(...)`
     must list the conversation with that same canonical project. For
     `operator-session`, the conversation must pass `storedOperatorRoot`
     (`src/lib/memory/operatorMemory.ts:45`), the proof that
     `operatorConversationFromSnapshot` wraps
     (`src/lib/mcp/bindings.ts:1221-1225`).
3. Otherwise the launch goes ahead without a grant. Today's launch admission
   does not change, and a deployer without a grant cannot deploy (3.3). A
   direct `/api/spawn` deployer launch from any agent, including a seat's
   deputy, carries no `deployerLauncher` and so gets no grant (defect 2).

The launcher is attested at launch. A later seat rotation does not revoke the
grant, which matches how a deployer receipt already survives rotation
(`src/lib/mcp/spawnDeployer.test.ts:161`). So the narrow race between
attestation and the receipt write needs no recheck like the Telegram one at
`src/lib/agent/spawnCommand.ts:1226-1231`.

### 3.3 Using the grant: `deploy_exact_sha`

`deploySeatAuthority` (`src/lib/mcp/bindings.ts:4090-4110`) becomes
`deployAuthority`. It returns either the seat, as today, or a granted deployer
launch:

1. A deputy is refused and a seat is admitted, both unchanged.
2. For any other attributed caller, the binding reads the presented launch
   capability with `callerCapability()` (`src/lib/mcp/bindings.ts:1484-1487`):
   the HTTP caller's header, or the stdio server's `LLV_SPAWN_CAPABILITY`. A
   caller without one gets the current refusal. The grant belongs to one
   launch's credential, so the binding requires that credential even when
   process ancestry alone already names the caller
   (`src/lib/attention/callerAuthority.ts:113-122`).
3. The receipt is the one whose `spawnCapabilityDigest` equals the SHA-256 of
   that capability. Pending successor digests do not count. Its canonical
   conversation must equal the attributed caller.
4. That receipt must carry `deployGrant`. Without one, an agent of any other
   role gets the current `deploy_caller_not_designated` refusal unchanged. A
   `deployer` caller gets `deploy_grant_refused` with reason `absent`, so that
   it reports that a relaunch is needed and does not improvise around the
   refusal.
5. The receipt has no `hostExit`, and the conversation has no newer receipt.
   Otherwise: reason `retired`.
6. The current time is before `expiresAt`. Otherwise: reason `expired`.
7. `grant.project` is still one of the Viewer's own projects, and the caller's
   project, when known, equals `grant.project`. Otherwise the existing
   `deploy_foreign_project` or `deploy_cross_project` refusal applies.
8. The requested revision, at least 7 hex characters, is a prefix of
   `grant.revision`. Otherwise: reason `revision`. The binding sends the full
   approved SHA to deployment admission.
9. The proactive-task fence runs for the deployer's conversation, as it runs
   for the seat today (`src/lib/mcp/bindings.ts:4106-4108`).

The binding reruns checks 3 to 8 everywhere `assertSeat` runs today: before
the pending record, before the POST and before the attribution write. A grant
that retires or expires mid-call is therefore refused before anything is
sent. Everything after authority stays as it is: the capability probe, the
admission fence, reconciliation, the receipt replay and the POST with the
`mcp` tag and no agent capability (`src/lib/mcp/bindings.ts:4220-4237`). Each
authority check uses an indexed lookup for the caller's launch receipts.

### 3.4 Attribution

The binding already writes a pending record before dispatch and the
deployment id after acceptance (`src/lib/orchestrator/seatDeployments.ts`).
For a deployer, the record's `conversationId` is the deployer. Two optional
fields are added: `launchId` (the receipt's) and `grantedBy`. `isRecord`
(`src/lib/orchestrator/seatDeployments.ts:62-72`) accepts them and keeps
older rows valid. The seat tick reads records by seat conversation only
(`src/lib/monitor/seatTickSources.ts:872`, `:1302`), so a deployer's record
wakes no seat. For a deployer the tool answers `wakeOnSettle: false`. The
deployer keeps its turn and polls `deployment_status`, which needs no grant.
If the deployer's turn ends, a resumed turn can still read and verify the
result. Only a new request needs the grant.

### 3.5 Revocation and expiry

The grant is checked when it is read, so it needs no sweeper or extra store.

| Event | Effect |
| --- | --- |
| The deployer is stopped, or its host exits | `hostExit` is recorded on the receipt, and the grant is retired. This is how the operator or the seat revokes a grant. |
| The deployer is resumed or migrated | A successor receipt is written without a grant, and the old capability is rotated away (`src/lib/agent/registry.ts:8109-8122`). Both the old and the new capability are refused. |
| Six hours pass | The grant expires. This also bounds a launch whose exit was never recorded, and an idle host that stays alive. |
| The Viewer stops serving that project | The grant is refused. |
| The seat rotates | No effect (see 3.2). |

### 3.6 The HTTP door

In `deploymentPost`'s `authorize`
(`src/app/api/runtime/deployments/route.ts:174-183`), a caller whose capability
resolves to an agent conversation is refused with 403
`deploy_caller_not_designated` and the message "an agent requests a
deployment through deploy_exact_sha". This applies to `POST` and to the
`PATCH` reconcile door. An operator capability and a request without a
capability behave as today. This closes defect 1 without adding a second
deployer path. The proactive fence for agent deploys stays in the binding,
where the seat's fence already runs.

### 3.7 `scripts/rebuild.sh` inside a launch

`scripts/rebuild-http.ts` does not change and still sends no agent identity.
When the admission answer is 401 or 403 and `LLV_SPAWN_CAPABILITY` is set and
non-empty, `rebuild.sh` prints one more line after the existing failure line.
The line says that inside a Delegatus launch, a granted deployer requests the
deployment with `deploy_exact_sha`, and it points at AGENTS.md. It never prints
the variable's value. The 03:16 deployer read the operator's state directory
when it met a bare 401. This line names the supported path at that exact
point.

### 3.8 Documentation

- AGENTS.md, "Host deploy command and team authentication": `rebuild.sh` is
  the operator's terminal command. A Deployer that Delegatus launched with
  `confirm: "deploy"` from the seat or the operator's session holds a deploy
  grant for the SHA it was launched with. It requests the deployment with
  `deploy_exact_sha`, polls `deployment_status`, and never points its
  environment at the installation's state.
- The `deploy_exact_sha` description (`src/lib/mcp/server.ts:4251`) adds that
  a deployer launch granted by its seat or by the operator's session deploys
  its approved SHA while its launch lives, and that it answers
  `wakeOnSettle: false`.
- `docs/design/issue-795-designated-agent-deploys.md`, refusal table: one row
  for `deploy_grant_refused`, with a link to this document.
- The deployer role scaffold (`src/lib/roles/defaults.ts`) does not change. It
  already tells the deployer to follow the project's own procedure.

### 3.9 Who stays refused

Every hostile case below was checked against each door that answers it.

| Caller | MCP `deploy_exact_sha` | HTTP deploy route | Spawn admission |
| --- | --- | --- | --- |
| Granted deployer, approved SHA, live launch | Admitted and attributed | 403 (agents use the MCP door) | Grant written |
| Ungranted agent of any role (builder, reviewer, …) | Current refusal, no request sent | 403 with its capability. Without it: unchanged (perimeter 401 or 403, or gate 401) | — |
| A deployer launched by a non-seat agent through `/api/spawn` | `deploy_grant_refused` (absent) | 403 | No grant |
| A deployer launched by a deputy of the seat | Same as the row above | 403 | MCP refuses the deputy; direct HTTP carries no launcher, so no grant |
| A deployer of another project (its seat launched it for that project) | `deploy_grant_refused` (absent) | 403 | No grant: the project is not the Viewer's |
| A granted deployer working from another project's checkout | `deploy_cross_project` | 403 | — |
| A release-mode deployer (pipeline publish stage) | `deploy_grant_refused` (absent) | 403 | No grant: the mode is `release` |
| A granted deployer asking for a different SHA | `deploy_grant_refused` (revision) | 403 | — |
| The capability copied after the launch ended | `deploy_grant_refused` (retired) | 403 | — |
| The capability of a resumed or migrated successor | `deploy_grant_refused` (absent); the old capability resolves to nothing | 403 | Successor written without a grant |
| A grant older than six hours | `deploy_grant_refused` (expired) | 403 | — |
| A caller writing `deployerLauncher` into `spawn_agent` arguments | — | — | Stripped before dispatch. The route also accepts the field only with the `mcp` tag and re-verifies the launcher. |
| A designated seat (unchanged) | Admitted, as today | Unchanged (it never sends a capability) | — |
| The operator's terminal `rebuild.sh` (unchanged) | — | Admitted with the controller tag | — |

Out of scope, and unchanged. An agent runs as the operator's OS user, so it
can still read the operator's files and another live process's environment. A
capability copied from a live granted deployer acts as that deployer and is
attributed to its launch. The design removes every reason to cross that line.
Preventing it would take OS-level isolation, which section 8 defers. An
install with neither a team nor an access
key has no access control, and its HTTP door still admits any local caller
that sends no capability.

## 4. Files to change

| File | Change |
| --- | --- |
| `src/lib/orchestrator/deployerGrant.ts` (new) | `DeployerGrant`, `DEPLOYER_GRANT_TTL_MS`, `attestDeployerGrant`, `deployerGrantForCapability`, and the Viewer's own-project resolver moved from `bindings.ts` |
| `src/lib/agent/registry.ts` | `SpawnReceipt.deployGrant` and its begin input; normalization; successors and the performance dataset write `null` |
| `src/lib/agent/spawnCommand.ts` | Read `deployerLauncher` only under the `mcp` tag; attest beside the Telegram seat grant; pass the grant to the receipt |
| `src/lib/mcp/bindings.ts` | `requireMcpDeployerCaller` returns the verified launcher; `spawnDispatchBody` strips and stamps `deployerLauncher`; `deploySeatAuthority` becomes `deployAuthority`; the deploy path generalizes "seat" to "actor"; `wakeOnSettle: false` for a deployer; resolver import |
| `src/lib/orchestrator/seatDeployments.ts` | Optional `launchId` and `grantedBy` on the record, accepted by `isRecord` |
| `src/app/api/runtime/deployments/route.ts` | An agent capability gets 403 on `POST` and `PATCH` |
| `scripts/rebuild.sh` | One pointer line on 401 or 403 inside a launch |
| `src/lib/mcp/server.ts` | `deploy_exact_sha` description |
| `AGENTS.md` | The deployer path in "Host deploy command and team authentication" |
| `docs/design/issue-795-designated-agent-deploys.md` | One refusal row and a link |

`scripts/rebuild-http.ts`, `src/proxy.ts`, `src/lib/team/gate.ts`, the sandbox,
the runtime host and the Bun pin do not change.

## 5. Regression tests

Every test isolates `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR`.
Each starts its own port-0 server and never touches a live installation. Every
child process gets its environment from an explicit allowlist, so the lane's
own launch variables cannot reach it.

1. **`src/lib/mcp/deployerGrant.integration.test.ts` (new): the real command
   through the real MCP server.** The test writes fixture receipts with the
   registry API into the isolated state directory. It also writes a fixture
   operator key, a claimed team store, and `LLV_VIEWER_CANONICAL_REMOTE` naming
   a fixture repository, so that the Viewer's own project is a fixture project.
   A port-0 `Bun.serve` runs the real `teamGate`, answers the capability probe
   and records every admission. For each case the test starts the stdio entry
   (`bun src/lib/mcp/entry.ts`) as a child with `LLV_VIEWER_CONTROL_URL` set to
   that server and `LLV_SPAWN_CAPABILITY` set to the case's launch capability.
   It then calls `deploy_exact_sha` over JSON-RPC.
   - A granted deployer with its approved SHA is admitted. The server records
     one admission that carries the `mcp` tag and no `x-llv-spawn-capability`.
     The attribution record names the deployer's conversation and `launchId`.
     The capability appears in no tool output, server-observed header or child
     argument.
   - An ungranted builder launched by the same seat gets
     `deploy_caller_not_designated`, and the server records no admission.
   - A deployer launched for another project gets `deploy_grant_refused`
     (absent), with no admission.
   - The grant cannot be replayed outside its launch. With `hostExit`
     recorded, the result is `retired`. After a resume successor, both the old
     capability and the successor's capability are refused. With an expired
     grant, the result is `expired`. In each case the server records no
     admission.
   - A different SHA is refused with `revision`, with no admission.
2. **`src/app/api/spawn/route.admission.test.ts`: who receives a grant.** A
   grant is written for an MCP-tagged `deployerLauncher` naming the Viewer
   project's seat, and for the operator's root session. None is written for:
   a direct agent `POST`; a seat's deputy; a forged `deployerLauncher` without
   the `mcp` tag; one naming a non-seat conversation; release mode; a short
   `sha`; a project that is not the Viewer's; a resume successor.
3. **`src/lib/mcp/spawnDeployer.test.ts`: dispatch.** The dispatch body
   carries the verified `deployerLauncher` for the seat and for the gateway.
   A caller-supplied `deployerLauncher` is stripped.
4. **`src/lib/mcp/deployAuthority.test.ts`: the in-process authority
   matrix.** A missing capability is refused. A capability that belongs to
   another conversation is refused. A caller project that differs from the
   grant's is refused. A grant whose project the Viewer no longer serves is
   refused. A rejected proactive task fences a granted deployer. A grant that
   retires between the pending record and the POST is refused with no POST.
5. **`src/app/api/runtime/deployments/route.test.ts`: the HTTP door.** An
   agent capability is refused with 403 on `POST` and `PATCH`, whatever its
   grant or task state, and nothing reaches the backend. The two proactive
   tests at `:102-125` and `:127-203` change from "an adopted task admits the
   agent" to this refusal. Their fence coverage moves to test 4.
6. **`scripts/rebuild.test.ts`: the real `rebuild.sh` in an agent-shaped
   environment.** The fixture has an isolated state directory without the
   control key and a fixture `LLV_SPAWN_CAPABILITY`, against the team fixture
   at `:26-84`. The command exits 1 and prints `member_required` and the
   pointer line. The server records no admission and no
   `x-llv-spawn-capability`. The capability value appears in no argument
   capture, stdout or stderr. The existing operator-path tests (`:353-376`)
   stay green unchanged.

## 6. Checks for the build stage

Run the touched test files above by explicit path, one heavy check at a time,
through `scripts/gate-slot.sh`. Add the changed-file type check with Next
ambient types, and the pre-push publication gate. Do not run a full-project
type check or a full suite. The runtime host and the Bun pin are untouched, so
the runtime-host rehearsal is not required.

## 7. Validation against the requirement

- **The requirement.** A deployer that the seat or the operator's session
  launches requests its deployment through its Viewer MCP link and is
  admitted. Nobody runs anything at the terminal.
- **A.** Admission requires a grant attested at launch, which only a
  `confirm: "deploy"` deployer from the seat or the operator's session can
  receive. The attribution record names its conversation and `launchId`.
  Tests 1 and 2.
- **B.** The grant is a server-side record on the launch's receipt. It is
  bound to one SHA, the Viewer's project and the life of the launch. Nothing
  is copied from the operator's state, the sandbox is unchanged, and other
  agents keep the current refusal. The HTTP hole that gave every agent this
  power is closed. Tests 1, 2, 4 and 5.
- **C.** No new secret exists. Credentials stay in the MCP server and the
  Viewer. `rebuild-http.ts` is unchanged, and the pointer line prints no
  value. Tests 1 and 6.
- **D.** Test 1 runs the real MCP server process against an isolated port-0
  server with the real team gate. Test 6 runs the real `rebuild.sh`. Granted,
  ungranted, other-project and replay cases are all covered.
- **E.** This document names no person, account, host or private path.

## 8. Deferred — not currently justified

- **O2, `rebuild.sh` with the launch capability.** It needs a perimeter
  exemption for a second credential kind, and O1 meets the requirement
  without one. Revisit only if a deployer must run where no Viewer MCP link
  exists.
- **O3, a minted deploy token.** It adds a launch-bound secret that gives no
  power the capability lacks.
- **Grants for deployers launched from the browser board.** The requirement
  names the seat and the operator's own session. A browser launch by the
  owner could carry `operator-session` later, with a check that the actor is
  the owner.
- **Refusing direct `/api/spawn` deployer launches by non-seat agents**
  (defect 2). Without a grant such a deployer cannot deploy. Refusing the
  launch itself is a separate decision.
- **Revoking grants on seat rotation or revocation.** Stopping the deployer
  already revokes its grant.
- **Waking the seat when a deployer's deployment settles.** The seat already
  receives the deployer's report as its launcher.
- **The checkout-install procedure (`scripts/deploy-checkout.py`).** It runs
  from an operator-written private plan that names the state directory. It was
  not part of the observed failure.
- **OS-level isolation of the operator's files from agents run as the same
  user.**
- **Correcting the sandbox comment** at
  `src/lib/runtime/agentConfigSandbox.ts:115-117`. This is a documentation fix
  for a later lane.
