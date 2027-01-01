# Candidate performance gate

Revised 2026-12-02. The full synthetic scenario runs once per
release artifact, in CI, under recorded conditions. Each managed install checks
that artifact's evidence and runs five local checks before it promotes. Every
install whose runtime host predates artifact evidence
keeps the per-machine run described in earlier revisions of this document,
until its runtime host moves past that change (§8).

## Originating requirement

- **Operator order, 2026-11-22** (paraphrased; step 3 of a cost series that
  follows #4282): run the synthetic candidate performance check once per
  release artifact, and stop repeating it on every managed install. The pull
  request shows CPU-seconds per release before and after.
- **Operator instruction, 2026-11-30, about 23:10 UTC** (paraphrased): do not
  wait for the operator's own earlier decision on this gate. Decide on the
  project seat's recommendation, record the decision with a way to undo it,
  and queue the work. The December clarification defines the current latency
  threshold.
- **Seat decision, 2026-11-30 23:15 UTC**, adopting the proposal in #4286:
  1. The full synthetic candidate load runs once per release artifact under
     reproducible conditions. Its evidence is bound to the exact image digest
     and the scenario version.
  2. Each target machine keeps only the local checks: storage compatibility,
     candidate readiness, live-work handoff, one real board read and rollback
     availability.
  3. A measurement spoiled by outside load (host load, pressure stall
     information or memory pressure over a recorded threshold) is classified as
     spoiled and measured again. Outside load alone never grants promotion and
     never counts as a regression.
  4. Judge timing regressions against the artifact's base (§5).
  5. This document is revised in the same change. It required a passing
     per-machine report before promotion, partly because an empty registry once
     hid a regression; a check that catches that class stays.

  Undo: the per-machine gate stays in force until the change merges. Reverting
  the change restores it (§8).
- **Operator clarification, 2026-12-02** (paraphrased). A timing blocks at
  twice its base or higher when the increase is perceptible and repeated pairs
  confirm it. Smaller line misses are notes in the evidence and deploy record.
- **Sources:** issue #4286; the evidence in #4263 (a 16-core, 31 GB desktop
  install refused four update targets in a row on 19–20 November); related
  #4248 and #4241. The task record that carries the decision is private to the
  installation that made it.
- **Acceptance (from the task):** evidence bound to image digest and scenario
  version, and a missing or mismatched artifact report refuses promotion with
  a clear reason; incompatible storage, small-machine-only degradation, loss of
  a live session and a broken rollback are each checked locally and
  separately; outside load alone never grants promotion, and spoiled
  measurements are labelled and measured again; this document is updated; the
  pull request shows CPU-seconds per release before and after, from repeated
  runs on recorded data.

## Decision in brief

1. A new workflow, `.github/workflows/candidate-performance.yml`, measures every
   main tip and every `v*` tag on GitHub's standard hosted Linux runner. It
   builds the `candidate-gate` image from that commit, runs the unchanged
   scenario in it under a fixed 4-CPU, 12 GiB quota with no network, samples
   outside load, measures again when the run was spoiled, compares the result
   with the nearest measured ancestor, and publishes one evidence envelope as
   a check run named `candidate-performance-evidence` on that commit (§1, §2).
2. A managed install no longer builds the gate image and no longer runs the
   scenario. Its deploy adapter reads the envelope for the exact revision,
   checks that it names the same commit and tree, an accepted scenario version
   and the expected producer, and recomputes the verdict with its own rules.
   Missing, pending, mismatched or refused evidence refuses the candidate
   with a reason that names the cause and the remedy (§2).
3. The install keeps five local checks: candidate readiness (unchanged), a
   real-state rehearsal that opens a backup copy of this install's registry
   and state database with the candidate's code and reads the board once
   (storage compatibility, one real board read, small-machine degradation),
   rollback availability before promotion, and live-work handoff after it. Each
   reports its own outcome (§3).
4. Every measurement records outside load. A spoiled run is measured again; a
   run that stays spoiled is inconclusive, never a pass and never a
   regression. Failures that are deadlines expiring are separated from
   failures that lose or corrupt state, so load can excuse only the first kind
   and only by a repeat (§4).
5. A perceptible doubling flags a timing. Three clean matched pairs decide
   whether the increase reproduces (§5).
6. The empty-registry class stays caught three ways: the scenario's
   sufficiency minimums, a minimum scenario version the deploying release
   accepts, and the real-state rehearsal over this install's own history
   (§6).

## Deployment path before #4286

`verify-candidate` runs the scenario on every managed install, for every
attempt. `buildCandidate` builds the candidate image and, beside it, the
`candidate-gate` image (`scripts/runtime-host-viewer-adapter.ts:352`, `:380`,
`:392`). `verify()` then runs the scenario in a container from that image after
the readiness probes and the two image rehearsals
(`scripts/runtime-host-viewer-adapter.ts:954`, `:1000`), with a 480 s limit
(`:869`) inside the 600 s action limit
(`src/runtime-host/deploymentAdapter.ts:52`). The runtime host refuses a
candidate answer that carries no performance report
(`src/runtime-host/deploymentAdapter.ts:316`), and the coordinator retires a
refused candidate while the serving release keeps serving
(`src/runtime-host/deployment.ts:373`). Any failed managed deployment switches
automatic updates off (`src/lib/selfUpdate/service.ts:931`). Checkout installs
(`scripts/deploy-checkout.py` and the self-update's checkout mode) never ran
this gate, and nothing here changes them.

Duration thresholds have been diagnostic warnings since #3058 (2026-10-18;
`docs/investigations/latency-overblocking.md`). The four refusals in #4263 came
from the other kind of breach: "successor release activation did not
complete; 7 scope request(s) failed; projection queue refused 0 and discarded
13 build(s); 201 board answers compared over 26 rounds of 8 scopes". Each of
those is a deadline that expired while the serving release's own workers held
the machine (load average 11 on 16 cores, 26 GB of swap in use). The gate
records no machine baseline and does not tell outside load from an unfit
candidate, so a slow old release on a loaded machine could refuse every
successor, including those that carry the fix.

Two facts about the code shape the design:

- **Each install builds its own image.** The build passes
  `--build-arg LLV_RUNTIME_HOME=<the install's home>` and `--pull`
  (`scripts/runtime-host-viewer-adapter.ts:380`); the runtime stage bakes that
  home into its environment and user (`Dockerfile:43`, `:52`, `:62`). Two
  installs that deploy the same commit therefore promote images with different
  digests, and neither equals an image CI could measure. §2 says how evidence
  is bound under that constraint.
- **The deploying release judges.** `verify-candidate` runs in the adapter that
  ships in the serving runtime host's image (`docker-compose.yml:84`,
  `src/runtime-host/main.ts:174`), and that release recomputes the verdict with
  its own bounds (`src/runtime-host/candidatePerformance.ts:501`). A change to
  the gate reaches an install only once its runtime host runs it (§8).

## 1. Where the full scenario runs

**On GitHub's standard hosted Linux runner, once per measured commit.** Managed
installs update to the green tip of `main` (`src/lib/selfUpdate/git.ts:71`),
so every main tip is a potential release artifact. Main received 10 to 42
commits a day between 2026-11-17 and 2026-11-30.

Workflow `.github/workflows/candidate-performance.yml`:

| Setting | Value | Why |
| --- | --- | --- |
| Triggers | `push` to `main`; `push` of `v*` tags; `workflow_dispatch` with a `revision` input (a full SHA reachable from `main`); `pull_request` into `main` limited to the workflow, its driver and the harness files | Every deployable tip, every release tag, a way to measure a tip that was skipped, and a dry run for changes to the harness itself |
| Concurrency | main pushes, tags and dispatches share a group keyed by the full commit SHA, with `queue: max` and `cancel-in-progress: false`; pull requests group by ref and cancel | Every distinct main tip is eligible for measurement. A tag or dispatch waits for a measurement of the same commit. An explicit dispatch reuses a validated producer pass and takes fresh measurements when the producer recorded a regression |
| Runner | `ubuntu-24.04` (GitHub publishes the standard public-repository runner as 4 vCPUs and 16 GB; the job records what it got) | A fixed, small, ephemeral machine with no other tenant job; small machines are where degradations show |
| Container | `candidatePerformanceDockerArgs` plus `--cpus 4 --memory 12g --memory-swap 12g`, `--network none`, `--init`, no mounts; the report comes back on standard output as it does today | The quota fixes the reference even if GitHub enlarges the runner; no swap means the container's own memory overrun fails the run and every swap-in on the host is outside load |
| Image | `docker buildx build --target candidate-gate` from that commit's tree, default `LLV_RUNTIME_HOME`, GitHub Actions cache; the measured image's ID and its `dev.live-log-viewer.revision` label go into the envelope | The scenario runs the candidate's own code, as it does today |
| Token | the job's `GITHUB_TOKEN` with `contents: read`, `actions: read`, `checks: write`, used only by the driver outside the container | The candidate's code never sees a credential |
| Timeout | 150 minutes; each container run is bounded at 10 minutes | Worst case in the budget below |

The driver, `scripts/candidate-artifact-evidence.ts`, does this in order:

1. **Preflight.** Read `/proc/pressure/cpu`. If `some avg10` is at or above
   30 %, wait until it stays below 20 % for 10 s, as the existing CPU
   admission does (`src/lib/runtime/cpuPressure.ts:24`), for at most
   10 minutes. A preflight that never clears is a spoiled attempt with no
   measurement.
2. **Measure.** Run the scenario container. The runner samples load every
   second (§4) and reports its own container's CPU time
   (`/sys/fs/cgroup/cpu.stat`) at its start and end.
3. **Classify.** Apply the load rule and the breach kinds (§4). Outside load
   and missing required readings can each trigger a retry, with at most three
   initial attempts in all.
4. **Compare.** Find the base: the nearest of up to 20 first-parent ancestors
   on `main` whose evidence verdict is `pass`, with the same scenario version
   and the same runner class (CPU count, memory rounded to GiB,
   architecture). Apply the rule in §5. With no such ancestor the comparison
   is empty and every timing is a note. A GitHub read failure leaves the
   comparison unresolved and fails the job for retry.
5. **Confirm.** When §5 flags a metric, build the base commit's gate image
   once and measure three fresh base/candidate pairs back to back. Retry each
   inconclusive pair once, starting with its base. The comparison with the
   historical ancestor triggers confirmation and contributes no paired vote.
6. **Publish.** On push and dispatch events, create the
   `candidate-performance-evidence` check run on the measured commit with the
   envelope as its `output.text` and a readable summary; upload the full
   reports, logs included, as a workflow artifact for people. Pull request runs
   publish nothing. The job fails for every verdict other than `pass`.

