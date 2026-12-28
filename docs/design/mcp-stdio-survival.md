# Viewer MCP continuity across releases

The installed `bin/mcp-server.mjs` owns an agent's stdio pipe for the life of
the agent session. It selects the currently published MCP runtime for each
request. When the release identity changes, it starts that release's bundle and
replays MCP initialization into the child. A temporary gap before the first
bundle is published keeps the original client initialization pending. Child
exit and that startup gap start bounded retries: 200 ms, doubling to a
5-second ceiling. Invalid release identities and bundle digests remain
rejected before execution. While the child is absent, `tools/list`
uses the last successful list and `tools/call` returns an MCP tool result with
`isError: true` and a retry instruction. The agent's MCP connection stays open.

## Which launcher an agent starts

A registered MCP configuration can name `bin/mcp-server.mjs` in the install
root, and a self-update release never refreshes that checkout. When Delegatus
runs from a release and the registered path belongs to the same install, the
launch definition replaces that one argument with the release's own launcher
(`withReleaseLauncher` in `src/lib/agent/spawnPolicy.ts`). The registered file,
its command, environment and other arguments stay as written. Launchers of
other installs, custom wrappers, npm installs without a self-update release and
the container's published runtime are used as registered.

A launcher inside a release reads its install id from its own path
(`self-update/<installId>/releases/<release>`) and the install root from the
supervisor's record, so it follows the same release pointer as the launcher in
the install root. Release retention keeps a release while a running launcher
names it.

The launch deadline bounds only the first initialize. The launcher drops it
after that, and the release's server also ignores it for a replayed initialize
(`llv-reinitialize-…`), because a launcher from before that guard still passes
it on. This repairs agents that already run such a launcher.

After six failed initializations in a row the launcher stops restarting at the
5-second ceiling. It keeps the pipe open, answers calls with the reason the
server gave, and starts one more child on the next request (at most one per
5 seconds) or after 60 seconds. One accepted initialize restores the normal
pace.

A release that starts serving logs one `[mcp launcher]` line when a registered
configuration starts a launcher whose files differ from its own
(`src/lib/mcp/registeredLauncher.ts`). It changes no configuration.

## Startup discovery

The launching installation owns `LLV_STATE_DIR`, `XDG_CONFIG_HOME` and its
release target in the generated Viewer entry. A registered server's environment
cannot replace those pins. A direct launcher invoked from the agent's
`llv-spawn-sandbox` root recovers the installation from `LLV_STRUCTURED_HOST`.
An explicit state directory outside that sandbox remains authoritative, so
isolated tests and standalone clients keep their chosen roots. The stamp
selects a directory; the launch capability remains the caller's identity.
Linux and macOS temp prefixes use the same path-segment rule.

A missing explicitly configured release target or runtime entry fails startup
with the selected state directory and missing path. An empty first tool catalog
is an MCP protocol error with state and release context. Stdio discovery checks
a presented launch capability through the Viewer's existing authenticated HTTP
initialize path before forwarding initialize or tools/list to the SDK. Unknown,
malformed and rotated capabilities produce protocol errors. Legacy clients
without a launch capability keep native attribution, and the admitted runtime
health probe keeps its existing probe contract.

During a structured launch over stdio, the first initialize keeps the original
request pending after a transient Viewer control failure. The setup owner passes
the earlier of its durable setup deadline and any queued admission deadline to
the MCP child. Each control attempt and backoff uses the time remaining.
The engine and launcher retain their own startup limits.

After successful admission, discovery retries connection failures and HTTP
502/503/504 through a Viewer or runtime-host relaunch for up to 55 seconds.
Attempts retain their ten-second bound; spacing starts at 200 milliseconds and
caps at one second under that single recovery deadline. Closing stdio cancels
the recovery. Authorization refusals and malformed successful responses still
fail immediately. Each retry asks the Viewer again, including after capability
rotation. Discovery stores no authority. Each cold attempt retains the same
refusal diagnostics. Calls in flight report retryable read
failure or unknown mutation outcome through the existing forwarding service.

`src/lib/mcp/relaunch.integration.test.ts` restarts a real process serving the
exported HTTP route with policy and durable receipts while the SDK client stays
alive. It covers Claude and Codex HTTP definitions, the stable stdio launcher
and direct entry, including discovery during an outage, an interrupted call,
subsequent tool use and capability revocation. The Claude launcher case holds
the outage for 44 seconds, matching the observed update readiness gap.

Managed Claude hosts initialize the CLI control channel and wait for its
`mcp_status` Viewer entry to leave `pending`, under one request deadline. Codex
hosts inspect the opened thread's `mcpServerStatus/list`, selecting Viewer
alone when the CLI supports that filter and following at most 32 pages under one
request deadline. Both require Viewer tools before returning a host or recovering
queued work. A failure follows the existing durable launch-failure path to the
card and releases the owned child. Attaching to an already owned Codex socket
retains that socket's existing thread policy.

