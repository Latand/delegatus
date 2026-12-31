# Test child lifetime

## CPU investigation

The real `stageHostGeneration.ts` fixture was run in adopt mode in fresh
temporary home, config, cache, state and temp directories, against an absent
runtime socket and a closed Viewer control port. The parent exited normally.
Identity-bound cleanup found zero owned survivors after each experiment.

| Experiment | CPU seconds in a 2-second sample |
| --- | ---: |
| Startup held at the real refresh barrier | 0.07 |
| Startup settled, original final unresolved promise | 3.06 |
| Same fixture with a referenced idle timer | 0.01 |

Tracing from process birth under Bun 1.4.0 recorded 163,074 `epoll_pwait2`
calls and 218,780 `futex` calls during a bounded run. A separate syscall
trace showed repeated `epoll_pwait2` calls with `{tv_sec=0, tv_nsec=0}`,
each returning zero events. Attaching to an already running process was
refused by the host's ptrace policy. A CPU profile taken with a referenced
exit timer removed the spin itself, so its startup samples were not used to
attribute the idle loop.

The cause is the fixture's unresolved top-level promise after its substituted
startup scheduler has left no referenced event source. Bun keeps polling its
empty event loop. The fixture now holds a real sleep timer. This reproduces
while the parent is alive too; orphaning prolongs it indefinitely. The loop
is in the proof fixture, so no product startup behavior changes in this fix.

The actual-fixture regression was red before the fix: 1,480 CPU milliseconds
in a 1-second idle window, against a 200-millisecond ceiling. The test always
terminates its recorded child and asserts its start identity is gone.

## Earlier investigations

Project-scoped and cross-project transcript searches covered the five phrases
requested in the brief, then exact identifier and phrase variants. Search
results that dropped common query terms were retried with quoted terms.
Opened generation-close discussions from the earlier stage-recovery work
reported 13 of 44 assertions failing on both branch and base; they did not
establish that all spawned fixtures had exited. The current helper still
registered a generation only after its first report. The new readiness and
parent-death regressions reproduced that gap before the fix.

Prior gate discussions used shared flock slots and an 8 GiB systemd scope.
The current wrapper likewise provided a memory cap, without a supervisor tied
to the caller's life. The merger still invoked the machine's older scope-only
wrapper. Both publication and merger paths now use the repository runner.

An opened memory from the transport retry review documented a hanging helper
holding stdout/stderr after its direct Git parent timed out. Current test
comparison likewise killed a process-group number after its root exited,
which missed separately detached descendants. The new service retains every
owned descendant in a kernel cgroup and waits for service shutdown. The
exact orphan-fixture phrase returned no earlier relevant fix beyond this
task. No prior source established the CPU cause; the measurements above do.

## Ownership and runner checks

Node's actual `ChildProcess.spawn` primitive and Bun's actual `Bun.spawn` are
registered synchronously by the test preload. Imported aliases, fork/execFile
and product helpers exercised in the test process share that registration.
Each record carries PID, start identity and boot epoch. Native subprocess
handles remain available for ordinary teardown. The Linux service retains the tree through hard runner death; portable runs also retain the ledger in an independent guardian. It authorizes a signal only
after the recorded start identity is still live; argv never grants authority.

Linux heavy gates now run as transient systemd services in the existing
slot wrapper. `KillMode=control-group`, `TimeoutStopSec=2s` and `RuntimeMaxSec`
cover detached children and an unavailable supervisor. The service checks
the caller's start identity every 100 milliseconds. Normal command exit
checks its owned cgroup for survivors and fails before systemd reaps them.
Per-file comparison uses the same runner on head and base. Stage prompts
prescribe that path; the merger's tests and privacy gate use it too. Linux
refuses admission without the user manager. Direct and nested Bun test runners
re-enter a private service before loading test modules, preserving their exact
command line. Admission checks the command PID and real cgroup. The service
also watches the redirecting test process, including an unreaped zombie.
Linux starts no polling guardian.

Fixture parent binding uses the existing kernel start-identity probes on
Linux and macOS. Windows uses process creation FILETIME in the same backend.
A dead or unverifiable parent ends the fixture; PID reuse cannot renew its
lifetime. Blocking barriers check the binding inside their wait. The
macOS/Windows runner fallback uses the independent guardian; these platforms
have no Linux service cgroup and were not executed on this Linux machine.

Actual-fixture checks cover a stall before the first report, normal parent
exit before the report, and hard parent death. Actual gate-path checks cover
normal exit with a survivor, Bun's test timeout, TERM cancellation, wrapper
SIGKILL, test-process SIGKILL, and the runner deadline. Three more checks cover
a nested direct test exiting, receiving TERM or receiving KILL after a
short-lived helper detached a descendant between observations. Each check is bounded,
retains recovery identities, verifies zero owned survivors, and preserves
unrelated same-argv fixture and/or detached sleep bystanders before cleaning
up those bystanders itself.

The normal pre-push survivor guard caught a served-build verification leak:
the server was signalled without awaiting exit, and its background migration
worker and authentication helper survived it. The verifier now waits for a
bounded stop and, inside a Linux gate, runs the served probe in its own existing
containment service, bound to the verifier identity. The real built Viewer
loads 23 modules and answers GET / with 200, with no outer-run survivors. A
synthetic slow-shutdown server with a detached worker is reaped before success
is returned, while an unrelated same-argv worker survives. Per-run ownership
descriptors are excluded from baseline cache inputs, and the cache version
invalidates results from earlier containment semantics. Both regressions
failed against the earlier behavior and pass after the fixes.

The third and final review reproduced a slow exact-unit stop being cut short
by a forced wrapper exit, followed by an incorrect success report. New
regressions were red for delayed and failed stops. Shutdown now allows the
existing five-second stop budget plus the two-second service grace, and a
forced or unsuccessful wrapper exit rejects verification. Eight verifier
tests pass, including delayed stop, failed stop with bounded watchdog cleanup,
and the direct Linux CLI entering its own containment before probing. Every
case checks dead server and worker identities and a live same-argv bystander.
Linux admission without a reachable user manager is refused. The executable
negative-control fixture now links the full verifier dependency graph while
keeping the intentionally broken build synthetic; all three named controls
pass. The review budget was exhausted before this final correction, which
received a focused self-review and the regressions above.

A later hook attempt stopped at an unnamed merger teardown case during
filtered flaky confirmation. Its original diagnostic had been discarded by
that retry. An isolated real Bun hook reproduced the parser error: Bun emits
a line-less unnamed JUnit case for hook failures. The comparison now preserves
the hook message as a blocking diagnostic, including ownership-survivor
names, and never retries it as a named assertion. The executable comparison
regression was red before this correction and passes afterward. A subsequent
merger file run passed all 40 tests; its fresh head/base comparison reports
zero new failures and one fixed test. These observations do not attribute
the earlier hook failure to a guessed cause.

The runner regressions now verify the entire owning test cgroup after each
probe, including transports outside the inner service. A controlled hard-kill
case holds the real systemd transport for one second after its unit ends.
Without the scope drain, Bun reports one passing assertion case while the
outer guard detects two surviving transport members and fails. With the
drain, all nine runner cases pass with 53 assertions, retain the same-argv
bystanders and leave the kernel-owned scope empty of probe children. The
gate now preserves that survivor line when the command exit disagrees with
a green JUnit report; its executable regression was red before the correction
and passes afterward. Membership reads inspect only the verified owned
cgroup and never authorize a kill by command line.

Head and baseline allocate different process identities. The comparison key
normalizes the identity list for the same survivor diagnostic while displayed
evidence retains every concrete PID and start token. A new survivor still
blocks; an intentional survivor on both sides is reported as pre-existing.
Both regressions pass, and the full comparison suite passes 42 tests with
221 assertions.

The next publication attempt reached native Codex verification, whose private
environment had dropped the user manager connection. Earlier opened design
discussions established that existing host allowlists carry those connection
variables; no earlier fix for this verifier failure was found. An executable
regression through the real verifier was red with the same bus error, then
green after preserving only the manager connection. Application state stays
private, unrelated ambient values and old admission tokens are excluded, and
each named native test now runs separately with a five-minute bound.

The admitted native run exposed another shutdown boundary: its CLI exited
before its MCP launcher and server finished closing. An isolated real-file
sample identified both survivors inside the verified owning cgroup. Kernel
containment reaped them, but the standing guard correctly failed the run.
Test teardown now keeps its runner alive for at most two seconds while
kernel-owned descendants finish shutdown. Persistent descendants fail with
their identities named and are reaped by the service. This reads only the
verified owning cgroup and never signals an observed process by argv.
The transient-tail and persistent-orphan regressions were red, then green;
the persistent case preserves an identical-argv bystander. Spawn ownership
and teardown pass all six tests with 27 assertions. The actual native
response-injection file then passes all six cases and its enclosing guard,
with zero owned survivors among the 55 recorded sample identities.

The next native gate found a direct CLI helper whose stop method sent KILL
and returned before process exit. The ownership hook reaped it and failed
teardown despite two passing assertions cases. That helper now awaits the
shared bounded stop in every finally block. Its real installed-CLI regression
passes both cases with 31 assertions and a clean enclosing guard. Searches
found the earlier installed-CLI test precedent, with no earlier cleanup fix.

A later native campaign timed out in the unchanged oversized replay test.
Its exact focused case also times out on the merge base in fresh isolation,
with the same four assertions reached. Opened prior investigations document
that timeout on clean main. The production source and test match the merge
base. This is a confirmed inherited native-check failure; publication evidence
distinguishes it from the cleanup defects above.

The final helper comparison exposed a completed, green baseline JUnit report
whose enclosing service found survivors. That is a completed ownership
failure, so repairing it on head now reports FIXED with concrete identities.
It remains a blocking NEW failure when introduced on head. Unexpected exits
and genuinely incomplete reports retain the stricter baseline gate error.
The actual helper comparison was red before the correction; the executable
regression and all 43 comparison tests now pass with 225 assertions.

## Teardown signal audit

The follow-up review reproduced a wrong kill by recycling an owned child's PID
in a private user/PID namespace, then starting an unrelated process with the
same argv at that number. The old resource absence assertion sent KILL to the
historical number. Service containment cannot authorize that signal.

Historical resource PID files now support assertions only. Recovery selects
current members of the verified owning test service and revalidates their
captured start/boot identities through the shared signal helper. A process
outside that service receives no signal even when its argv matches. Private
tmux servers capture their start/boot identity before any readiness or exit
wait. Ordinary Node/Bun children retain their original handles.

| File | Teardown disposition |
| --- | --- |
| `src/lib/resources.test.ts` | The quiet absence assertion and three descendant recovery paths send no historical-PID signals; recovery uses verified service membership and the shared identity signal. |
| `src/lib/agent/codexSpawnPolicy.test.ts` | Native app-server and resume seed retain child handles; tmux captures the server identity before waits and uses bounded TERM/KILL cleanup after C-d. |
| `src/lib/tmux.test.ts` | Each private server identity is captured before readiness; both successful session shutdown and recovery await bounded identity cleanup. |
| `src/lib/viewerWorkerLifecycle.test.ts` | Worker identity is captured while reported alive; parent cleanup uses its handle and waits for exit. |
| `src/lib/accounts/migration/coordinatorTurnAuthority.test.ts` | Parent handles and original child identities are retained; the unreaped-child fault signal is fenced, and teardown waits for parent reaping. |
| `src/lib/runtime/structuredHostRetirement.test.ts` | Root and descendant identities replace the PID-only teardown list. |
| `src/lib/selfUpdate/actions.test.ts` | Bootstrap tree ownership precedes a named one-second report wait; launcher identity and parent handle replace historical-PID teardown. |
| `src/lib/telegram/connector.test.ts` | Recovery uses the connector identity captured in the spawn callback and awaits bounded cleanup. |
| `src/lib/flows/exec.test.ts` | Sleeper handles replace PID-only signals; final teardown waits for every retained handle. |
| `src/lib/flows/engine.test.ts` | Reviewer cleanup retains and awaits the original child handle. |
| `src/lib/pipelines/engine.test.ts` | Release fault injection uses the original child handle; every fixture teardown awaits its exit. |
| `src/lib/scanner/filesResponseWorker.test.ts` | Mid-build fault injection captures the live identity; shutdown retains and awaits the pool's original child handle. Private-namespace regressions exercise both worker and files-route helpers against actual PID reuse and a live worker. |
| `src/app/api/files/route.test.ts` | Worker cleanup retains the pool's original child handle and awaits its exit before removing fixture directories. An exited root's diagnostics PID grants no signal authority. |
| `scripts/owned-runner.integration.test.ts` | Hard-kill fault injection uses the shared identity signal; recovery already retains original identities. |
| `scripts/local-gate.test.ts` | Refused-root and group-preparation fixtures capture PID/start/boot identities from live launch reports before awaiting hook exit; group fault release follows capture, and bounded cleanup revalidates each original identity. Transient-scope fixtures launch actual scopes directly and retain live root/helper/neighbor identities; gate-slot service containment keeps its independent verification. |
| `scripts/local-gate.noproc.test.ts` | Root/helper identities are captured while alive before awaiting the step deadline. Lifetime capture and bounded cleanup use real OS evidence outside the injected missing-/proc and ps faults; original root handles are retained from spawn and reaped before runner teardown. |
| `src/lib/testing/fixtureProcess.ts` | Shared bounded cleanup checks the recorded start/boot identity before TERM and KILL; report failure stops a registered tree before its root. |
| `src/lib/runtime/cpuPlacement.scope.test.ts` | Private tmux server identity is captured before scope/readiness assertions; pane, agent, descendant and orphan identities are captured while alive. Cleanup awaits bounded identity-checked TERM/KILL for every record. |
| `src/components/kanban/kanbanBoard.browser.test.tsx` | Sidebar browser server identity is captured before connecting. After Playwright closes its handles, recovery awaits bounded identity-checked cleanup before recording the process as closed. |

The remaining direct destructive PID calls in test files have original-identity
fences in the runner/verifier, generation-lifetime, startup and native host
checks. Two injected product signal ports in resource and structured-host
control tests are called behind their product ownership checks. Zero-signal
probes and intentional self-termination grant no teardown authority. JavaScript
native campaign and package helpers retain child handles or use the reviewed
identity-bound stop helper. The executable source audit scans test files
independently of the launch inventory, rejects an unfenced destructive PID
call, and includes a synthetic historical-PID negative control.

Reconciliation on 2026-12-17: the audit flagged 56 direct signal calls in
test files written since it last passed, because the pre-push hook runs this
audit only when the audit file itself changes. Seven of them already had an
identity check in a form the audit did not read. Each site now signals only a
recorded identity.
Tests capture the start identity when a PID is first reported, while the
process still runs, and stop it through `signalFixtureIdentity` or a
`processIdentityStatus(identity) === "alive"` fence. Children with a handle are
stopped through that handle. A process-group signal is fenced by its recorded
leader, and the audit accepts `-leader.pid` under the leader's own fence. Five
further test files hand an injected `(pid, signal)` port to the structured host
termination ladder (`terminateStructuredHostTree`), which rechecks the recorded
identity before every signal. They join the two listed product signal ports.

Bounded executable regressions recycle a real PID under `unshare -Urpf
--mount-proc` without changing host PID allocation. Identical-argv bystanders
survive the real resource absence helper, both identity signals, bounded identity
cleanup, tree cleanup, process cleanup and a late original-handle KILL. Separate
checks cover changed boot epochs, TERM-resistant escalation, and a stalled
report with a real child tree and a same-argv bystander. The installed native
Codex policy suite and both private tmux shell cases pass. The real runner's
six termination cases and three nested-runner cases preserve their bystanders
and leave their owning cgroups empty.

The standing guard exposed three pre-existing signal-without-wait boundaries
while checking the wider audit: migration parent, flow reviewer and response
worker teardown. Each initially passed its assertions and failed the survivor
guard; bounded exit/reap waits fix them, and their reruns pass. All checks use
private state, a finite command deadline, two assigned CPUs and the standard
8 GiB gate memory cap. Native macOS/Windows and the packed production campaign
were not rerun in this correction. The wider native runtime hook was attempted
under a 30-minute total deadline; it completed both runtime rehearsals and
several native queue/app-server files before that deadline ended the run.
Containment reaped every recorded identity and scope. Earlier verification
limits remain in force.

The wider comparison also reproduced inherited five-second merger-fixture
failures while nested commands waited for shared gate admission. Their bisect
children were retained by the test service and reaped when the run ended. The
preload scope guard and the service guard reported the same identity set twice;
only the added hook diagnostic was classified as new. Comparison now retains a
single ownership failure when both guards name the exact same PID/start set.
Distinct identities and unrelated hook failures still block. Bounded regressions
cover inherited comparison, differing start identities, and the actual service
survivor/cleanup paths. This changes reporting only; survivor admission and
termination remain enforced by the service.

