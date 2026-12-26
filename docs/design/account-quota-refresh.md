# Account quota refresh and accounts GET

## Incident on 2026-12-02

**Observed.** The investigation began with the serving installation at `bae8e647`. The user journal for `delegatus.service`, from 03:24 through 07:11 UTC, recorded 15 inventory worker memory-limit terminations between 03:33:21 and 07:06:31. The last reported 1,649 MiB and SIGKILL against a 1,536 MiB limit. The durable `maintenance/account-migrations.json` recorded the same final memory-cap outcome. In `agent-registry.sqlite`, the Claude and Codex auto-balance records in `registry_meta` ended at 03:37:17.239 and 03:37:17.256 respectively. All four current Codex and three current Claude account observations came from that second and shared a boot identifier. The Antigravity observation also dated from that second. Historical rows were excluded from those counts.

**Inferred from the records and the deployed code.** Two paths could refresh quota in that release, and the records explain only one of them.

- The inventory worker owned the autonomous per-minute timer. Each inventory pass had to finish its scan, reconciliation and routing before it reached quota. A memory termination discarded that progress and the next inventory start waited 15 minutes. With fifteen kills between 03:33:21 and 07:06:31, this path never reached quota after startup. The journal establishes this.
- The Viewer's fast controller also ran quota, through `ownedQuotaTick`, on every requested migration tick. Structured message delivery, the pipeline engine and the account routes request such ticks. Whether any fast tick ran between 03:37:17 and 07:11 is not established: no retained record names fast ticks, and the journal for that day is no longer kept on the host. Two explanations fit the silence. First, no fast tick may have been requested in that window. Second, the startup quota owner may never have settled: one engine's tick can wait outside the 15-second per-account probe timeout (catalog lease, credential identity, commit wait, or a Copilot or Antigravity read). Every later fast tick then reattaches to the same unsettled owner and starts no new read. Both give one group of readings followed by silence.

The records establish the repeated kills and the last writes. They do not identify which inventory allocation crossed the limit, whether a fast tick ran, or whether a provider call hung. The design below holds under each of these causes: quota rides on neither path, and a read that never settles ends with its worker and is started again.

Read-only sources included the following journal filter, the maintenance record, and SQLite connections opened with `mode=ro`. No provider request, refresh, deployment or process restart was used in the diagnosis.

```sh
journalctl --user -u delegatus.service --since '2026-12-02 03:24 UTC' \
  --until '2026-12-02 07:11 UTC' -g '^\[account migration controller\]'
```

## Refresh ownership

The serving Viewer runs one resident quota worker beside the inventory, catalog and reaper workers (`startAccountWorker("quota")` in `src/lib/accounts/migration/controller.ts`). It starts with the Viewer, also when automatic account migration is switched off, and checks which accounts are due once a minute. Inventory shares neither its process nor its memory limit, so an inventory worker that keeps dying no longer stops the readings. When the quota worker itself exits, for a memory limit or any other reason, the Viewer starts it again after a second.

Each account has a 15-second probe timeout and each engine a 20-second deadline. Engines commit their results independently. A failed account retains its previous evidence, including its original timestamp. `state/maintenance/account-quota.json` keeps the last 32 outcomes per engine.

If a Codex probe times out, the worker can still read session `rate_limits` for the verified generation and account. The transcript keeps its event time and cannot renew authentication or establish live headroom.

A deadline stops the wait for a read, not the read. One that never settles keeps its engine, or its account's probe slot, for the life of the process, and every later poll skips it. The worker therefore checks before each poll how long its oldest unsettled read has run. At 90 seconds, which the second poll after the read started is the first to see, it logs the stall and exits. The fresh worker resumes from the saved observation times and retry deadlines. As it exits, the worker ends every Codex app-server process group it started. These groups are detached, so nothing else would end one that ignores its closed input. A worker killed outright cannot run that cleanup; its app-servers then see their input close.

The accounts panel shows a reading that stops advancing as stale. No other surface reports the refresh.

