# Role-memory selection

A fresh memory-enabled agent takes the entire active set from its readable
scopes. A seat reads that set when preparing its engine instructions.
For a pipeline attempt the first writer records a whole selection with
version `2` and reason `all-active` in `state.sqlite`. Every competing
start uses the winning selection. These launches perform no task scoring
and make no selection provider requests.

A new launch for the same attempt replays its original selection, including
an older bounded start. Existing Codex threads skip selection and delivery
on resume, boot adoption, migration and socket reconnection. Deletion, unresolved wording and swarm consent still
govern withdrawals. A historical shadow row converts to its chosen ids.
The retired version-1 whole bypass upgrades on its next start.
`LLV_ROLE_MEMORY_SHADOW` has no effect.

The operator's own eligible conversation and explicit role-only requests
in a clean context keep local BM25 selection. The bounded path reserves
up to 3,000 code points each for principles and operator-kept rules,
selects up to 9,000 other code points and fits the result into 24,000 bytes.
If it omits rules, a notice says how to look them up. Storage targets and
the curator's page sizes are independent of launch size.

See [delivery evidence](memory-delivery-ledger.md) and
[rollout and downgrade](../verification/role-memory-rollout.md).

## Repeat the offline evaluation

`evals/role-selection/` contains a committed replay bundle with anonymous case
ids, all candidate positions, scopes, labels, anonymized semantic paraphrases,
captured historical BM25 selections and frozen score/usage receipts. Learned
rule wording and private briefs stay outside this public repository. The
captured historical selections are provenance only: replay runs local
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

The launch tests compare the exact ids and texts with the readable set
across roles, languages, project aliases, concurrent starts, account moves
and clean sessions. Separate offline tests exercise the bounded selector
and its historical provider responses.
