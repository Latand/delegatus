# Account quota refresh and accounts GET

## Incident on 2026-12-02

**Observed.** The investigation began with the serving installation at `bae8e647`. The user journal for `delegatus.service`, from 03:24 through 07:11 UTC, recorded 15 inventory worker memory-limit terminations between 03:33:21 and 07:06:31. The last reported 1,649 MiB and SIGKILL against a 1,536 MiB limit. The durable `maintenance/account-migrations.json` recorded the same final memory-cap outcome. In `agent-registry.sqlite`, the Claude and Codex auto-balance records in `registry_meta` ended at 03:37:17.239 and 03:37:17.256 respectively. All four current Codex and three current Claude account observations came from that second and shared a boot identifier. The Antigravity observation also dated from that second. Historical rows were excluded from those counts.

**Inferred from the records and the deployed code.** Two paths could refresh quota in that release, and the records explain only one of them.

- The inventory worker owned the autonomous per-minute timer. Each inventory pass had to finish its scan, reconciliation and routing before it reached quota. A memory termination discarded that progress and the next inventory start waited 15 minutes. With fifteen kills between 03:33:21 and 07:06:31, this path never reached quota after startup. The journal establishes this.
- The Viewer's fast controller also ran quota, through `ownedQuotaTick`, on every requested migration tick. Structured message delivery, the pipeline engine and the account routes request such ticks. Whether any fast tick ran between 03:37:17 and 07:11 is not established: no retained record names fast ticks, and the journal for that day is no longer kept on the host. Two explanations fit the silence. First, no fast tick may have been requested in that window. Second, the startup quota owner may never have settled: one engine's tick can wait outside the 15-second per-account probe timeout (catalog lease, credential identity, commit wait, or a Copilot or Antigravity read). Every later fast tick then reattaches to the same unsettled owner and starts no new read. Both give one group of readings followed by silence.

The records establish the repeated kills and the last writes. They do not identify which inventory allocation crossed the limit, whether a fast tick ran, or whether a provider call hung. The design below holds under each of these causes: quota no longer rides on either path, and a pass that does not finish is ended and followed by the next.

Read-only sources included the following journal filter, the maintenance record, and SQLite connections opened with `mode=ro`. No provider request, refresh, deployment or process restart was used in the diagnosis.

```sh
journalctl --user -u delegatus.service --since '2026-12-02 03:24 UTC' \
  --until '2026-12-02 07:11 UTC' -g '^\[account migration controller\]'
```

## Refresh ownership

The serving Viewer schedules quota at startup and 60 seconds after each completed pass. Each pass runs in a new worker process at background priority (`nice` 10, lowest best-effort I/O priority) inside a maintenance scope with a 1 GiB kernel memory limit, the same placement the inventory worker uses. The worker uses the existing provider readers and the existing 15-second per-account timeout. Each engine commits its results independently. A failed account retains its previous evidence, including its original timestamp.

If a Codex probe times out, the worker can still read session `rate_limits` for the verified generation and account. The transcript keeps its event time and cannot renew authentication or establish live headroom.

A 45-second parent deadline ends a wedged pass. The parent first sends SIGTERM, and kills the worker five seconds later if it is still running. The next pass uses a fresh process. The worker ends every Codex app-server process group it started when it exits, whether it exits on its own after the controller stopped waiting for a probe, on SIGTERM, or because release ownership moved. These groups are detached, so nothing else would end one that ignores its closed input. A worker killed outright, by the kernel memory limit or after the grace, cannot run that cleanup; its app-servers then see their input close.

The Viewer appointment, worker stdin lifetime and an exclusive process-owned file lock cover release succession. The worker rechecks release ownership at admission and inside the quota write. Linux installations with `setpriv` also reap the worker on parent death in the kernel.

The worker reports its result in its exit status: every engine committed, every engine committed with a number of accounts that kept their previous evidence, or no commit. The worker keeps the per-engine 20-second deadline and attempt history in `account-quota.json`. The separate `account-quota-refresh` maintenance record counts passes in a row without a commit across restarts, without delaying retries; accounts that failed inside a committed pass are its `errors` and do not count as a failed pass. `GET /api/accounts` returns the last pass, the consecutive count and `stalled`. `stalled` is true after three passes in a row without a commit, or after three intervals without a recorded pass, counted from the last record or, when the Viewer has recorded none, from the scheduler's start. One account that always fails therefore leaves the refresh healthy while its own stale mark stays visible. The per-account stale mark remains the visible indication in the interface. Inventory continues under its existing memory limit.

## Cost of a pass

A pass is new work for the Viewer's host: the base read quota inside the resident inventory worker or the Viewer, where the registry was already open. On 2026-12-19, around 13:00 UTC, the stage measured one pass as the worker runs it, at its priority (`nice` 10, best-effort I/O priority 7), on SQLite backup copies of the serving installation's registry (4,993,761,280 bytes, 35,182 conversation rows) and state database (3,098,329,088 bytes). A stub provider port supplied three Claude accounts, four Codex accounts and one Antigravity account and answered at once, so no credential or provider was touched; provider wait is network time the base paid too. Each run was a new Bun 1.4.0 process with a private HOME, TMPDIR and `LLV_STATE_DIR`. One warm-up run, whose first open of the copy took 20.2 s, was excluded. Twelve runs followed, at one-minute load averages from 5.8 to 6.6 on a 20-thread host.