The usual path is one build and one run. Confirmation reuses both images.
A build has 25 minutes and a pair has two 10-minute container windows.
Before starting the base build or each pair (including retries), the driver
checks that its full allowance fits in the job's remaining time. It reserves
five minutes of the 150-minute job for cleanup and publication. Insufficient
time produces an inconclusive verdict. The base lookup checks up to 20 ancestors with authenticated reads.

**Calibration before relying on it.** The scenario passed every correctness
check on three CPUs and 8 GiB in the RG2 adoption runs
(`evidence/candidate-state-history.json`, both reports `ok: true`, with
timing warnings). For #4286 the seat runs the three-pair calibration in §9
once the comparison workflow is available for dispatch. A clean run that
exceeds the deadline shows that the scenario does not fit the reference
machine. A larger runner class costs money and is the operator's call.

## 2. The evidence envelope and what binds it

### What the envelope carries

`CandidateArtifactEvidence`, schema version 1, at most 60,000 characters of
JSON (the documented check-run `output.text` limit is 65,535). The driver
refuses to publish a larger one; nothing is truncated.

| Field | Content |
| --- | --- |
| `artifact` | `revision` (40 hex), `tree` (the commit's tree id), `image.id` (`sha256:…` of the measured gate image), `image.revisionLabel`, `arch` |
| `scenario` | `id` (`retained-history`), `version` (integer), `harnessDigest` (SHA-256 over the sorted harness files, for provenance) |
| `producer` | workflow path, run id, run attempt, event, ref |
| `conditions` | runner image version, CPU count and model, memory, kernel, Docker, Bun and Chromium versions, the container quota |
| `attempts` | each attempt's start, duration, load summary, spoiled flag and signals, breaches with their kinds (up to three initial attempts plus twelve confirmation runs including spoiled retries, at most 20 breach lines each) |
| `final` | the accepted attempt's runner report without its log, and its load summary |
| `base` | base revision, its run id and scenario version, and its timing vector; `null` when none was comparable |
| `confirmation` | the last complete confirmation pair and its load, or `null`; the reader reconstructs all paired ratios from adjacent clean base and candidate attempts |
| `comparison` | regressions (metric, class, base, candidate, ratio, increase) and notes |
| `verdict` | `pass`, `regression`, `failed` (a correctness or sufficiency breach) or `spoiled` (inconclusive after three attempts), with a one-line `detail` |
| `cpu` | container CPU-seconds per attempt and the runner's whole-machine busy CPU-seconds for the job. A runner accounting failure records `runnerSeconds: null` and a named `runnerIssue` in a nonpassing envelope. |

The envelope names no person, account, host name or local path. Logs stay in
the workflow artifact.

### What "bound to the image digest" means here

CI cannot measure the image an install promotes, because every install builds
its own (see "Deployment path before #4286"). The binding has two parts:

- **The artifact key** is the commit and its tree. Every input the image is
  built from is in that tree: the source, the Dockerfile, the lockfile and the
  Bun pin. An install accepts evidence only for the exact revision it built,
  and checks the tree against its own mirror.
- **The measured image** is named by digest in the envelope, with the label
  that proves which commit it was built from. That is the exact image the
  scenario ran in, and anyone can rebuild and measure it again. The install
  records its own candidate image beside the evidence in the deployment
  record, so the record shows which local build of which measured artifact was
  promoted.

Inputs outside the tree (the base image fetched by tag, Debian packages)
can drift between the CI build and an install's build. The design accepts
that; pinning them is in "Deferred".

### Scenario version

`CANDIDATE_PERFORMANCE_SCENARIO` in `src/runtime-host/candidatePerformance.ts`
holds `{ id: "retained-history", version: 1 }`. The version rises with any
change to the generated data, the phases, their rates, intervals or
concurrency, or what a measurement means. Two envelopes are compared only
when their versions are equal. Each release also holds
`CANDIDATE_PERFORMANCE_MIN_SCENARIO_VERSION`; evidence from an older scenario
is refused. The scenario always runs from the measured commit's own image, so
evidence for a commit is evidence for that commit's scenario.

### How an install reads and checks it

`src/runtime-host/candidateArtifactEvidence.ts` reads GitHub without a token.
Each read has a 15 s timeout shared across up to three 301, 307 or 308
redirects within `https://api.github.com`.
The runtime-host service configuration supplies the repository. Its build
adapter reads `LLV_VIEWER_CANONICAL_REMOTE`; self-update resolves `deps.remote`
from `LLV_SELF_UPDATE_REMOTE`, then `LLV_VIEWER_CANONICAL_REMOTE`, then its
built-in canonical remote. The runtime-host reads these values when its
container starts, so an installed service needs a new runtime-host generation
after its remote configuration changes. The checkout's Git origin has no
effect on this lookup.

Evidence is **expected** for a revision when the remote is a GitHub repository
and the revision's tree contains `.github/workflows/candidate-performance.yml`.
A revision older than that workflow, or a remote that is not on GitHub, keeps
the per-machine measurement. The load rule of §4 applies when the report
contains load readings. Older images supply their complete scenario verdict
through the original report format. The deployment record says which path ran.

When evidence is expected, the adapter checks, in order, and refuses with the
reason in the right-hand column:

| Check | Refusal |
| --- | --- |
| A `candidate-performance-evidence` check run exists on the revision from the GitHub Actions app (id 15368, the app `green.ts:205` already binds `runtime-gate` to) | pending when a producer run for the revision is queued or running: "artifact evidence for `<sha>` is still being measured (run `<id>`)"; otherwise "no artifact evidence for `<sha>`; dispatch the candidate-performance workflow for it" |
| Its producer run has the workflow path above, event `push` or `workflow_dispatch`, and ref `main` or a `v*` tag | "artifact evidence for `<sha>` came from an unexpected producer (`<path>`, `<event>`, `<ref>`)" |
| The envelope parses, is schema version 1 and is within size | "artifact evidence for `<sha>` is malformed: `<first field>`" |
| `artifact.revision` and `artifact.image.revisionLabel` equal the revision, and `artifact.tree` equals the revision's tree in the mirror | "artifact evidence names `<revision>`/`<tree>`; the candidate is `<sha>`/`<tree>`" |
| `scenario.version` is at least this release's minimum | "artifact evidence measured scenario `<n>`; this release accepts `<min>` or later" |
| The producer recorded a pass, or a timing regression backed by raw measurements and a clean confirmation pair. The completed check and workflow attempt both report the corresponding conclusion. | A failed or inconclusive measurement keeps the producer's reason. Inconsistent conclusions or missing evidence refuse deployment. |
| Recomputed here: `candidatePerformanceEvidence(final.report)` passes, the load rule finds `final` clean, and §5 against the baseline and recorded pairs finds no regression | the recomputed reason; this release's rules win |

The whole list runs at the start of `build-candidate`, before any image is
built, so a missing or refused artifact costs no build. The adapter keeps the
envelope it read in `state/deployments/artifact-evidence/`, keyed by the
candidate's container identity. `verify-candidate` checks it again against the
built candidate's digest, revision and tree. A historical timing-only refusal
for a sub-doubling overrun can pass with its original confirmation pair.
A perceptible doubling requires three clean pairs under §5. The stored
envelope retains the producer's verdict and comparison. The deployment record includes the
recomputed timing notes in `artifactPerformance.notes` and local paired timing
notes in `localChecks.timing.notes`. GitHub being unreachable or
rate-limited is "artifact evidence unavailable (`<cause>`, retry after
`<time>`)".

The evidence lookup reads check runs, then the producer run or, when there
is no check run, the pending workflow runs. Redirects add requests to each read.
GitHub allows 60 per hour per address without a token. Self-update backs off
until the reported reset time.

Assumptions to confirm on the first published run, from the run itself:
check runs created with `GITHUB_TOKEN` carry the GitHub Actions app id, and
`check_name` and `filter=latest` select them. If the app id differs, the
constant changes to what the run shows; nothing else does.

## 3. What each install still checks

| Failure class (acceptance) | Local check | When | Code today | Outcome on failure |
| --- | --- | --- | --- | --- |
| Incompatible storage | Real-state rehearsal: the candidate's own code opens and migrates a backup copy of this install's agent registry and state database | `verify-candidate`, before promotion | new | refused: "storage incompatible: `<store>`: `<reason>`" |
| One real board read | The same rehearsal reads the board once, cold, and once more, warm, from the copied history and file-scan snapshot | `verify-candidate` | new | refused: "board read over this install's history failed: `<status>`" or "…answered no rows while the snapshot holds `<n>` entries" |
| Small-machine-only degradation | The rehearsal's timings against the serving release's own rehearsal on an identical copy, on this machine, in the same minute, under §5 | `verify-candidate` | new | refused: "small-machine degradation: `<metric>` `<c>` ms against `<b>` ms for the serving release on this machine"; spoiled: retryable |
| Candidate readiness | Viewer and MCP probes, runtime-host rehearsal, provisioning rehearsal | `verify-candidate` | existing, unchanged | as today |
| Broken rollback | Rollback preflight: the serving release's identity is readable, its image is present, its container passes `inspectRollbackIncumbent` or its compose snapshot can re-create it, and the state volume has room for the rollback mirrors (`priorRollbackMirrorSizes`) | `verify-candidate` | the functions exist (`scripts/runtime-host-viewer-adapter.ts:470`, `:1024`, `:1331`); running them before promotion is new | refused: "rollback unavailable: `<which part>`" |
| Loss of a live session | Live-work handoff: the promoted release's structured-host startup reaches `ready` with `completedHosts` equal to `totalHosts`. The demoted release leaves each host it released as a durable row that the successor claims on its startup retry (`releaseStructuredDeliveryHostsForDemotion`); a test confirms that `totalHosts` counts each such row. Pending-spawn recovery counts are recorded as notes | `verify-promoted` | the readiness wait exists (`src/runtime-host/deploymentHealth.ts:109`); the named outcome is new | rollback on a refused handoff read or expiry of the serving verification deadline |

### The real-state rehearsal

1. **Copy.** The adapter writes `VACUUM INTO` copies of `agent-registry.sqlite`
   and `state.sqlite` (and a byte copy of `agent-registry.json` when an older
   install still has one), plus `files-scan-snapshot.json`, which is written by
   rename and so is consistent as a byte copy. Copies go to
   a private directory under `state/deployments/artifact-evidence/` and are removed when the check ends,
   whatever the outcome. The adapter first checks that the state volume has
   room for two copies plus 1 GiB; with room for one it runs the candidate
   alone, and with none it refuses as retryable: "storage compatibility
   unverified: the rehearsal copy needs `<x>`, `<y>` free". One copy is made
   from the live stores; the second is a byte copy of the first, so both
   releases read identical data.