## Process-launch audit

The audit searched test files and fixture/probe helpers throughout the repository
in `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` for Node
spawn/fork/exec primitives, their aliases, namespace calls and Bun spawn calls.
It also follows helper basenames referenced by tests, including subprocess
script paths which are string literals rather than module imports. The independent reference search includes dynamic imports and
primitives passed to higher-order helpers such as `promisify(execFile)`;
requiring a primitive to be the direct callee misses these launches. Calls
inside generated scripts inherit runner containment too. The tables record
each source file with real launch wiring, including the verification helpers.
A local function merely named spawn and type-only imports are excluded. Tests
that substitute launch ports remain covered whenever the real primitive is called.

Disposition **owned**: the preload now records the real handle before spawn
returns, and the runner contains descendants from fork time. Existing local
cleanup stays in place. Disposition **contained helper**: a separately launched
helper stays in the owning run's cgroup; its parent does not need to receive a
readiness report to establish ownership. Disposition **synchronous**: the
caller waits for the command; the runner contains any descendants if the
synchronous call or its parent is interrupted.

The recorded census contains 925 files: 652 with asynchronous primitives and
273 with only synchronous primitives. These dispositions describe the verified
Linux path.

Reconciliation on 2026-12-17: the census had drifted to 714 unrecorded launch
files and 11 rows for files that were deleted or no longer launch anything; those
rows were removed. `scripts/privacy-test-process.ts` keeps its row: it still
launches, but the discovery scan misses it because its four privacy tests import
it without the file extension, so the scan cannot force that row. The
pre-push hook runs this audit only when the audit file changes, so new launch
sites were never checked against the census. The rows added then carry the
disposition the shared mechanism gives each kind of file. A test file's
asynchronous launches are **owned** through the preload, and a fixture helper's
asynchronous launches are a **contained helper**. A file with only synchronous
primitives is **synchronous**. Product and operational modules found only because
a test names them join the exclusion table. Their line numbers are the scan's
at that date. Nobody reviewed these rows one by one beyond that classification.

The executable AST primitive-reference scan reconciles the helper census and
explicit companion exclusions below. It covers JavaScript imports and Bun
calls as well as TypeScript, dynamic imports and higher-order primitive
references. The regression discovers the real package smoke from its test's
script path and deliberately removes that JavaScript row to prove that a
missing helper is detected independently of row totals.

Run standalone verification or capture helpers through `scripts/gate-slot.sh`
with isolated HOME/config/state/temp and `LLV_OWNED_RUN_TIMEOUT_MS` set for the
campaign. A test caller already supplies this service. The JavaScript native
Codex helpers' version probes have five-second timeouts; their imported fixture and
Playwright launch children remain in the same owning service, including setup
failures before local finally blocks. Native campaign execution was not
repeated for this inventory correction.