| Per pass, 12 runs | Median | Largest |
| --- | ---: | ---: |
| Module graph import | 227 ms | 296 ms |
| Registry open | 1,531 ms | 1,784 ms |
| Four engine reads and commits | 251 ms | 289 ms |
| Wall time, process start to exit | 2.0 s | 2.3 s |
| CPU time, user and system | 2.0 s | 2.3 s |
| Peak resident memory | 117 MiB | 119 MiB |

At one pass per minute or more, that is about 3% of one hardware thread at background priority. The 1 GiB scope limit leaves eight times the measured peak. Every run committed all four engines. A resident worker that keeps the registry open would remove the 1.5 s open but needs its own liveness protocol to stay killable per pass; it is deferred. The driver, its launcher and the samples are retained in the stage's evidence directory.

## Decisions from a stale observation

| Consumer | Earlier behavior | Current behavior |
| --- | --- | --- |
| Project and headless selection | An old Claude 100% reading could exclude its account until the predicted reset. An otherwise recent reading could still exclude Codex after reset. | An expired subscription window or an observation older than five minutes supplies unknown capacity. Within the allowed pool, confirmed headroom wins over unknown capacity. A still-current governing window can independently prove exhaustion. |
| Next chosen, accounts panel and account limits tool | Selection inherited those exclusions. Freshness followed the observation and authentication clocks, even across a window reset. | The selector applies the same eligibility as launch. The panel and tool retain the last values and their timestamp and report the expired quota as stale. |
| Launch admission and suspended stages | A confirmed subscription cutoff could continue blocking a replacement on an aged reading. | Capacity-required launches and replacements can use an authenticated account with unknown capacity. Existing project bindings and authentication checks still apply. Admission uses a bounded live recheck for ambiguous Codex exhaustion. |
| Paid-credit guard | A retained paid balance at the configured usage cutoff held a launch until fresh evidence of headroom or spending approval. An aged live reading with a future reset could skip the admission recheck. | The spending hold survives both age and predicted reset. Admission can re-read the account once its live evidence ages. A failed read cannot authorize spending. |
| Auto-balance, proactive reserve and seat quota conditions | A clock-fresh reading could still describe an expired window. | A reset invalidates that evidence. Automatic moves and discretionary reservations require confirmed headroom. A seat condition waits for a current reading of the named window. |

## Handler measurement

The stage copied both SQLite databases with the SQLite backup API, using a read transaction for each source. The registry copy was 4,430,888,960 bytes with 28,716 conversation rows and 384 migration intents. The state database was 2,246,012,928 bytes with 439 rows in the accounts collection. The isolated catalog returned four Codex accounts and three Claude accounts. Empty local credential documents supplied file-presence checks. Four local executable fixtures took one second to answer a version probe. They used no credentials or provider services.

The scratch driver alternated the base and candidate sequentially, with one new Bun 1.4.0 process per side per pair, on the same database copies, Linux x86-64 host and CPUs 4–7 of 24. It timed the real GET through JSON response construction. Each process measured the first read with an open registry, a request with the normal startup snapshot prepared and a new version check in flight, then a request with warm CLI results. Registry construction was timed separately. The one-second fixture makes the CLI contribution reproducible. The original 5,065 ms browser measurement has no per-step trace.

Each side ran the instrumented handler under `taskset -c 4-7` with a private HOME, XDG_CONFIG_HOME, TMPDIR and `LLV_STATE_DIR`. That driver lived in the stage's scratch directory and was not retained; its samples were.

Measurements ran from 07:33 through 07:39 UTC on December 2. Host load averages (one, five and fifteen minutes) ranged from 14.17–23.39, 15.80–18.79 and 13.18–14.94 on the base, and 14.38–23.51, 16.73–18.84 and 13.57–15.01 on the candidate. Each cell below summarizes 12 samples in milliseconds. Nearest-rank p95 is the largest of 12.

| GET condition | Base median | Base p95 | Candidate median | Candidate p95 |
| --- | ---: | ---: | ---: | ---: |
| Open registry, first snapshot | 6,964.9 | 8,590.9 | 60.1 | 78.3 |
| Prepared snapshot, CLI check in flight | 1,008.9 | 1,014.7 | 11.0 | 26.6 |
| Prepared snapshot, warm CLI | 23.1 | 33.7 | 10.5 | 15.3 |

The first registry read alone took 6,874.4 ms median on the base and 7.1 ms on the candidate. The original handler obtained the registry-wide snapshot, enumerated migration rows, then awaited four version probes. The candidate reads account metadata, finds eligible migration intents and counts their conversation phases with indexed predicates. The handler serves the last completed CLI result while the probe runs. On process start it can report executable presence and a nullable version until the first check completes.

| Step on a prepared snapshot with a CLI check in flight | Base median, ms | Candidate median, ms |
| --- | ---: | ---: |
| Registry read, including candidate phase counts | 0.5 | 2.7 |
| Bindings and project aliases | 1.1 | 1.3 |
| Account catalogs and selection | 3.0 | 3.1 |
| Codex account projection | 0.4 | 0.4 |
| Claude account projection | 0.3 | 0.3 |
| Collect migration phases in JavaScript | 11.0 | Included in registry read |
| Migration and auto-balance projections | 5.1 | 0.5 |
| Wait for version probes | 984.3 | 0 |
| Refresh health read | — | 0.6 |
| Response construction | 3.0 | 2.0 |

Opening the registry itself at process startup took 1,967.8 ms median on the base and 2,041.9 ms on the candidate (p95 2,277.8 and 2,927.9 ms). The serving Viewer opens it before these handler timings. The measurements cover the server handler on recorded data. Verification on a deployed release belongs to the release owner.
