# Registry archive retirement

Implements category A of [the pinned design](design/delivery-cold-storage-retention.md).
The implementation retires only immutable archive versions that no cold mapping
names and whose order is below the current collection high-water mark. Every
reachable reservation, operation owner, receipt, custody record, journal receipt,
unresolved switch, pending send and uncertain delivery remains retrievable.
There is no new expiry for any of those records. Compatibility copies remain.

## Production hand-off

The seat runs every command from the installed revision with its normal
installation environment, after deployment. `$STATE` is the state directory.

1. [Report](#report) with `--dry-run`. The operator approves category A with
   the reported row count and bytes.
2. [Keep a backup aside](#keep-a-backup-aside).
3. [Approve](#approve): a fresh dry run and `--approve` back to back, repeated
   until one pair succeeds.
4. [Check](#check) that the approval is in force. Deletion starts an hour later.
5. [Undo](#undo) with `--revoke` within that hour keeps every version.

### Report

```sh
bun scripts/registry-archive-retirement.ts --dry-run
```

This command opens the registry read-only and prints JSON containing:

- `category: "A"`, `graceMs: 3600000`, `batchSize: 250`, `cycleBatches: 4`;
- per collection: `logicalRows`, `coldRows`, `hotBytes`, `compatibilityBytes`,
  `liveArchiveBytes`, `supersededRows`, `supersededBytes`, `eligibleRows`,
  `eligibleBytes`, and `highWaterRows`;
- `observed` rows/bytes and per-collection cumulative `retired` rows/bytes;
- read-only measurements `B1` (terminal reservations past the existing seven-day
  rule) and `B2` (evidence text on delivered owners settled over seven days ago);
- database `pages` (`pageSize`, `allocated`, `free`), a backup-method explanation,
  `scope: "listed-versions"`, inclusive ID `ranges`, the SHA-256 `catchUpDigest`
  of eligible fingerprints in ID order, the decision `predecessor`, the approval
  `digest`, and `approved: false`, which only says that this command approved
  nothing;
- `activeDigest`: the digest of the approval in force, or `null` when none is.

The `digest` binds exactly what an approval authorises: the target database
file, `category`, `scope`, `ranges`, `catchUpDigest`, `predecessor`, `batchSize`
and `graceMs`. Everything else in the report is a live measurement or an
explanation. A serving registry changes `collections`, `observed`, `retired`,
`B1`, `B2` and `pages` between two readings, and those changes keep the digest.
A new, changed or no longer eligible version changes it, as does any later
decision. An ordinary write to a cold record leaves its former version newly
eligible, so on a serving registry a digest can expire at any moment. The operator
therefore decides on category A and its totals, never on a digest.

Sum `eligibleRows` and `eligibleBytes` across the collections for category A's
reclaimable versions and payload bytes. `supersededRows` and `supersededBytes`
also count unmapped versions protected by the order fence, including versions
in collections with no current rows. Payload bytes describe one archive copy.
They are distinct from filesystem pages and actual backup write bytes.
The backup explanation states that the current hourly backup is a full
`VACUUM INTO`; the product has no incremental database backup.

A pending JSON import is refused until the serving writer publishes SQLite.

The dry run installs no schema and writes no registry records, ledger or approval.
SQLite may create its normal WAL reader sidecars when opening a WAL database;
it reads the committed WAL snapshot, including commits absent from the main file.
It never opens with `immutable`, which would omit concurrent WAL commits.

No production dry run, approval or deletion was performed in this implementation
lane. Historical production-copy amounts are in the pinned design; current
production amounts must come from the seat's report.

### Keep a backup aside

Deletion is permanent. The product keeps only the newest three registry backups,
so a few hours after deletion starts none of them holds the retired versions.
Before approving, copy the newest one out of the folder the product prunes:

```sh
ls -t "$STATE"/backups/sqlite/agent-registry-*.sqlite | head -1
cp <that file> <a folder outside $STATE/backups>
```

The copy takes about as much space as the registry. Hourly backups stop when
less than twice the database size is free, so check the free space first.
Versions superseded after that backup was taken are absent from it.

### Approve

After the operator approved category A, put the approved totals in `ROWS` and
`BYTES` and run the pair as one command:

```sh
ROWS=<approved eligibleRows> BYTES=<approved eligibleBytes> REPORT=$(mktemp)
bun scripts/registry-archive-retirement.ts --dry-run > "$REPORT" &&
jq -e --argjson rows "$ROWS" --argjson bytes "$BYTES" \
  '([.collections[].eligibleRows] | add) <= $rows * 1.1 and
   ([.collections[].eligibleBytes] | add) <= $bytes * 1.1' "$REPORT" &&
bun scripts/registry-archive-retirement.ts --approve "$(jq -r .digest "$REPORT")"
```

- Exit 0 with `approved: true` is success, whatever cleanup warning it prints.
- Exit 1 with `report digest changed` or `database is locked`: this command
  approved nothing. Run the same command again. This needs no new decision from
  the operator.
- `false` from the middle step: the set grew by more than 10% in rows or bytes
  over the approved totals. Show the operator the new totals and ask again.
- `registry decision changed`, another error, or no report: go to
  [Check](#check) before anything else.

The CLI regenerates the report and checks its digest. It works while the Viewer
writes to the registry: each transaction waits up to five seconds for the
writer lock. A longer wait fails the command without an approval. After each
page of 250 it leaves the lock free for 25 ms, so the Viewer's writers get their
turn. A list of 445,000 versions takes about 70 seconds to stage, and removing
an earlier list of that size, on a new approval or a withdrawal, about 70 more.
The new decision is already in force during that removal. A version that
becomes ineligible after the check drops out at observation or deletion. Each fingerprint covers
ID, collection, key, order and payload bytes. Staging writes up to 250 members
at a time under a new generation. The final transaction checks the reviewed
predecessor and file identity, replaces the SQLite decision and durably writes
`$STATE/registry-archive-retirement.json` before commit. This small marker
records the generation, digest, file identity, batch size and active flag.
The command retires no archive versions. A new approval replaces the entire
list and restarts the one-hour grace period at each member's first observation.

### Check

A command that ended without its report may still have approved: the decision is
committed before the report is printed. Read the state with `--dry-run`:

- `activeDigest` equals the digest given to `--approve`: that approval is in
  force with its complete list. Leave it, or run `--revoke`.
- `activeDigest` is `null`: nothing is approved. An earlier approval is gone
  too if the command died while recording its decision. Approve again.
- `activeDigest` is another digest: an earlier or a concurrent approval is in
  force.

When in doubt, run `--revoke`. `observed` counts listed versions waiting out
their hour. `retired` holds the cumulative totals of deleted versions; it is
unchanged from the report before the approval until deletion starts.

### Undo

To withdraw permission, use the coordinated command and check for a successful
exit with `revoked: true`, or for `activeDigest: null` in the next dry run.

```sh
bun scripts/registry-archive-retirement.ts --revoke
```

`--revoke` stops further deletion. It restores nothing: versions already
retired are gone. It prevents all deletion only until the grace period ends,
one hour after the reaper first observes the list. The reaper can do that right
after the approval, so count the hour from the start of the `--approve` command.

The only way back for a retired version is the backup kept aside. The product
has no command that restores it, and putting it back replaces the whole
registry: every conversation, delivery and receipt change written since that
backup is lost, and the Viewer and the runtime host must be stopped meanwhile.
That is a separate operation of the release/operations owner with its own
operator approval.

Approval, withdrawal and each retirement batch take the same SQLite writer.
A batch already holding it can finish before withdrawal. After acknowledgement
the superseded generation cannot commit a deletion. A busy or failed command
does not confirm withdrawal. Leave the marker in place, including after revoke.
Manual removal cannot fence a running batch. Never copy a marker from a backup.
If the marker and SQLite decision disagree after interruption or restore,
retirement stops. A different inode invalidates the grant. An in-place restore
must still match every reviewed fingerprint at observation and deletion.
Legacy lists and ledger entries confer no rights. B1 and B2 have no apply path.

### Afterwards

The seat verifies the next 24 hours of hourly backup sizes, `registry.retire`
samples during busy hours, and the ledger/totals against the approved
report. The deployed pass's production behaviour and these observations belong
to the release/operations owner. A full live-file `VACUUM`, dropping compatibility
copies, changing backup policy and diagnosing opt-out churn remain deferred.

## Shared contracts and bounds

| Surface | Producers, consumers and safeguards |
| --- | --- |
| `registry_archive` | `archiveInactiveRegistryRows` inserts immutable versions. Retirement is the only product delete path. The guarded trigger requires ledger membership, no mapping of any identity and a lower order than the collection maximum. The immutable update guard remains. |
| `registry_cold` | The archive writer inserts mappings; compatibility-row promotion/deletion triggers remove them. `registry_records`, lazy readers, projectors and grant readers consume their exact version IDs. `registry_cold_archive(archive_id)` bounds both the guard lookup and SQLite foreign-key child checks. |
| `registry_rows` | All existing logical writers and compatibility readers retain their existing rows, copies, defaults and promotion triggers. Their maximum order fences retirement; a collection without current rows keeps every archive version because its high-water mark is unknown. |
| Startup | `installRegistryArchive` installs the decision, members, totals, due index and replacement guard inside the startup transaction and `assertStateStartupMutation` fence. |
| Approval | The reaper checks the marker against the SQLite decision before preparation and under every admitted writer. Only that generation can supply members. Successful decisions reclaim earlier inactive membership in pages of 250. Staging and reclaiming leave the writer lock free for 25 ms after each page. Interrupted staging or cleanup can leave unreachable rows until another successful decision. |
| Observation | `registry_archive_members_due(generation,observed_at,id)` selects up to 2,000 unobserved members. A writer rechecks each candidate and records its first observation once. Missing, changed or ineligible versions drop out of the list. An exhausted grant requires no writer. |
| Retirement | At most four admitted transactions per cycle, each selecting up to 250 due ledger entries through the due index. Eligibility is rechecked; deletes, totals and ledger cleanup commit together. Each transaction releases its lock before the asynchronous yield. The pass writes no logical revision or registry change-journal entry. |
| Held views | Lazy row reads, grant hydration and batched projections raise `DatabaseReplacedError` on a retired version. Callers request a fresh snapshot. Reopening after a restore clears the caches even if an earlier issued snapshot has expired. Existing SQLite read transactions retain their WAL snapshot. |
| Backup | The hourly scheduler and worker detect committed deletions through the retired-row totals alongside the logical revision. Observation keeps backups on their ordinary schedule. Retired pages enter the freelist and the next full `VACUUM INTO` omits them. |

The inventory worker logs `registry.retire` samples for admitted transactions,
including rollbacks. Each sample records waiting time, transaction time, failure,
observation and due counts, and committed retirements. The in-process buffer
keeps 1,024 samples. Check for dropped samples and process restarts. For a busy
window pool the raw `transactionMs` values and take rank `ceil(0.99 × count)`
in ascending order. Report `waitMs` and failures separately. A missing or
changed guarded trigger refuses retirement.

## Disposable verification

```sh
bun scripts/measure-registry-archive-retirement.ts --fixture
```

Run through the gate wrapper with private HOME, XDG_CONFIG_HOME, LLV_STATE_DIR,
and TMPDIR, and a closed Viewer control URL. This command accepts no database
input: it creates a fresh synthetic fixture below TMPDIR, preserving the measured
production collection distribution. It reports per-collection physical payloads,
logical rows, allocated/free pages, two full backup file/write-byte measurements
on each side, preservation digests, and transaction timings. It removes only the
fixture root it created. Filesystem write-byte counters use Linux `/proc/self/io`;
other systems report them as null.

`registryArchiveRetirement.test.ts` exercises the actual controller and storage
path. Its child process kills itself with SIGKILL after its second committed
retirement batch. Another child resumes the persisted ledger; a third is a no-op.
Raw reachable/compatibility/mapping digests, every unsettled class and product
operation/message-key/launch-attempt replay reads remain equal. Tests cover the
grace, trigger refusal, rollback, high-water marks, ID gaps, concurrent observers,
approval withdrawal, a missing guard, held views and the cycle cap. The minimum SQLite 3.39 check must include the child processes.
The CLI tests cover pre-upgrade read-only reporting, stale approval, bad arguments,
a missing database and a pending import in default or explicit SQLite mode. `stateOwnership.entryPoints.test.ts` starts the real CLI
with an operator-shaped disposable home and no owner token preset.

### Outstanding verification

Collect matched before and after reports on the revised synthetic fixture.
It checks the three history counts per collection against the design, with
older IDs for current cold keys, promoted hot keys and deleted keys.
Run the approved cycle case in `src/lib/reaperRuntime.performance.test.ts`
with peer reads and commits. Record SQLite 3.39 including restart children,
replay, journal evidence, reaper behaviour and state ownership separately.
Compare failure diagnostics on equivalent base and candidate exports.
The deployed backup series and busy-hour observations remain outstanding.

### Historical fixture result

The retained record is [evidence/registry-archive-retirement.json](../evidence/registry-archive-retirement.json).
That earlier synthetic fixture used disjoint historical keys. It predates
`supersededRows`, `supersededBytes`, `catchUpDigest` and exact list approval.
Its generated payloads differ from the production copy. These numbers apply
only to that earlier full-backup run.
The same recorded fixture supplied both before and after observations.

| Measurement | Before | After |
| --- | ---: | ---: |
| Logical rows | 197,898 | 197,898 |
| Cold logical rows, counted once | 163,118 | 163,118 |
| Superseded eligible versions | 321,240 | 0 |
| Eligible archive payload bytes | 552,988,136 | 0 |
| Allocated database pages, 4,096 bytes each | 703,751 | 707,979 |
| Free pages | 0 | 202,898 |
| Used pages | 703,751 | 505,081 |
| Full backup file bytes, both samples | 2,837,069,824 | 2,028,945,408 |
| Process bytes written, sample 1 | 2,837,204,992 | 2,029,215,744 |
| Process bytes written, sample 2 | 2,837,204,992 | 2,028,957,696 |

The backup file is 808,124,416 bytes smaller (28.5%). The live file retains its
allocated pages, including the ledger's temporary allocation; 202,898 pages
become reusable. All preservation digests match, with zero malformed mappings,
no foreign-key violations and an `ok` integrity check. Totals record exactly
321,240 retired versions and 552,988,136 payload bytes. One run of 1,286 delete
transactions, including the final empty transaction, observed p50 17.2 ms,
p99 34.0 ms and maximum 51.0 ms. These timings describe this disposable run;
production busy-hour verification remains with the seat.