2. **Run.** `src/runtime-host/candidateStateRehearsal.ts` runs in a
   `docker run --rm --init --network none` container from the candidate image,
   with its copy mounted as `LLV_STATE_DIR`, an empty private `HOME`, a memory
   limit with no swap, and no other mount. It opens the registry with
   `prepareAgentRegistry`, opens the state database with the production
   opener in `src/lib/state/sqliteStateStore.ts`, takes the read-only
   snapshot, then answers `/api/files?view=summary` for the default scope
   through the production handler twice, watching its event loop throughout.
   It starts no runtime host, no structured-host startup and no engine. Each
   run is bounded at 90 s. It prints one report line with per-store open and
   migration results, schema errors, row and project counts, the timings and
   its load and CPU.
3. **Pair.** When the serving release's image contains the same entry, the
   adapter runs it the same way on the second copy. The pair runs in
   alternating order on a repeat. A serving release older than this change
   has no entry; the candidate then runs alone, its correctness still gates,
   and its timings are notes.

The rehearsal state is an operator-chosen sandbox under the rules in
`src/lib/stateOwnership.ts`: it is the container's own `LLV_STATE_DIR`, and no
container sees the live state directory.

Budget inside the 600 s `verify-candidate` limit: the scenario's own limit was
480 s, which left 120 s for every other part of the action. The rehearsal takes
over 420 s of the scenario's share. Copying a 2 GB registry at 100 MB/s takes
20 s. Each boot has a 90 s limit. Before each further pair, the adapter
checks that another pair of the observed duration fits the remaining budget.
A repeat that does not fit leaves the outcome inconclusive and retryable.

## 4. Outside load: spoiled measurements

Every measured window (a CI attempt, a rehearsal run) samples once a second,
from inside its container: host CPU from `/proc/stat` (including steal),
swap-in from `/proc/vmstat`, host pressure from `/proc/pressure/{cpu,memory}`
when present, and the container's own `cpu.stat` and `memory.pressure` from
`/sys/fs/cgroup`. The sampler uses `usage_usec` for container CPU time. If
it is unavailable, the sampler can sum `user_usec` and `system_usec` from
`cpu.stat` across the window. An attempt with a missing required reading
records the field name. An attempt without a load report records a missing
load summary. Pressure files are optional.

The thresholds live in `CANDIDATE_LOAD_LIMITS` in
`src/runtime-host/candidateLoadSampler.ts` and are copied into every envelope:

| Signal | Spoiled when | Reason it is outside load |
| --- | --- | --- |
| Outside CPU (host busy CPU-seconds minus the container's own, over the window) | CI: 0.5 core or more on average. Rehearsal pair: the two runs differ by at least max(1 core, a quarter of the host's CPUs) | The container's own CPU is subtracted. A steady load that both runs of a pair share cancels in their ratio |
| CPU steal | 10 % of host CPU time or more | The hypervisor gave the time to another tenant |
| Swap-in | 1 MiB/s or more averaged over the window | The measured container has no swap, so the pages belong to other processes |
| Memory stall | host `full avg10` of 10 % or more in any sample while the container's own `memory.pressure` `full avg10` stays under 1 % | Pressure the container did not cause; when its own is high, the candidate caused it and the run stands |
| CPU pressure before the start | `some avg10` of 30 % or more that does not fall below 20 % for 10 s within the preflight wait (10 min in CI, 2 min locally) | Nothing of the measurement runs yet |

Breaches get a kind where they are computed (`candidatePerformanceBreaches`,
`candidateBrowserBreaches`), through an optional collector beside the existing
`timingWarnings` one. `breaches` stays a list of strings, so older incumbents
still read new reports.

| Kind | Breaches | In a clean run | In a spoiled run |
| --- | --- | --- | --- |
| `scenario` | scale below 1, registry rows, cold share, receipt and census minimums, generated state history | refuse | refuse |
| `state` | grant decisions that differ, board rows missing, added or reattributed, missing pins, empty answers, lost or repeated worker progress, workers not answering at the end, a successor or demotion exit with a non-zero code, runtime-host socket failures or exit, changed delivery or launch evidence, the resident projection worker not staying up, lost selections, missing-conversation notices, malformed host-loop records | refuse | refuse |
| `deadline` | an activation that did not complete, failed scope requests, refused or discarded projection builds, timeout retirements, a successor that never reported, a target that never moved, workers not re-hosted in time, unanswered pings, runtime timeouts, `SQLITE_BUSY` and failed writes, a board that never drew, unfinished or failed browser requests, views with no answer during writes | refuse | measure again |
| `measurement` | too few writes, reads, builds, requests, rounds, calls, inputs, views or loop samples, a serving window under 75 s, a missing first build, browser or server-loop reading | refuse | measure again |

An inconclusive attempt is excluded from regression comparisons. When the
initial attempts or a confirmation pair exhaust their retries, CI records
`spoiled` for outside load or `missing-load` for missing readings in the
last attempt. Each confirmation pair has one retry. Locally, after two
inconclusive pairs, the deployment is refused as retryable (§7).

Examples:

- CI, a quiet runner: outside CPU 0.2 core, steal 3 %, no swap-in. Clean.
- CI, a noisy neighbour: steal 14 %. Spoiled; the driver waits for the
  preflight to clear and measures again.
- The #4263 desktop, under the old per-machine scenario: with 26 GB of swap in
  use, a sustained swap-in would have marked each attempt spoiled. Its
  breaches were all `deadline` or `measurement` kinds, so they would have
  become repeats and then an inconclusive, retryable outcome, with no refusal
  of the candidate. Under this design that machine runs only the rehearsal
  pair. The serving release's own workers load both runs of the pair alike,
  so they spoil nothing unless the two runs differ by 4 cores or more (a
  quarter of 16); a sustained swap-in still spoils the pair.

## 5. When a regression blocks

Each timing metric has a felt line `L` (the existing bound,
`CANDIDATE_PERFORMANCE_BOUNDS` at `src/runtime-host/candidatePerformance.ts:61`
and `CANDIDATE_BROWSER_BOUNDS`) and a class with a perceptible step `Δ`. The
classes follow the usual response-time limits of 0.1 s, 1 s and 10 s (Nielsen,
*Usability Engineering*, 1993):

| Class | Δ | Metrics |
| --- | ---: | --- |
| interaction | 100 ms | runtime-host loop gap outside boot; curator and rules-window loop gaps; grant-bearing and concurrent write p95 and max; Viewer event loop p95 and max while serving; runtime-host call p95; browser main-thread p95 and max; browser input answer; server loop p95 and max under the views |
| wait | 1 s | registry open, first snapshot, first usable board and event loop at first boot; cold and warm projection builds; scope request p95 and max; the successor's first projection; runtime-host call max; browser board drawn, `/api/files` p95 and max, slowest other API request, main thread before the board drew; server loop while the views opened; the rehearsal's snapshot, cold and warm board reads and boot loop |
| transition | 5 s | each release activation and its event loop; successor ready; re-hosting every live worker; longest worker progress gap; the rehearsal's registry open, which includes migrating this install's history and is paid once, while the activation holds agents |

A metric with candidate value `c` and base value `b` is **flagged** when
`c ≥ 2b` and `c − b ≥ Δ`. For each flagged metric, at least two of three
clean pairs must meet both thresholds. This puts the median of the three
candidate/base ratios at or above 2× and requires a perceptible increase in
the same pairs. The comparison uses multiplication so a zero base still
requires a perceptible increase. Absolute lines produce diagnostic warnings.

- A board drawn in 18,412 ms against 16,886 ms exceeds its 10 s line by
  8,412 ms. The 9% increase passes with a note.
- An interaction rising from 100 to 200 ms meets both thresholds exactly.
  Paired ratios of 2.0, 1.9 and 2.1 confirm it when both doublings are
  perceptible. Ratios of 2.0, 1.9 and 1.8 leave a note.
- A keyed write rising from 4 to 9 ms stays below the 100 ms step and passes.
- Successor activation rising from 6 to 13 s meets the transition thresholds
  even below its 15 s line.

CI compares with the nearest passing ancestor of the same scenario version
and runner class (§1). Each fresh CI pair measures that base followed by the
candidate. The local rehearsal uses the serving release and counts its first
clean pair among the three. With no comparable base for a metric, its reading
is a note. Several smaller increases can accumulate across releases. Their
absolute-line warnings remain visible.

An incumbent applies the rules shipped in its own release. An earlier
incumbent can still refuse new evidence under its previous thresholds or
attempt limit. An updated incumbent accepts earlier passing envelopes when
no current flag needs confirmation. A current flag with only one recorded
pair requires fresh evidence for the exact revision.

**Decision on 27 December 2026.** Two refusals of the same commit exposed a
real server pause during startup retries. It explains the rules-window spike.
Its role in the browser input delay remains unproven. Comparing the medians
alone still refused both runs. We also tried requiring every candidate
reading to exceed every base reading by at least one step. This cleared both
runs and preserved sensitivity on stable metrics. In 40,000 simulated trials
with a flagged metric that alternated between two levels, that rule caught
a real 2.5× slowdown at both levels in 25% of cases. The current rule caught
81%. We will fix the pause first and measure the 28 December release under
the current rule. Reopen this decision if browser input alone blocks the
repaired version twice and both runs include the new wheel delivery timings.

## 6. Keeping the empty-registry class caught

