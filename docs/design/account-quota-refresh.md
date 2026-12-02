# Account quota refresh and accounts GET

## Incident on 2026-12-02

**Observed.** The investigation began with the serving installation at `bae8e647`. The user journal for `delegatus.service`, from 03:24 through 07:11 UTC, recorded 15 inventory worker memory-limit terminations between 03:33:21 and 07:06:31. The last reported 1,649 MiB and SIGKILL against a 1,536 MiB limit. The durable `maintenance/account-migrations.json` recorded the same final memory-cap outcome. In `agent-registry.sqlite`, the Claude and Codex auto-balance records in `registry_meta` ended at 03:37:17.239 and 03:37:17.256 respectively. All four current Codex and three current Claude account observations came from that second and shared a boot identifier. The Antigravity observation also dated from that second. Historical rows were excluded from those counts.

**Inferred from the records and the deployed code.** Viewer instrumentation started the accounts controller after release admission. Its fast reconciliation could take the initial reading. The autonomous timer belonged to the inventory worker. Each inventory pass had to finish its scan, reconciliation and routing before reaching quota. Memory termination discarded its progress and scheduled another inventory start after 15 minutes. This explains the single group of readings followed by silence across both providers. The records establish the repeated kills and the last writes. They do not identify which inventory allocation crossed the limit or record a hung provider call.

Read-only sources included the following journal filter, the maintenance record, and SQLite connections opened with `mode=ro`. No provider request, refresh, deployment or process restart was used in the diagnosis.

```sh
journalctl --user -u delegatus.service --since '2026-12-02 03:24 UTC' \
  --until '2026-12-02 07:11 UTC' -g '^\[account migration controller\]'
```

## Refresh ownership

The serving Viewer schedules quota at startup and 60 seconds after each completed pass. The quota worker uses the existing provider readers and the existing 15-second per-account timeout. Each engine commits its results independently. A failed account retains its previous evidence, including its original timestamp. A 45-second parent deadline ends a wedged pass. The next pass uses a fresh process. The Viewer appointment, worker stdin lifetime and an exclusive process-owned file lock cover release succession. The worker rechecks release ownership at admission and inside the quota write. Linux installations with `setpriv` also reap the worker on parent death in the kernel.

The `account-quota` maintenance record counts failures across restarts without delaying retries. `GET /api/accounts` returns the last outcome, failure count and `stalled` after three failed passes or three intervals of silence following a recorded pass. The per-account stale mark remains the visible indication. Inventory continues under its existing memory limit.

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

```sh
"$TMPDIR/bench/paired-delivery" "$(command -v bun)"
# Each side runs the instrumented handler under taskset -c 4-7,
# with private HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR.
```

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