| File | Async launch sites | Disposition |
| --- | --- | --- |
| `src/app/api/attention/needs-you/route.test.ts` | 70 | owned; preload records the child handle before it runs; its exit is awaited and the runner contains descendants from fork time |
| `bin/__fixtures__/cli-self-update.ts` | 50, 240, 281 | contained helper |
| `bin/cli.exposure.integration.test.ts` | 262, 284, 317, 336, 355, 389, 417, 444, 469, 496 | owned |
| `bin/cli.selfUpdate.coldRecovery.integration.test.ts` | 100 | owned |
| `bin/cli.selfUpdate.divergedApply.integration.test.ts` | 116, 153 | owned |
| `bin/cli.selfUpdate.integration.test.ts` | 82, 221, 234, 262, 288, 300, 376, 480, 506, 862, 1017, 1042, 1053, 1101, 1130, 1230, 1239, 1317, 1354, 1468, 1477, 1520, 1747, 1791 | owned |
| `bin/launcher-credentials.test.ts` | 211, 229, 230, 265, 266, 290, 303, 310, 341, 374, 388 | owned |
| `bin/launcher-relaunch.test.ts` | 116, 184 | owned |
| `bin/mcp-server.test.ts` | 27, 77, 133, 327, 741, 783, 830, 906 | owned |
| `bin/server-runtime.test.ts` | 201, 262, 302 | owned |
| `scripts/audit-with-retry.test.ts` | 68 | owned |
| `scripts/bootstrap-runtime-host.test.ts` | 111 | owned |
| `scripts/braces-patch.test.ts` | 66 | owned |
| `scripts/capture-board-geometry.ts` | 368, 996, 2392, 4168 | contained helper; existing rendered-evidence driver, immediate returned handles and bounded server readiness/stop. Test imports and driver runs execute in the owning service |
| `scripts/capture-mobile-v2.ts` | 1301 | contained helper; existing rendered-evidence driver. Test imports do not start the server; an explicit capture owns the server handle and browser and closes both in finally under the runner deadline |
| `scripts/demo-capture.ts` | 578, 709 | contained helper; shared rendered-evidence server handles, isolated fixture home, finally cleanup and five-second TERM grace. The owning service supplies the outer KILL deadline |
| `scripts/fixtures/detachedChildParent.fixture.ts` | 5 | contained helper |
| `scripts/fixtures/nestedTestRunner.fixture.ts` | 7 | contained helper |
| `scripts/fixtures/ownedRunner.fixture.ts` | 9, 14 | contained helper |
| `scripts/gate-slot.namespace.integration.test.ts` | 19, 177, 230, 231 | owned; synchronous user-manager probe and private-slice revert and stop. The namespaced caller (the nested launcher, or the production launcher's handle on a host) is awaited under a 90-second kill bound; its namespace teardown ends the gate's command, and its fixture scope is removed once empty |
| `scripts/gate-slot.test.ts` | 37, 53, 55 | owned |
| `scripts/install-mcp.test.ts` | 30, 82, 173 | owned |
| `scripts/local-gate.noproc.test.ts` | 37; forwarded synchronous ps probes | owned; deadline root handles retained from spawn and reaped after bounded identity cleanup; helper PID/start/boot identity captured while alive |
| `scripts/local-gate.test.ts` | 255, 308, 344; synchronous Git/verifier commands | owned; launch handles registered by preload; refused-root and group fixtures retain live PID/start/boot identities and await bounded cleanup |
| `scripts/local-gate-tests.test.ts` | 16, 32, 39, 116, 187, 204, 205, 209, 272, 285, 289, 316, 328, 329, 331, 332, 334, 378, 407, 536, 561 | owned |
| `scripts/newcomer-install.mjs` | 67 | contained helper; synchronous installers have 120-second deadlines, readiness is bounded, the launched CLI is stopped through its original handle in finally. Its standalone installation campaign is outside a test run |
| `scripts/npm-package-smoke.mjs` | 109, 485, 520 | contained helper; commands have a 30-second handle timeout, startup/restart waits 30 seconds, observation 60 seconds, and the caller has a 150-second deadline. Direct and CLI server handles stop with bounded TERM/KILL; runtime-host restart pins the fence start identity. The owning service contains descendants on interruption |
| `scripts/npm-package-smoke.test.ts` | 32, 34, 61 | owned |
| `scripts/owned-runner.integration.test.ts` | 56, 59, 64, 106, 108 | owned |
| `scripts/owned-runner.ts` | 33, 59, 64, 106, 131, 141, 159, 169 | contained helper; immediate original handles, private service capability, finite command and service deadlines, two-second cgroup TERM/KILL bound; portable limitations stated below |
| `scripts/privacy-publication-gate.test.ts` | 448, 955, 2175, 2282, 2559, 2572, 2587, 2608, 2682, 2970, 3603, 3778, 3822, 3872, 3922, 3971, 4018, 4065, 4112, 4158, 4203, 4745 | owned |
| `scripts/privacy-test-process.ts` | 51; synchronous `getconf` probe at 14 | owned helper; existing 20-second deadline and finally join retained |
| `scripts/probe-realtime-v3.ts` | 230, 276 | contained helper |
| `scripts/rebuild.test.ts` | 104 | owned |
| `scripts/runtime-host-viewer-adapter.test.ts` | 105, 256, 518, 596, 698, 976, 1049, 1261, 1338 | owned |
| `scripts/verify-viewer-runtime.test.ts` | 121, 139 | owned |
| `scripts/verify-viewer-runtime.ts` | 200, 244, 383 | contained helper; direct Linux CLI enters containment, served probe owns a nested service and rejects unconfirmed shutdown |
| `src/app/api/agent/snapshot/standalone.integration.test.ts` | 385 | owned |
| `src/app/api/files/route.test.ts` | 521, 894, 3925 | owned |
| `src/app/api/runtime/hosts/route.test.ts` | 31, 88, 92 | owned |
| `src/app/api/runtime/snapshot/route.test.ts` | 177 | owned; preload records the original Bun handle before return, stdout/stderr and exit are awaited in an isolated route sandbox, and the private runner service contains interrupted probes |
| `src/app/api/spawn/route.test.ts` | 2421, 2561 | owned |
| `src/app/servedPayloadSecrets.test.ts` | 104 | owned |
| `src/components/LogFeed.prependAnchor.dom.test.tsx` | 324 | owned |
| `src/components/team/passkey.browser.test.ts` | 98, 112 | owned |
| `src/lib/accounts/accountMutation.callers.test.ts` | 130 | owned |
| `src/lib/accounts/accountMutation.fixture.ts` | 12 | contained helper; bounded readiness and cleanup retained, generated child now binds to runner |
| `src/lib/accounts/accountMutation.test.ts` | 39, 120, 181, 231, 247, 283, 318, 352, 389, 486 | owned |
| `src/lib/accounts/accountsStore.sqlite.test.ts` | 100 | owned |
| `src/lib/accounts/claude.test.ts` | 287, 590, 663 | owned |
| `src/lib/accounts/claudeLoginIdentity.test.ts` | 164, 179, 290 | owned |
| `src/lib/accounts/claudeProvider.test.ts` | 118, 364, 386, 438 | owned |
| `src/lib/accounts/codex.test.ts` | 153, 162, 302, 388 | owned |
| `src/lib/accounts/copilotLogin.test.ts` | 204 | owned |
| `src/lib/accounts/manager.interprocess.test.ts` | 76, 100, 204, 270, 310, 330, 369 | owned |
| `src/lib/accounts/migration/coordinatorTurnAuthority.test.ts` | 212 | owned |
| `src/lib/accounts/projectBindings.interprocess.test.ts` | 43 | owned |
| `src/lib/agent/cli.integration.test.ts` | 70 | owned |
| `src/lib/agent/cli.test.ts` | 84, 194, 206, 214, 221, 224, 532, 669 | owned |
| `src/lib/agent/codexSpawnPolicy.test.ts` | 100, 178, 355, 429 | owned |
| `src/lib/agent/ephemeral.probe.test.ts` | 57 | owned |
| `src/lib/agent/identityWaveMigration.test.ts` | 976 | owned |
| `src/lib/agent/registry.sqlite.test.ts` | 475, 951, 961, 999, 1009, 1046, 1119, 1134, 1169, 1199, 1222, 1243, 1625, 1709, 1906, 1921 | owned |
| `src/lib/agent/registry.sqliteOnly.test.ts` | 305 | owned |
| `src/lib/agent/registry.test.ts` | 1774 | owned |
| `src/lib/agent/registry.writerWait.test.ts` | 96, 204 | owned; preload records both original Bun handles before return; lock holders release after 900/400 milliseconds and finally awaits their exits; the private runner service contains interrupted children |
| `src/lib/agent/registryLockHolderFixture.ts` | 61 | contained helper; the test preload records the original Bun handle before return, close sends exit and awaits that handle, and the private runner service bounds readiness, cycling and shutdown when a caller is interrupted |
| `src/lib/agent/spawnPolicy.test.ts` | 60, 92 | owned |
| `src/lib/board/store.sqlite.test.ts` | 76 | owned |
| `src/lib/board/store.test.ts` | 77, 135, 221 | owned |
| `src/lib/boardMaintenance/store.test.ts` | 18, 23 | owned |
| `src/lib/externalRelay/store.test.ts` | 54, 96 | owned |
| `src/lib/flows/store.test.ts` | 190 | owned |
| `src/lib/links/boardSync.test.ts` | 50, 120, 122, 133, 135, 168 | owned |
| `src/lib/links/pairing.test.ts` | 25 | owned |
| `src/lib/mcp/bindings.test.ts` | 4221, 4258 | owned |
| `src/lib/mcp/conversationAction.integration.test.ts` | 97 | owned |
| `src/lib/mcp/ownedChildren.runnerFixture.ts` | 33 | contained helper |
| `src/lib/mcp/ownedFixtureChildren.test.ts` | 18 | owned |
| `src/lib/mcp/rolePresets.test.ts` | 259 | owned |
| `src/lib/mcp/server.test.ts` | 172, 297, 877, 884, 917, 969, 1020, 1042, 1048, 1091, 1150, 1221, 1252, 1273, 1289, 1341, 1361, 1377, 1428, 1445, 1451, 1504, 1521, 1528, 1579, 1595, 1618, 1676, 1694, 1710, 1717 | owned |
| `src/lib/mcp/stdio.integration.test.ts` | 143, 196, 590 | owned |
| `src/lib/mcp/taskPosition.integration.test.ts` | 166 | owned |
| `src/lib/mcp/writerConcurrency.test.ts` | 68, 221 | owned |
| `src/lib/memory/controller.test.ts` | 79, 100 | owned |
| `src/lib/memory/hook.test.ts` | 33, 47, 72, 91, 113, 150, 198 | owned |
| `src/lib/memory/index.test.ts` | 248 | owned; fresh-process memory queries retain the Bun handle and await output and exit |
| `src/lib/monitor/seatTickController.test.ts` | 826 | owned |
| `src/lib/pipelines/fixtures/generationParent.ts` | 7 | contained helper |
| `src/lib/pipelines/fixtures/stageHostGeneration.ts` | 63, 76 | contained helper |
| `src/lib/pipelines/git.test.ts` | 110, 864, 2378, 2436 | owned |
| `src/lib/pipelines/parkedPublication.test.ts` | 14, 43, 526, 675, 726, 1000, 1051 | owned |
| `src/lib/pipelines/severedStageRetry.test.ts` | 108 | owned |
| `src/lib/pipelines/stageHostGenerationClose.integration.test.ts` | 91, 154, 209 | owned; registration before readiness, named deadline and identity cleanup |
| `src/lib/pipelines/stageHostGenerationIdle.integration.test.ts` | 19 | owned |
| `src/lib/pipelines/stageHostGenerationLifetime.integration.test.ts` | 36, 64, 67 | owned |
| `src/lib/pipelines/stageInput.restricted.probe.test.ts` | 70 | owned |
| `src/lib/pipelines/store.test.ts` | 102, 124, 165, 877 | owned |
| `src/lib/pipelines/terminalReap.test.ts` | 425, 493 | owned |
| `src/lib/pipelines/worktreeSweep.test.ts` | 69, 123, 129, 201, 753 | owned |
| `src/lib/proc/darwinArgv.test.ts` | 91 | owned |
| `src/lib/proc/windows.test.ts` | 45 | owned |
| `src/lib/processGroup.test.ts` | 159 | owned |
| `src/lib/prototypeReview/decision.integration.test.ts` | 97 | owned; the decision-stop child retains its Bun handle and its exit is awaited |
| `src/lib/resourceViewerTree.test.ts` | 150, 153 | owned |
| `src/lib/resources.structuredHosts.test.ts` | 221, 382, 423, 494 | owned |
| `src/lib/resources.test.ts` | 518, 563, 617, 1750, 1926, 2051, 2138, 2600, 3329, 3334, 3337 | owned |
| `src/lib/resources.truth.test.ts` | 107 | owned |
| `src/lib/runtime/agentMemory.scope.test.ts` | 9, 19 | owned |
| `src/lib/runtime/agentMemory.test.ts` | 241 | owned |
| `src/lib/runtime/claudeStreamBrokerHost.test.ts` | 782, 858, 2276, 2351 | owned |
| `src/lib/runtime/cpuPlacement.scope.test.ts` | Node spawn plus synchronous systemd, tmux and gate probes | owned; private units contain detached fixtures, original PID/start/boot identities are captured while alive and bounded cleanup is awaited |
| `src/lib/runtime/codexAppServerHost.injectCli.test.ts` | 43, 62 | owned |
| `src/lib/runtime/codexAppServerHost.injectResponses.test.ts` | 90 | owned |
| `src/lib/runtime/codexAppServerHost.test.ts` | 5043 | owned |
| `src/lib/runtime/codexHistoryReader.test.ts` | 402, 502, 505 | owned |
| `src/lib/runtime/codexSteerDelivery.integration.test.ts` | 62 | owned |
| `src/lib/runtime/fixtures/nativeCodexRuntime.ts` | 167 | contained helper |
| `src/lib/runtime/fixtures/nativeCodexToolHost.ts` | 72 | owned. The fixture returns the child handle to the Codex host and awaits host release after each turn. |
| `src/lib/runtime/fixtures/ownedHostProcess.ts` | 11 | contained helper; identity before spawn event, named deadline, bounded handle cleanup and parent binding |
| `src/lib/runtime/fixtures/releaseHandoverIncumbent.ts` | 50 | contained helper |
| `src/lib/runtime/fixtures/seatSuccessorHost.ts` | 30 | contained helper |
| `src/lib/runtime/handoffQueueStore.test.ts` | 98 | owned |
| `src/lib/runtime/hostlessSessionSettlement.test.ts` | 36, 293, 363 | owned |
| `src/lib/runtime/nativeCodexQueue.test.ts` | 60 | owned |
| `src/lib/runtime/nativeQueueCompaction.integration.test.ts` | 221 | owned |
| `src/lib/runtime/nativeQueueHost.integration.test.ts` | 82 | owned |
| `src/lib/runtime/permissionGuard.test.ts` | 82 | owned |
| `src/lib/runtime/recoveryScopeMembers.test.ts` | 31, 32 | owned |
| `src/lib/runtime/releaseInterruption.test.ts` | 415 | owned |
| `src/lib/runtime/runtimeImageStore.test.ts` | 453, 489 | owned |
| `src/lib/runtime/sandboxGateRunner.integration.test.ts` | 57, 58, 116, 135 | owned; synchronous private-slice revert and stop; host gate handles awaited in finally, namespaced callers ended through their recorded signal domain |
| `src/lib/runtime/severedHostReap.test.ts` | 51 | owned |
| `src/lib/runtime/startup.test.ts` | 2474, 2580, 2600 | owned |
| `src/lib/runtime/startupFinalization.integration.test.ts` | 282, 519, 600 | owned |
| `src/lib/runtime/structuredDelivery.integration.test.ts` | 41, 4327 | owned |
| `src/lib/runtime/structuredDeliveryRebind.test.ts` | 189, 648 | owned |
| `src/lib/runtime/structuredHostControl.test.ts` | 80, 90 | owned |
| `src/lib/runtime/structuredHostRetirement.test.ts` | 231 | owned |
| `src/lib/runtime/structuredMessageDelivery.test.ts` | 562 | owned |
| `src/lib/runtime/structuredSpawn.integration.test.ts` | 4685, 4778, 4903, 5148 | owned |
| `src/lib/scanner/discover.test.ts` | 40 | owned |
| `src/lib/scanner/observe.singleFlight.test.ts` | 134 | owned |
| `src/lib/scanner/process.test.ts` | 47, 52, 59 | owned |
| `src/lib/scanner/projectDirectories.test.ts` | 101 | owned |
| `src/lib/scanner/roots.claudeTasks.test.ts` | 55, 91 | owned |
| `src/lib/selfUpdate/actions.test.ts` | 218, 315 | owned |
| `src/lib/selfUpdate/pid.test.ts` | 68 | owned |
| `src/lib/selfUpdate/quietDeadHosts.test.ts` | 48, 327, 346, 393, 494, 571, 606, 629, 650, 684, 746, 762, 812, 847, 903, 976, 1016, 1052, 1090, 1116, 1141, 1194, 1276, 1289 | owned |
| `src/lib/selfUpdate/snapshotIdentity.test.ts` | 34 | owned |
| `src/lib/selfUpdate/workEvidence.test.ts` | 544, 620; synchronous Git and mkdir | owned; HTTP clients retain Bun handles and existing finally cleanup; the runner contains cancellation and detached descendants |
| `src/lib/session/titleStore.interprocess.test.ts` | 32 | owned |
| `src/lib/state/buildPhaseGuard.test.ts` | 133 | owned |
| `src/lib/state/durability.test.ts` | 60, 69, 366, 423 | owned |
| `src/lib/state/diskPressure.test.ts` | 420, 544; forwarded synchronous namespace-reader probes | owned; reader handles and exit promises are retained, parallel fixture children stay in the owning service |
| `src/lib/state/hotStateStores.sqlite.test.ts` | 41, 118, 235, 284, 367, 444, 808, 862, 870 | owned |
| `src/lib/state/stateLeaseRecovery.test.ts` | 168 | owned |
| `src/lib/tasks/store.sqlite.test.ts` | 65 | owned |
| `src/lib/telegram/connector.test.ts` | 241, 609 | owned |
| `src/lib/telemetry/sender.test.ts` | 67, 96, 119, 158, 235, 239 | owned |
| `src/lib/tempSweep.test.ts` | 100, 101, 102, 213 | owned |
| `src/lib/toolCacheRetention.test.ts` | 58 | owned; the restarted prune process's original handle is read and its exit awaited in each iteration |
| `src/lib/testing/fixtureProcess.test.ts` | Node spawn and private-namespace spawnSync | owned; original-handle, start/boot, real PID reuse, descendant and stalled-report regressions preserve same-argv bystanders within three/seven-second deadlines |
| `src/lib/testing/testChildren.test.ts` | 11, 12, 13, 42, 44 | owned |
| `src/lib/testing/testHomeIsolation.test.ts` | 48; synchronous launches at 149 | owned; preload records original handles, supervisor TERM/KILL cases await child shutdown, and synchronous isolated runners are awaited |
| `src/lib/viewerWorkerLifecycle.test.ts` | 44, 66 | owned |
| `src/runtime-host/deploymentProxy.test.ts` | 74, 510, 591 (`promisify(execFile)`) | owned; preload records before spawn returns, promises are awaited, curl has 3/5-second per-transfer bounds and the runner contains cancellation |
| `src/runtime-host/hostRehearsalRun.ts` | 173, 489 | contained helper; shared runtime-host rehearsal starts original handles immediately, bounds readiness/exercise/shutdown, and runs inside the verification service |
| `src/runtime-host/hostRollback.test.ts` | 253, 279 | owned |
| `src/runtime-host/journal.test.ts` | 2201, 2306, 2371, 3957 | owned |
| `src/runtime-host/journalStartup.test.ts` | 78 | owned; preload records the original Bun handle before return, the interrupted backfill child deliberately signals itself and its exit is awaited inside the private runner service |
| `src/runtime-host/journalVacuum.test.ts` | 126, 240 | owned. The test stops the bundled host and the simulated parent through their Bun handles and awaits exit. It observes the worker by process identity while SQLite is locked. The runner contains descendants. Synchronous builds and probes at 82, 173 and 221 have timeouts. |
| `src/runtime-host/mcpProbeStdioTransport.ts` | 70 | contained helper |
| `src/runtime-host/mcpRuntimeRelease.test.ts` | 78, 120, 175, 280, 318 | owned |
| `src/runtime-host/runtimeHostFence.test.ts` | 60, 115, 124 | owned |
| `src/runtime-host/runtimeHostStartup.test.ts` | 176 | owned |
| `src/runtime-host/runtimeHostSuccession.process.test.ts` | 36 | owned; original host handles are retained before readiness, finally cleanup awaits TERM with three-second KILL escalation, and the private runner service contains interrupted succession |
| `test-preload.ts` | 46, 66; forwarded Node spawn at 151 | contained helper; startup-home and admission re-entry use the owned runner with the supervisor identity, and exits are awaited before temporary-root cleanup |
| `bin/cli.loginService.integration.test.ts` | 18 | owned |
| `bin/cli.selfUpdate.deadline.integration.test.ts` | 47, 61, 96, 135, 147, 193, 339, 534 | owned |
| `bin/cli.selfUpdate.terminal.integration.test.ts` | 113, 117, 142, 153, 201, 230, 311, 330, 339, 417, 454, 565, 568, 577, 620, 828, 847, 926, 999, 1037, 1154, 1209 | owned |
| `bin/cli.selfUpdate.webRestart.integration.test.ts` | 497 | owned |
| `bin/doctor.test.ts` | 65, 363, 431 | owned |
| `bin/forge-app-connect.test.ts` | 104, 115, 121, 128 | owned |
| `bin/helper-lease-windows.test.ts` | 71 | owned |
| `bin/launcher-adoption.test.ts` | 16, 26 | owned |
| `bin/launcher-relaunch.children.test.ts` | 68, 127 | owned |
| `bin/launcher-rollback-guard.test.ts` | 11, 23, 25, 49 | owned |
| `bin/login-service.test.ts` | 775 | owned |
| `bin/runtime-host-readiness.test.ts` | 152, 306 | owned |
| `bin/stop-all.test.ts` | 77, 129 | owned |
| `bin/telegram-connector-retire.test.ts` | 21, 27, 55 | owned |
| `bin/viewer-helpers-retire.test.ts` | 53, 158, 207, 239 | owned |
| `scripts/capture-mobile-v2.test.ts` | 49, 72, 95 | owned |
| `scripts/check-admission.test.ts` | 17, 123, 138, 259, 305, 350, 413, 452, 453, 456, 537, 568, 575 | owned |
| `scripts/check-legacy-admission.test.ts` | 67 | owned |
| `scripts/check-publication-admission.test.ts` | 24 | owned |
| `scripts/check-source.test.ts` | 52, 100, 183, 220, 273 | owned |
| `scripts/check-worker-broker.test.ts` | 42, 43, 101, 186, 227, 261, 291, 316, 318, 330, 344, 345, 355, 366, 368, 386, 387, 402, 419 | owned |
| `scripts/ci-test.test.ts` | 17, 56 | owned |
| `scripts/cloud-checks.test.ts` | 1071 | owned |
| `scripts/compiler-admission.fixture.ts` | 59, 63 | contained helper |
| `scripts/cpu-admission-lock.test.ts` | 61, 96, 220, 357, 361, 394, 427, 462, 488 | owned |
| `scripts/gate-completion.native.test.ts` | 106 | owned |
| `scripts/gate-fixture-admission.test.ts` | 22, 46 | owned |
| `scripts/gate-plan.test.ts` | 534 | owned |
| `scripts/gate-runner/load.test.ts` | 105 | owned |
| `scripts/gate-runner/remoteLifecycle.test.ts` | 57, 119, 169 | owned |
| `scripts/gate-runner/remoteScanReuse.test.ts` | 26 | owned |
| `scripts/gate-runner/remoteScanStop.test.ts` | 52 | owned |
| `scripts/gate-runner/remoteShip.test.ts` | 42 | owned |
| `scripts/gate-slot.fifoPublication.fixture.ts` | 221, 280 | contained helper |
| `scripts/gate-slot.queue.test.ts` | 602, 695, 782 | owned |
| `scripts/gate-tasks.integration.test.ts` | 36 | owned |
| `scripts/gate-wait.test.ts` | 165, 191, 219, 410, 425 | owned |
| `scripts/gateSandboxRecords.test.ts` | 43, 74, 99, 132 | owned |
| `scripts/local-gate-tests.cpuQueue.test.ts` | 149, 161, 176 | owned |
| `scripts/local-gate-tests.fixture.ts` | 71 | contained helper |
| `scripts/local-gate.checkpoints.hook.test.ts` | 117 | owned |
| `scripts/local-gate.groups.test.ts` | 203, 246, 346, 388 | owned |
| `scripts/local-gate.hooks.test.ts` | 233, 260, 365, 387 | owned |
| `scripts/mac-app/manifest.test.ts` | 364, 437 | owned |
| `scripts/memory-weekly-metrics.test.ts` | 58 | owned |
| `scripts/dg-run-step.test.ts` | 27, 53, 99, 102 | owned. The transport records its PID and start ticks before readiness. The fixture checks that identity before signalling it. |
| `scripts/merge-batch.recording.test.ts` | 109 | owned |
| `scripts/owned-runner.cleanup.test.ts` | 10, 59 | owned |
| `scripts/owned-runner.environment.test.ts` | 47 | owned |
| `scripts/owned-runner.fallback.test.ts` | 29, 43, 47 | owned |
| `scripts/owned-runner.integration.fixture.ts` | 129, 131, 137 | contained helper |
| `scripts/owned-runner.portable.test.ts` | 25, 49, 67, 120, 142, 173 | owned |
| `scripts/owned-runner.watchdog.test.ts` | 57 | owned |
| `scripts/privacy-fingerprint-cache.test.ts` | 13, 44 | owned |
| `scripts/privacy-large-file.test.ts` | 62 | owned |
| `scripts/publicationHook.fixture.ts` | 145 | contained helper |
| `scripts/registry-archive-retirement.test.ts` | 30 | owned |
| `scripts/role-selection-eval.test.ts` | 94 | owned |
| `scripts/sqlite-observer.test.ts` | 15 | owned |
| `scripts/stage-checkout.test.ts` | 18, 96, 118, 190, 207, 230, 291, 314, 333 | owned |
| `scripts/test-child-guardian.test.ts` | 31, 79, 109, 113, 128, 148, 163, 166, 183, 208, 210, 223, 229, 250, 261 | owned |
| `src/app/api/accounts/claude/route.test.ts` | 790 | owned |
| `src/app/api/artifact/frame/[...rest]/route.test.ts` | 304 | owned |
| `src/app/api/conversation-host/antigravity.e2e.test.ts` | 115, 366 | owned |
| `src/app/api/proc/route.test.ts` | 14 | owned |
| `src/app/api/resources/worktrees/route.test.ts` | 33 | owned |
| `src/app/api/spawn/antigravity.e2e.test.ts` | 226 | owned |
| `src/app/api/tts/backend/route.wait.test.ts` | 19, 211 | owned |
| `src/components/feed/codexHistory.parse.test.ts` | 45 | owned |
| `src/instrumentation.fence.test.ts` | 174 | owned |
| `src/lib/accounts/claudeLogin.entryPoints.test.ts` | 45, 66 | owned |
| `src/lib/accounts/claudeLogin.test.ts` | 20, 46, 63, 85, 325, 449, 461 | owned |
| `src/lib/accounts/codexRuntime.test.ts` | 135 | owned |
| `src/lib/accounts/migration/controller.cycleBudget.test.ts` | 118 | owned |
| `src/lib/accounts/migration/coordinator.budget.test.ts` | 199, 258 | owned |
| `src/lib/accounts/migration/coordinator.writerWait.test.ts` | 111 | owned |
| `src/lib/accounts/removal.writerWait.test.ts` | 30, 156 | owned |
| `src/lib/accounts/subscriptionApiConsent.test.ts` | 45 | owned |
| `src/lib/activity/pull.test.ts` | 220 | owned |
| `src/lib/activity/taskLimitSpend.test.ts` | 173 | owned |
| `src/lib/activity/tokenIngest.test.ts` | 63, 102, 125, 145, 201, 225 | owned |
| `src/lib/activity/tokenReport.test.ts` | 237, 375 | owned |
| `src/lib/agent/claudeHeadless.test.ts` | 80, 92 | owned |
| `src/lib/agent/headless.test.ts` | 217 | owned |
| `src/lib/agent/operatorAuthority.test.ts` | 213, 349 | owned |
| `src/lib/agent/operatorQuestionPolicy.native.test.ts` | 55 | owned |
| `src/lib/agent/processCleanupPolicy.native.test.ts` | 17, 54 | owned |
| `src/lib/agent/processCleanupPolicy.test.ts` | 112, 140, 150, 154, 173 | owned |
| `src/lib/agent/registry.deliveryCompaction.test.ts` | 116 | owned |
| `src/lib/agent/registry.migrationStop.incident.fixture.ts` | 41 | contained helper |
| `src/lib/agent/registry.open.test.ts` | 9 | owned |
| `src/lib/agent/registry.spawnAdmission.fixture.ts` | 34 | contained helper |
| `src/lib/agent/registry.spawnAdmission.test.ts` | 23, 52 | owned |
| `src/lib/agent/registryArchiveRetirement.test.ts` | 41 | owned |
| `src/lib/agent/setupTreeProof.test.ts` | 121, 159, 204 | owned |
| `src/lib/agent/spawnCommand.cleaner.test.ts` | 157, 537 | owned |
| `src/lib/agent/spawnCommand.registryLock.test.ts` | 16 | owned |
| `src/lib/agent/sqliteRegistryStore.history.test.ts` | 809 | owned |
| `src/lib/agent/sqliteRegistryStore.keyedWrites.test.ts` | 289 | owned |
| `src/lib/agent/sqliteRegistryStore.readOnlyView.test.ts` | 373 | owned |
| `src/lib/agentInstall/job.test.ts` | 91, 378 | owned |
| `src/lib/agentState/restart.fixture.ts` | 38 | contained helper |
| `src/lib/agentState/restart.test.ts` | 30 | owned |
| `src/lib/attention/finishedWorkCleanup.test.ts` | 51, 97 | owned |
| `src/lib/attention/service.test.ts` | 631 | owned |
| `src/lib/blockingWaits.test.ts` | 149 | owned |
| `src/lib/cleaner/diskController.test.ts` | 52, 74, 108, 145, 193, 235, 328 | owned |
| `src/lib/cleaner/run.test.ts` | 59, 69 | owned |
| `src/lib/codexUpdate/request.test.ts` | 38 | owned |
| `src/lib/codexUpdate/scheduler.test.ts` | 171, 180 | owned |
| `src/lib/codexUpdate/update.test.ts` | 84, 113, 150, 196, 396, 419, 454, 465, 492 | owned |
| `src/lib/composerUploads.test.ts` | 132 | owned |
| `src/lib/conversation/deliverability.test.ts` | 21 | owned |
| `src/lib/cooperative.test.ts` | 187 | owned |
| `src/lib/dockerCacheRetention.test.ts` | 41, 68, 77 | owned |
| `src/lib/done/media.test.ts` | 34 | owned |
| `src/lib/done/project.test.ts` | 177, 239 | owned |
| `src/lib/done/source.test.ts` | 23, 48 | owned |
| `src/lib/externalRelay/actionFinality.test.ts` | 190 | owned |
| `src/lib/externalRelay/actionOutcome.test.ts` | 15, 110 | owned |
| `src/lib/externalRelay/cloneCapabilities.test.ts` | 127 | owned |
| `src/lib/externalRelay/cloneDirectory.test.ts` | 172 | owned |
| `src/lib/externalRelay/cloneSend.test.ts` | 244 | owned |
| `src/lib/externalRelay/cloud.test.ts` | 151, 832, 834 | owned |
| `src/lib/externalRelay/conversations.test.ts` | 425 | owned |
| `src/lib/externalRelay/dmTask.test.ts` | 322, 516 | owned |
| `src/lib/externalRelay/httpDiagnostics.test.ts` | 35 | owned |
| `src/lib/externalRelay/leaseRecovery.test.ts` | 50, 71 | owned |
| `src/lib/externalRelay/mediaInput.test.ts` | 437, 751 | owned |
| `src/lib/externalRelay/ownerAnswer.render.test.ts` | 21 | owned |
| `src/lib/externalRelay/ownerAnswer.test.ts` | 49 | owned |
| `src/lib/externalRelay/ownerContinuation.test.ts` | 162, 284, 316, 419 | owned |
| `src/lib/externalRelay/ownerEnvelope.test.ts` | 324 | owned |
| `src/lib/externalRelay/ownerLateDelivery.test.ts` | 170 | owned |
| `src/lib/externalRelay/ownerLifecycle.test.ts` | 338, 435, 908 | owned |
| `src/lib/externalRelay/ownerMedia.test.ts` | 573 | owned |
| `src/lib/externalRelay/ownerOutboundContext.test.ts` | 150, 196 | owned |
| `src/lib/externalRelay/ownerReply.native.test.ts` | 103 | owned |
| `src/lib/externalRelay/ownerServiceTools.test.ts` | 325 | owned |
| `src/lib/externalRelay/ownerStop.test.ts` | 72, 127, 348, 375 | owned |
| `src/lib/externalRelay/ownerTier.test.ts` | 1243 | owned |
| `src/lib/externalRelay/poller.observation.test.ts` | 27 | owned |
| `src/lib/externalRelay/relayLeaseTransport.observation.test.ts` | 12 | owned |
| `src/lib/externalRelay/requestWindow.test.ts` | 228, 372 | owned |
| `src/lib/externalRelay/runner.contention.test.ts` | 241 | owned |
| `src/lib/externalRelay/runner.test.ts` | 3735 | owned |
| `src/lib/forge/appConnect.test.ts` | 124, 232, 640, 737 | owned |
| `src/lib/forge/autoMergeStore.test.ts` | 233, 793, 1020, 1099, 1792, 1868, 1940, 1981, 2056, 2129, 2306 | owned |
| `src/lib/forge/autoRefresh.test.ts` | 329, 351, 470, 1208, 1214, 1902, 2131, 2163, 2436, 2454, 2685, 3166 | owned |
| `src/lib/forge/issueDelivery.app.test.ts` | 213 | owned |
| `src/lib/forge/issueDeliveryStore.test.ts` | 98 | owned |
| `src/lib/forge/sweep.test.ts` | 153 | owned |
| `src/lib/helperLease.test.ts` | 83, 313, 415, 436 | owned |
| `src/lib/lifecycle/digest.persistence.test.ts` | 43 | owned |
| `src/lib/lifecycle/liveness.projects.test.ts` | 401 | owned |
| `src/lib/limits/antigravity.slice4.e2e.test.ts` | 106 | owned |
| `src/lib/limitsHistoryStore.test.ts` | 131 | owned |
| `src/lib/links/taskFeed.test.ts` | 99, 163 | owned |
| `src/lib/links/telegramPublication.test.ts` | 271 | owned |
| `src/lib/loopHeapSignals.test.ts` | 161 | owned |
| `src/lib/loopOpening.test.ts` | 312 | owned |
| `src/lib/loopProfiler.test.ts` | 314 | owned |
| `src/lib/loopProfilerServing.recovery.test.ts` | 65, 178 | owned |
| `src/lib/loopProfilerSupervisor.test.ts` | 39 | owned |
| `src/lib/loopWatchdog.test.ts` | 14 | owned |
| `src/lib/maintenance/backgroundPriority.test.ts` | 121, 150, 178, 219 | owned |
| `src/lib/maintenance/passLedger.test.ts` | 91 | owned |
| `src/lib/maintenance/processUsage.test.ts` | 11 | owned |
| `src/lib/maintenance/storageRetention.test.ts` | 308, 363 | owned; each restarted retention run's original handle is read to its end and its exit awaited before the assertions |
| `src/lib/mcp/agentBrowserAccess.integration.test.ts` | 200 | owned |
| `src/lib/mcp/agentFleet.binding.test.ts` | 135 | owned |
| `src/lib/mcp/bindings.deploy.replay.test.ts` | 83, 92 | owned |
| `src/lib/mcp/bindings.deploy.test.ts` | 431 | owned |
| `src/lib/mcp/bridgeReportDelivery.integration.test.ts` | 496 | owned |
| `src/lib/mcp/callRecovery.http.test.ts` | 91 | owned |
| `src/lib/mcp/callerIdentification.test.ts` | 72, 212 | owned |
| `src/lib/mcp/callerResolution.test.ts` | 806 | owned |
| `src/lib/mcp/curateRules.test.ts` | 312, 371, 398, 701 | owned |
| `src/lib/mcp/deployerGrant.integration.test.ts` | 197 | owned |
| `src/lib/mcp/formWithdrawal.test.ts` | 140 | owned |
| `src/lib/mcp/http.test.ts` | 304, 401, 423, 486 | owned |
| `src/lib/mcp/httpAccess.test.ts` | 174 | owned |
| `src/lib/mcp/inputLimits.test.ts` | 303 | owned |
| `src/lib/mcp/interruptedCall.test.ts` | 47, 233, 358 | owned |
| `src/lib/mcp/linkedSeatTools.test.ts` | 456, 606 | owned |
| `src/lib/mcp/modelInput.native.test.ts` | 100 | owned |
| `src/lib/mcp/pageCursors.test.ts` | 67 | owned |
| `src/lib/mcp/prototypeAcknowledgement.integration.test.ts` | 271 | owned |
| `src/lib/mcp/receiptsStartup.test.ts` | 27, 181 | owned |
| `src/lib/mcp/relaunch.integration.test.ts` | 27 | owned |
| `src/lib/mcp/relayClones.integration.test.ts` | 421, 532 | owned |
| `src/lib/mcp/relayServiceTools.test.ts` | 282 | owned |
| `src/lib/mcp/reportAndLessonAdmission.integration.test.ts` | 148 | owned |
| `src/lib/mcp/retryStageLaunch.integration.test.ts` | 262 | owned |
| `src/lib/mcp/spawnProtocol.integration.test.ts` | 308 | owned |
| `src/lib/memory/curation/cleanup.test.ts` | 54 | owned |
| `src/lib/memory/curation/curation.test.ts` | 460, 837, 1752, 1861, 1874, 1897, 2003, 2204, 2215, 2230, 2267, 2295, 2396, 2471, 2534, 2590, 2608 | owned |
| `src/lib/memory/curation/curator.eval.test.ts` | 101 | owned |
| `src/lib/memory/curation/decisionEvidence.test.ts` | 398, 427, 532, 594, 666 | owned |
| `src/lib/memory/curation/import.test.ts` | 298 | owned |
| `src/lib/memory/deliveryEvidence.test.ts` | 51 | owned |
| `src/lib/memory/deliveryLedger.test.ts` | 23, 200 | owned |
| `src/lib/memory/hook.credentials.test.ts` | 36, 47, 55, 74, 100 | owned |
| `src/lib/memory/hook.migration.test.ts` | 123 | owned |
| `src/lib/memory/hook.native.test.ts` | 54 | owned |
| `src/lib/memory/importLifecycle.test.ts` | 76, 113, 295, 353 | owned |
| `src/lib/memory/importSync.test.ts` | 230, 336 | owned |
| `src/lib/memory/importWriter.test.ts` | 59 | owned |
| `src/lib/memory/localProfile/remote.test.ts` | 21 | owned |
| `src/lib/memory/localProfile/service.test.ts` | 292 | owned |
| `src/lib/memory/privacy.test.ts` | 432 | owned |
| `src/lib/memory/privacyCorrelation.test.ts` | 234 | owned |
| `src/lib/memory/privacyRetry.test.ts` | 170, 283 | owned |
| `src/lib/memory/roleSelect.test.ts` | 129, 362 | owned |
| `src/lib/memory/roleSelection.test.ts` | 104, 114 | owned |
| `src/lib/memory/roleSelectionProvider.test.ts` | 62 | owned |
| `src/lib/memory/roleStore.privacyRevision.test.ts` | 45, 133, 177 | owned |
| `src/lib/memory/roleStore.test.ts` | 22 | owned |
| `src/lib/memory/roleView.test.ts` | 268 | owned |
| `src/lib/memory/source.test.ts` | 85 | owned |
| `src/lib/memory/swarm.test.ts` | 61 | owned |
| `src/lib/monitor/seatQuotaRecovery.test.ts` | 384, 399, 476, 496, 526 | owned |
| `src/lib/monitor/seatTick.test.ts` | 259, 2751 | owned |
| `src/lib/monitor/seatTickAccounting.test.ts` | 66 | owned |
| `src/lib/monitor/seatTickController.agenda.test.ts` | 273, 2466 | owned |
| `src/lib/monitor/seatTickController.fixture.ts` | 660, 727, 998, 1327 | contained helper |
| `src/lib/monitor/seatTickController.idleDelivery.test.ts` | 58 | owned |
| `src/lib/monitor/seatTickController.scheduling.test.ts` | 172, 329, 342, 348, 376, 397 | owned |
| `src/lib/monitor/seatTickController.stoppedLanes.test.ts` | 166 | owned |
| `src/lib/monitor/seatTickReports.test.ts` | 582 | owned |
| `src/lib/monitor/seatTickSettings.test.ts` | 127 | owned |
| `src/lib/monitor/turbo.test.ts` | 90, 186 | owned |
| `src/lib/openaiServices/decisions.test.ts` | 272 | owned |
| `src/lib/openaiServices/policy.test.ts` | 79 | owned |
| `src/lib/operator/workerLimit.test.ts` | 86 | owned |
| `src/lib/orchestrator/nativeRelayHandoff.test.ts` | 100 | owned |
| `src/lib/orchestrator/ownerRelay.test.ts` | 270 | owned |
| `src/lib/orchestrator/seatChannel.test.ts` | 265, 400, 801, 856 | owned |
| `src/lib/pipelines/accountingReport.test.ts` | 75 | owned |
| `src/lib/pipelines/controller.test.ts` | 612 | owned |
| `src/lib/pipelines/engine.capacity.test.ts` | 262 | owned |
| `src/lib/pipelines/engine.claudeLimit.test.ts` | 146 | owned |
| `src/lib/pipelines/engine.cloud.lifecycle.test.ts` | 372 | owned |
| `src/lib/pipelines/engine.cloud.test.ts` | 358, 359, 575, 576 | owned |
| `src/lib/pipelines/engine.controllerPass.coldProvisioning.test.ts` | 256, 400, 612 | owned |
| `src/lib/pipelines/engine.controllerPass.test.ts` | 2266, 2462 | owned |
| `src/lib/pipelines/engine.fencedMessage.test.ts` | 144, 241, 394, 690 | owned |
| `src/lib/pipelines/engine.fixture.ts` | 133, 222, 228, 229, 1717, 1955, 2291 | contained helper |
| `src/lib/pipelines/engine.launchLease.test.ts` | 32 | owned |
| `src/lib/pipelines/engine.proactive.part2.test.ts` | 80 | owned |
| `src/lib/pipelines/engine.proactive.test.ts` | 360 | owned |
| `src/lib/pipelines/engine.proactive.workerCapacity.test.ts` | 106, 165 | owned |
| `src/lib/pipelines/engine.provisioning.test.ts` | 240, 242, 2211 | owned |
| `src/lib/pipelines/engine.recoveredPending.test.ts` | 401, 450, 654 | owned |
| `src/lib/pipelines/engine.recovery.part2.test.ts` | 512, 602, 945, 1017, 1134, 1250 | owned |
| `src/lib/pipelines/engine.recovery.test.ts` | 247 | owned |
| `src/lib/pipelines/engine.roleMemoryDispatch.custody.test.ts` | 112 | owned |
| `src/lib/pipelines/engine.roleMemoryDispatch.fixture.ts` | 32, 123 | contained helper |
| `src/lib/pipelines/engine.rolePrivacyEffects.fixture.ts` | 66, 251, 440, 525 | contained helper |
| `src/lib/pipelines/engine.routing.test.ts` | 112, 210, 255, 395, 425, 544, 1984, 1986 | owned |
| `src/lib/pipelines/engine.settlement.test.ts` | 307 | owned |
| `src/lib/pipelines/engine.spawnRetry.test.ts` | 100, 172, 400, 661, 823, 883, 1026, 1226 | owned |
| `src/lib/pipelines/engine.spawnSilence.test.ts` | 292 | owned |
| `src/lib/pipelines/engine.suspendedRetry.test.ts` | 239 | owned |
| `src/lib/pipelines/fixtures/cloudDeadline.ts` | 34 | contained helper |
| `src/lib/pipelines/fixtures/generationCloseHost.ts` | 64, 77 | contained helper |
| `src/lib/pipelines/fixtures/lockedDependencies.ts` | 56 | contained helper |
| `src/lib/pipelines/fixtures/ownedStageControl.ts` | 26 | contained helper |
| `src/lib/pipelines/fixtures/ownedStageControlRestart.ts` | 50 | contained helper |
| `src/lib/pipelines/fixtures/provisionControllerProcess.ts` | 158 | contained helper |
| `src/lib/pipelines/fixtures/provisioningJob.fixture.ts` | 21 | contained helper |
| `src/lib/pipelines/fromConversation.test.ts` | 97 | owned |
| `src/lib/pipelines/legacyReviewConversion.test.ts` | 345 | owned |
| `src/lib/pipelines/prototypeCriticSkip.test.ts` | 106 | owned |
| `src/lib/pipelines/providerRecovery.test.ts` | 228, 522, 603 | owned |
| `src/lib/pipelines/provisionPrivateDependencies.test.ts` | 150 | owned |
| `src/lib/pipelines/provisioningJob.checkoutCustody.integration.test.ts` | 101, 129, 163, 181 | owned |
| `src/lib/pipelines/provisioningJob.integration.test.ts` | 383, 611, 762, 964, 1108 | owned |
| `src/lib/pipelines/provisioningJob.recovery.integration.test.ts` | 57, 544, 584, 696, 809, 964, 1125, 1217, 1236, 1375, 1426 | owned |
| `src/lib/pipelines/publicationRepairRecovery.test.ts` | 222 | owned |
| `src/lib/pipelines/publicationWatchdog.test.ts` | 19 | owned |
| `src/lib/pipelines/releaseTagPolicy.test.ts` | 151, 718 | owned |
| `src/lib/pipelines/repositoryInitialization.test.ts` | 330, 379, 397, 440, 441 | owned |
| `src/lib/pipelines/retirementEvidence.test.ts` | 227 | owned |
| `src/lib/pipelines/runtimeSwitch.test.ts` | 336, 581, 603 | owned |
| `src/lib/pipelines/setupExecution.test.ts` | 87, 239 | owned |
| `src/lib/pipelines/spawnAdmissionAudit.test.ts` | 19, 634 | owned |
| `src/lib/pipelines/spawnCustodyRecovery.test.ts` | 108, 152, 153, 609, 627, 723, 732, 733, 1178 | owned |
| `src/lib/pipelines/stageAttemptPush.fixture.ts` | 105 | contained helper |
| `src/lib/pipelines/stageAttemptPush.test.ts` | 207 | owned |
| `src/lib/pipelines/stageInputRetry.test.ts` | 226, 289 | owned |
| `src/lib/pipelines/stagePullRequest.refresh.test.ts` | 531 | owned |
| `src/lib/pipelines/startupResponsiveness.test.ts` | 380, 819, 868, 998, 1002, 1026, 1090 | owned |
| `src/lib/pipelines/store.cooperativeFreeze.test.ts` | 52 | owned |
| `src/lib/pipelines/testGuidance.test.ts` | 76, 97 | owned |
| `src/lib/pipelines/unconfirmedHosts.test.ts` | 132, 217, 284, 478, 804, 824, 836, 878, 988, 1014 | owned |
| `src/lib/pipelines/worktreeDependencies.test.ts` | 71, 1197, 1502 | owned |
| `src/lib/pipelines/worktreeDrilldown.test.ts` | 49 | owned |
| `src/lib/pipelines/worktreeSweepWorker.test.ts` | 202, 225, 328, 346, 354, 911, 1021 | owned |
| `src/lib/processAttribution.test.ts` | 13, 18, 20, 26, 27, 44, 46, 50, 53, 55, 70, 103 | owned |
| `src/lib/projects/claudeCloudTasks.test.ts` | 31 | owned |
| `src/lib/projects/codexCloudEnvironments.fixture.ts` | 22 | contained helper |
| `src/lib/projects/codexCloudEnvironments.recovery.test.ts` | 185 | owned |
| `src/lib/projects/codexCloudEnvironments.test.ts` | 89, 107 | owned |
| `src/lib/projects/createByName.test.ts` | 301 | owned |
| `src/lib/projects/shortIds.test.ts` | 15 | owned |
| `src/lib/prototypeReview/answerDelivery.integration.test.ts` | 197 | owned |
| `src/lib/prototypeReview/answerDelivery.test.ts` | 91, 294, 411, 671 | owned |
| `src/lib/prototypeReview/formDeadlineClock.process.test.ts` | 30 | owned |
| `src/lib/prototypeReview/formDeadlines.test.ts` | 678 | owned |
| `src/lib/prototypeReview/mcpReceipts.test.ts` | 434 | owned |
| `src/lib/push.test.ts` | 109, 170, 303 | owned |
| `src/lib/recordedChecks/capacity.test.ts` | 35 | owned |
| `src/lib/recordedChecks/commandTiming.test.ts` | 7, 17, 40, 48 | owned |
| `src/lib/recordedChecks/lifecycle.integration.test.ts` | 138, 230 | owned |
| `src/lib/recordedChecks/timing.test.ts` | 32 | owned |
| `src/lib/release/production.lifecycle.test.ts` | 270, 688, 763 | owned |
| `src/lib/release/production.test.ts` | 33, 192 | owned |
| `src/lib/release/run.test.ts` | 339, 581, 840 | owned |
| `src/lib/release/tools.test.ts` | 25 | owned |
| `src/lib/reviewHistory/redaction.test.ts` | 26 | owned |
| `src/lib/runtime/accountCreditGuard.reseat.test.ts` | 92 | owned |
| `src/lib/runtime/accountCreditGuard.test.ts` | 169 | owned |
| `src/lib/runtime/accountCreditGuard.tick.test.ts` | 141, 159 | owned |
| `src/lib/runtime/agentEnvironment.test.ts` | 72 | owned |
| `src/lib/runtime/agentMemorySettings.test.ts` | 43 | owned |
| `src/lib/runtime/agentScope.test.ts` | 31, 433 | owned |
| `src/lib/runtime/agentSignalSandbox.integration.test.ts` | 67, 191, 248, 293, 353, 415, 437, 468, 469, 507, 561 | owned |
| `src/lib/runtime/agentSignalSandbox.native.test.ts` | 101, 212, 301 | owned |
| `src/lib/runtime/agentSignalSandbox.performance.test.ts` | 20, 136, 173 | owned |
| `src/lib/runtime/agentSignalSandbox.test.ts` | 31, 917, 924 | owned |
| `src/lib/runtime/attemptCopyDiscovery.test.ts` | 13 | owned |
| `src/lib/runtime/attemptTempFilesystem.permissions.test.ts` | 12 | owned |
| `src/lib/runtime/attemptTempFilesystem.test.ts` | 22, 711, 1297 | owned |
| `src/lib/runtime/attemptTempOverCap.test.ts` | 317, 340 | owned |
| `src/lib/runtime/attemptTempProduction.backfill.test.ts` | 335, 461, 512 | owned |
| `src/lib/runtime/attemptTempProduction.test.ts` | 128, 200, 232, 360, 382, 661, 1190, 1261, 1303, 1748, 2303, 2429, 2561 | owned |
| `src/lib/runtime/attemptTempRetention.permissions.test.ts` | 339 | owned |
| `src/lib/runtime/attemptTempRetention.pressure.test.ts` | 51, 111, 155 | owned |
| `src/lib/runtime/attemptTempRetention.pressurePass.test.ts` | 281 | owned |
| `src/lib/runtime/attemptTempRetention.removalFences.test.ts` | 477, 545 | owned |
| `src/lib/runtime/attemptTempRetention.safety.test.ts` | 61, 109 | owned |
| `src/lib/runtime/attemptTempRetention.test.ts` | 463, 633, 729, 1480, 1606, 1747, 1846, 1907, 1930, 1956 | owned |
| `src/lib/runtime/attemptTiming.test.ts` | 39 | owned |
| `src/lib/runtime/claudeStreamBrokerHost.nativeQueue.test.ts` | 317, 408, 582, 1117, 1646, 1792 | owned |
| `src/lib/runtime/claudeSuccession.test.ts` | 55, 94 | owned |
| `src/lib/runtime/client.connection.test.ts` | 159 | owned |
| `src/lib/runtime/codexAppServerHost.callbacks.test.ts` | 277, 281, 340, 342 | owned |
| `src/lib/runtime/codexAppServerHost.gateCheck.test.ts` | 42, 44, 212, 216 | owned |
| `src/lib/runtime/codexAppServerHost.mcpRecovery.test.ts` | 216, 235 | owned |
| `src/lib/runtime/codexSocketTransport.fixture.ts` | 21 | contained helper |
| `src/lib/runtime/codexSocketTransport.native.test.ts` | 14, 47, 86, 176, 232 | owned |
| `src/lib/runtime/cpuAdmission.test.ts` | 326, 344, 647, 758, 825, 1020, 1383 | owned |
| `src/lib/runtime/cpuAdmissionScope.test.ts` | 42 | owned |
| `src/lib/runtime/deliveryLongTurn.native.test.ts` | 82 | owned |
| `src/lib/runtime/deliveryProgress.test.ts` | 797, 1111 | owned |
| `src/lib/runtime/fixtures/claudeBackgroundSuccessionChild.ts` | 39 | contained helper |
| `src/lib/runtime/fixtures/claudeNativeAdmission.ts` | 12, 33 | contained helper |
| `src/lib/runtime/fixtures/claudeNativeRuntime.ts` | 33, 122 | contained helper |
| `src/lib/runtime/fixtures/claudeSuccession.ts` | 20 | contained helper |
| `src/lib/runtime/fixtures/codexCallbackProcess.ts` | 215 | contained helper |
| `src/lib/runtime/fixtures/orphanWriterTree.ts` | 48 | contained helper |
| `src/lib/runtime/fixtures/startupRollout.ts` | 106 | contained helper |
| `src/lib/runtime/hostExit.test.ts` | 45, 132, 165, 344, 345, 368, 413, 434, 481 | owned |
| `src/lib/runtime/nativeQueueRuntime.test.ts` | 1153 | owned |
| `src/lib/runtime/orphanedHost.test.ts` | 21 | owned |
| `src/lib/runtime/orphanedHostRecovery.test.ts` | 34, 63 | owned |
| `src/lib/runtime/publicationLaunch.test.ts` | 28, 33 | owned |
| `src/lib/runtime/registryTerminationDecision.test.ts` | 41 | owned |
| `src/lib/runtime/retiredSeatOperation.lifecycle.test.ts` | 20 | owned |
| `src/lib/runtime/reviewImageQuarantineRecovery.test.ts` | 16 | owned |
| `src/lib/runtime/sendSettlement.extended.test.ts` | 1861, 2000, 2102, 2222, 2391, 2986 | owned |
| `src/lib/runtime/sendSettlement.persistedAlarms.test.ts` | 533 | owned |
| `src/lib/runtime/sendSettlement.warningRecovery.test.ts` | 494 | owned |
| `src/lib/runtime/servicePriority.test.ts` | 11 | owned |
| `src/lib/runtime/startup.adoptionMemory.test.ts` | 92 | owned |
| `src/lib/runtime/startup.interruptionAdmission.fixture.ts` | 41 | contained helper |
| `src/lib/runtime/startup.orphanAlarm.test.ts` | 38, 433 | owned |
| `src/lib/runtime/startup.quarantine.test.ts` | 751 | owned |
| `src/lib/runtime/startupHistory.integration.test.ts` | 62 | owned |
| `src/lib/runtime/startupIdleHosts.test.ts` | 7 | owned |
| `src/lib/runtime/startupRecipient.fixture.ts` | 259, 408 | contained helper |
| `src/lib/runtime/startupRowRetries.test.ts` | 18 | owned |
| `src/lib/runtime/structuredDelivery.freshAdmission.test.ts` | 424 | owned |
| `src/lib/runtime/structuredDeliveryQueue.context.test.ts` | 234 | owned |
| `src/lib/runtime/structuredDeliveryQueue.progressFailure.test.ts` | 87 | owned |
| `src/lib/runtime/structuredHostRetirement.abandoned.lifecycle.test.ts` | 81, 297, 530, 652 | owned |
| `src/lib/runtime/structuredHostRetirement.lifecycle.test.ts` | 53, 152, 219, 373, 484, 612 | owned |
| `src/lib/runtime/structuredHostRetirement.paging.test.ts` | 14, 249 | owned |
| `src/lib/runtime/structuredRecovery.test.ts` | 68, 145, 230, 263, 304, 532, 687, 808, 955, 1077, 1145, 1185, 1232, 1309, 1374, 1460, 1552, 1643, 1718, 1837, 1932, 1990, 2042, 2130, 2162, 2197 | owned |
| `src/lib/runtime/structuredSpawn.coldInitialize.native.test.ts` | 111 | owned |
| `src/lib/runtime/structuredSpawn.contention.test.ts` | 47, 321, 697, 872 | owned |
| `src/lib/runtime/structuredSpawnSettlement.test.ts` | 194 | owned |
| `src/lib/runtime/temporaryDataProduction.recovery.test.ts` | 31 | owned |
| `src/lib/runtime/temporaryDataProduction.test.ts` | 258, 395 | owned |
| `src/lib/runtime/temporaryDataRetention.test.ts` | 121, 659, 671, 695, 706 | owned |
| `src/lib/runtime/turnSilence.test.ts` | 169, 194, 292, 380 | owned |
| `src/lib/runtime/unregisteredAgentProcesses.lifecycle.test.ts` | 64 | owned |
| `src/lib/runtime/unregisteredScratch.test.ts` | 166, 676, 715, 734, 877, 888 | owned |
| `src/lib/scanner/antigravity.slice3.e2e.test.ts` | 116 | owned |
| `src/lib/scanner/conversationSearchProjection.test.ts` | 264 | owned |
| `src/lib/scanner/fileScanMemory.test.ts` | 40 | owned |
| `src/lib/scanner/fileScanWorker.test.ts` | 215, 330 | owned |
| `src/lib/scanner/filesResponseWorker.lock.test.ts` | 32 | owned |
| `src/lib/scanner/links.performance.test.ts` | 223 | owned |
| `src/lib/scanner/opencodeNative.test.ts` | 226 | owned |
| `src/lib/search/transcriptAppend.test.ts` | 65 | owned |
| `src/lib/search/transcriptSearch.test.ts` | 301 | owned |
| `src/lib/search/transcriptSearchWorker.test.ts` | 262, 319 | owned |
| `src/lib/secretRequests/envFile.test.ts` | 52, 72 | owned |
| `src/lib/secretRequests/write.test.ts` | 280 | owned |
| `src/lib/selection/structuredUserMetadata.test.ts` | 102 | owned |
| `src/lib/selection/structuredUserMetadataRetention.test.ts` | 232, 253, 298, 418 | owned |
| `src/lib/selfUpdate/deploymentAdmission.test.ts` | 34, 64, 103 | owned |
| `src/lib/selfUpdate/outputFingerprint.test.ts` | 46, 47, 147, 154, 161, 169, 181, 252 | owned |
| `src/lib/selfUpdate/quietDecisive.test.ts` | 69, 134, 151, 165 | owned |
| `src/lib/selfUpdate/quietFallback.test.ts` | 71, 109, 157, 158, 239, 270, 300, 728, 744, 836, 857 | owned |
| `src/lib/selfUpdate/quietOwners.test.ts` | 276 | owned |
| `src/lib/selfUpdate/retention.test.ts` | 48, 381, 413, 448, 524, 556, 1613, 1788 | owned |
| `src/lib/selfUpdate/retentionPass.test.ts` | 187 | owned |
| `src/lib/selfUpdate/routes.test.ts` | 193, 2112, 2447 | owned |
| `src/lib/selfUpdate/steps.generatedOutputs.test.ts` | 38, 80, 173, 191, 251, 278, 294 | owned |
| `src/lib/selfUpdate/steps.test.ts` | 487, 578 | owned |
| `src/lib/session/titleStore.test.ts` | 329 | owned |
| `src/lib/sqliteMemoryDiagnostics.test.ts` | 129, 161, 226 | owned |
| `src/lib/sqliteReadAttribution.test.ts` | 264, 285 | owned |
| `src/lib/state/cachedJsonFile.test.ts` | 199 | owned |
| `src/lib/state/collectionReadCache.test.ts` | 58 | owned |
| `src/lib/state/diskPressureActions.test.ts` | 16 | owned |
| `src/lib/state/fileTransaction.wait.test.ts` | 205, 302, 441, 517, 592 | owned |
| `src/lib/state/histories.test.ts` | 91 | owned |
| `src/lib/state/historyProjection.test.ts` | 186, 522, 531, 866, 880, 1058 | owned |
| `src/lib/state/lockWait.test.ts` | 76 | owned |
| `src/lib/state/minimumSqlite.test.ts` | 13 | owned |
| `src/lib/state/slice5b.test.ts` | 105, 121, 205, 248, 276 | owned |
| `src/lib/state/slice6.test.ts` | 24, 140, 154 | owned |
| `src/lib/state/sqliteStateStore.bounded.test.ts` | 67, 162 | owned |
| `src/lib/state/stateChildResult.test.ts` | 32, 116, 143, 168 | owned |
| `src/lib/tasks/accounting.test.ts` | 67 | owned |
| `src/lib/tasks/proactive.test.ts` | 25 | owned |
| `src/lib/tasks/proactiveExecution.test.ts` | 101, 202 | owned |
| `src/lib/tasks/seatRecoveryCleanup.test.ts` | 73 | owned |
| `src/lib/tasks/store.keyed.test.ts` | 561, 576, 583, 667 | owned |
| `src/lib/tasks/systemRun.test.ts` | 67 | owned |
| `src/lib/team/memberLaunchAuthority.lifecycle.test.ts` | 105 | owned |
| `src/lib/team/memberRevocation.lifecycle.test.ts` | 81, 152, 245, 646, 666, 690, 713, 756, 810, 906, 1067 | owned |
| `src/lib/team/sessions.restart.test.ts` | 49 | owned |
| `src/lib/telegram/bot/cloneMethods.test.ts` | 143, 160 | owned |
| `src/lib/telegram/bot/multiBot.test.ts` | 202 | owned |
| `src/lib/transcribe/dictationDiagnostics.test.ts` | 64 | owned |
| `src/lib/transfer/accounts.test.ts` | 61 | owned |
| `src/lib/transfer/transfer.test.ts` | 58 | owned |
| `src/lib/transfer/transferExits.test.ts` | 56, 406, 452 | owned |
| `src/lib/viewerLoopMonitor.test.ts` | 118 | owned |
| `src/lib/voiceCompanion/callResume.test.ts` | 164 | owned |
| `src/lib/voiceCompanion/codexProvider.fixture.mjs` | 41 | contained helper |
| `src/lib/voiceCompanion/codexProvider.test.ts` | 623 | owned |
| `src/lib/voiceCompanion/codexVoiceSchema.test.ts` | 94 | owned |
| `src/lib/voiceCompanion/liveSession.test.ts` | 2660, 3472, 3487, 3676 | owned |
| `src/lib/voiceCompanion/readLock.fixture.ts` | 7 | contained helper |
| `src/lib/voiceCompanion/voiceTimers.test.ts` | 225, 591 | owned |
| `src/lib/voiceTools/hub.test.ts` | 346, 450, 606, 782, 819, 843, 862, 921 | owned |
| `src/lib/voiceTools/store.test.ts` | 38, 69, 219, 470 | owned |
| `src/lib/workflows/execAsync.test.ts` | 32 | owned |
| `src/runtime-host/candidateBrowserRun.test.ts` | 82 | owned |
| `src/runtime-host/candidatePerformanceRun.test.ts` | 21 | owned |
| `src/runtime-host/candidateRuntimeHost.test.ts` | 21, 44 | owned |
| `src/runtime-host/candidateStateRehearsal.test.ts` | 21 | owned |
| `src/runtime-host/deliveryTerminalization.test.ts` | 483 | owned |
| `src/runtime-host/deployment.test.ts` | 83, 735 | owned |
| `src/runtime-host/journalOpenContention.test.ts` | 20, 28 | owned |
| `src/runtime-host/main.hotState.test.ts` | 45 | owned |
| `src/runtime-host/nativeQueueJournal.test.ts` | 126 | owned |
| `src/test-helpers/domInspect.dom.test.tsx` | 37 | owned |

| File | Synchronous launch sites | Disposition |
| --- | --- | --- |
| `src/lib/voiceCompanion/companion.test.ts` | 39 | synchronous; the Node gate probe has a five-second deadline and a bounded output; the runner contains descendants if interrupted |
| `bin/agent-binaries.test.ts` | 75, 93 | synchronous |
| `bin/envAlias.test.ts` | 65, 121 | synchronous |
| `bin/install-cpu-placement.test.ts` | 37, 42 | synchronous; isolated installer queries are awaited and the runner contains interrupted descendants |
| `bin/launcher-custody.test.ts` | 73 | synchronous |
| `bin/self-update-supervisor.test.ts` | 27 | synchronous |
| `bin/skillLinks.test.ts` | 18 | synchronous |
| `docs/screenshots/issue-499/deepen-to-evidence-revision.test.ts` | 34, 55, 69, 105, 149 | synchronous |
| `docs/screenshots/issue-499/depth-one-evidence.test.ts` | 33, 42, 51, 72, 88, 92 | synchronous |
| `docs/screenshots/issue-499/evidence.test.ts` | 93, 108 | synchronous |
| `evals/roles/controls.test.ts` | 16 | synchronous |
| `evals/roles/graders/behavior.ts` | 14 | synchronous; credential-free sandbox evaluator has a 10-second command timeout; the owning service contains interrupted descendants |
| `evals/roles/runner.ts` | 26, 50, 352, 353, 360 | synchronous; eval subprocesses have a 240-second timeout; Git/archive operations run in the owning service when exercised by tests |
| `next.config.test.ts` | 31, 76, 85 | synchronous; build-heap and type-check probes return through their original spawnSync result before fixture deletion; interrupted descendants remain in the owning test service |
| `scripts/ci-platform-scope.test.ts` | 120 | synchronous |
| `scripts/deploy-checkout.test.ts` | 6 | synchronous |
| `scripts/docker-image-scope.test.ts` | 77, 162, 168 | synchronous |
| `scripts/dockerfile-permissions.test.ts` | 56 | synchronous |
| `scripts/eslint-changes.test.ts` | 13 | synchronous |
| `scripts/harness-ledger.ts` | 673, 796 | synchronous |
| `scripts/local-gate-tests.ts` | 158, 198 | synchronous |
| `scripts/package-revision.mjs` | 17 | synchronous; finite Git HEAD probe used by package verification; the calling test service supplies interruption and the outer deadline |
| `scripts/privacy-media-workflow.test.ts` | 46, 77 | synchronous |
| `scripts/publish-workflow.test.ts` | 189, 328 | synchronous |
| `scripts/publication-memory.test.ts` | 57 | synchronous |
| `scripts/setup-whisper.test.ts` | 18, 62 | synchronous; original Python probe and setup-command results are consumed before afterEach removes the private fixture root; the setup command has a 30-second deadline, and the runner service contains interrupted installer and transcription descendants |
| `scripts/supply-chain-check.test.ts` | 14 | synchronous |
| `scripts/verify-bun-runtime-controls.ts` | 14 | synchronous; negative-control launches remain contained, synthetic build links verifier dependencies |
| `scripts/verify-installed-updater.test.ts` | 22, 29 | synchronous Git fixture and verifier, runner contains the test |
| `scripts/verify-installed-updater.ts` | 16 | synchronous Git commands, release inventory workers awaited by the released updater |
| `scripts/verify-native-codex-delivery.mjs` | 132 | synchronous; installed Codex version probe has a five-second timeout. The separately imported native runtime fixture owns its handle; browser/runtime close in finally, 30-second scenario waits, owning verification service supplies interruption and the outer deadline |
| `scripts/verify-native-codex-injection-races.mjs` | 96 | synchronous; installed Codex version probe has a five-second timeout. Imported native runtime fixture owns its handle; browser/runtime close in finally, 30-second scenario waits, owning verification service supplies interruption and the outer deadline |
| `scripts/verify-native-codex-runtime.test.ts` | 33 | synchronous |
| `src/app/api/artifact/route.test.ts` | 143 | synchronous |
| `src/app/api/pipelines/route.test.ts` | 24 | synchronous |
| `src/components/Viewer.switching.dom.test.tsx` | 299 | synchronous |
| `src/components/kanban/issue1695BrowserHarness.ts` | 26, 320, 324 | synchronous |
| `src/components/kanban/kanbanBoard.browser.test.tsx` | 6709, 11921, 12068 | synchronous |
| `src/lib/accounts/claudeCredentials.test.ts` | 97, 127 | synchronous |
| `src/lib/agent/spawnCommand.contention.test.ts` | 92, 155, 226 | synchronous |
| `src/lib/agent/transcript.test.ts` | 36, 40 | synchronous |
| `src/lib/attention/landing.test.ts` | 42 | synchronous |
| `src/lib/boardMaintenance/run.test.ts` | 245 (dynamic import), 248 (`git` helper) | synchronous; caller waits for Git init/commit/branch in an isolated repository, and the runner contains descendants on deadline or cancellation |
| `src/lib/flows/git.test.ts` | 19, 20, 46 | synchronous |
| `src/lib/forge/autoMerge.test.ts` | 258, 292, 336, 375, 406 | synchronous |
| `src/lib/issueReports/store.test.ts` | 64 | synchronous; isolated race helper has a 60-second deadline and stays in the owning service |
| `src/lib/git/agentForgeCredentials.test.ts` | 70, 87, 88, 89, 119, 120, 413, 419, 435, 438 | synchronous |
| `src/lib/git/agentHistoryGuard.test.ts` | 46, 130 | synchronous |
| `src/lib/git/codexShellPolicy.test.ts` | 69 | synchronous |
| `src/lib/links/self.test.ts` | 338, 561, 732 | synchronous |
| `src/lib/links/taskSync.test.ts` | 387, 389, 475 | synchronous |
| `src/lib/mcp/callCost.test.ts` | 577 | synchronous |
| `src/lib/mcp/compactAnswers.test.ts` | 38 | synchronous |
| `src/lib/mcp/spawnRecovery.integration.test.ts` | 251 | synchronous |
| `src/lib/mcp/workLinks.test.ts` | 21 | synchronous |
| `src/lib/memory/roleEgress.test.ts` | 74, 97, 183 | synchronous; privacy and Git probe results return before fixture cleanup; the runner contains interrupted descendants |
| `src/lib/memory/roleEgressUnreadable.test.ts` | 23, 59 | synchronous; isolated store and publication probes return before fixture cleanup; the runner contains interrupted descendants |
| `src/lib/memory/roleLaunch.test.ts` | 28 | synchronous; Git fixture commands return before the private checkout is removed; the runner contains interrupted descendants |
| `src/lib/onboarding/healthCheck.test.ts` | 342, 346, 357, 365 | synchronous |
| `src/lib/orchestrator/seatProjectIdentity.test.ts` | 22 | synchronous |
| `src/lib/pipelines/controllerArtifacts.test.ts` | 22, 129 | synchronous |
| `src/lib/pipelines/remoteActions.test.ts` | 75, 155, 212, 663, 721 | synchronous |
| `src/lib/pipelines/stageCommitRepair.test.ts` | 62, 825 | synchronous; fixture Git and hook commands are awaited; the runner contains interrupted descendants |
| `src/lib/pipelines/stageInput.test.ts` | 18, 142, 183, 211, 268 | synchronous |
| `src/lib/projects/succession.test.ts` | 55 | synchronous |
| `src/lib/prototypeReview/fences.test.ts` | 103 | synchronous; private FIFO creation is awaited and runner-contained |
| `src/lib/reaperRuntime.test.ts` | 1654, 1655, 1656, 1658, 1659, 1660, 1696, 1697, 1698, 1700, 1701, 1702, 1704, 1705 | synchronous |
| `src/lib/review/extraction.test.ts` | 73 | synchronous |
| `src/lib/reviewHistory/reader.test.ts` | 546 | synchronous |
| `src/lib/runtime/agentPublicationIdentity.test.ts` | 20, 107 | synchronous |
| `src/lib/runtime/codexStructuredUserText.compact.test.ts` | 82 | synchronous |
| `src/lib/runtime/codexSubagentDetection.test.ts` | 484 | synchronous |
| `src/lib/runtime/integrationTestHome.ts` | 73, 101, 102 | synchronous |
| `src/lib/runtime/pipelineStageHostAccess.integration.test.ts` | 36 | synchronous |
| `src/lib/scanner/describe.test.ts` | 661, 701, 726 | synchronous |
| `src/lib/scanner/filesResponseWorker.test.ts` | Private-namespace spawnSync | synchronous; each seven-second probe retains original worker and bystander handles, awaits bounded cleanup, and the runner contains namespace descendants on interruption |
| `src/lib/search/projectScope.test.ts` | 30, 31 | synchronous |
| `src/lib/selfUpdate/auto.test.ts` | 39, 114, 517, 551, 725, 807, 864, 913, 1615 | synchronous |
| `src/lib/selfUpdate/package.test.ts` | 35 | synchronous |
| `src/lib/stateOwnership.entryPoints.test.ts` | 63, 87 | synchronous |
| `src/lib/stateOwnership.test.ts` | 98 | synchronous |
| `src/lib/tasks/ghostSettlement.test.ts` | 122 | synchronous |
| `src/lib/telegram/bot/service.test.ts` | 654 | synchronous |
| `src/lib/telegram/fixtures/releaseConnector.ts` | 49; generated supervisor spawn at 36 | synchronous helper; generated supervisor retains the connector handle and writes its product ownership record, caller cleanup checks its original identity and the owning service contains the detached connector |
| `src/lib/telegram/packaging.test.ts` | 72, 149, 183, 213, 302, 369, 447, 468 | synchronous |
| `src/lib/telegram/vendorPagination.test.ts` | 64 | synchronous |
| `src/lib/tempDirs.test.ts` | 88 | synchronous |
| `src/lib/workflows/provision.test.ts` | 68, 96 | synchronous |
| `src/runtime-host/candidateContainer.test.ts` | 94, 204, 344 | synchronous |
| `src/runtime-host/canonicalMirror.test.ts` | 109 | synchronous |
| `src/runtime-host/deploymentAdapter.test.ts` | 48 | synchronous |
| `benchmarks/delegatus/run.test.ts` | 80, 136, 171, 769 | synchronous |
| `bin/telegram-mcp-server.test.ts` | 6 | synchronous |
| `scripts/bootstrap-release-tools.test.ts` | 16, 22, 45, 66, 68, 75, 76 | synchronous |
| `scripts/bun-runtime-workflow.test.ts` | 146, 163, 248, 279, 324 | synchronous |
| `scripts/capture-readme-media.test.ts` | 157 | synchronous |
| `scripts/check-worker-entry.test.ts` | 25, 60, 71, 94, 111, 132, 137, 191, 246, 311 | synchronous |
| `scripts/cloud-check-dependencies.test.ts` | 66, 111, 149, 164, 182, 196 | synchronous |
| `scripts/cloud-check-settings.test.ts` | 11, 27, 31, 47, 48 | synchronous |
| `scripts/delivery-phase-report.test.ts` | 27, 40, 57, 80 | synchronous |
| `scripts/deploy-checkout.systemd.test.ts` | 15, 160, 295, 296 | synchronous |
| `scripts/gate-cache.test.ts` | 163, 224, 262, 268 | synchronous |
| `scripts/gate-properties.test.ts` | 9, 26 | synchronous |
| `scripts/gate-runner/client.test.ts` | 37, 38, 54, 493 | synchronous |
| `scripts/gate-runner/harness.fixture.ts` | 21, 172, 178 | synchronous |
| `scripts/gate-runner/provision.test.ts` | 35, 45, 130 | synchronous |
| `scripts/gate-runner/remoteCheckout.test.ts` | 50, 51 | synchronous |
| `scripts/gate-runner/remoteEntry.test.ts` | 18 | synchronous |
| `scripts/gate-slot.hooks.test.ts` | 17, 24, 26, 67, 87, 135, 152, 181, 327 | synchronous |
| `scripts/gate-slot.queue.fixture.ts` | 17, 21, 22, 23, 25 | synchronous |
| `scripts/gate-tooling.test.ts` | 26 | synchronous |
| `scripts/linux-app/build.test.ts` | 20, 30, 35, 36, 38, 43, 44, 46, 50 | synchronous |
| `scripts/local-gate.checkpoints.fixture.ts` | 13, 28, 42 | synchronous |
| `scripts/local-gate.checkpoints.refusal.test.ts` | 54, 103, 150 | synchronous |
| `scripts/local-gate.checkpoints.retry.test.ts` | 37, 68 | synchronous |
| `scripts/local-gate.checkpoints.stepPasses.test.ts` | 12, 48, 112 | synchronous |
| `scripts/local-gate.cpuQueue.test.ts` | 18, 43 | synchronous |
| `scripts/local-gate.execution.test.ts` | 189 | synchronous |
| `scripts/local-gate.fixture.ts` | 94 | synchronous |
| `scripts/local-gate.git.test.ts` | 18, 24, 36, 37, 38, 40, 50, 51, 54, 65, 75, 76, 81, 82, 83, 84, 86, 112, 114, 118, 127, 130 | synchronous |
| `scripts/local-gate.invalidation.test.ts` | 22 | synchronous |
| `scripts/local-gate.lint.test.ts` | 21, 25, 56, 64, 80 | synchronous |
| `scripts/local-gate.lint.merge.test.ts` | 30, 38, 54 | synchronous |
| `scripts/local-gate.native.test.ts` | 96, 142 | synchronous |
| `scripts/local-gate.publication.test.ts` | 90, 204, 213 | synchronous |
| `scripts/local-gate.receipts.test.ts` | 23, 50, 74, 119, 122, 184, 216 | synchronous |
| `scripts/local-gate.runtime.test.ts` | 27, 152, 219, 229 | synchronous |
| `scripts/local-gate.runner.test.ts` | 106, 548 | synchronous; the routed step has a 60-second timeout |
| `scripts/local-gate.transport.budget.test.ts` | 73 | synchronous |
| `scripts/local-gate.transport.native.test.ts` | 42, 61, 171 | synchronous |
| `scripts/local-gate.transport.test.ts` | 137, 156, 252, 310, 313, 371 | synchronous |
| `scripts/local-gate.workflows.test.ts` | 97 | synchronous |
| `scripts/memory-replay.test.ts` | 15, 17, 18, 91, 125 | synchronous |
| `scripts/merge-batch.fixture.ts` | 212, 316 | synchronous |
| `scripts/newcomer-install.test.ts` | 322 | synchronous |
| `scripts/package-standalone.test.ts` | 19 | synchronous |
| `scripts/pipeline-park-proof.test.ts` | 15, 123, 127 | synchronous |
| `scripts/prepack.test.ts` | 10, 14, 35 | synchronous |
| `scripts/prepare-stage-dependencies.test.ts` | 21, 49, 126, 145, 157 | synchronous |
| `scripts/privacy-commit-input.test.ts` | 31, 166 | synchronous |
| `scripts/privacy-known-plaintext.test.ts` | 105 | synchronous |
| `scripts/protected-host-census.test.ts` | 146, 212, 596, 635, 647, 763 | synchronous |
| `scripts/release-verify.test.ts` | 237, 401 | synchronous |
| `scripts/release-workflow.test.ts` | 82, 122, 140 | synchronous |
| `scripts/review-export.test.ts` | 19 | synchronous |
| `scripts/source-nuls.test.ts` | 15, 19, 22, 27 | synchronous |
| `src/app/api/pipelines/[id]/checks/route.test.ts` | 11 | synchronous |
| `src/app/api/pipelines/route.busy.test.ts` | 27 | synchronous |
| `src/app/api/projects/settings/presentation.test.ts` | 46 | synchronous |
| `src/app/api/spawn/route.admission.test.ts` | 373 | synchronous |
| `src/app/api/tasks/[id]/proactive/route.test.ts` | 119 | synchronous |
| `src/components/conversation/conversationWindow.browser.test.tsx` | 6434, 6439, 6464, 7469 | synchronous |
| `src/lib/accounts/accountMutation.bodies.test.ts` | 44 | synchronous |
| `src/lib/accounts/codexProtocolAssets.test.ts` | 17, 34 | synchronous |
| `src/lib/accounts/migration/controller.performance.test.ts` | 318 | synchronous |
| `src/lib/agent/cli.mcp.test.ts` | 103, 117, 192 | synchronous |
| `src/lib/agent/identityWaveMigration.completed.test.ts` | 24 | synchronous |
| `src/lib/agent/registry.retentionRead.test.ts` | 120 | synchronous |
| `src/lib/agent/registryArchive.test.ts` | 167 | synchronous |
| `src/lib/agentState/store.test.ts` | 274 | synchronous |
| `src/lib/artifact/localFile.fixture.ts` | 21, 22, 23 | synchronous |
| `src/lib/artifact/localFile.toolHomes.test.ts` | 310, 312, 313, 315 | synchronous |
| `src/lib/asks/store.test.ts` | 112 | synchronous |
| `src/lib/boardMaintenance/triage.test.ts` | 37 | synchronous |
| `src/lib/cleaner/diskSweep.test.ts` | 300, 301 | synchronous |
| `src/lib/done/recover.test.ts` | 37 | synchronous |
| `src/lib/externalRelay/answers.test.ts` | 46 | synchronous |
| `src/lib/externalRelay/cloudDeadline.fixture.ts` | 28 | synchronous |
| `src/lib/externalRelay/pageReader.test.ts` | 115 | synchronous |
| `src/lib/externalRelay/poller.test.ts` | 558 | synchronous |
| `src/lib/forge/baseUpdate.test.ts` | 30 | synchronous |
| `src/lib/forge/batchLanding.fixture.ts` | 9 | synchronous |
| `src/lib/forge/batchLanding.test.ts` | 58 | synchronous |
| `src/lib/forge/cacheStore.test.ts` | 101 | synchronous |
| `src/lib/forge/postMerge.test.ts` | 123 | synchronous |
| `src/lib/git/agentPublicationIdentity.test.ts` | 74, 79 | synchronous |
| `src/lib/laneReview/gitFixture.ts` | 39 | synchronous |
| `src/lib/lifecycle/journal.store.test.ts` | 131 | synchronous |
| `src/lib/links/taskExport.test.ts` | 11 | synchronous |
| `src/lib/mcp/boardProjectReads.integration.test.ts` | 754 | synchronous |
| `src/lib/mcp/claudeCloudRuntime.integration.test.ts` | 33 | synchronous |
| `src/lib/mcp/controlEvidence.test.ts` | 69, 86, 159 | synchronous |
| `src/lib/mcp/pipelineCreatorSource.test.ts` | 63, 186, 225 | synchronous |
| `src/lib/mcp/pipelineSource.integration.test.ts` | 137 | synchronous |
| `src/lib/mcp/schemaParity.test.ts` | 1246, 1248 | synchronous |
| `src/lib/mcp/stageReportRecordedChecks.integration.test.ts` | 114, 118, 198, 306 | synchronous |
| `src/lib/mcp/workspaceFence.test.ts` | 71, 220, 791, 857, 964, 1016, 1049, 1180, 1510, 1608 | synchronous |
| `src/lib/memory/publication/service.test.ts` | 22 | synchronous |
| `src/lib/monitor/githubEvidence.test.ts` | 396, 473, 474, 573 | synchronous |
| `src/lib/monitor/journalStore.test.ts` | 170, 320 | synchronous |
| `src/lib/monitor/localFinishedLaneSignals.test.ts` | 11 | synchronous |
| `src/lib/monitor/seatTickSettings.sqlite.test.ts` | 199 | synchronous |
| `src/lib/monitor/seatTickState.test.ts` | 538 | synchronous |
| `src/lib/onboarding/legacyState.test.ts` | 63 | synchronous |
| `src/lib/operationLease.test.ts` | 143 | synchronous |
| `src/lib/orchestrator/seatStore.test.ts` | 165 | synchronous |
| `src/lib/performanceSpans.test.ts` | 189 | synchronous |
| `src/lib/pipelines/claudeCloud.fixture.ts` | 142 | synchronous |
| `src/lib/pipelines/cloudClaudeClient.test.ts` | 518 | synchronous |
| `src/lib/pipelines/cloudStageInput.test.ts` | 25, 46, 63, 143, 150, 182 | synchronous |
| `src/lib/pipelines/cloudStagePatch.test.ts` | 44 | synchronous |
| `src/lib/pipelines/engine.claudeCloud.test.ts` | 106, 147, 359 | synchronous |
| `src/lib/pipelines/engine.pauseMetadata.test.ts` | 29, 52 | synchronous |
| `src/lib/pipelines/engine.rolePrivacy.test.ts` | 314, 327, 342, 353, 371 | synchronous |
| `src/lib/pipelines/packageInstalls.test.ts` | 20, 88 | synchronous |
| `src/lib/pipelines/parkedPublication.fixture.ts` | 8 | synchronous |
| `src/lib/pipelines/repairDelivery.test.ts` | 109 | synchronous |
| `src/lib/pipelines/revalidation.test.ts` | 55, 159 | synchronous |
| `src/lib/pipelines/setupRecipe.test.ts` | 163 | synchronous |
| `src/lib/pipelines/stageAccountBinding.test.ts` | 39, 40 | synchronous |
| `src/lib/pipelines/stageAttemptPush.receipts.test.ts` | 36 | synchronous |
| `src/lib/pipelines/stageCommitRepairRepo.fixture.ts` | 30 | synchronous |
| `src/lib/pipelines/stageInputExec.test.ts` | 17, 57 | synchronous |
| `src/lib/pipelines/stagePromptLaunch.test.ts` | 56, 57 | synchronous |
| `src/lib/pipelines/stagePublicationRepair.custody.test.ts` | 28, 123, 172, 399 | synchronous |
| `src/lib/pipelines/stagePublicationRepair.fixture.ts` | 46 | synchronous |
| `src/lib/pipelines/stagePublicationRepair.test.ts` | 231, 437 | synchronous |
| `src/lib/pipelines/stageSizing.test.ts` | 28, 29 | synchronous |
| `src/lib/pipelines/store.schemaCompatibility.test.ts` | 155 | synchronous |
| `src/lib/pipelines/worktreeBackup.test.ts` | 20 | synchronous |
| `src/lib/pipelines/worktreeSweepDiscovery.test.ts` | 181 | synchronous |
| `src/lib/projects/cloudEnvironmentSetup.test.ts` | 200, 204, 533, 547 | synchronous |
| `src/lib/projects/worktreeRecovery.test.ts` | 129, 430, 433, 436 | synchronous |
| `src/lib/prototypeReview/deliveryWorker.test.ts` | 340 | synchronous |
| `src/lib/prototypeReview/stateReads.test.ts` | 151, 219 | synchronous |
| `src/lib/recordedChecks/wire.test.ts` | 193, 195, 216 | synchronous |
| `src/lib/release/stages.test.ts` | 30, 45, 56, 67 | synchronous |
| `src/lib/runtime/agentSignalSandbox.terminal.test.ts` | 37 | synchronous |
| `src/lib/runtime/antigravityAcpHost.test.ts` | 141 | synchronous |
| `src/lib/runtime/attemptMutationFence.test.ts` | 25, 52 | synchronous |
| `src/lib/runtime/attemptTempEvidence.test.ts` | 21, 60, 63 | synchronous |
| `src/lib/runtime/codexAppServerHost.video.test.ts` | 17, 32 | synchronous |
| `src/lib/runtime/codexSkillsInstructions.test.ts` | 56 | synchronous |
| `src/lib/runtime/copilotAcpHost.test.ts` | 190, 216 | synchronous |
| `src/lib/runtime/cpuAdmission.fairness.test.ts` | 275 | synchronous |
| `src/lib/runtime/cpuAdmission.urgentStage.test.ts` | 120, 125, 129 | synchronous |
| `src/lib/runtime/dockerBridge.fixture.ts` | 15 | synchronous |
| `src/lib/runtime/fixtures/startupPipelineContender.ts` | 8 | synchronous |
| `src/lib/runtime/fixtures/structuredAdmissionCutoffWriter.ts` | 31 | synchronous |
| `src/lib/runtime/gateAdmissionLauncher.test.ts` | 60, 112 | synchronous |
| `src/lib/runtime/hostEventWindow.test.ts` | 417 | synchronous |
| `src/lib/runtime/interruptionObligations.test.ts` | 86, 142, 230, 250, 294, 428, 458, 491, 561, 604 | synchronous |
| `src/lib/runtime/keepMarker.guard.test.ts` | 46 | synchronous |
| `src/lib/runtime/settledStageSend.test.ts` | 49 | synchronous |
| `src/lib/runtime/structuredDeliveryQueue.recoveryContention.test.ts` | 685 | synchronous |
| `src/lib/runtime/structuredHostAccess.test.ts` | 152 | synchronous |
| `src/lib/runtime/temporaryDataRetention.preservation.test.ts` | 59 | synchronous |
| `src/lib/scanner/projectCatalog.test.ts` | 53, 80 | synchronous |
| `src/lib/scanner/projectCatalogStore.test.ts` | 149, 182 | synchronous |
| `src/lib/secretRequests/destination.test.ts` | 186, 284 | synchronous |
| `src/lib/secretRequests/outcome.test.ts` | 167 | synchronous |
| `src/lib/selfUpdate/gatedTrash.test.ts` | 12, 25 | synchronous |
| `src/lib/selfUpdate/managedAuto.test.ts` | 25 | synchronous |
| `src/lib/selfUpdate/protectedWork.test.ts` | 309 | synchronous |
| `src/lib/selfUpdate/releaseHold.test.ts` | 27, 39 | synchronous |
| `src/lib/selfUpdate/releaseObserver.test.ts` | 33, 34, 35, 44 | synchronous |
| `src/lib/selfUpdate/retentionWorker.test.ts` | 329 | synchronous |
| `src/lib/state/declaredIndexes.test.ts` | 447, 514, 609 | synchronous |
| `src/lib/state/memoryPressure.test.ts` | 92 | synchronous |
| `src/lib/state/minimumSqlite.fixture.ts` | 65, 66, 72 | synchronous |
| `src/lib/state/minimumSqliteCases.fixture.ts` | 55 | synchronous |
| `src/lib/state/sqliteStateStore.lifecycle.test.ts` | 20, 46, 214 | synchronous |
| `src/lib/tasks/taskDue.test.ts` | 80 | synchronous |
| `src/lib/tasks/taskOverdue.test.ts` | 166 | synchronous |
| `src/lib/tasks/taskProgress.test.ts` | 40 | synchronous |
| `src/lib/team/workspaceAccess.test.ts` | 428 | synchronous |
| `src/lib/testing/testGitIsolation.test.ts` | 44, 111 | synchronous |
| `src/lib/transcribe/requestLanguages.test.ts` | 69 | synchronous |
| `src/lib/transfer/importBoundary.test.ts` | 38 | synchronous |
| `src/lib/videoInput.test.ts` | 184, 189, 200 | synchronous |
| `src/lib/voiceTools/sessions.test.ts` | 17 | synchronous |
| `src/runtime-host/journalLiveTurnHandoff.test.ts` | 377 | synchronous |
| `src/runtime-host/journalProjection.test.ts` | 60, 141 | synchronous |

Additional launch wiring checked by text and imports:

| File | Result |
| --- | --- |
| `src/lib/mcp/largeReads.test.ts` | The native-peer mount-namespace fixture uses the recorded child handle and awaited shared teardown; the owned runner contains it on deadline. |
| `src/lib/mcp/ownedFixtureChildren.ts` | Receives existing handles; immediate registration and handle cleanup retained. The preload owns them before any caller can await. |
| `src/lib/testing/testChildren.ts` | Wraps the real Node primitive and both Bun overloads before spawn returns; supplies the parent identity even without options. |
| `scripts/local-gate-tests.ts` | Per-file comparison launches the kernel-owned runner and removes the old post-exit group-number kill. |
| `src/lib/mcp/taskExecutor.ts` | One Viewer-owned task executor uses the helper lease, bounds pending calls and input bytes, and retires after idle. `taskExecutor.test.ts` kills its real Viewer owner and requires the executor and guardian to exit within three seconds. |
| `src/lib/mcp/taskExecutor.test.ts` | Retains and closes every executor and owns its fixture parent; records descendant identities before the hard-death case and cleans only those identities. |
| `scripts/mcp-state-writer-benchmark.ts` | The existing MCP cost benchmark's state-writer mode retains the Viewer handle and every SDK client, closes them in finally, and samples only their recorded descendants. Run through gate-slot in a private PID namespace; namespace teardown contains grandchildren after controller death. |
| `scripts/verify-native-codex-runtime.ts` | Preserves the existing manager connection for nested containment, with one named file per process and a five-minute bound. |
| `src/lib/runtime/codexAppServerHost.injectCli.test.ts` | The direct CLI helper records its root identity at spawn and awaits bounded identity-checked tree termination in every finally block, including native app-server helpers. |
| `src/lib/runtime/claudeStreamBrokerHost.integration.test.ts` | Generated launchers and product launch ports remain inside their test service. |
| `src/lib/runtime/codexAppServerHost.integration.test.ts` | Generated launchers and product launch ports remain inside their test service. |
| `src/lib/runtime/copilotAcpHost.integration.test.ts` | Calls a product launch port; the preload owns real process creation. |
| `src/app/api/spawn/route.binding.test.ts` | A local function calls the route, without a subprocess primitive. |
| `src/lib/monitor/seatTickSources.test.ts` | The named spawn creates synthetic records, without a child process. |
| `src/lib/pipelines/resolveDecision.test.ts` | A substituted launch callback creates synthetic records. |
| `src/lib/pipelines/stageCompletion.test.ts` | A substituted launch callback creates synthetic records. |
| `src/lib/telegram/reportRunner.test.ts` | A substituted launch port creates synthetic reports. |

Referenced production and operational companions are explicitly excluded from
the test/helper census. They remain reconciled by the independent
reference scan. Their execution by a test is contained by the same service;
this disposition does not change their production process contract.

| File | Exclusion / test ownership |
| --- | --- |
| `bin/claude-provider-launch.mjs` | Production provider launcher; test invocations stay in the test service, original child handle signals |
| `bin/cli.mjs` | Public CLI entry point; package tests invoke it inside their owning service; production supervision is outside fixture cleanup |
| `bin/forge-app-token.mjs` | Forge authentication command; subprocesses exercised by tests stay in the service; production credential flow is outside the fixture audit |
| `bin/launcher-adoption.mjs` | Production release adoption; probes and signals are product behavior tested in the owning service |
| `bin/launcher-credentials.mjs` | Production credential/ACL probes; test calls are contained, no independently launched long-lived test helper |
| `bin/launcher-relaunch.mjs` | Production release relaunch; test executions are contained, live operator handoff is outside the fixture audit |
| `bin/launcher-service-proof.mjs` | Production service proof probes; test invocations are contained synchronous queries |
| `bin/mcp-server.mjs` | Public MCP launcher; test process stays in the owning service and uses original bundle handles |
| `bin/oomPolicy.mjs` | Production service-policy queries; synchronous probes inside contained tests |
| `bin/provision-telegram-connector.mjs` | Operator connector installer; test invocations contained, live installation outside the fixture audit |
| `bin/self-update-supervisor.mjs` | Production release metadata and bounded identity probes; imported by tests, no independent long-lived fixture |
| `bin/tailscale.mjs` | Operator tunnel utility; test queries contained, live networking outside the fixture audit |
| `bin/windows-process-identity.mjs` | Production kernel identity probes; bounded synchronous PowerShell commands, native execution outside this Linux run |
| `scripts/bootstrap-runtime-host.ts` | Operator bootstrap command; real test invocation contained by runner, deployment is outside fixture cleanup |
| `scripts/check-worker-broker.ts` | Publication CPU admission broker; its bounded process queries run inside the owning gate or test service |
| `scripts/ci-platform-scope.ts` | CI scope query; synchronous Git calls exercised by tests in their service |
| `scripts/cutover-shared-claude-projects.ts` | Operator cutover command referenced in tests; live migration outside the fixture audit |
| `scripts/dg-run-step.ts` | Publication step client for the test machine; its dg-run child and bounded synchronous probes run inside the owning gate service |
| `scripts/docker-image-scope.cjs` | CI image scope query; synchronous Git commands contained when called by tests |
| `scripts/eslint-changes.ts` | Publication lint tool; original bounded process handles inside gate service |
| `scripts/local-gate.ts` | Publication entry point; launches the shared gate-slot runner, isolated per-file tests and bounded checks |
| `scripts/merge-batch.ts` | Operational merge command; test-invoked tools contained, live forge writes outside fixture cleanup |
| `scripts/prepack.mjs` | Package builder; its async build handles are operational packaging, excluded from the test/helper census. Package smoke uses npm pack with scripts disabled; an explicit prepack campaign runs under the gate deadline |
| `scripts/privacy-publication-gate.ts` | Publication scanner; bounded synchronous tools contained by the gate, no long-lived fixture |
| `scripts/stage-checkout.ts` | Lends repository checkouts to stages; its synchronous Git calls end with the request, and `--job` waits for its dg-run and forwards a stop to it |
| `scripts/rollback-runtime-host.ts` | Operator rollback command; contained rehearsal calls, deployment outside fixture cleanup |
| `scripts/runtime-host-viewer-adapter.ts` | Production deployment adapter; real regression invocation contained by runner, live deployment outside fixture cleanup |
| `scripts/supply-chain-check.ts` | Publication dependency checks; synchronous bounded audit commands inside gate service |
| `src/lib/accounts/claudeCredentials.ts` | Product credential helpers exercised by tests; actual process primitive calls contained by preload/service |
| `src/lib/toolCacheRetention.ts` | Product tool-cache maintenance; its prune commands carry timeouts and refuse the real runner under test |
| `src/lib/agent/cli.ts` | Product CLI queries exercised by tests; bounded calls contained by preload/service |
| `src/lib/proc/windows.ts` | Product process backend; bounded synchronous probes, native Windows execution outside this Linux run |
| `src/lib/pipelines/worktreeSweep.ts` | Product worktree-maintenance Git port; awaited commands have a 120-second timeout and test executions stay in the owning service; live worktree maintenance is outside fixture cleanup |
| `src/lib/runtime/cpuPlacement.ts` | Product CPU-placement port; synchronous systemd queries have five-second timeouts and test executions stay in the owning service; live agent placement is outside fixture cleanup |
| `src/lib/processIdentity.ts` | Product boot identity probes; bounded synchronous sysctl on macOS, contained test calls |
| `src/lib/resources.ts` | Product resource commands exercised by tests; actual primitive calls contained by preload/service |
| `src/lib/scanner/filesResponseWorker.ts` | Production projection worker pool; namespace tests retain its original child handles and await exit, while the owning runner contains inherited-pipe descendants |
| `src/lib/runtime/claudeStreamBrokerHost.ts` | Product structured host launch port; test calls captured before spawn returns and service owns descendants |
| `src/lib/runtime/codexAppServerHost.ts` | Product structured host launch port; test calls captured before spawn returns and service owns descendants |
| `src/lib/runtime/copilotAcpHost.ts` | Product structured host launch port; test calls captured before spawn returns and service owns descendants |
| `src/lib/selfUpdate/git.ts` | Product revision queries; synchronous test calls contained, no long-lived fixture |
| `src/lib/workflows/provision.ts` | Product workflow provisioning; real test primitive calls contained by preload/service |
| `src/runtime-host/journalVacuum.ts` | Production journal maintenance launcher at 133. The launcher awaits the worker's exit and drains stderr. A parent-death signal configured by `setpriv` or an IPC disconnect stops the worker when the host exits. Test invocations stay in the owning test service. |
| `src/runtime-host/main.ts` | Production runtime-host entry point; fixture/rehearsal/test launches contained by owning service |
| `bin/helper-lease-windows.mjs` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `bin/helper-lease.mjs` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `bin/service-manager.mjs` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `bin/stop-all.mjs` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `docs/media/issue-419-chat-first/capture.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `next.config.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/bootstrap-release-tools.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/capture-readme-media.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/ci-test.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/cloud-check-dependencies.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/cloud-checks.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/cpu-admission.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/gate-cache.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/gate-plan.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/gate-runner/client.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/gate-runner/serve.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/gate-wait.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/generate-codex-protocol.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/mac-app/installer-checks.mjs` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/mac-app/smoke-platform.mjs` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/mac-app/smoke.mjs` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/memory-replay.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/prepare-stage-dependencies.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/probe-loop-profiler.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/readme-demo-state.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/release-verify.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `scripts/review-export.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/source-nuls.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `scripts/verify-provisioning-release.mjs` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/accounts/antigravityAuthProbe.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/accounts/codexAppServer.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/accounts/codexPinnedProtocol.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/agent/headless.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/agentInstall/runner.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/boardMaintenance/run.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/codexUpdate/production.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/dockerCacheRetention.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/done/recover.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/externalRelay/mediaInput.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/forge/appConnect.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/helperLease.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/issueReports/publish.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/memory/publication/output.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/memory/publication/privacy.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/pipelines/dependencyScratch.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/pipelines/lockedDependencies.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/pipelines/provisionToolchain.worker.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/pipelines/setupExecution.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/release/production.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/runtime/agentSignalSandbox.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/runtime/attemptTempFilesystem.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/runtime/attemptTempRemoval.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/runtime/cleanerSandboxProbe.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/runtime/cpuAdmission.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `src/lib/runtime/servicePriority.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/runtime/structuredHostRetirement.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/selfUpdate/pid.ts` | Product or operational module named by a test; synchronous commands made while a test exercises it are contained by the owning test service |
| `src/lib/selfUpdate/steps.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/stopAll.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/telegram/adapter.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/telegram/connector.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/lib/voiceTools/probe.worker.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |
| `src/runtime-host/candidatePerformanceRun.ts` | Product or operational module named by a test; asynchronous launches made while a test exercises it stay in the owning test service; production supervision is outside the fixture audit |

Long-lived fixture entry points with no spawn call of their own also bind to the recorded originating runner: `stageHostGeneration.ts`, `stateLeaseOwner.fixture.ts`, `releaseHandoverIncumbent.ts`, `seatSuccessorHost.ts`, `codexSeatSuccessor.ts`, `nativeCodexRuntime.ts`, `packagedRollback.ts`, `fakeClaudePermissionCli.ts`, and the three `claude-stream-json-*` fixtures. The runtime image writer and structured image admission writer check that identity inside their bounded blocking barriers. MCP fixtures inherit it through their shared barrier helper. Intended adoption can outlast an intermediate generation while the originating test run is alive. A zombie runner has already ended and cannot retain fixture ownership.

## Platform containment contract

Two independent reviews reproduced a detached descendant escaping the portable guardian between observations of its short-lived parent. The portable branch provides identity-safe cleanup of recorded processes with bounded interruption and cleanup, but cannot establish ownership of every descendant at birth. Its empty ledger performs no host-wide scans. Linux runs use their service cgroup when a user manager is reachable and the portable guardian otherwise.

The accepted contract keeps the strong lifetime guarantee for Linux systemd runs. Linux without a reachable user manager, macOS, and Windows use the portable guardian as best effort, with one warning per owning run that a detached descendant can escape between guardian polls. Both the slot wrapper and direct test preload use the same policy; nested runners inherit the warning marker. Linux portable admission binds the command PID explicitly, so the preload does not re-enter the runner, and its teardown uses the ledger instead of reading an unavailable cgroup.

Parameterized Linux, macOS and Windows policy tests check permitted admission and a single explicit warning. `scripts/owned-runner.integration.test.ts` exercises missing systemd executables and an unreachable private bus through direct tests, the owned runner and the slot wrapper. It checks private roots, inherited native admission, deadlines, TERM, INT, hard owner death, test death and supervising-process death while preserving a recorded bystander. The portable runner keeps automatic fallback in the owning process and watches its recorded supervisor. A guardian interrupted by an enclosing guardian finishes its ledger cleanup before exiting. `scripts/verify-viewer-runtime.test.ts` also drives the direct CLI through portable admission and verifies that its served process and detached worker have ended. Native macOS and Windows execution was unavailable on the verification machine; policy coverage does not establish native execution coverage.

Every owned-process check now gives recorded processes the same bounded drain before it reports them: the preload's cgroup check, both portable guardians, the service runner and the worker entry's subreaper verdict (`OWNED_PROCESS_DRAIN_MS` in `src/lib/testing/ownedDrain.ts`, three seconds). Before this, only the cgroup check waited. The remote test runner has no user manager, so its runs use the portable guardians and the worker entry, which judged at the instant the command finished. A process still acting on its teardown signal, or ending because it saw its owner go, then failed clean runs under load. A process still running after the drain is reported and ended as before. A stop, a deadline, a supervisor refusal or a cancelled entry skips the drain. `scripts/owned-runner.portable.test.ts` and `scripts/check-worker-entry.test.ts` each run one grandchild that ends within the drain and one that would run on. The second still fails its run.

The preload's own check of the test process's direct children has the same drain. Bun sends SIGTERM to a timed-out test's children, and when that test is the file's last one the teardown follows at once, so a child already ending was refused as a survivor. Every process a check still finds running is named on its own line, `owned process still running: <pid>: <command>; <origin>`, where the origin is the test or product line that started it or the parent it was seen under. The per-file comparison copies those lines beside the refusal. A guardian that its enclosing runner stops, at the file's deadline or on a cancellation, prints `run stopped; ending its processes:` for whatever the test was still using. The run already fails for its own cause, and the comparison no longer reads that deadline as an ownership refusal. `src/lib/testing/testChildren.test.ts` holds a leaving and a staying child against the timed-out case, and `scripts/owned-runner.portable.test.ts` holds a file that reaches its deadline against one that finishes with a live child. The staying child and the finished file are still refused.

A portable guardian holds the limit declared for its run (`LLV_OWNED_RUN_TIMEOUT_MS`, fifteen minutes when none is declared) plus thirty seconds, less the queue waits its runner recorded. The owned runner enforces the limit itself with exit 124 and marks a command it ended there. The guardian then prints `declared limit of <ms> ms reached` and ends what is left. Before this, a guardian outside a publication kept its own fifteen-minute timer and ended a command that had been given an hour. The preload's guardian gets the limit of the runner that started its test process. A gate service at its limit sends its command SIGTERM and waits up to a second before it closes the admission broker, so the log names the deadline and no failed admission.

The ledger is read while the test process appends to it. A guardian parses up to the last line break and keeps the rest for its next pass. When the tests are over and the last line is still unfinished, it prints `ledger ends with an unfinished line` with the length and the PID if one is readable, exits 1, and writes no cleanup receipt for a recorded check. If only the line break is missing, the identity is whole and its process is ended like any other. A shorter line proves no identity, so nothing is signalled for it. `scripts/test-child-guardian.test.ts` covers a half-written line that is completed and lines that never are.

A pre-push hook that receives SIGTERM, SIGINT or SIGHUP ends the process trees of its running steps, including a queued CPU admission, and then ends by the same signal. `scripts/local-gate.publication.test.ts` stops a hook whose checks wait behind a held slot.

A nested `bun test` needs its own machine test permit. At saturation the broker stops the parent run and lends its permit. The lent permit goes straight to the waiting relative, and a stopped run is resumed before any run that has not started. Earlier the permit returned to the queue, an unrelated file could keep it for its whole run, and the stopped parent's test timers expired meanwhile. A nested run whose launcher is the one waiting keeps the permit for 500 ms at a time, because each handover costs up to two polls in which neither side runs.


Before Linux portable admission, fresh isolated runs passed all six slot/admission
checks, all nine actual Linux runner lifetime cases, all three real-fixture
lifetime cases and the idle-CPU regression (19 tests across four named files).
The lifetime probes again preserved same-argv bystanders and the enclosing
ownership checks reported zero survivors. The final incremental typecheck
passed after giving the synthetic policy environments the project's required
NODE_ENV field. No further independent review round was started; the previous
policy, inherited warning marker, Linux refusal and documentation received a
focused read-only self-review.


## Identity-safe teardown follow-up

The package smoke no longer signals a historical process-group number. It
stops the original ChildProcess handle with bounded TERM then KILL and does
nothing after exit. Runtime-host restart uses the start identity published by
the private host fence and refuses a mismatch immediately before signalling;
a reboot cannot span the running smoke process. Shutdown checks use that same
identity, so a recycled PID cannot be mistaken for a surviving owned host.

The runtime-host route, scanner, structured-host control, resource collector,
flow, account-login and Codex policy regressions now register their local root identity before
readiness and use the shared fixture-tree cleanup. It validates the recorded
root, current ancestry and each member's PID/start/boot identity, then retains
those identities for bounded escalation. An exited root authorizes no new
walk or group signal. Detached children reported by the fixture are retained
by their identities. The bootstrap and deployment-adapter SSH/Git shims record
the sleeping child's identity while its parent is alive; cleanup no longer
uses its name to authorize a kill. The kernel service owns forks missed by
local cleanup and handles cancellation or hard-kill paths.

Bounded regressions exercise the real smoke stop and shared tree stop against
exited/reused roots, TERM-resistant children and a surviving same-argv
bystander. The actual runner and stage fixture lifetime matrix remains the
standing coverage for interrupted owned descendants.


Resource-fixture group queries remain diagnostic filters. Signals now target
only individually captured PID/start/boot identities whose current cgroup is
the admitted test service. A command line or a historical group number grants
no kill authority. The real two-service regression confirms that cleanup
removes its own group and preserves the same-argv group in a separate service.
The scanner stamp regression also removes any inherited host stamp from its
bare fixture environment, so a launched agent can exercise that assertion.


Follow-up validation ran one named file per service with private state and a
finite deadline. Actual runner lifetime (9), real pre-report lifetime (3),
spawn ownership/kernel teardown (6), idle CPU (1), fixture-tree cleanup (3),
smoke signal authority (3), package bins (1) and inventory discovery (5) pass.
Affected route (11), scanner (4), structured control (35), resource collector
(10), account login (14, one native skip), bootstrap (6), deployment adapter
(34), flows (40) and installed Codex policy (17) pass. The resource head/base
gate reports zero new failures and one flaky diagnostic case, with failures
on base during confirmation. An initial separate head run had a timeout/exit
diagnostic mismatch which did not recur in the comparison head. TypeScript,
changed-file ESLint, whitespace and merge-base diff/commit/body privacy pass.
The packed production-server campaign and full native Codex campaign were
not repeated; the real cleanup functions, package entry points and actual
runner matrix supply this correction's bounded coverage. A read-only review
checked signal authority, bounds, failure paths, inventory reconciliation and
public evidence; it started no additional independent review round.

## Native-main resolution fixture compatibility

The native-main per-file resolution tests introduced alongside the merger's
comparison retained the earlier one-argument gate prefix. The owned runner
invokes gates with two prefix arguments, `/bin/bash` and `gate-slot.sh`.
Both new fixture samplers inspected the earlier positions and returned a
synthetic successful report without executing their fixture tests. Four
per-file comparison cases and three incomplete-main cases failed after the
main merge; the focused run reproduced all seven failures.

The samplers now inspect and strip the current two-argument prefix, matching
the existing real merger samplers. The comparison cases also assert the exact
prefix. The focused run passes all seven cases, including withheld regressions,
fresh native-main samples, bundled-only failures and incomplete baseline cases.
Fixture subprocesses retain the enclosing test service's containment and
spawn-time registration. The ownership layer and audit rules are unchanged.
The strict audit also discovered three launch files added by current main:
the snapshot route, journal startup and runtime-host succession tests. Their
original handles, awaited exits and service containment are recorded in the
updated census; the signal and missing-row rejection controls remain intact.

The subsequent release-build heap merge adds synchronous probes in
`next.config.test.ts`. Their original results are consumed before fixture
cleanup, and the enclosing service contains interrupted descendants. The
census includes this additional current-main file without changing audit rules.

The subsequent delivery-progress merge adds three launch files:
`registry.writerWait.test.ts`, `registryLockHolderFixture.ts` and
`structuredMessageDelivery.sqlite.test.ts`. The two suites retain their original
Bun handles and await exits in finally; shared lock-holder callers await close
before deleting their private databases. Spawn registration and the private
runner service already cover these launches, including interrupted readiness,
cycling and shutdown. Their census rows preserve the strict missing-row and
historical-PID rejection controls.

The subsequent transcription-setup merge adds synchronous Python and shell
launches in `scripts/setup-whisper.test.ts`. The test consumes their original
results before fixture cleanup and caps the setup command at 30 seconds.
Its mocked installer and transcription helpers inherit the enclosing runner's
containment. The additional synchronous census row keeps the current-tree
audit complete with the same rejection rules.

The merge of current main on 2026-12-18 adds eight launch files. The test
files follow the same classification as the 2026-12-17 reconciliation:
`storageRetention.test.ts` and `toolCacheRetention.test.ts` own their restarted
Bun handles and await each exit. `local-gate.lint.merge.test.ts`,
`local-gate.runner.test.ts` and `publication-memory.test.ts` launch only
synchronously. `check-worker-broker.ts`, `dg-run-step.ts` and
`toolCacheRetention.ts` are publication or product modules that tests name, so
they join the exclusion table. The audit rules are unchanged.
