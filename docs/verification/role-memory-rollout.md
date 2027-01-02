# Full role memory rollout

## Expected behavior

A newly eligible agent receives the current rules in every readable scope.
New attempts use a version-2 whole selection in the existing
`role_memory_selection` collection of `state.sqlite`. An older attempt keeps
the selection it already received. Deletion and consent still apply. The
[selection contract](../design/role-memory-selector-observations.md) covers
clean roles, bounded readers and older rows.

The private [delivery ledger](../design/memory-delivery-ledger.md) records
the prepared ids and byte count. It cannot establish that the agent
understood or followed a rule. The change introduces no role-memory
journal, lock file or rollout settings file.

## Rehearse on a backup

1. Use a consistent SQLite backup and the matching engine and delivery
   state. Keep a separate untouched copy for recovery. Point every test
   process at a private state root and account home. Use synthetic input for
   model request capture. Keep rule text, ids and paths out of public reports.
2. Record the current rules, selection counts and scope revisions. Start a
   role with a large readable set on the old release and keep the attempt.
3. With the new release, start a new thread for that attempt. Compare its
   selection with the original. Launch a new attempt and a fresh seat.
   Compare exact ids and hashes with the readable set. Check clean review
   starts, opt-outs, consent and deletion. Measure bytes and launch time.
4. Switch memory off while a Codex conversation is open. Resume it in a
   new process and reconnect to a surviving socket. Send a manual message
   and check that a queued message runs once. Expect no learned-rule
   injection, withdrawal, history check or new delivery row. Verify an
   authorized `search_memory` query and direct open after a rule changes.
5. Restore a disposable copy to the earlier release and exercise the
   downgrade check below. Verify that the original rule rows, scope
   membership and history survive. Record separate results for each engine.

## Engine limits

Codex and Claude accept a complete learned-rule block of up to **262,144
UTF-8 bytes** (256 KiB), including headings, separators and the footer.
The limit applies to fresh and frozen blocks. A larger block stops launch
before an engine starts or a new selection is saved. Review the active set
and retry. Standing orders and other launch guidance are separate. The
Claude transport threshold below applies to the combined prompt.

Fresh Codex confirmation means the host accepted the launch with the
prepared instructions and Delegatus staged its identity. It makes no
claim about model input. The host reads no rollout for learned rules.
Resumes, including account moves and recovery with a retained queue, skip
selection and create no receipt. Changes to standing orders use the same
path as main.

Switching memory off while a Codex thread is open leaves its existing
history intact, as on main. Earlier rules can remain visible. Neither a
reconnect nor switching back on refreshes those instructions. For current
local rules, use `search_memory` with the project, kind `instruction`
and keywords, then open a result by id. Start a new thread for a new
automatic block.

Claude Code accepts small additions through its existing argument. Over
24,000 UTF-8 bytes the broker sends the complete text on standard input
in the initial control request and waits for the reply. The large path
requires a version that supports this field. The tested minimum is
2.1.358. A failed handshake stops startup. Delegatus creates no prompt
file for this transport.

A resumed Claude conversation can keep its original rules, including a limited selection from before the update, even when memory is switched off.
Start a new conversation to use the current rules.
The effect of compaction is unverified.
An isolated test with Claude Code 2.1.358 observed the original block
on the first turn and both ordinary resumes. The same test in bare mode
observed the initial block, changed block and empty set in order. The
engine owns its prompt snapshots. An initialization reply alone leaves
the Claude receipt unconfirmed, including a requested withdrawal.

## Stop and downgrade

The existing `LLV_ROLE_MEMORY=off` switch stops automatic rule delivery
and lesson requests in processes that receive it. It preserves stored
rules and explicit search. It does not erase prior conversations or change
a process environment that is already running.

The previous bounded selector is available through the previous build.
Before restoring it, run the following command against an absolute path
to a consistent, standalone copy, keeping the output private. Use a SQLite
backup or a checkpointed database with no sidecars. Inventory opens the
copy in immutable mode and refuses a neighboring WAL, SHM or journal.
Never remove sidecars to make a copy pass.

```sh
bun scripts/role-memory-preflight.ts "$STATE_COPY"
```

- Exit 0 means the copy contains no saved block over 24,000 bytes.
- Exit 1 means the inventory could not be trusted. Check the backup and schema.
- Exit 2 lists every oversized selection, including archived or missing
  attempts. The old build can shorten those blocks on resume. Resolve each
  resumable attempt with its owner before continuing. Preserve the original
  selection and history. Do not shrink or delete rows to clear the report.

Run the normal release procedure with the reviewed build and backup. Check
actual engine versions, active sessions, pending deliveries, warnings and
rule counts again after recovery. Record the first verified fresh start
separately from the release submission.
