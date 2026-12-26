# Runtime event durability

## Who depends on a completed write

The single writer of a structured host ledger owns its sequence. Codex, Claude,
Copilot and Antigravity append from their protocol handlers. Claude also appends
a pinned discovery batch. Agent state recovery can append a missing Claude end
under the registry operation lock. Each uses the same JSONL prefix on adoption.

| Consumer | What must survive power loss |
| --- | --- |
| Host startup, health and state notifications | The registry binding in `runtime/registry.ts` copies the cursor, active turn, attention and terminal status. The delivery controller also publishes that state and wakes the next sender. Hold these snapshots until their prefix is synced. |
| Live attachment, late attachment and refill | `structuredDeliveryController.ts` settles delivery echoes, observes permissions and projects events through `engineHostEvents.ts`. Even a folded text delta advances a persistent producer cursor. Gate the stream before yielding an event, including replay from the live window. |
| Delivery and control | Codex checks native history and client IDs. Claude has separate queued, native intent and consumption records. Those proofs survive independently. Gate event-backed receipts, compaction, callback dispatch and voice progress. ACP prompt dispatch must follow its start record. Antigravity dispatch and echo evidence must survive before acceptance escapes. Its index is a fingerprint-checked cache of the ledger. |
| Turn settlement and stage reports | Agent state reads owner memory and ledger evidence. Hold a pending terminal observation. Pipeline reports persist separately. The pipeline advances on settled runtime state and checks a dead writer's tail before retrying. It must see the synced turn boundary through the registry and journal. |
| Recovery and rehost | Reconcile against complete file records. A nonempty tail wins over a stale registry cursor. Keep the legacy empty-file fallback. Verify pinned bytes and recovery identity, then finish the recovery append before projecting under its producer sequence. |
| Stop, retirement and release | Drain terminal writes before release returns or a surviving Codex listener gives up its writer claim. Published and unpublished hosts go through these paths before the Viewer acknowledges the release fence. Retirement and orphan repair check ownership, file identity and the final tail. |
| Other readers | Window caches, liveness probes, launch and protected-work evidence, seat response scans and timing samples can observe a write immediately. They describe observations and cannot acknowledge a producer sequence or authorize replay of a delivery. Replacements invalidate identity-based evidence. Native settlement during handoff also checks the journal, delivery records and transcript. |

## Write and acknowledgement order

1. Write the complete line or pinned batch on the calling thread. Readers see
   the new prefix immediately, including after a process crash.
2. Submit callback-based `fs.fsync` on the open file descriptor. The first
   evidence record starts immediately. Ordinary text and usage can share a
   100 ms timer. Further writes during a sync share one successor, starting
   when the callback runs. Only bytes already written at submission get credit.
3. Enforce a 250 ms queue deadline from the first waiting write. A stalled
   predecessor prevents safe submission. Reject the waiting group at the
   deadline. An in-flight operation gets 30 seconds before failure and keeps
   its descriptor until the kernel returns. A late callback cannot restore
   the writer's authority. Each process owns its in-flight descriptors.
4. Capture the promise for each state snapshot or event sequence. The
   single writer can keep parsing frames. Failed syncs reject waiters, stop
   the host and prevent a successful release. Each adopting host writes and
   syncs session status before returning, covering any surviving cached bytes.

A Claude terminal inferred from a matching native transcript can commit to
agent state before the live broker writes its matching end. The transcript
is the evidence and that repair consumes no new ledger sequence. The dead
writer path resyncs even an existing end before journal replay. Copilot
materialization reads the native transcript. Antigravity's transcript is a
display copy. Its dispatch intent already prevents a retry and only ledger
evidence can prove acceptance. A separate reader syncs a positive match and
rechecks file identity before returning it.
