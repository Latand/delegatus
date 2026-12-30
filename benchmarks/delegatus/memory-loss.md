# Learning from repeated mistakes

Use repeated mistakes as the primary loss. A task is an opportunity for an error only when the relevant condition occurs. For example, a database migration can expose a missed dependent write. A documentation edit with no migration gives no evidence about that mistake.

## Fix the test before comparing policies

1. Give each known error class a stable identifier and an independent check. Record the distinct earlier tasks that exhibited it. The same class keeps its identifier through rewrites, merges, and changes to the tool used to detect it.
2. Choose new tasks and label applicable classes before inspecting either solution. Include different projects only through isolated, authorized fixtures. Keep future tasks, checks, and assessments private from the learner and curator.
3. Compare policies on the same learning traces. Change one decision, such as retaining a triggering condition during abstraction. Freeze the resulting memory snapshots. Use the same solver version, initial source, task, access, checks, and resource limits for both attempts. Charge the cost of curation. Record interruptions, unavailable evidence and resource use separately.
4. On each task and class, record one outcome. A verified repeat is true. A checked opportunity with the error avoided is false. Missing evidence is null. Multiple attempts to fix the same task count once. Tasks with no exposure to the condition stay out of that class.
5. Select one promising candidate on development tasks, freeze it, then compare it with the incumbent on a disjoint confirmation set. A repeat on a training task cannot establish transfer. Count new critical failures separately. Evaluate a fresh group of tasks before another selection cycle.

## Compute the loss

For class c, let h be its count of distinct earlier failures, n the assigned opportunities, and r the verified repeats. The proposed weight is w = 1 + log₂(h). An error observed once has weight one. Four earlier failures give weight three. Both policies use the same weights.

    L(policy) = sum over c of w(c) × r(c) / n(c), divided by sum over c of w(c)
    gain = L(incumbent) − L(candidate)

A positive gain favors the candidate. The report retains wins and losses for each matched task. It gives bounds by assigning every unknown its best or worst possible result. If a class has no evaluation tasks, its rate ranges from zero to one. These bounds describe missing evidence. Statistical precision requires independent task families and a suitable sample size.

A critical regression, budget breach or unresolved observation blocks that candidate. A tie leaves the choice open. This tool proposes an experiment and cannot deploy a policy. Check the change in correct autonomous completions, human interventions, duration, token use and new error classes separately. Reject a policy that reduces repetition by refusing work.

## Run the offline comparison

Use `bun benchmarks/delegatus/memory-loss.ts development.json` to nominate a policy. For confirmation, pass a second file with the same prior history, only the incumbent and nominee, and fresh tasks. The inputs must come from independently verified outcomes. The calculator checks structure and matching. Its inputs have no authority over the running service.

A minimal synthetic input follows. Real decisions need more than one observation.

```json
{
  "incumbent": "current",
  "candidates": ["keep-exceptions"],
  "priorFailures": { "dependent-write": ["migration-a", "migration-b"] },
  "assignments": [
    {
      "task": "migration-c",
      "errorClass": "dependent-write",
      "outcomes": {
        "current": { "repeated": true, "criticalEscapes": 0, "withinBudget": true },
        "keep-exceptions": { "repeated": false, "criticalEscapes": 0, "withinBudget": true }
      }
    }
  ]
}
```

A separate command, `bun benchmarks/delegatus/memory-transfer.ts RUN_DIRECTORY`, reads a sealed harness run. It reports matched outcomes for the held-out tasks, split by near and far transfer and by family. It retains unknowns and reports budget and quality measures separately. The two learning sequences are the independent units. The harness cannot establish a production effect. An arm-specific history of corrections cannot supply a shared list of prior failures.

## Feedback during ordinary work

A closing agent can mark a delivered rule as applied, misleading or associated with a repeated mistake. The server verifies the attempt and stores the exact delivered wording hash when unambiguous. Feedback for an older wording stays in its history. A repeat requires a confirmed version. The closing answer can include evidence of use. An unanswered request is distinct from an explicit answer of none.

A new launch considers up to 1,024 recent versioned answers per project, with aliases resolved. Only rules already visible to that role in that scope participate. Repetitions on different tasks move a check earlier in its scope. Operator instructions retain priority. A misleading mark suspends promotion of that wording. The order changes no permissions and cannot reintroduce expired or deleted rules.

An answer without a task id remains in the ledger and contributes no vote. Aliases of one project share one task identity. A connection starts after two distinct tasks report the same two checks used together. The strength is joint uses divided by the square root of the product of their individual use counts. Each rule can suggest up to three neighbors. Co-delivery alone creates no connections. The curator sees exact returns and reports of repeats after a rewrite or merge and can inspect the lost condition, correct it or keep distinct exceptions separate.

These signals guide review. They never supply the denominator of the independent experiment above.

## Observable missed steps

The project seat and the curator can inspect a directly observable outcome
through `lessonStats`. For the sampled, already settled requests, the
denominator is the number of distinct tasks and the numerator counts
distinct tasks with any missing answer. A request with an explicit reason
for no lesson counts as answered. An attempt without a recorded request
cannot be measured this way. A missing request must be diagnosed separately
from the receipt of its stage report. This measurement alone provides no
comparison between memory policies.

For a fix the server can suggest up to two current checks per finding on
the first five ranked findings. It requires the same exact wording to have
reached the original worker and the fixer, a distinct reviewer and an
explicit failed review in the activation chain. At least two informative
words must overlap. The record holds references and hashes only. The first
page of the matching local scope can show the curator up to three candidate
checks and two example tasks per check, even if the closing agent never
answered. A current wording mismatch removes the cue. Candidates are
excluded from rule votes and from the paired benchmark.

## Research context

The separation of learning traces and new evaluation settings follows the transfer experiment in [Learning by Doing, sections 7.5 and 7.6](https://arxiv.org/pdf/2611.01386#page=19). Distinguishing outcome feedback from corrections follows [Learning on the Job, page 2](https://arxiv.org/pdf/2607.22157#page=2). Comparing concrete records and generalized practices separately and together follows the ablations in [MemCryst, table 4](https://arxiv.org/pdf/2610.32295#page=7). The weighting and association thresholds here are local design choices.