Release 05d66b73 (#2714) passed every deployment probe because every probe ran
against an empty registry ("What went wrong" below). Three checks keep that
class out:

1. **The scenario's minimums travel with the evidence.** The deploying release
   recomputes `candidatePerformanceBreaches` from `final.report`: at least
   53,000 rows, 90 % cold, the retained receipts and the generated state
   history, the browser views and a 75 s serving window. An envelope measured
   on an empty or scaled-down registry is refused as a `scenario` breach,
   whatever its verdict says.
2. **A weaker scenario is refused.** `CANDIDATE_PERFORMANCE_MIN_SCENARIO_VERSION`
   rises when the scenario grows, so evidence from an older, smaller scenario
   does not satisfy a release that knows better.
3. **This install's own history is read.** The real-state rehearsal opens a
   copy of the install's retained registry and state with the candidate's
   code and reads the board from it. A release that is unusable over real
   history, as #2714 was, fails here even if a synthetic shape missed the
   cause.

Controls (§10): an envelope whose report counts 0 rows is refused naming the
row minimum; an envelope with `dataset.scale` 0.1 is refused; a rehearsal over
a copy whose snapshot holds entries but answers no rows is refused.

## 7. Managed Update, automatic updates, exact deploys and retries

- **The managed Update button selects a verified revision.** The Viewer checks
  up to ten first-parent commits on tracked main, newest first. The serving
  web, runtime host and release pointer revisions must be ancestors of the
  candidate. The artifact producer and tree must pass §2, and required CI must
  pass on the same SHA. A newer measurement in progress leaves an older verified revision
  eligible. If no candidate qualifies, the Viewer returns its selection state
  without requesting a build. The request includes tracked-branch containment.
- **An owner can launch a deployer after a failure.** The signed-in owner
  browser sends the failed update ID to `POST /api/self-update/agent`. The
  Viewer verifies the target, records the launch intent and grants the
  deployer that SHA for six hours or until its host exits. The launch prompt
  asks the deployer to get the owner's approval before each mutating step.
  While that agent is live, the route returns its conversation ID.

- **Automatic updates wait for evidence before they drain.** The green check
  for a managed install (`src/lib/selfUpdate/green.ts`) also requires, when
  evidence is expected, a `candidate-performance-evidence` check run on the
  target that passes the producer and verdict checks of §2. Until it exists
  the target is pending; a refused artifact is not green, and the update waits
  for a newer tip. No drain, launch hold or build happens for an artifact
  without passing evidence.
- **Exact deploys** (`scripts/rebuild.sh`, `deploy_exact_sha`) get the §2
  refusals at once, before a build, with the remedy in the reason.
- **Retryable outcomes.** Evidence pending or unavailable, a spoiled
  rehearsal, a rehearsal that did not fit its budget, and too little disk for
  the copy end the deployment as failed with `retryReason` and `retryAfter`
  (30 minutes) on its record. The self-update keeps automatic updates on and
  sets `deferred` with reason `candidate-retry` until that time, at most three
  times for one target; the fourth switches automatic updates off with the
  last reason, as any failure does today. A refused candidate (regression,
  failed checks, incompatible storage, rollback unavailable) switches them off
  as today.
- **Update panel states.** The dialog shows the deployment's error text.
  The selection and recovery states have their own English and Ukrainian
  copy and browser coverage. See [the Update panel brief](update-newest-verified-agent-fallback.md).

## 8. Transition and undo

- **Old runtime hosts keep the old gate.** An install whose runtime host
  predates slice B builds the gate image and runs the scenario for every
  update, including the update to slice B. An install stuck behind that gate,
  as in #4263, can first move its runtime host with
  `scripts/bootstrap-runtime-host.ts --hand-over <sha>` (`docs/docker.md`),
  which deploys no Viewer and runs no gate; its next update then uses evidence.
- **New candidates must stay measurable by old incumbents.** The Dockerfile
  keeps its `candidate-gate` stage, and the runner keeps its report prefix and
  every measurement field. New fields (`cpu`, `load`) are optional in the
  validator, so old incumbents ignore them and new incumbents still read old
  reports.
- **Undo.** Until slice B merges, the per-machine gate is in force everywhere.
  Reverting slice B restores it: an install already on slice B judges the
  revert commit by its evidence (slice A still produces it), and the reverted
  runtime host it then runs goes back to the per-machine gate. Reverting slice
  A as well removes the workflow, so evidence is no longer expected and the
  slice B rule itself falls back to the per-machine gate.

## 9. CPU-seconds per release: the before and after method

**What is counted.** CPU-seconds (user plus system) of the work that this
change adds or removes. Unchanged work is listed once and left out of both
sides: the candidate image build, the readiness probes, the MCP probe, the
runtime-host and provisioning rehearsals, promotion and the post-promotion
wait.

- Before, per install and attempt: `B = C(gate image build) + C(scenario container)`.
- After, per install and attempt: `A = C(evidence reads) + C(rehearsal copies and containers) + C(rollback preflight)`.
- After, per artifact: `A_ci =` the runner's whole-machine busy CPU-seconds for
  the job (the build, every attempt and any confirmation), from `/proc/stat`
  read at the job's first step and at publication.
- Per release, for `N` installs with `a` attempts each:
  before `N·a·B`; after `A_ci + N·a·A`. The pull request shows both the total
  and the part spent on the operator's machines (`N·a·A`).

**How each term is measured.**

- `C(scenario container)`: the container's own cgroup, read inside it before
  the runner starts and after it exits. For the current main image, which
  lacks the runner's own reading, wrap the production arguments:
  `docker run --rm --init --network none -e LLV_CANDIDATE_PERFORMANCE_BIN=/usr/local/bin/bun-container -v "$OUT:/out" --entrypoint sh <gate image> -c 'cat /sys/fs/cgroup/cpu.stat >/out/start; bun-container run src/runtime-host/candidatePerformanceRun.ts >/out/report 2>/out/stderr; rc=$?; cat /sys/fs/cgroup/cpu.stat >/out/end; exit $rc'`.
  The runner kills its children before it exits and Docker's init reaps
  them, so the final reading covers the releases, workers and Chromium.
- `C(gate image build)`: build `--target candidate-gate` of revision R1 right
  after R0 was built on the same `docker-container` buildx builder, as a deploy
  does. Count the builder container's `cpu.stat` delta plus the Docker
  service's `CPUUsageNSec` delta for the `--load` import, with no other build
  running.
- `C(rehearsal)`: each rehearsal container reports its own cgroup CPU; the
  adapter's copy step is timed with `process.cpuUsage()` around it.
- `A_ci`: from the envelope's `cpu` field of three runs (the pull request's
  dry run and two re-runs of it).

**Recorded data and conditions.** One census dataset from
`bun src/runtime-host/candidatePerformanceRun.ts --seed-census <dir>`, seeded
once and copied fresh for every run, serves as the rehearsal's state on both
sides; the scenario generates the same dataset itself. Same machine, same
images, same Docker, nothing else building, load recorded by the new sampler
for every run. At least three runs per term, reported as median and range.
The before and after install terms run on an isolated Docker host that the
stage is authorized to use. Attempt counts `a` come from
the deployment journals of the installs in question (the #4263 install made
four attempts in two days, one for each of four targets, and promoted none).
Recorded wall times so far: refused attempts of 3.9, 4.5 and 11.4 minutes in
October (`docs/investigations/latency-overblocking.md`). No CPU was ever
recorded, so the "before" column is measured by this method.

For #4286 the seat dispatches
`.github/workflows/candidate-performance-comparison.yml` with the base and head
refs once the workflow is available on the default branch. The standard
`ubuntu-24.04` runner builds each gate image once with a fresh Buildx cache and
runs three pairs in alternating order. Each run regenerates the same census
from matching generator sources and records the census counts, CPU-seconds
and wall time. The summary and JSON artifact retain the runner resources,
observed spread and fit verdict. The calibration reports poor repeatability
when the range of the three head/base wall-time ratios exceeds 20% of their
median. The release gate continues to use its own thresholds.

For this comparison the release figure covers one cold gate-image build
plus one scenario. The build is timed using the runner CPU counter so that
BuildKit and the Docker image import are included. The report gives the
container's CPU separately. The install-side rehearsal, retries and
warm-cache install build in the full cost model require separate
measurements.

**The full release cost model.**

| Term | Before | After |
| --- | --- | --- |
| Gate image build, per install and attempt | median (range) | 0 |
| Scenario, per install and attempt | median (range) | 0 |
| Local checks, per install and attempt | 0 | median (range) |
| Per artifact in CI | 0 | median (range) |
| One release, one install, one attempt | `B` | `A_ci + A` |
| The #4263 sequence: one install, four targets, one attempt each | `4B` on the install | `4A` on the install, plus each artifact's `A_ci`, which CI pays once for every install |
| One release, `N` installs, `a` attempts each | `N·a·B` | `A_ci + N·a·A` |

## 10. Implementation plan, file by file

Two slices. Slice A produces evidence and changes nothing on installs. Slice B
makes installs use it. Both can be one pull request with two commits; two pull
requests keep the deploy-path review smaller, and the runtime host and deploy
path take three review rounds under `AGENTS.md`. Slice B's own merge commit is
measured by slice A's workflow.

### Slice A: per-artifact evidence

- `src/runtime-host/candidatePerformance.ts`
  - `CANDIDATE_PERFORMANCE_SCENARIO` and
    `CANDIDATE_PERFORMANCE_MIN_SCENARIO_VERSION`.
  - One table of timing metrics, each with its reader, felt line, class and
    the exact label the warning uses today; `candidatePerformanceBreaches`
    builds its timing warnings from it, so the old-report recognition in
    `candidatePerformanceEvidence` keeps matching the same strings.
  - An optional breach-kind collector for `candidatePerformanceBreaches` and
    `candidateBrowserBreaches`, filled at each push site.
  - `CANDIDATE_LOAD_LIMITS`, the load summary type, and
    `candidateLoadVerdict(summary, mode)`.
  - `candidatePerformanceRegressions(candidate, base, confirmation)`
    implementing §5.
  - `CandidateArtifactEvidence`, its validator with the size cap, and
    `candidateArtifactVerdict(envelope, binding)` returning pass, refused,
    pending or unavailable with the §2 reasons.
  - `candidatePerformanceDockerArgs(image, quota?)` accepts the CPU and memory
    quota; with no quota it returns today's arguments.
  - `cpu` and `load` become optional fields of the report shape.
- `src/runtime-host/candidateLoadSampler.ts` (new): reads the files of §4
  through ports, one sample a second, and summarizes a window.
- `src/runtime-host/candidatePerformanceRun.ts`: starts the sampler before
  dataset generation, records the container's `cpu.stat` at start and end,
  attaches `load` and `cpu` to the report, and fills the breach-kind
  collector. The verdict on load is left to the reader.
- `scripts/candidate-artifact-evidence.ts` (new): the CI driver of §1. Its
  GitHub reads and writes go through injectable ports.
- `.github/workflows/candidate-performance.yml` (new): §1.
- `scripts/verify-viewer-runtime.ts --performance`: prints the load summary,
  the spoiled verdict and the CPU-seconds with the report.
- Tests (each file run by path, alone, with isolated `HOME`, `XDG_CONFIG_HOME`,
  `TMPDIR` and `LLV_STATE_DIR`):
  - `src/runtime-host/candidatePerformance.test.ts`: every breach kind; the
    timing table reproduces today's warning strings; the load verdict on
    recorded sample files for each signal, including absent pressure files and
    a missing required source; every §5 example as a case; envelope
    validation, size cap and each §2 refusal.
  - `src/runtime-host/candidateLoadSampler.test.ts` (new): parsing and windows
    over fixture files.
  - `scripts/candidate-artifact-evidence.test.ts` (new): base selection
    (scenario mismatch, runner-class mismatch, failed ancestor skipped, none
    found), confirmation that does and does not reproduce, three spoiled
    attempts, publication payload and exit codes, all against a fake fetch and
    a fake container runner.
  - `scripts/local-gate.workflows.test.ts`: the new workflow's triggers,
    concurrency, permissions and timeouts.
- `docs/design/candidate-performance-gate.md`: this revision.

### Slice B: installs consume evidence

- `src/runtime-host/candidateArtifactEvidence.ts` (new): the §2 reads and
  checks, with fetch and git as ports.