The macOS user report motivated these guards. Its exact generated definition
and protocol exchange remain unobserved. The separate SQLite schema startup
failure can prevent Viewer availability; it does not change MCP configuration
precedence or environment assembly. These changes make an unavailable Viewer
visible during capability discovery. They claim no throughput improvement.

Regressions live in `bin/mcp-server.test.ts`,
`src/lib/agent/spawnPolicy.test.ts`, `src/lib/mcp/startup.test.ts`, the Claude
and Codex host tests, and `src/lib/runtime/structuredSpawn.integration.test.ts`.
The opt-in test in `src/lib/runtime/structuredSpawn.coldInitialize.native.test.ts`
runs the Codex executable selected by `LLV_NATIVE_CODEX_BINARY` with one
synthetic reset between stdio and the Viewer control handler. It verifies the
launch receipt, same-key replay, native first-turn admission and the rollout.
The fixture uses a closed model endpoint.
The native Claude discovery case in
`src/lib/runtime/claudeStreamBrokerHost.integration.test.ts` runs with
`LLV_CLAUDE_MCP_STARTUP_TEST=1`; it uses an isolated account home, a local MCP
fixture and no model turn. Run explicit test paths through `scripts/gate-slot.sh`
with private HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR and the Viewer
control URL on a closed port.

## Connected session health

For stdio seats with a launch capability, the launcher refreshes a private
record under `state/mcp-runtime/sessions/` every 30 seconds. The filename is
the SHA-256 digest of the capability; the record contains no credential. After
a 10-minute startup grace, the seat tick declares the MCP unavailable when
that record is missing, older than two minutes, or has remained unrecovered
from child or pipe loss for over two minutes, even if a replacement child has
initialized. Three consecutive Viewer transport or child-pipe failures block
wakes immediately, including during startup grace, because the launcher has
already reported a broken path. A planned release replacement with no
interrupted calls does not count as a transport failure.
A protocol ping runs every 30 seconds with a 10-second response bound; a silent
child is disconnected and restarted. Failed pending tool calls count before
their retryable responses are sent; a new initialization alone preserves the
failure evidence. The transport failure count clears after a completed tool
response, including an ordinary business refusal, because the backend
answered. A successful call after recovery clears the MCP card.
The tick puts a rotation request on the board and
withholds wakes from that seat. A recovered tool response clears the card. HTTP MCP
sessions use the shared Viewer endpoint and have no per-session launcher, so
this rule does not classify them.

The service token remains a read-only fallback in team mode. It does not
authorize `POST /api/conversation-host`: that write must carry an agent's
verified spawn capability, an authenticated member session, or a verified
internal service claim. A seat should use its MCP tools after reconnection;
an operator can rotate a seat whose MCP process has died.


## Engine approval refusals

A current Codex thread can report an approval refusal before the stdio launcher
observes a call. Delegatus retains bounded engine evidence alongside the claimed
host checkpoint. The seat tick reads the current native generation by key and
withholds wakes when that evidence reports an unavailable Viewer MCP capability.
This applies to HTTP connections too. Host reachability remains a separate check.

The incident names the engine approval refusal and affected tool names. It copies
no error body or call arguments. A successful structured Viewer result clears
only its own tool, after a matching start observed after the denial. Other tools,
transport heartbeats, ordinary server refusals and old completions cannot clear
that denial. Invalid or overflowed evidence leaves recovery unverified. The
existing checkpoint retry path retains write failures for retry. The live owner
read below keeps pending evidence visible while that checkpoint is unavailable.
See `issue-3687-diagnosis.md` for the reproduced fault and isolated verification.

The authenticated operator can use the Viewer's existing seat rotation control
(`POST /api/orchestrator/rotate`) independently of the affected seat's MCP
connection. Rotation preserves the existing approval lineage and delivery
receipts. A stale-generation or verify-first receipt requires accounting for the
original operation before any resend. This detector never retries an action,
changes engine approval policy, or grants tool access. Installed read-only tool
availability requires a separately authorized observation under the intended
identity.


The seat monitor reads the current adapter through its owning delivery controller,
using the native generation and writer fence from the keyed registry projection.
This read sees pending engine evidence even when a checkpoint cannot be written.
A missing or replaced owner, failed read or stale restored observation leaves
management health unverified and withholds automatic wakes. The existing queue
rechecks that observation in its synchronous authorization callback immediately
before sending or injecting a seat tick, including after asynchronous preparation.
The original key and receipt remain owed; the guard creates no replacement send.
Operator controls continue through their existing permission checks.
