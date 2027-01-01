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
3. With the new release, resume that attempt and compare the delivered ids.
   Launch a new attempt and a fresh seat. Compare exact rule ids and hashes
   with the current readable set, including the project boundary. Check one
   clean review start, opt-outs and consent. Measure bytes, estimated model
   context and launch time for each intended role.
4. Repeat with a withdrawn rule and with automatic memory disabled. On
   Codex test both a resumed process and reconnection to a surviving socket.
   Include a pending queue item. Refuse an unverified withdrawal before a
   turn starts. After the next successful verification the same item must
   run once. Confirm the host still accepts a normal manual message.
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

A fresh Codex receipt waits until the exact learned section appears in native
developer input. On reconnect, both startup and explicit recovery resolve
the eligible set again, including a frozen attempt. A required refresh has
to appear in history before manual dispatch or idle queue recovery. A
failure leaves the original queue item in place. Changing adjacent
instructions alone does not append another copy of the learned rules.

Codex can receive a current developer instruction when it resumes. This
supersedes earlier learned-rule blocks. Previous messages remain part of
the conversation. A socket reconnection keeps the existing process and
its queue. When history is unavailable, the host checks prior confirmed
Codex delivery for this conversation and its aliases. A missing or locked
ledger cannot establish delivery. An ordinary conversation with no new
rules can reopen without credit when earlier rules cannot be established. When earlier delivery is established, an idle host tries
to supersede it. If verification fails, no new turn starts. Restore
history access or enable memory and retry the connection. A fresh
conversation is also possible. Check the retained queue before resending.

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
