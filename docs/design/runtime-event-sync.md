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
2. Submit callback-based `fs.fsync` on the open descriptor. Evidence
   starts immediately. Ordinary text and usage share a 100 ms budget.
   Both the timer and the monotonic clock on append enforce that budget
   during continuous input.
3. Queue one successor immediately behind a busy descriptor. It starts
   from the completion callback without another batching delay. Only the
   kernel wait and callback scheduling can extend the start past the budget.
   Pause input after 100 ms behind a predecessor or 64 material changes in
   one batch. Resume after the backlog drains. A 30 second timeout rejects
   both batches and retains the active descriptor until the kernel returns.
4. Before granting credit, check that the descriptor and path still have
   the submitted device, inode and at least the submitted length. Later
   appends need their own sync. Collapse adjacent cursor updates in a
   batch and publish material changes in order.
5. On failure, reject receipts, streams and release. A confirmed child exit
   can still release the registry claim under its writer epoch, retaining
   the last synced cursor. A late completion cannot restore authority.
   Each adopting host syncs session status before returning, covering
   surviving cached bytes. A callback dispatch record fences retries. Only
   a transport write followed by resolution confirms a live answer.

A Claude terminal inferred from a matching native transcript can commit to
agent state before the live broker writes its matching end. The transcript
is the evidence and that repair consumes no new ledger sequence. The dead
writer path resyncs even an existing end before journal replay. Copilot
materialization reads the native transcript. Antigravity's transcript is a
display copy. Its dispatch intent already prevents a retry and only ledger
evidence can prove acceptance. A separate reader syncs a positive match and
rechecks file identity before returning it.