- `src/runtime-host/candidateStateRehearsal.ts` (new): the §3 rehearsal entry.
- `scripts/runtime-host-viewer-adapter.ts`
  - `buildCandidate`: decide whether evidence is expected; when it is, run the
    §2 checks before `docker build`, keep the envelope in the deployment
    directory, and skip the `candidate-gate` build.
  - `verify`: when evidence is expected, replace `measureCandidatePerformance`
    with the evidence check, the rollback preflight and the real-state
    rehearsal, and return `artifactPerformance` and `localChecks`. When it is
    not, keep `measureCandidatePerformance`, now with the load rule and up to
    three spoiled attempts.
  - `verify-promoted`: return `localChecks.handoff` from the fenced host census
    and the promoted registry's writer claims. Take a census before and after
    fencing the predecessor. Keep each live structured process, including an
    ownerless listener. An acknowledged SQLite fence also includes hosts from
    its retirement inventory when the epoch, revision and activation owner match.
    A demotion marker without a matching host remains a separate pending
    obligation. The retirement inventory supplies no proof of settlement for
    absent sessions. Keep the highest epoch observed for each key. After readiness, each row needs a live or idle
    successor at a higher, matching writer epoch. Its claim must belong to
    the candidate's live activation owner and its native process must be alive.
    A release, process exit or missing row still owes that proof. An unreadable
    process identity blocks the fence. After web and MCP readiness, poll the
    fixed keys and report increases in adoption. The runtime host enforces
    its five-minute stall window and twenty-minute ceiling across this wait.
    Recheck serving health and decode the complete eligible registry view
    before accepting late claims.

    A historical ownerless Claude marker can also carry settlement evidence in
    the acknowledged census. The controller must have observed the same native
    PID, start identity, boot and marker epoch dead under the predecessor
    before fencing. The supported case has a single attributable generation,
    complete recipient and alias admission history, terminal broker receipts
    for every native input, matching transcript and event boundaries, and
    complete journal and recovery evidence. The SQLite admission owners revoke
    their tickets on writes. Startup can refresh its interruption cutover receipt
    while the sealed recipient index, pending journal and interruption
    collection revision still agree. Task migrations write their own
    collection and preserve that revision. A completed first launch with retained setup history requires
    its delivered first message and a settled native turn. Unfinished adoption
    setup keeps custody.

    When the verifier credits a historical marker, it returns the digest of the
    census it read and the activation that answered the readiness probes.
    The runtime host checks them again inside the journal transaction that
    advances the deployment to `host-handoff`. It reserves the registry, replay
    queue, delivery progress, interruption journal admission and state database writer through
    journal commit. Contention releases partial reservations and retries
    asynchronously within the remaining promoted-health stall and absolute
    deadlines. A delivery settlement sweep may advance its metadata checkpoint.
    Writes to a covered progress recipient or admitted operation revoke its
    ticket in the same transaction. A guarded commit arms a durable fallback
    beside the runtime journal. If the commit expires or the host restarts
    before it lands, recovery restores the predecessor under the original
    deployment ID when journal admission returns. A late admission, including
    one subsequently discarded, revokes the earlier observation. A Linux
    kernel watch held by the serving controller guards the native sources and
    database bindings across both reads.
    A different fence, a changed ticket, overflow, missing history or an
    unsupported provider keeps the marker pending. Each incumbent-bound host
    still requires live successor adoption.

    The runtime journal records writer observations by native generation and
    sequence, including voice progress and acknowledgement evidence. The
    agent-state observer preserves unpublished turns and unresolved native
    boundaries across refreshes. The adoption check reads the fenced epochs
    and live claims independently of these histories.
  - The bootstrap path (`runBootstrapRelease`) runs the same `verify`; the
    rollback preflight reports "not applicable" there because the legacy
    Viewer keeps the listener until publication, and the rehearsal runs the
    candidate alone.
- `src/runtime-host/deploymentAdapter.ts`: `evidence()` requires every
  candidate answer to carry `artifactPerformance` and `localChecks`.
  `artifactPerformance` states whether evidence was expected; when it was
  not, the answer must also carry `performance`, the per-machine report. A
  missing part refuses with a named reason, in the way
  `CANDIDATE_REHEARSALS_MISSING` does today.
- `src/lib/runtime/contracts.ts`: `ViewerHealthEvidence.artifactPerformance`
  and `.localChecks`; `ViewerDeploymentStatus.retryReason` and `.retryAfter`.
- `src/runtime-host/deployment.ts`: carry `retryReason` and `retryAfter` from
  the evidence into the failed record.
- `src/lib/selfUpdate/green.ts`: the managed-mode requirement of §7.
- `src/lib/selfUpdate/managed.ts`, `auto.ts`, `service.ts`: the retryable
  outcome of §7 (`deferred` reason `candidate-retry`, three per target).
- `AGENTS.md`: the paragraph that says `verify-candidate` runs the scenario
  describes the new split and points here.
- `CHANGELOG.md`: a maintainer note.
- Tests (by path, one at a time, isolated as above):
  - `src/runtime-host/candidateArtifactEvidence.test.ts` (new): each §2 row,
    pending and unavailable answers, rate-limit backoff, and the
    expected-evidence rule for old revisions and non-GitHub remotes.
  - `src/runtime-host/candidateStateRehearsal.test.ts` (new): on a seeded
    census copy with an empty `HOME` it answers rows; a copy whose registry
    carries a schema object this SQLite cannot compile is refused as
    incompatible storage; an empty-registry copy passes storage and reports
    zero rows without a refusal; it opens no socket and starts no engine.
  - `scripts/runtime-host-viewer-adapter.test.ts`: the rollback preflight's
    refusals (missing image, changed container identity, short disk); the
    pairing and its absence for an old serving image; the budget skip of the
    second pair; the gate image is not built when evidence is expected.
  - `src/runtime-host/deploymentAdapter.test.ts` and
    `src/runtime-host/deployment.test.ts`: a candidate answer without
    `artifactPerformance` or `localChecks` is refused and retired with the
    serving release current; a retryable answer carries its reason.
  - `src/lib/selfUpdate/green.test.ts` and `src/lib/selfUpdate/managedAuto.test.ts`:
    the managed target waits for evidence; a retryable failure keeps
    automatic updates on with `deferred`; the fourth turns them off.
- Checks the brief names: touched test files by path, one at a time, under
  `flock /var/tmp/llv-heavy-gate.lock` with the pinned Bun first on `PATH`;
  no full typecheck or build in the stage. Docker work for §9 runs only on the
  isolated host.

## 11. Options considered

| Question | Options | Chosen and why |
| --- | --- | --- |
| Where the scenario runs | (a) hosted CI on every main tip and tag; (b) release tags only; (c) a self-hosted runner on an operator machine; (d) keep it per machine and quiet the serving release's workers (#4263, proposal 1) | (a). Installs update to main tips, so tags alone leave most deployable artifacts unmeasured. (c) spends the operator's CPU and puts a self-hosted runner on a public repository. (d) keeps a run per install, which the order removes |
| Where the evidence lives | (a) a check run with the envelope in its text; (b) git notes pushed by CI; (c) an OCI artifact on the container registry; (d) a workflow artifact | (a). Installs already read check runs without a token and bind them to the Actions app; no ref races; visible on the commit. (b) races between concurrent writers. (c) needs a registry client in the adapter. (d) needs a token to download |
| What binds evidence to the promoted image | (a) commit and tree, with the measured digest recorded; (b) promote the CI-built image by digest | (a), because installs build their own images. (b) changes the deploy model and is deferred |
| The base | (a) the nearest passing ancestor, with a paired repeat when flagged; (b) always run base and candidate together; (c) the release each install serves | (a). (b) doubles CI for every artifact; the three pairs measure runner noise only when a flag needs confirmation. (c) is deferred |
| Small-machine degradation | (a) a paired real-state rehearsal before promotion; (b) one board read after promotion with rollback on failure; (c) absolute lines | (a). (b) turns every miss into a promotion and a rollback, a path #4241 shows is fragile. (c) is the over-blocking that `docs/investigations/latency-overblocking.md` counted |

## 12. Check against the requirement

| Requirement | Where |
| --- | --- |
| Full load once per artifact, reproducible conditions | §1 |
| Evidence bound to image digest and scenario version; missing or mismatched refuses with a clear reason | §2 |
| Local checks: storage, readiness, handoff, one board read, rollback; four failure classes each checked locally and separately | §3 |
| Spoiled measurements labelled, measured again; outside load never grants promotion or counts as a regression | §4 |
| Confirmed perceptible doubling blocks; smaller misses are notes | §5 |
| Empty-registry class still caught | §6 |
| This document revised in the same change | this revision |
| CPU-seconds per release before and after, repeated runs on recorded data | §9 |
| Undo | §8 |

## Deferred — not currently justified

- **Promoting the CI-built image by digest.** It would make "the exact image"
  literal and save every install's build, but it changes how a managed install
  obtains its release (the home path baked at build time, architecture
  coverage, offline installs). Revisit if a performance difference between a
  local build and the measured image is ever observed.
- **Pinning the base image and system packages by digest** so a local build
  and the CI build share every input. No drift has been observed.
- **Measuring arm64 per artifact.** CI measures amd64; arm64 installs rely on
  the rehearsal for machine-specific degradation.
- **Reusing a parent's evidence for a commit that changes no image input**
  (`scripts/docker-image-scope.cjs` decides that). It saves runs for
  documentation merges only.
- **Comparing across a scenario version change** by running the new harness
  over the base's code. Until then the first artifact of a new version has
  timing notes only, and the next one compares with it.
- **Comparing with the release an install serves** to bound slow drift across
  many commits that each stay under twice their base.
- **An explicit per-deployment override that measures on the machine** for a
  revision whose evidence is expected but cannot be produced (a fork with
  Actions off). The automatic rule in §2 already covers old revisions and
  remotes outside GitHub.
- **Signed attestations** of the envelope. The producer check binds it to this
  repository's own workflow, the same trust as the code on `main`.
