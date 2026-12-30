# Role-memory selection

See [deployment controls](../verification/role-memory-rollout.md) for the optional
local BM25 fallback and the separate hold on new temporary exceptions.

## Current launch policy

Memory-enabled roles receive every active rule available to their reader.
The same scope resolver handles the role here, the role across projects,
the project, the machine and any opted-in public rules. Within each scope,
verified feedback can promote a missed check or group practices used together.
Unrelated ties preserve the curator’s order, including nesting. A title or task
description cannot exclude an otherwise eligible rule. Clean roles, review
gates, the installation switch and explicit start-context choices still
govern eligibility. The seat's standing orders travel separately.

A new pipeline attempt stores mode `whole`, selector version `2`, reason
`all-active`, and the exact delivered text with its ids and hashes. A
successor reuses that snapshot. The old size limit only applies to historical
bounded selections. Withdrawals and changes to public-rule consent are
checked on resume. A new start outside a pipeline reads the current set at
ledger admission. Reconnecting to an existing process preserves its context.
The operator's own root session and explicit clean role contexts keep their
bounded selection.

Claude reads large blocks via its append prompt file option. An exclusive
private file outside the checkout holds the text only until the CLI has
initialized or the child exits. The startup sweep handles an interrupted
cleanup. Codex receives the text through developer instructions. The delivery
ledger records identifiers, hashes and byte counts. A delivery receipt alone
does not demonstrate that a model followed every rule.

## Evidence and compatibility

The delivery ledger proves which wording the engine received. A closing
answer records optional `repeated` ids and `markHashes` for the exact
wording. The index `role_view_feedback` covers only marked requests.
Existing readers can ignore the extra fields and index. The startup owner
publishes the index, and launches keep curator order until it is available.
There is no background rewrite of historical marks.

A new full attempt uses the existing wire format with selector version 2.
An older runtime can read the row but may apply its own size limit on
resume. It also cannot enforce new temporary exceptions or replacement
notices. Rollbacks require a pre-switch snapshot, a check of time-bound
orders, and a comparison of active and queued work across the switch.

## Historical selector

Before full delivery, BM25 ranked ordinary rules against the role, title and
goal or the pipeline brief. The first 9,000 code points that fit by score,
plus the protected allocations, were rendered under a 24,000-byte limit.
Equal scores used curator order. Historical rows retain their original
selection and evidence. The ranking functions remain available for bounded
contexts, search experiments and the replay below.

## Repeat the offline evaluation

`evals/role-selection/` contains a committed replay bundle with anonymous case
ids, all candidate positions, scopes, labels, anonymized semantic paraphrases,
captured historical BM25 selections and frozen score/usage receipts. Learned
rule wording and private briefs stay outside this public repository. The
captured historical selections are provenance only: replay runs production
BM25 on each same fixed brief and candidate pool passed to both Decisions
prompts. Decisions fallback cells use that recomputed BM25 selection.
Reassembling from later snapshots creates a different dataset.

```sh
bun scripts/role-selection-eval.ts evals/role-selection/corpus.json evals/role-selection/inputs.json evals/role-selection/spend.json "$TMPDIR/replayed-results.json" --replay
```

This committed replay needs no provider key and sends no requests. A live
evaluation uses the snapshot assembler with private output paths. Isolate HOME,
XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR. Each paid cell reserves its full
conservative ceiling in a private, fsynced ledger before dispatch. Every
observed usage bill reduces the retained charge. An incomplete cell prevents
further calls across process restarts; a completed cell with incomplete billing
retains its entire ceiling and is never retried. Both providers share one USD 5
cap. An exclusive lock prevents two invocations from racing the same ledger.

Append `--replay` to recompute packing and metrics from saved responses with
zero provider calls. Missing responses refuse an offline replay. The fixed
inputs join the #3406 failed-first-builder protocol to delivery identities and
add recent applied/misled reports. The original four-scope exporter correctly
rejected 278 historical candidates in this snapshot, mostly because of scope
succession; the delivery ledger supplies the exact historical versions and
delivered order.

See `evals/role-selection/results.json` and `evals/role-selection/README.md`
for the measured table, spend and limitations. Self-reported applied/misled
labels are sparse; absent labels do not establish irrelevance. The cutoff was
tuned on this corpus. These figures measure its replay cases.

## Verification

The provider and launch tests use real port-0 loopback HTTP servers with the
production request builders, parser, selection, renderer, freeze and ledger.
They cover key combinations, explicit settings, refusal, malformed responses,
deadline cancellation, key revocation, restart, legacy shadow conversion and
the byte ceiling. Existing spend tests retain restart and late-response guards.
