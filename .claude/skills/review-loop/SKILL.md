---
name: review-loop
description: Retired. Implement→review work now runs as pipeline run stages (builder, reviewer with a finite fail edge to an apply-fixes stage). Load this only to find where review loops moved; it points to the pipeline docs.
---

# Review loops moved to pipelines

Review flows and workflows are retired (`docs/design/retire-flows.md`), and
their engines are removed. `/api/flows` and `/api/workflows` answer 410 for
every method, and the `list_flows`, `get_flow` and `flow_action` tools are gone
from the tool list. Stored flows stay readable as review history in the
interface and through `GET /api/review-history?project=<project>`.

Run implement→review work as one pipeline (`create_pipeline`) on the board task:

- a **builder** run stage writes the change;
- a read-only **reviewer** run stage with a finite fail edge,
  `onFail: { to: "fix", maxRounds: N, onExhausted: "advance" }`, N from 1 to 9;
- a **fix** stage (builder, `mode: "apply-fixes"`) whose `next` returns to the
  reviewer, so every round gets a fresh reviewer on the new head.

Do not compose a `review-loop` stage kind; it exists only for stored lanes.

An approval counts for the exact head the reviewer saw. A later commit needs a
new review. A parked stage is answered with `pipeline_action resolve-decision`.
`continue-review` is always refused. Under `advance`, the last failed review sends
its findings to one final fix. The terminal lane completes when the fix passes
and the project merge setting and required hosted checks govern merging. File
remaining findings as board tasks after merge. Never ask for another review round
or propose a successor lane to run one. Use `accept-head` for a legacy failed
terminal re-check.

Read next:

- `docs/review-loop.md`: how a round runs and what happens when the budget is spent;
- `docs/pipelines.md`: the stage contract, edges and actions;
- the `delegatus-orchestration` and `delegatus-conveyor` skills for spawning and lanes.

This pointer stays while installed copies of the skill set still link it by
name.
