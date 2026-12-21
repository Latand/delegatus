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
reservation keeps its original replay key when adopted.

Each repository admits one resolver at a time. Review and provider waits can
release that slot. Batches retain up to eight compatible items. The runner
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
