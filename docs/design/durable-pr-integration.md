# Durable PR integration

The merge runner keeps base updates in the outcome that owns the PR. It
preserves the original stages and reports. A clean mechanical update enters
`integration-review` on its confirmed head. Conflicts enter
`integration-resolve` first. The ordinary stage controller runs the review,
fixes and publication checks. A review of the old head cannot approve a new
integration.

## Recovery

`PipelineMerge.integration` stores the desired base, expected remote head,
requirements, policy revision, workspace scope, delivery epoch, attempt
binding and batch cursor. Before reopening delivery the controller reads the
remote branch and checks the reservation and ownership in the delivery
transaction. An existing legacy refresh retains its owner. An unstarted
reservation keeps its original replay key and digest when adopted. If its
branch is missing, the runner confirms the open PR, head and base tip with
the forge and saves the branch before admission. A retry of an unstarted
integration returns to that admission path. Landing still requires review
of the integrated head.

On explicit retry, the runner confirms the open PR, head and base branch.
If the tip moved, the delivery transaction can replace an unused reservation
after checking the prior receipt, publication state and owner. It keeps the
first reservation key and any earlier receipts. An expired batch can restart
with one item after earlier items and pending writes have settled. A failed
remote probe leaves the old tuple intact.

A clean base update can reach the PR just before another base conflicts.
The resolver uses the acknowledged commit as its starting point. The
checkout verifies ownership, the exact remote tip and fast-forward ancestry
before advancing the worktree. Planning and pushing a base update, including
a replay, require current workspace access and the original policy revision.
A stacked PR follows the delivery successor for its predecessor's outcome.

Each repository admits one resolver at a time. Review and provider waits can
release that slot. At dispatch, a queued fix without an attempt consumes
no capacity. The pipeline mutation lease serializes the first attempts.
Batches retain up to eight compatible items. The runner
checks for unresolved writes to the same target branch before landing.
An unreadable remote after a push leaves publication fenced. An exact match
confirms the accepted revision. A different tip after a failed push preserves
the original refusal.

## Format six rollout

Verify both the active installation and its rollback release with the
[compatibility reader](../testing/pipeline-format-six-bridge.md) before the
first format-six write. The startup owner upgrades the active and archive
collection markers together, verifies the receipt projection and preserves
stored payloads. A missing or mixed format-five pair, incompatible metadata
or live writer prevents the transition. Publication checks can read a complete
pair at either version without starting the upgrade.

Rehearse the transition in isolated state with
`src/lib/pipelines/store.formatUpgrade.test.ts`. The replay case in
`src/lib/pipelines/integration.test.ts` copies a writer-produced format-six
database and retries the original reservation in a fresh process. For rollback
after format-six writes, use the verified compatibility reader or a newer
release that understands those records. A format-five-only release cannot
safely resume them.

## Offline restore before format six

Before schema repair or the joint upgrade of an existing format-five pair,
the startup owner saves a consistent SQLite snapshot including committed WAL
pages in `state.sqlite.pre-format-six` beside the database. The writer lock
covers creation with `VACUUM INTO`, integrity and marker checks, file and
directory sync, and publication. A snapshot sharing the source inode or
requiring a separate journal is refused. The startup owner commits schema
repair and promotion together even when another collection opens first.
This keeps a new collection from invalidating the snapshot before promotion.

A retry discards unpublished partial files. Before reusing a published
snapshot, it compares table definitions and streams all stored fields of
every data table, including other collections, imports and change history.
If the data differs, preserve both files and reconcile them offline before
attempting another migration.

A strict format-five reader must stop at the format-six markers. The
database also refuses cascading deletion of those markers and aborts
the older schema installer when it tries to seed the evidence clock,
including when it reuses reference tables by name. The current installer
removes and reinstates that guard inside the schema transaction.
A lease trigger also stops a strict client that opened five before the
upgrade. New pipeline writers mark their leases explicitly. For unmarked
leases the trigger accepts only the `synchronous=NORMAL` lease protocol
introduced in #3960 after the compatibility reader. Strict five acquires
leases with `FULL`. This distinguishes the shipped releases and assumes
the standard lease implementations.

Verify the designated rollback build supports the markers, archive
references and the lease protocol before rollout. Test an ordinary write
alongside an opaque adopted request. Hold a strict client across promotion,
try both replacement and deletion, then verify the refusal, rows, receipts
and unchanged SQLite data version from a second connection.

For an offline restore, fence all writers, stop the services and preserve
the current database with its WAL and SHM files. Reconcile any work accepted
since the snapshot before replacing state. Copy the snapshot to a clean
directory as `state.sqlite`, check that `PRAGMA integrity_check` returns
`ok` and that the following query returns both collections at version five.

```sql
SELECT collection, schema_version FROM state_collections
WHERE collection IN ('pipelines', 'pipelines_archive');
```

Install the verified copy without the newer database's sidecars, retain the
original backup and start a compatible release. Use the compatibility reader
on the current database if newer accepted writes still need reconciliation.
