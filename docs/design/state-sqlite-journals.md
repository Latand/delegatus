# SQLite histories and journals: remaining work

Inventory: 2026-10-23, starting at `134a29c6`, against the continuation of
`state-sqlite-migration.md` §2.1 and §8. The predecessor records slices 1–7
as shipped, including slices 5b and 6. This change delivers the lifecycle
digest cursor portion of slice 8. The other portions remain open.

## Lifecycle digest cursor contract

`src/lib/lifecycle/digest.ts` owns `lifecycle-digests.json`. Its only product
caller is the `lifecycle_events` MCP binding's digest mode in
`src/lib/mcp/bindings.ts`.
Acknowledging polls advance a cursor and a rate-limit timestamp; dry polls
read them; `seedLifecycleDigestCursor` initializes an absent unscoped cursor
at the journal head; `readDigestSubscriber` reads that unscoped cursor.
There is no other direct file reader or writer in tracked sources or scripts.

The default is version 1 with no subscribers. Each key is the existing
length-prefixed serialization of subscriber, project, pipeline and
conversation, including empty scope fields. Import preserves normalized
`cursorSeq`, `lastRelayAt` and `updatedAt` values. The existing normalizer
supplies cursor zero, a null last relay and the epoch timestamp for missing
fields. An unreadable legacy file starts an empty subscriber set, preserves
the damaged bytes and records the import gap. This can replay a digest.

The `lifecycle_digests` collection in `state.sqlite` holds one row per scope.
SQLite keys use JSON string encoding so arbitrary UTF-16 strings, including
lone surrogates, round-trip through row revision queries. Legacy imports and
rollback mirrors retain the original length-prefixed JSON object keys.
Reads use a keyed lookup. Empty and rate-held polls evaluate without writer
admission. A due acknowledgment reads and evaluates again inside its writer
transaction so a competing acknowledgment cannot emit the same relay twice.
Seeding and acknowledgment use a transaction with
a two-row-operation budget: one lookup and at most one upsert. No subscriber
snapshot is read during a poll, and no application cursor cache is added.
The journal content and relay policy remain unchanged. Busy journal reads
defer through the shared admission helper under `lifecycle.digest.journal`.

The shared `smallStore` and `LegacyDocumentStore` implementation provides
zero-timeout lock admission, release authority checks, count and digest
verification, import recovery, retained source bytes, tombstones and
revision-aware reconciliation. A storage refusal returns no successful
acknowledgment. `LEGACY_COLLECTIONS` registers activation import and the
demotion mirror, including the deployment adapter's existing checkpoint
path. A rollback release receives the original JSON document shape.
Roll-forward preserves rows SQLite changed after that mirror and merges
legacy edits to other rows.

## Remaining inventory