- **Pausing the serving release's background workers** during local checks
  (#4263, proposal 1). The heavy load no longer runs on the install.
- **A larger CI runner class.** Only if calibration (§1) shows the scenario
  cannot pass cleanly on the standard runner; that needs the operator.

---

## The scenario

Everything below describes the scenario itself: what it measures, the
incident it exists for, and how its refusals are proven. Since #4286 it runs
once per artifact in CI (§1), and per machine only where evidence is not
expected (§2).

Both release activations carry explicit completion flags. An incomplete
activation refuses at any duration. An older report without these flags can
retain its former within-budget result; an over-budget activation with no
completion evidence stays refused. Browser observation stops accepting new
requests at the window boundary and drains the captured in-flight requests for
up to 30 seconds before deciding whether any went unanswered. Young in-flight
requests in older reports retain their former within-budget result.

### State-history and minute-timer coverage (RG2)

`src/runtime-host/candidateStateDataset.ts`, called by
`src/runtime-host/candidatePerformanceRun.ts`, generates
270 hot pipelines (34 MB; largest 515 KB), 950 archived pipelines (111 MB;
largest 1.1 MB), 2,450 tasks (9.8 MB), and 3,900 role-memory rows (about
16 MB). One hundred scope rows carry 12.6 MB of generated history, including
a 2.9 MB row, and one project retains 50 curator passes. The generator accepts
a fresh state directory; it reads no installation data. Tasks go through the
production importer so its receipt accompanies the generated rows.

After the browser warm-up the production Viewer serves for at least 75 seconds.
The done sweep, attention reconcile and runtime host's minute maintenance run
on their production timers. One cold curator read and one HTTP rules-window
view run during this window. The curator read uses a dedicated source process
over the same state; the rules view uses the production HTTP route and reads
what the window can open: the levels, every level's rules and the next-pass
time (`docs/design/role-memory-panel-reads.md`). The log states when the first
level's rules had arrived, when all levels had, and how long the next-pass time
took, each on its own line. The report
keeps their durations and main-loop gaps separately: a long cooperative read can finish without a blocking gap.
The rules probe includes the first timer tick after the response, capped by
the serving window, so a fully synchronous request cannot appear to have zero
lag merely because its timer had no turn before the reply. A native regression
case reproduces that empty interval and requires the recovery sample.
The loop-gap thresholds for those reads and for the runtime host outside boot
are 250 ms, reported as `timingWarnings` under the policy from #3058.

The runtime-host collector frames complete diagnostic lines across pipe
chunks and checks the payload's process identity and role. A minute performance
summary proves collection on a quiet host. Boot records and gaps crossing the
warm-up boundary are excluded; malformed, dropped or overflowing diagnostics
refuse the run. A missing host reading or a serving window below 75 seconds
refuses as missing evidence. An incomplete generated census or a failed read
also refuses; durations alone never refuse promotion.

`--induce host-loop-stall` holds the real host loop for 800 ms during the
serving window. Its own gap record must appear as a timing warning; the induced
fault keeps that rehearsal refused. The evidence for adoption is recorded in
`evidence/candidate-state-history.json`.

The adoption pair uses `a25592be` before L1/L2/L4 and the stage's main base
`84c2bb2f` after those fixes, with the same harness, generated census, eight
browser views and two writers. Both full runs pass; the old code reports the
new timing warnings. Commands, source digests and full measurements are in the
evidence file.

| Observation | Before | After |
| --- | ---: | ---: |
| Serving window after warm-up | 75,631 ms | 76,097 ms |
| Host gap above 250 ms | 1,236 ms | none reported |
| Curator main-loop gap | 5,048 ms | 192 ms |
| Rules-window main-loop gap | 4,833.4 ms | 163.6 ms |

The after-run retains unrelated browser timing warnings. The induced host
control, with the registry reduced to one tenth and the state history still
full size, records a 794 ms host gap as a warning and refuses the induced run.
The native recovery-tick test fails on the base and passes with the probe fix.

### What went wrong

Release 05d66b73 (#2714) moved terminal registry history into an archive
(`registry_cold` mapping onto immutable `registry_archive` versions) and read
it back through the `registry_records` view. Every probe the deployment ran
passed, because every probe ran against an empty registry. Against the
retained history of a long-running installation, about 30,000 rows of which
more than nine in ten were cold, the release was unusable:

1. **Keyed reads scanned the archive (#2760, fixed by #2762).** The view took
   a cold row's identity from the archive, so `WHERE collection=? AND
   row_key=?` could not use the mapping's primary key and every keyed read
   walked every cold row.
2. **Every grant-bearing write assembled the whole registry.** A row claiming
   more than the baseline MCP grant is decided against the rows that attest
   to it (#739). Readers already decided that from the subject's attestors;
   mutations still assembled the whole file once cold rows existed, reading
   about 20,000 payloads per write, and serializing the written row assembled
   it again.
3. **Board projections rematerialized history.** The projection worker built
   a conversation lookup by enumerating every conversation once per launch,
   enumerated every held delivery once per launch card, resolved every
   lineage edge and membership through a separate registry read transaction
   for a pinned scope, and walked whole collections in half a dozen other
   passes. Each archived row costs a payload read, a parse, a normalization
   and a freeze, and the archive's reader cache holds 128 rows, so each pass
   paid for the whole history again. The first build ran past the worker's
   60 s timeout.
4. **Field lookups by operation id walked the collection.** With identity
   taken from the mapping, a lookup on `command.operationId` could not start
   from the archive's expression index.
5. **Builds queued without bound.** Eight scopes queued eight serialized
   builds; the last one finished 98 s after it was asked for, and the
   worker's timeout only started counting at dispatch.
6. **A release's activation walked the whole history.** Once a successor was
   appointed, its structured-host startup re-read every conversation, entry,
   receipt and delivery several times over: a copy of the whole registry per
   inventory, a whole-file grant decision per host it claimed and per
   capability it rotated, a keyed registry transaction per retained
   conversation, and a reread of every archived row after each commit of any
   writer, because the archived-row cache was keyed by the commit stamp and
   held 128 rows. Over 30,000 rows that held the successor's event loop for
   13 s right after promotion and its re-hosting of live workers past 45 s;
   the incumbent's demotion took long enough per host that a working agent's
   transcript moved under it and the hand-over was refused.

### What changed

- `registry_records` joins a cold mapping to its archive version on the
  version id **and** the identity, so a field lookup starts from the
  archive's expression index and confirms each hit through the mapping's full
  primary key. A mapping whose archive version names another row would drop
  out of that view; while one exists the conserving form (identity from the
  mapping alone) stays installed and the store warns. Only damage produces one.
- A mutation over a registry with cold rows decides a grant-bearing row from
  the row, its attestors and the transaction's own rewrites of them, once per
  transaction, as readers already did. A row decided in the transaction is
  serialized without being decided again.
- `registry_generation_identities` indexes each conversation generation's
  entry key and path, kept current by triggers on `registry_rows` for every
  writer, including a predecessor release during handover. The grant
  decision finds a subject's attesting conversations through it.
- The cold key set is refreshed from the change journal, and a new row's
  position comes from the two order indexes; neither scans the history.
- A read-only view refreshed after another writer's commit costs what the
  commit changed. Each hot row's grant decision records what it read (the
  attesting rows, absent ones included, and the identity lookups it made),
  and a refresh decides again only the rows a journalled change reaches
  through that record; it used to decide every grant-bearing hot row after
  any conversation, receipt or lineage write. A collection's key order is
  kept while every journalled row holds its position, the archive's mapping
  is confirmed from the journalled rows instead of counted, and a collection
  whose archived versions and pinned decisions stand keeps their accessors
  and is merged with its hot rows when a reader first asks for it. Over the
  gate's history a refresh after a receipt or conversation write went from
  37–57 ms to 7–10 ms in isolation, on a machine under load.
- A file's indexed readers are shared by every copy of the store's module.
  Next standalone evaluates the instrumentation and the route handlers in
  separate bundle realms, each with its own copy of the module, over the one
  store the process holds. The readers were kept in module-level maps, so a
  route in another bundle found none and fell back to enumerating the
  collection, every archived row included, on each lookup: under eight
  browser views `/api/log/provenance`, `/api/accounts` and the board routes
  held the production server's event loop for 1.7–3.3 s at a time, with the
  index code already in place and every gate run from source passing. They
  now live on the process object those realms share, as the registry does.
  The server's loop under the same views then measured 106 ms at most.
- The settlement sweep finds the endings since its last checkpoint among
  archived operation owners from the instant each stores (its delivery's
  when it stores none), where it enumerated the collection and read every
  archived owner each time: 0.3 s of the serving release's thread every
  fifteen seconds. The synthetic history's settled owners carry that instant,
  as settlement writes it.
- An archive pass finds its candidates before it takes the write lock and
  confirms each under it by key. The search is nearly all of a pass (0.1 s
  over the gate's history, several times that on a loaded machine) and every
  writer waited behind it synchronously; a pass with nothing to move takes
  no lock at all.
- A view held across another writer's commit answers path and generation
  lookups as it holds them. The path and generation indexes are the
  database's current ones, so the conversations journalled since the view
  was taken are answered from the view's own rows and the rest from the
  index; a journal that no longer reaches back to the view enumerates it.
- The archive pass selects candidates one collection at a time. The single
  disjunction it replaced parsed every payload under the write lock, 0.7 s
  per reaper cycle whether or not anything moved.
- `registryRowProjection` reads a narrow projection of every row of a
  collection. Over the SQLite view an archived version is projected once and
  kept while it is current, because archived versions never change. The
  projection passes in `/api/files` (launch routes and cards, receipt
  ownership, supersedence, owed deliveries, authorship, rate limits, title and
  project attribution, structured liveness, the pin family walk) read those
  projections, and full rows only for the few rows they select.
- The read-only conversation lookup answers each path from the relational
  path index, and launch cards find their initial delivery by operation id.
- The projection queue (`src/app/api/files/projectionQueue.ts`) refuses a
  build when 16 builds already wait, and a build still waiting 30 s after it
  arrived leaves the queue then, freeing its slot, whether or not the build
  ahead of it has finished; the scope then serves its last representation. A
  queued build is discarded when the scope already holds a body for the same
  input. Queue wait and build time are reported separately
  (`files-worker-queue`, `files-worker-build`), and every finished build
  reaches the queue's observers, however many the bounded diagnostic history
  has let go.
- Archived rows whose reading depends only on their immutable version (and,
  for a grant-bearing row, the decision pinned on it) stay normalized across
  commits, bounded at 48 MB of stored payload; operation owners, which
  normalize against their deliveries, keep the per-commit cache. What a
  snapshot derives from the archive mapping alone is kept with the mapping.
- The structured-host startup and the release demotion read by index: the
  inventory finds each observation's owners through the path and generation
  identity indexes, a single entry's grant decision reads only the
  conversations that attest to it, capability rotation and a launch's failed
  first message read their rows by key, a host's conversation and an
  obligation's deliveries are found by index, open-work sweeps read only rows
  the archive has not taken (archived rows are terminal by its rules), and
  aliases resolve against the snapshot in hand. Each startup phase begins on
  a turn of the event loop of its own. A row the incumbent hands over while
  the successor's pass runs makes that pass retry instead of leaving the row
  to on-demand hosting.
- The requests a board page makes while it is open read by index or from the
  rows the archive cannot hold. Eight browser views over the history showed
  what the HTTP measurements had not: `/api/accounts` enumerated every
  conversation once per completed account migration, `/api/log/provenance`
  read every held delivery and operation owner of the history for one
  conversation, `/api/account-project-bindings` read every conversation to
  find the busy ones, and a board write read every conversation twice. A
  conversation that carries a migration or an open turn is never archived, so
  the first two read hot rows; provenance reads one conversation's deliveries
  and owners through the conversation index; the board write reads a narrow
  projection of each conversation's paths. The host-badge poll
  (`/api/conversation-host/targets`) answers from the last completed scan:
  waiting for a rescan to take in a new transcript held every view's first
  poll for 7-8 s.
- The one-time identity wave decides title cleanup from one pass over the
  entries and receipts. It asked each conversation to walk both collections,
  which over this much history held a fresh registry's first boot for more
  than a minute. A registry that has run it, as every installation with this
  much history has, skips it, and the synthetic dataset carries its marker.

### How the scenario runs

The scenario runs inside a throwaway container from the measured commit's
`candidate-gate` image, without network or mounts: in CI for every measured artifact (§1), and in `verify-candidate`
only on an install where evidence is not expected (§2). The runtime-host
rehearsal (#1254) stays in every install's `verify-candidate`. The container
runs under Docker's init (`--init`): as the entrypoint itself the gate was PID
1, its runtime host refused that owner, and every candidate was refused before
anything was measured; an init also reaps what the gate's releases, workers and
browser orphan. PID 1 is accepted as an owner all the same. Duration overruns
are recorded as `timingWarnings` and judged under §5; failed checks are judged
under §4. The deploying release computes the verdict again from the
measurements against the bounds it holds. Missing or garbled measurements and
failed operations refuse. For older reports, only exact duration strings
recomputed from complete measurements, with no independent failure detail, can
become warnings. A `verify-candidate` answer must carry the artifact evidence
outcome, the local checks, the runtime-host rehearsal and, where evidence was
not expected, the per-machine performance report. An answer that lacks one is
refused: it reads exactly like an adapter that skipped it. Only
`verify-promoted`, which reads the release already serving, owes none of them.

The gate image is the `candidate-gate` stage of the `Dockerfile`
(`Dockerfile:216`, `:225`): the runtime image plus Debian's Chromium. CI builds
it from the measured commit. An install builds it beside the candidate only
when evidence is not expected, and removes it once the gate ran or the
candidate is retired. Chromium sits on the runtime's system stage, which no
source change touches, so the browser layer is built once and a build only
copies the application over it. The serving image carries no browser. A
revision whose `Dockerfile` has no such stage runs the gate in its own image,
finds no browser and is refused. The stage stays in the `Dockerfile` for as
long as installs that predate #4286 may judge a new candidate (§8).

The runner builds a synthetic registry (`registryPerformanceDataset.ts`):
53,299 rows over eight working directories, the newest 2,200 terminal
rows still hot as a bounded archive pass leaves them, large operation-owner
and receipt payloads, operator roots holding the Telegram grant with
delegated children claiming it, receipts naming conversations that never
existed, receipts whose parent contradicts their lineage edge, children with
no edge at all, held and uncertain deliveries, transcripts for the newest 320
conversations, and four live workers whose rows the previous release left
live with their turns open. It returns the registry to the schema the
previous release left. It starts the candidate's own runtime host
(`src/runtime-host/main.ts`, `candidateRuntimeHost.ts`) in the same private
state: its own journal, fence and socket, no deployments and no stable
listener. Every release reaches it only through the production
`UnixRuntimeHostClient` under the production deadlines, as a deployed Viewer
does. Then it plays the deployment around two Viewer releases, each its own
process, with nothing of the caller's environment but its `PATH`:

- **First boot**: release A opens and upgrades the registry, takes the first
  snapshot and builds the first board projection with a cold projection
  worker, its event loop watched from before the registry opens. Its
  structured-host startup re-hosts the four workers: processes that write a
  progress step into their transcripts every second and answer on a socket,
  each resumed from its transcript, as `codex resume` resumes.
- **Warm operation**: release A writes grant-bearing rows every 60 ms while a
  separate process does the same over its own connection, keyed operation-id
  reads run beside them, and eight board scopes, each pinning a different
  conversation, are asked of A over HTTP. Each release, while it serves,
  asks the runtime host for a snapshot and an operation receipt twice a
  second, the traffic of a serving Viewer.
- **Release handover**: release B boots beside A, runs the archive pass,
  decides the same grants and builds its own first projection while A keeps
  writing and serving. Once B is ready the serving target names it, the way
  promotion does: A demotes through `completeViewerReleaseDemotion`, handing
  each worker over and exiting with the demotion's code, and B's production
  structured-host startup re-hosts every worker; only the engine it starts is
  synthetic. The board is asked of whichever release the target names.

- **The board in a browser**: once the releases are done, the candidate's own
  production build (`next start` over the image's `.next`) serves the history
  they left, and eight Chromium views at 1440 × 900, each pinning its own
  conversation, open the board while two writer processes keep writing
  grant-bearing rows (`src/runtime-host/candidateBrowserRun.ts`). Each view
  must draw its board, keep its selection, receive board answers while the
  writers run and answer a wheel turn. A request's time runs from the page
  issuing it to its last byte, so a wait for one of the browser's six
  connections counts: the operator waits through it too. That server reaches
  the same runtime host, so the board's runtime surfaces answer as they do
  in production; the views open once its structured-host startup reports
  ready on `/api/runtime/deployments/capabilities/v1`. Scheduled and running
  retries share the original startup deadline. A refusal records the last
  startup phase, failure category, next retry time and redacted stderr.
  That server carries a probe preloaded into it
  (`src/runtime-host/candidateServerLoopProbe.ts`, `bun --preload`), which
  samples how late a 10 ms timer fires inside the serving process itself: the
  releases whose event loop the gate bounds have stopped by then, and nothing
  the page measures shows a server held by one route or one background tick.
  The gate checks that the probe's process is the one it started, and reads
  the samples for two spans: the views opening, which runs until five
  seconds after the last board drew because the slowest of a view's two
  dozen opening requests arrive after its board is on screen, and the views
  operating after that.
  Every `/api/` request except the declared event streams (`/api/streams`,
  `/api/runtime/stream`, `/api/logs/stream`) counts. A request still open
  after the drain counts as unfinished and contributes its age if it received
  no response or has an incomplete 2xx or 3xx body. An unread HTTP error
  (status 400 or above) counts as a failed answer with its status and the
  wait to its headers. A failed transfer counts the time until failure.
  A page abort or a network change alone is excused, including Chromium's
  abort on a bodyless 304 when the board's ETag still matches. An HTTP error
  before either event still counts as a failure. Completed responses retain
  the existing 5xx rule.

Each release reports its event-loop stalls of 100 ms or more and its own
steps of that length (a registry write, a keyed read, the board handler's
synchronous part, a runtime-host call), each with the wall clock it ended
at, and the gate's log carries both, so a refused event-loop bound can be
read against what the release was doing.

Every board answer is compared with its scope's settled answer from before
the first write; every worker is pinged twice a second and its progress read
back from its transcript. A successor that exits without its report, is
killed, or never becomes ready is a failed release: the target never moves,
release A keeps serving and keeps its workers, and the gate refuses.

Every child of the gate runs with the gate's private root as its `TMPDIR`, so
its home, configuration and state sit under its own temp root. Run from a
stage whose temp directory lies under the operator's `state/scratch`, a
sibling `TMPDIR` left them outside every temp root the child knew, the child
read them as the operator's, and its registry open was refused before it
measured anything. The board driver's server and writers get their capture
root as `TMPDIR` for the same reason.

Run it locally with `bun scripts/verify-viewer-runtime.ts --performance`
after `bun run build`, with `CHROME_BIN` naming a Chromium; without a build or
a browser the board is not measured and the run is refused. `--scale 0.1` is a
quick structural run and is always refused, because only the full dataset is a
verdict; it skips the browser, as does a run under an induced fault. A local
run is a developer's measurement; deployments read the artifact's evidence.

### Rules-window pauses and browser input on 26–27 December 2026

Two hosted runs of `377a6e53fe` failed on different readings. The table gives
milliseconds from the recorded attempts. The first value in each candidate
row is the initial reading. The next three align with the three fresh base
readings in order. Both runs compared against the same stored values.

| Run | Revision and role | Rules-window gap (ms) | Browser input (ms) |
| --- | --- | --- | --- |
| Both | `8e54f03ee0` stored | 51 | 34 |
| 51997589468 | `8e54f03ee0` fresh base | 135, 755.4, 29 | 86, 83, 91 |
| 51997589468 | `377a6e53fe` refused on rules | 611.6, 693.8, 576.4, 623.1 | 183, 63, 166, 42 |
| 52028535364 | `8e54f03ee0` fresh base | 1551.2, 1620.5, 193.7 | 82, 260, 97 |
| 52028535364 | `377a6e53fe` refused on input | 1995.4, 1616.4, 1480.7, 1563.8 | 289, 276, 303, 293 |
| Earlier pass | `1756a65c08` fresh base | 415.8, 1157.4, 688.9 | 231, 159, 209 |
| Earlier pass | `09a2446922` serving revision | 1596.5, 1473, 1739.3, 1736.1 | 163, 342, 146, 113 |

**Rules window.** The probe records the largest server pause during the
history read (`src/runtime-host/candidatePerformanceRun.ts:986`). A pause
of roughly 0.5–1.6 seconds overlapped some windows and missed others.
Four conversations in the scenario had interrupted turns waiting on pending
sends. After a release switch each row retries after 1, 2 and 60 seconds
(`src/lib/runtime/startupRowRetries.ts:99`). At `377a6e53fe` the row copy
at `src/lib/runtime/startupSnapshot.ts:46` lost the original object's lookup
index. Checking for a pending send at `src/lib/runtime/startup.ts:1322`
then synchronously decoded unrelated delivery owners through the fallback at
`src/lib/agent/sqliteRegistryStore.ts:1164`. This stalled every request.

In three profiles about 96% of the samples during these pauses fell in that
call chain. With 5,521 archived owners the isolated lookup decoded 9,381
rows in 242–324 ms on the copy and three rows in 2 ms on the indexed view.
Both returned the same two matches. The retry now reads the interrupted
conversation and its aliases at `src/lib/runtime/startup.ts:4668`.

Three alternating pairs on the same test machine measured the repair against
`377a6e53fe` with the same retained history and browser load.

| Reading | Before | After |
| --- | --- | --- |
| Late pauses per run | 4, 4, 4 | 0, 0, 0 |
| Longest server pause while opening views (ms) | 4776, 3093, 3396 | 622, 743, 691 |
| Longest server pause while operating views (ms) | 894, 665, 1056 | 348, 320, 242 |
| Rules-window gap (ms) | 63, 30, 53 | 26, 33, 45 |
| Browser input (ms) | 94, 108, 172 | 85, 153, 27 |

All six rules windows had low readings. The paired runs establish
that the repeated pauses disappeared. A change in the hosted distribution
remains unproven. Across nine hosted runs, gaps of at least 400 ms appeared
in 9 of 10 attempts with the runtime delivery change and 13 of 25 without.
The hosted machines varied. Six alternating pairs on one machine gave 2 of
6 and 0 of 6 respectively. This sample cannot establish that the delivery
change made an overlap more frequent. The pause existed on both revisions.

**Browser input.** Each view measures two wheel turns through the next
animation frame (`src/runtime-host/candidateBrowserRun.ts:320–343`).
The maximum of 16 observations becomes the reading
(`src/runtime-host/candidateBrowser.ts:134`). The 35 hosted readings span
34–342 ms with a median of 146 ms. The stored 34 ms was the minimum.
The recordings show a spread without a clear split into two groups.
In 11 slow input groups on the test machine most of the wait preceded the
frame request. No page reported a long task at the time and no server
pause fell in the preceding 1.5 seconds. The hosted recordings lack that
breakdown. Each view now logs the start time, wheel call duration and total
wait. The cause of the longest hosted waits remains open.

**Attention polls.** Runs 51747274587, 51756377846 and 52028538670
reported unfinished `/api/attention` requests. Chromium can deliver headers
and omit the completion event when a page leaves a refused response unread.
The old recordings cannot establish the status of those responses.
Both polling paths now consume the body. The browser log counts non-2xx
responses by route and status. A 503 still blocks release even when the
page cancels the body. The comparison rule in §5 stayed unchanged for this repair.

### Bounds and why

These are the felt lines `L` of §5 and the sufficiency minimums of §6.

| Bound | Limit | Why |
| --- | --- | --- |
| First boot | registry open ≤ 2 s, first snapshot ≤ 2 s, open to first usable board ≤ 10 s; event loop ≤ 1 s | The upgrade and the first snapshot are synchronous; each is bounded apart from the cold build so a slow open cannot hide behind a fast projection. Measured: open 0.1–0.2 s, snapshot 0.5–0.7 s, first board 5–7 s. |
| Release activation | each release ≤ 15 s from appointment to its startup ready with every worker re-hosted; event loop ≤ 1.5 s | The activation re-reads retained history for the hosts it adopts. Measured 4–6 s and 0.4–1.3 s after this change; 13 s of event loop and no re-hosting within 45 s before it. |
| Warm grant-bearing write | p95 ≤ 350 ms, max ≤ 500 ms | SQLite writes run on the Viewer's thread. The fixed path measures single-digit milliseconds; the limits leave room for a contended machine and for one write waiting behind an archive pass, and stop well before the 1.2–1.4 s writes the whole-file decision cost. |
| Viewer event-loop delay while serving | p95 ≤ 50 ms, max ≤ 500 ms | Each release outside its boot and its activation, measured by a 10 ms timer's lateness. 50 ms is where board input and live updates start to lag; the maximum admits one archive pass, never a stall a person notices as a frozen board. |
| Projection worker | cold ≤ 8 s; warm p95 ≤ 1 s, max ≤ 2 s | Every warm build of both releases, collected as each finishes; the cold build is the one each process started first. The worker runs the candidate's source. |
| Eight-scope requests, queue wait included | p95 ≤ 5 s, max ≤ 10 s; queue depth ≤ 8; no timeout retirement; no failure across the transition | Each scope coalesces into one build, so eight scopes can never queue more than eight builds. |
| Successor | ready ≤ 15 s; first projection ≤ 8 s; every live worker re-hosted ≤ 15 s after the switch | Open, snapshot, one archive pass and a first projection under a live writer; then the hand-over. |
| Live workers | all re-hosted by the successor and answering at the end; no progress step lost or repeated; no gap over 20 s; no ping unanswered outside the switch window | A worker is the operator's agent: the transition may pause it, never lose its place or leave it without a host. |
| Runtime-host calls | through the production client: p95 ≤ 250 ms, max ≤ 2 s; no call timed out or failed on the socket, the startup's included; the host alive at the end; ≥ 40 calls | Production timed out on this path while every probe passed against an idle host. A timeout is counted by the client itself for every call of the process, so a deadline reached anywhere refuses, whatever the gate's own traffic measured. |
| Failures | no SQLITE_BUSY, no runtime timeout, no failed write; the successor reports and exits 0; the incumbent's demotion exits 0 | A refused or timed-out write loses the work it carried, which no latency bound measures. |
| Evidence | four open deliveries to a live worker stay byte-identical and hot. The twenty to proven dead recipients settle (`state` becomes `failed` with a settlement reason, the other fields stay identical, and the terminal row may be archived). Writers and the successor make the same MCP grant decisions. | Losing evidence or authority can escape the latency bounds. Proven target death makes settlement due (`delivery-terminal-waits.md`). |
| Stability | every measured answer of every scope carries the rows, conversations and projects of its settled answer from before the first write, and its pinned conversation; no answer is empty | Rows that appear, vanish or change project read as conversations jumping on the board. The history spans eight projects, so the board's ten-project window holds all of it whichever project a write makes the newest. |
| Browser views | each of eight views: board drawn ≤ 10 s from navigation; `/api/files` p95 ≤ 5 s, max ≤ 10 s; any other ordinary API request ≤ 10 s whether answered, failed or still open, and none answered 5xx or failed; main thread ≤ 1 s before the board drew, p95 ≤ 50 ms and max ≤ 500 ms after; a wheel answered ≤ 500 ms; selection held, no missing-conversation notice, a board answer while the writers ran; ≥ 50 writes, none failed; the serving process's own event loop ≤ 1 s while the views opened, p95 ≤ 50 ms and max ≤ 500 ms while they operated, with ≥ 300 samples, and a run that did not read it is refused | What the operator sees is the page, not the handler. The HTTP bounds above held while the page took 15-19 s to draw: `/api/accounts` enumerated every conversation of the history once per completed account migration, through a lazy reader that stats the database twice per row, and held the server's thread for two thirds of a minute-long run ("What changed" lists the page's other whole-history reads). |
| Sufficiency | full dataset (≥ 53,000 rows, ≥ 90 % cold; ≥ 10,971 receipts with 892 structured failures, 122 legacy failures and 133 conflicts; 20 pending launches and 666 retained deliveries preserved); ≥ 50 writes per writer, ≥ 20 keyed reads, ≥ 8 warm builds, ≥ 64 board requests, ≥ 8 compared rounds, ≥ 2 workers, pending and uncertain deliveries present | A run that measured nothing passes nothing. |

The latency numbers are reference values from the post-incident audit. Alone
they refuse nothing; §5 decides when a reading over one of them blocks. The
non-timing requirements in the table remain mandatory, with load judged under
§4.

### Proving the gate refuses

`candidatePerformanceRun.test.ts` runs the gate against faults it injects and
requires the refusal to name them while every evidence invariant still holds:
`--induce-slow-ms <n>` holds every write of release A for `n` ms; a runtime
shim through `LLV_CANDIDATE_PERFORMANCE_BIN` makes release B exit 7 without a
report, which leaves A serving and hosting its workers, and the same output
read through the deployment adapter refuses the candidate; `--induce
worker-kill` kills a re-hosted worker; `--induce runtime-stall` puts a
pass-through socket the gate controls before the runtime host. The proxy
leaves requests on reused connections unanswered while the real host stays
alive. The fault window gives the release's own deadlines time to expire.
The host-command adapter reads that refusal and the coordinator retires the
candidate without promoting it. `candidateBrowserRun.test.ts` drives the
browser helper against a board with controlled response timings: it passes clean, and a
`/api/tmux/targets` that never answers or a `/api/runtime/snapshot` that
answers 503 refuses it through the same adapter and coordinator. A server
held for 800 ms while requests complete produces a timing warning; a missing
server probe still refuses. `--induce server-stall` deliberately marks a fault
in the real production server and therefore remains refused. `deployment.test.ts` requires a refused
candidate to be retired with the previous release still current, and an
adapter answer without a performance report, read through the real
host-command adapter, to be retired the same way. The full pass runs with
`LLV_CANDIDATE_PERFORMANCE_FULL=1` and needs a production build and
`CHROME_BIN`. A report that passes with actual failures, without or with garbled
measurements, without the browser views, or under an induced fault is read as
a refusal.

The **Candidate performance (scale 0.1)** check runs those five cases on the
PR head for changes that touch the runtime host, delivery settlement,
registry or gate. It uses the Dockerfile's Bun pin, a production build and
the hosted runner's Chrome. It repeats the slow-candidate case under fresh
state and forces a terminal write on one hot synthetic delivery after the
successor exits. The job requires five passing cases in the ordinary run and
an exit of 1 with the `retained launch or delivery evidence changed`
assertion in the mutated run. The job retains both test logs and JUnit
reports with the commit and tree. The scale-1 census retains its own opt-in
and artifact workflow.

Since #4286 the controls also cover the new paths (§10): each §2 refusal of an
envelope, including one measured on 0 rows or at scale 0.1; each §4 signal
spoiling a recorded window and each breach kind deciding between a repeat and
a refusal; each §5 example; the rehearsal's storage refusal on a schema this
SQLite cannot compile; the rollback preflight's refusals; and a promoted
release whose startup is ready with fewer hosts adopted than it counts.

### Rendered evidence

The board driver's case `BOARD_CAPTURE_CASE=registry-history` in
`scripts/capture-board-geometry.ts` runs the same browser half
(`candidateBrowserRun.ts`, same bounds) against a local production build and
keeps each view's requests, its opening sequence and a frame of it, for
reading what holds a connection when a bound is breached. Its server reaches a
runtime host started the same way as the gate's, so the board's runtime
surfaces answer there too. Run it with
`CHROME_BIN` set after `bun run build`.

Through `scripts/gate-slot.sh` the whole case shares one scope's CPU quota,
300 % by default: the production server, eight Chromium renderers, two writers
and the driver on three CPUs. The renderers' script work then delays the
server's own answers and the board draws at about ten seconds, at its bound.
Give the scope room for eight browsers, `LLV_WORK_SCOPE_CPU_QUOTA=1200`, to
measure the server rather than the quota. The CI gate container's quota is
four CPUs (§1), so CI evidence and a three-CPU local capture are not
comparable readings.

The managed-update census, added on 2026-10-15, contains 11,870 conversations,
8,428 entries, 10,971 receipts, 14,218 delivery owners and 666 delivery rows.
The latency bounds above are unchanged. All pending launch records and all
retained delivery JSON records are compared across the handover
(`src/runtime-host/candidateDeliveryEvidence.ts`), under the same settlement
exception as the open deliveries. First-view
preparation uses the same cooperative registry method as production startup;
the sampler still starts before registry open, including index migration.
