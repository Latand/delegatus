# File scan generations at installation size

On 2026-12-15 every file-scan generation on a long-lived installation ended
with `[file scan] generation N reached memory-cap`. The scan worker had opened
the registry through the complete read-only snapshot, which materializes every
hot row. Hot delivery operation owners and launch receipts alone held about
240 MB of stored JSON, so the worker passed its 3 GiB cap before any generation
finished.

The cap stays at 3 GiB. Inside the worker, `readOnlySnapshot` now returns the
scan view (`SqliteAgentRegistryStore.scanViewSnapshot`). It reads and
normalizes a row only when the row is asked for, streams projections one stored
row at a time, enumerates keys without payloads, and keeps at most 1,024
normalized rows per collection. A generation still covers the whole catalog.
Making the scan incremental was unnecessary: once the registry cost is gone,
the full scan fits well under the existing cap.

## Fixture

`scripts/benchmark-file-scan-catalog.ts build` writes a catalog and registry
shaped like that installation as it was read on 2026-12-16:

| | installation | fixture |
| --- | ---: | ---: |
| transcript files | 28,700 | 28,700 |
| hot / cold conversations | 6,307 / 28,054 | 6,307 / 28,054 |
| hot operation owners, rows / stored bytes | 19,546 / 158.5 MB | 16,741 / 158.3 MB |
| hot receipts, rows / stored bytes | 6,582 / 82.1 MB | 6,307 / 82.0 MB |
| hot held deliveries, rows / stored bytes | 16,741 / 18.8 MB | 16,741 / 18.6 MB |
| hot conversations, stored bytes | 13.4 MB | 14.1 MB |
| all hot stored bytes | 316.2 MB | 276.8 MB |

The rows are product-written: the script makes one row of each kind through
`AgentRegistry`, lets `SqliteAgentRegistryStore` normalize it, and copies it in
SQL with new identifiers. The padded fields are owner `evidenceText`, receipt
`launchDisplay.prompt`, held `text` and the generation's `launchProfile.goal.objective`.
The product's own archive pass then moves settled rows to cold storage. Agent
state, its journal and lineage edges (about 33 MB of hot rows on the
installation) are left out, so the fixture understates the old path's cost.

The padding survives normalization. `normalized` loads the fixture as the
complete snapshot does: owners serialize to 9,484 bytes per row against 9,454
stored, and receipts to 13,007 against 13,004.

## Result

`run` gives each checkout's own scan worker a fresh copy of the same built state.
It alternates the two paths, applies the production 3 GiB cap with the
production sampler and interval, and samples the worker's peak resident memory
(`VmHWM`) every 50 ms. Measured on 2026-12-16 under a load average of 16 to 19
on 24 cores:

| path | round | outcome | peak RSS | time | catalog |
| --- | ---: | --- | ---: | ---: | ---: |
| complete snapshot (d3b4335d96) | 1 | memory-cap | 3,218 MiB | 11.3 s (killed) | none |
| scan view (ea6009c904) | 1 | complete | 872 MiB | 32.8 s | 28,700 |
| complete snapshot (d3b4335d96) | 2 | memory-cap | 3,272 MiB | 14.3 s (killed) | none |
| scan view (ea6009c904) | 2 | complete | 817 MiB | 28.4 s | 28,700 |

An earlier build of the same fixture gave the same picture: the complete
snapshot was killed at 3,204 and 3,418 MiB, and the scan view completed at 872
and 928 MiB in 30.5 and 31.4 s.

The raw runs, the fixture's shape and the normalized sizes are in
`evidence/file-scan-catalog/measurement.json`.

## Rerun

From a checkout, with private `HOME`, XDG directories, `TMPDIR` and
`LLV_STATE_DIR` (each a child of `TMPDIR`), run each step through
`scripts/gate-slot.sh`:

```
bun scripts/benchmark-file-scan-catalog.ts build "$TMPDIR/fixture"
bun scripts/benchmark-file-scan-catalog.ts normalized "$TMPDIR/fixture"
bun scripts/benchmark-file-scan-catalog.ts run "$TMPDIR/fixture" base=<export> head=<export> --runs 2 --out "$TMPDIR/results.json"
```

Each `<export>` is a `git archive` of the revision with the checkout's
`node_modules` linked in. The build takes about three minutes and writes a
2.7 GiB registry. Every run copies it once.