An earlier revision of this change started a new worker process for every pass. It was dropped on 2026-12-24 in favour of the resident worker, which had reached main in the meantime (#4930, #5230). On that day the serving installation's ledger showed 32 passes a minute apart for each engine, none cut at its deadline. The resident worker also keeps the registry open, where a new process per pass paid 1.5 seconds to open it.

## Claude and Codex polling

The worker checks the indexed busy conversations and the latest launch per
account. An admitted launch counts for ten minutes, including when a short turn
ends between polls. The registry prunes those timestamps on the next launch.
The session and general weekly windows take priority over activity.

| Account at the last successful read | Probe interval | Maximum age for live decisions |
| --- | ---: | ---: |
| Either window at or above 90% | 3 min | 7 min |
| Running work or a recent launch | 10 min | 14 min |
| Idle | 30 min | 34 min |

An account moving to a shorter interval is due on the first poll that sees
the change. A stable offset under 2.5 seconds spreads CLI starts within a poll.
A passed reset expires the old window and requests a read on that poll, subject
to a provider wait. Operator refresh runs immediately.

One missed read preserves the last live windows, observation time and
authentication check. The row records the attempt in `failedPollAt` and
the reason in provenance. The quota event reports a failure. This applies
to a timeout, network error, rate refusal, empty reply or older answer.
Sign-out, required reauthentication, a change of identity during a probe
and a reported limit take effect immediately.

A failed scheduled read is due again three minutes later, including after
a worker restart. A second miss makes the reading stale immediately. If
the worker or reply is late, the maximum age is one interval plus the
three-minute retry and one minute of grace. For example, a busy account
read at minute 0 can miss minute 10, retry at minute 13 and remain current
through minute 14 only while that retry has yet to answer.

A Claude usage request refused with HTTP 429 waits until the later of
`Retry-After` and the exponential backoff (1, 2, 4, 8, then 15 minutes).
The shared disk cache and the quota row carry the deadline. The worker,
footer and launch checks respect it. For freshness, a longer provider wait
replaces the three-minute retry allowance, up to 15 minutes. A ten-minute
wait therefore gives a busy reading at most 21 minutes. A longer provider
deadline still blocks probes for its full duration. The worker schedules a
Claude wake when a deadline lands between minute ticks. A failed manual
override keeps the outstanding provider deadline even when the new failure
has another cause. The active account line keeps the retry time in its
warning while the last reading is still fresh.

Launch checks update the observation after credential validation. A new
exhausted window or a demand to sign in takes effect before another launch
can reuse the row during backoff. An operator read publishes its Claude
snapshot only after checking the account and credentials again. A timeout
counts as a miss, as does a failed Codex read with only an older transcript.
Turbo checks a retained zero balance against its own observation time.

The accounts panel, account limits tool, launch selection, automatic
balancing, seat rotation and pause conditions, proactive reserve, footer,
pipeline recovery and unknown-reset parks use the same bounds. Evidence
without a known interval keeps five minutes. A retained window keeps its
own timestamp and can use at most five minutes. A predicted reset or an
old observation cannot release a paid-credit stop. Turbo treats missing
or stale balance evidence as paid.

These are intervals between probe attempts. A crossing first becomes visible
when a probe returns it. Claude still runs `/usage` on the signed-in account,
so a single read can still scan the full local history.

## Decisions from a stale observation

| Consumer | Earlier behavior | Current behavior |
| --- | --- | --- |
| Project and headless selection, Codex | A recent reading could still exclude the account after the window's reset. | A window whose reset passed after it was read, or an observation past its freshness bound, supplies unknown capacity. A reading taken after the reset is current. Within the allowed pool, confirmed headroom wins over unknown capacity. A still-current governing window can independently prove exhaustion. The provider's own answer that the limit is reached also holds through a passed reset, while that answer is current. |
| Project and headless selection, Claude | A spent window excludes the account until its named reset, at any age of the reading. A passed reset ends that. | The same. Claude work waits on its account until the reset and asks the operator, so an aged reading must not end the wait. A window with room left whose reset has passed supplies unknown capacity, unless a current reading says the limit is reached. |
| Next chosen, accounts panel and account limits tool | Selection inherited those exclusions. Freshness followed the observation and authentication clocks, even across a window reset. | The selector applies the same eligibility as launch. The panel and tool retain the last values and their timestamp and report the expired quota as stale. |
| Launch admission and suspended stages, Codex | A confirmed subscription cutoff could continue blocking a replacement on an aged reading. | Capacity-required launches and replacements can use an authenticated account with unknown capacity, except a replacement whose hold rests on a paid balance (below). Existing project bindings and authentication checks still apply. Admission uses a bounded live recheck for ambiguous exhaustion. |
| Paid-credit guard | A retained paid balance at the configured usage cutoff held a launch until fresh evidence of headroom or spending approval. An aged live reading with a future reset could skip the admission recheck. | The spending hold survives both age and predicted reset. Admission can re-read the account once its live evidence ages. A failed read cannot authorize spending. |
| Suspended Codex stage below the paid-credit cutoff | The provider can say the limit is reached while the windows still show room, so the guard does not apply. The stage's hold ended only at a named reset or on a newer reading with capacity. | The same while the account's last known balance is paid and spending is not approved. The hold remembers the balance, so a later reading without one does not end it. Without a paid balance the hold can end when the observation expires and current capacity is unknown. |
| Codex auto-balance, proactive reserve and seat quota conditions | A clock-fresh reading could still describe an expired window. | A reset invalidates that evidence. Automatic moves and discretionary reservations require confirmed headroom. A seat condition waits for a current reading of the named window. |

## Handler measurement

These numbers come from December 2, from this change before main's resident quota worker was merged into it. That revision also read a refresh health record in the handler (0.6 ms median), which no longer exists. The base was main on that day. The registry read and the version-probe handling measured here are the ones in the handler now.

The stage copied both SQLite databases with the SQLite backup API, using a read transaction for each source. The registry copy was 4,430,888,960 bytes with 28,716 conversation rows and 384 migration intents. The state database was 2,246,012,928 bytes with 439 rows in the accounts collection. The isolated catalog returned four Codex accounts and three Claude accounts. Empty local credential documents supplied file-presence checks. Four local executable fixtures took one second to answer a version probe. They used no credentials or provider services.

The scratch driver alternated the base and candidate sequentially, with one new Bun 1.4.0 process per side per pair, on the same database copies, Linux x86-64 host and CPUs 4–7 of 24. It timed the real GET through JSON response construction. Each process measured the first read with an open registry, a request with the normal startup snapshot prepared and a new version check in flight, then a request with warm CLI results. Registry construction was timed separately. The one-second fixture makes the CLI contribution reproducible. The original 5,065 ms browser measurement has no per-step trace.

Each side ran the instrumented handler under `taskset -c 4-7` with a private HOME, XDG_CONFIG_HOME, TMPDIR and `LLV_STATE_DIR`. That driver lived in the stage's scratch directory and was not retained; its samples were.

Measurements ran from 07:33 through 07:39 UTC on December 2. Host load averages (one, five and fifteen minutes) ranged from 14.17–23.39, 15.80–18.79 and 13.18–14.94 on the base, and 14.38–23.51, 16.73–18.84 and 13.57–15.01 on the candidate. Each cell below summarizes 12 samples in milliseconds. Nearest-rank p95 is the largest of 12.

| GET condition | Base median | Base p95 | Candidate median | Candidate p95 |
| --- | ---: | ---: | ---: | ---: |
| Open registry, first snapshot | 6,964.9 | 8,590.9 | 60.1 | 78.3 |
| Prepared snapshot, CLI check in flight | 1,008.9 | 1,014.7 | 11.0 | 26.6 |
| Prepared snapshot, warm CLI | 23.1 | 33.7 | 10.5 | 15.3 |

The first registry read alone took 6,874.4 ms median on the base and 7.1 ms on the candidate. The original handler obtained the registry-wide snapshot, enumerated migration rows, then awaited four version probes. The candidate reads account metadata, finds eligible migration intents and counts their conversation phases with indexed predicates. The handler reads each command's presence and path from disk on every request and does not wait for the version probe. It serves the last completed version while the command resolves to the same binary, and no version until a check of that binary completes. The disk check on every request was added after these measurements.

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
| Response construction | 3.0 | 2.0 |

Opening the registry itself at process startup took 1,967.8 ms median on the base and 2,041.9 ms on the candidate (p95 2,277.8 and 2,927.9 ms). The serving Viewer opens it before these handler timings. The measurements cover the server handler on recorded data. Verification on a deployed release belongs to the release owner.