| Portion | Current source and remaining work |
|---|---|
| Limits history | Shipped: collection `limits_history` (`src/lib/limitsHistoryStore.ts`), one row per series and UTC day plus `meta` and the quarantined `unattributed:` series. A poll appends to the current day and writes nothing inside the five-minute gap. Session readings expire after eight days. Weekly readings keep the same eight days of detail and up to 100 days through `weeklyHistorySamples`. The first poll of a new UTC day compacts each weekly day that left the eight-day window, keeping the last reading per hour, any lower balance it would hide, both sides of resets, the first zero, the first reading of the history and the first after pauses over 11 hours. It also keeps the reading before a low that rebounds and the last two of each day, so the Month tab can still tell one stale poll from a refill. It retains readings at interruptions in the reset clock and intermediate readings when combining small changes would create a reset. This preserves the 12-hour gap threshold and the exact endpoints of longer gaps. Roll-forward merges samples by timestamp. An older writer prunes each series it extends to eight days. |
| Reaper state | Shipped: collection `reaper` (`src/lib/reaperState.ts`), one row per transcript path with its sticky authorship and path-scoped stamp. A cycle writes only the paths whose evidence changed; the board and the files projection key read the collection revision. The always-empty `firstObservedAt` and the file-mtime `observedAtSec` signal had no reader and are gone. |
| Handoff lineage | Shipped: collection `handoff_lineage` (`src/lib/handoffLineage.ts`), one row per pane, transcript or conversation edge. Every process reads the same rows; the oldest child edges past 20,000 and exited panes are removed at the next write. |
| Lifecycle events | Moved (slice 8b): collection `lifecycle`, layout in `src/lib/lifecycle/journal.ts` and the migration design §4.2. Sequence, events, retired ids and spawn-failure receipts move together; recovery events still join on read and fold in with the next append; a trimmed event's replay is refused. An unparseable legacy file is refused at import, so the journal never restarts at sequence 0. |
| Run journals | The seat tick journal moved (slice 8b): collection `seat_tick_runs` (another path is its own collection, named after the path), one row per check plus its timing, both legacy rings imported into one ordered list and mirrored back as both rings. In the Viewer the async append runs on a worker thread (`src/lib/monitor/seatTickJournalWorker.ts`), and seat tick commits use process durability, as the legacy rings were appended without an fsync. `conversation-monitor/runs.ndjson` stays a file: nothing writes it since the CLI monitor retired (#1245), the busiest installation has none, and its ring holds 200 small lines. |
| Reset credits | Moved (slice 8b): collection `reset_credits`, the newest 4,096 entries in redemption order. The import reads the current file, which is all the legacy reader showed, and leaves the rotated `.1` beside it. A failed append still answers `recorded: false`. |
| Claude delivery ledger | Slice 9 stores each line of a session in order in `runtime-events.sqlite`. See [activation and rollback](#claude-delivery-activation-and-rollback). |
| Durability and cleanup already shipped | `src/lib/state/durability.ts` implements checks, backups, retention, fallback incidents, `sweepStaleTempFiles` and `removeDeadStateFiles`; activation starts them. The dead-file list already covers `orchestrator.json` and empty `pipelines.sqlite` / `registry.sqlite`. Preserve this implementation. |
| Files response cache | Rebuildable. A missing or interrupted persisted response leads to a live projection in `src/app/api/files/operatorProjection.ts`. The inputs are the scan and current state. The body and metadata need no additional durability for delivery. |

The cache helper itself already exists in `src/lib/state/durableJson.ts`.
`src/lib/scanner/links.ts` uses it for background-command, compact-chain and
Codex-lineage writes. Limits, reaper reports, host-retirement reports,
view-presence and controller heartbeats also use it. The project catalog lives in SQLite.
Scan snapshots and resource observations use a temp file, file fsync,
rename and directory fsync. Keep these already-durable writers.
No tracked product writer remains for `task-inbox-scan.json`.

Issues #1870, #1872, #1873 and #1904 were still open at inventory time.
The task store's first-touch marker probe in `src/lib/tasks/store.ts` still
calls `readStateImport` directly; #1904 remains separate. No WakaTime sync
implementation or `wakatime-state.json` reference exists in tracked product
sources, scripts or launchers at this revision; retain #1873 for reconciliation
with the retired integration.

## Claude delivery activation and rollback

A writable runtime host holds the release fence during import. A Viewer
from the previous release can still own engine hosts. Drain those writers
before upgrading. The importer also fences the file path on its worker
before taking the final snapshot. It preserves the original directory and
its files together as `claude-delivery-ledger.preserved` and places a
regular file at the old directory path on every platform. A predecessor
can send a matching pending id after a read alone, so even that lookup
must fail. The gate also covers fresh installations. A competing
directory creation or archive collision stops the switch.

A writer can already have an append descriptor. Before reading, the worker
checks for these with kernel read leases on Linux, lsof on macOS and
exclusive file opens on Windows. If the check fails, leave delivery fenced,
drain holders, verify support for the check and retry activation. A file
cache cannot authorize a SQLite append. The transaction checks the session
revision obtained with the replay, including revision zero.

Each session commits its ordered lines and source stamp together. A restart
skips unchanged sources and can finish an interrupted first import before publishing
`claude_delivery_ready`. SQLite retains the original line endings, including
an incomplete tail. The same replay rules apply and an unresolved tail blocks
appends. Each new append uses FULL durability. Receipt readers retry busy
SQLite operations within one second, including worker queue time. An expired
read fails and leaves the intent intact. Activity ingest waits for the
worker before classification. On failure it retries the same piece on
the next pass without committing its cursor.

Before writing legacy CLI input, the broker appends a queued record with
`legacyDispatch: true` against the revision it read, including for an
imported pending id. Replay retains the original queue position. An
unconfirmed claim blocks another write across broker restarts, even
if the broker stopped just before stdin. A matching echo can still
establish delivery. If the turn changes while the claim is being stored, the
broker refuses the send without writing. Only that running broker can use the
claim once more for a retry. The retry may carry a new turn fence, because the
delivery queue sends the running turn first and no turn once the host is idle.
The broker then appends the claim again with the new fence, and replay takes the
fence and turn placement of the newest claim. After a restart the claim stays
fenced. An id stored with another message, or with another fence and no such
proof, refuses that one send and leaves the host running.

An append refused for a changed revision stored nothing, so the writer replays
the session and decides again, up to eight times. An echo, another input or a
Viewer's confirmation can therefore land between a read and its append. A
deadline or any other failure gets no such retry, because its append may have
been stored.

The original ledger bytes stay intact. **A direct downgrade cannot see delivery
evidence added after activation.** The release owner must quiesce delivery
writers and fence dispatch before switching to a file-only broker. With the
new release available, run
`bun scripts/export-claude-deliveries.ts <runtime-journal> <fresh-directory>`
offline. Use only a successful export. Move the gate file
and any `.preserved` directory aside as a unit for safekeeping,
then install the exported directory as `claude-delivery-ledger` before letting
the previous release serve. Keep the matching runtime journal and receipts.
The export includes possible writes and completed proofs. A previous release
with the #5641 contract can reuse those proofs and keeps uncertain native
inputs fenced. For an outstanding legacy dispatch the export adds an
unverified receipt without a recipient id, which that broker refuses
to resend. Without that handoff, keep affected sends fenced. Concurrent
file and SQLite writers are unsupported. On re-upgrade the importer accepts
a matching prefix and adds any new suffix. Conflicting histories refuse
activation and require reconciliation.

Over-quota uploads run the image writer on a worker. It holds the same
writer lock across the reachability scan, deletion and publication. If the
scan fails, it releases the lock without deleting any candidate blobs.

## Compatibility and concurrent work

Retain imports, source archives, rollback mirrors, backups and fallback
incidents. #1872 removes compatibility on 2026-12-15, after at least two
releases following the last migration slice. Do not remove it in this lane.
The existing runtime-host deployment ordering in the migration plan applies.

At inventory time, none of the 36 open pull requests touched
`src/lib/lifecycle/digest.ts` or `src/lib/state/legacyCollections.ts`.
The group-chat lane's actual diff concerned bridge report presentation and
the legacy-flow lane's diff concerned frontend consumers. Their files are
outside this change.
