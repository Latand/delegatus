# Latency readings that blocked review, fix and deploy work

Originating requirement, 2026-11-30. Source: the operator's instruction to the
project seat on that date, as the seat restated it in this lane's pinned
specification. The wording below paraphrases that restatement.

- A latency or long-task reading blocks a merge, a deploy, a fix round or a
  re-review only when it grew by 100 % or more against the base code, or when
  a user would really feel it.
- A smaller overshoot of an absolute number becomes a note in the pull
  request, and the work continues. A reviewer may judge a small overshoot
  irrelevant and pass.
- Performance tests compare against base with a tolerance. Hard absolute
  limits do not block.

The trigger was the first review round of PR #4631 (spend marks open their
popover without hanging the tab). The round failed on a 50.6 ms reading
against a 50 ms acceptance line and cost one fix round.

Out of scope, from the specification: changing what is measured, removing
performance tests, and editing files outside the repository.

## 1. Scope and evidence

This is a read-only investigation, written on 2026-11-30. Code references are
at `1c128094f9b0b7aa312ea247260fbf495a1ad54f` (main at PR #4612, the base of this lane). This document is
the only file changed. No test ran against live state.

Sources:

- **Transcript index on this machine.** Searched with `search_transcripts`,
  first scoped to this project and then unscoped. Queries:
  - `ms regression`, `long task over 50`, `p95`, `slower than base`,
    `perf gate failed`, `latency budget`, `rollback perf`, `frame budget`;
  - `50.6 ms`, `timingWarnings`, `candidate performance gate refused`,
    `event-loop delay during first boot`, `grant-bearing write max`;
  - the names of the measured values in the tests of §5.3, such as
    `maxDerivationMs`, `p95GapMs`, `firstSearchMs`, `restMs`, `maxLoopGapMs`,
    `maxBlockedMs`, `startupResponsiveness` and `controllerLease`.

  Hits were opened with `conversation_messages`.
- **Deployment ledger** (`deployment_status`): 200 records from 2026-09-21 to
  2026-11-30.
- **Commit and PR history.** PR #2762 (refuse slow candidates before
  promotion), PR #3058 (keep deployment timing observations diagnostic) and
  PR #4631. For PR #4631 this includes its head branch, file list and the
  hover case.
- **Code and docs on main:**
  - the role scaffolds in `src/lib/roles/`;
  - the seat mandate in `src/lib/orchestrator/prompt.ts`;
  - the `create_pipeline` schema in `src/lib/mcp/server.ts`;
  - a grep of `src/**/*.test.ts(x)`, `scripts/` and `docs/` for absolute
    millisecond limits.
- **Skills.** The copies tracked in `.claude/skills/` and the installed copies
  the seat loads.

Counting rule, from the brief: a case counts when a reading exceeded its line
by single milliseconds to tens of milliseconds, or by a few percent, and an
agent or gate blocked, or rounds were added, because of it.

### Tooling gaps

- `conversation_messages` reads a conversation from its newest records and
  takes only a lower time bound. It cannot open a long transcript at the
  position of a search hit. For the seat transcript (about 23 MB), the hit
  lines were read directly at the byte offsets the index returned.
- `search_transcripts` ignored numeric and hyphenated terms such as `1000ms`
  and `grant-bearing write max`. It returned no conversation from October 2026,
  when the deploy refusals of §3.2 happened. For those refusals the deployment
  ledger and the commit history are the only record here.

### Machines not searched

This lane cannot reach two machines: the operator's work machine and a second
stage machine named in the pinned specification. The seat should forward
these queries to an agent on each of those machines, first scoped to the
project and then unscoped. Any counted case they find belongs in §3.

`50 ms`, `long task`, `p95`, `ms regression`, `slower than base`,
`perf gate failed`, `performance gate refused`, `timingWarnings`,
`latency budget`, `frame budget`, `rollback perf`, `event-loop delay`,
`exceeds 500ms`, `затримка`, `повільніше`, `довга задача`, `50 мс`.

## 2. Findings in brief

- **Four counted cases.**
  - One is the trigger: a reviewer failed a round on a 1.2 % overshoot of an
    acceptance number.
  - Three are deploy refusals by the candidate performance gate in October
    2026, on overshoots of 3 % to 11 % above fixed lines.
- **The deploy side is already fixed.** Since PR #3058 (2026-10-18), duration
  thresholds are diagnostic warnings.
- **The review side carries the defect today.** Three rules chain together:
  - an absolute number written into acceptance;
  - a reviewer rule that blocks on unmet acceptance at any severity;
  - a fix-round rule that fixes every handed finding.
- **One test blocked.** It is the PR #4631 hover case. No other
  absolute-limit test has a recorded flake or block on this machine.

## 3. Cases

### 3.1 Counted

| Date (UTC) | Where | Reading against its line | Base | What blocked | Cost |
|---|---|---|---|---|---|
| 2026-11-30 10:54–11:39 | PR #4631, review round 1 | First popover placement 50.6 ms against the 50 ms of acceptance 2: +0.6 ms, +1.2 %. The other two runs read 29.3 and 34.8 ms. | On base the hover case recorded 110 failures and a 12.7 s task. | Reviewer failed the round with one P2 finding, its only finding. | A fix round (11:16–11:28, about 12 min) and a re-review (11:35–11:39, about 4 min). About 23 min from the failing verdict to the passing one. A publication cycle for the fix commit. The operator stepped in to state the rule. |
| 2026-10-14 20:38 | Managed deploy, candidate performance gate | First-boot event-loop delay 1,032 ms against 1,000 ms (+32 ms, +3.2 %). Concurrent writer 539.9 ms against 500 ms (+40 ms, +8.0 %). | Not measured | Gate refused the release. | 4.5 min attempt |
| 2026-10-15 11:04 | Managed deploy, same gate | First-boot event-loop delay 1,048 ms against 1,000 ms (+48 ms, +4.8 %). | Not measured | Gate refused the release. | 3.9 min attempt |
| 2026-10-14 16:38 | Managed deploy, same gate. Borderline: one reading at +11 %. | First-boot event-loop delay 1,113 ms against 1,000 ms (+113 ms, +11.3 %). Runtime-host call 2,059 ms against 2,000 ms (+59 ms, +3.0 %). Event-loop delay while the browser views opened 1,059.4 ms against 1,000 ms (+59 ms, +5.9 %). | Not measured | Gate refused the release. | 11.4 min attempt |

#### PR #4631 in detail

The seat wrote acceptance 2 as an absolute line:

> Hovering produces no long task over 50 ms attributable to the popover, and
> no open/close oscillation.

The build passed. Its hover case read 29 ms at the longest.

Review round 1 ran three runs of the browser case. One failed with "a
placement held the page 51 ms". The reviewer reported a P2 finding: the first
placement task had no time budget and reached 50.6 ms, which broke
acceptance 2. The reviewer then set its own bar for the fix: three passing
runs, with no placement over about 35 ms.

The fix round added a time budget to the placement and a DOM test. Placements
fell to 31.2, 28.3 and 25.5 ms. After the operator's rule arrived, the seat
narrowed round 2. Round 2 passed with a note that placements reach 31 ms,
under the 50 ms line and far below twice base.

Two facts show the line itself was the problem:

- Against base, the head was at least two orders of magnitude faster.
- The same head read 29.3, 34.8 and 50.6 ms on the same machine. That spread
  of 21 ms contains the 50 ms line. The miss came from run-to-run variation on
  a shared machine, with no slower code behind it.

### 3.2 October 2026 deploy refusals by duration thresholds

PR #2762, merged on 2026-10-12, made the candidate performance gate refuse
any release whose durations exceeded fixed lines. From 2026-10-13 to
2026-10-18 the ledger records 13 refusals on durations: 83 minutes of refused
attempts. PR #3058, merged on 2026-10-18, turned those lines into
`timingWarnings`. The next deployment, at 18:44 the same day, succeeded.

The gate never recorded the serving release's reading, so growth against base
is unknown for every refusal. Three are counted in §3.1. The other ten:

| Date (UTC) | Readings against their lines | Class |
|---|---|---|
| 10-13 18:54 | 1,675.1 / 1,000 ms (+68 %); 502 / 500 ms (+0.4 %) | mixed |
| 10-14 18:46 | 1,019 / 1,000 ms (+1.9 %); 904.2 / 500 ms (+81 %) | mixed |
| 10-16 12:57 | +8.7 %, +88 %, +3.8 %, +75 % | mixed |
| 10-16 13:40 | +7.0 %, +84 %, +3.4 %, +47 % | mixed |
| 10-14 16:58 | +14 %, +27 %, +25 %, +25 % | tens of percent |
| 10-14 18:38 | 715.2 / 500 ms and 717 / 500 ms (+43 %) | tens of percent |
| 10-14 19:18 | 589.3 / 500 ms (+18 %); 1,619.8 / 1,000 ms (+62 %) | tens of percent |
| 10-13 19:05 | +23 %, +1.0 %, +346 % | one reading over 2× its line |
| 10-17 07:10 | +47 %, +23 %, +119 %, +6.1 % | one reading over 2× its line |
| 10-18 17:02 | +83 %, +34 %, +130 %, +9.3 % | one reading over 2× its line |

"Mixed" means a reading within a few percent of its line would have refused
the release on its own, beside a larger reading.

`docs/design/candidate-performance-gate.md:3-7` records the current policy:

- duration thresholds are diagnostic warnings;
- missing or malformed measurements and failed operations still refuse
  promotion.

That matches the operator's rule for deploys.

### 3.3 Examined and not counted

- **2026-11-25, PR #4456 re-review.** Readiness behind a writer rose from
  11–13 ms to 329–347 ms, about 25× base. That growth blocks under the rule.
- **2026-11-28 03:16 deploy refusal.** Seven scope requests failed during the
  release transition. These were failed operations.
- **PR #4556, round 2.** Writer wait fell from 329 ms to 105 ms, an
  improvement.
- **2026-11-28, a deploy memory threshold applied to the wrong quantity.**
  This concerned memory, which the rule does not cover.
- **Issue #4285 (composer session isolation).** Its design proposed an
  absolute 16.7 ms line (`docs/design/composer-session-isolation.md:89`) and
  left the number to the operator. Review passed in the first round and
  PR #4545 merged. It is a near miss of the same pattern.
- **Deploy failures on 2026-11-26, 2026-11-27 and 2026-11-28 whose error text
  starts with `[state lease-hold] … heldMs`.** That text is the warning
  `src/lib/state/sqliteStateStore.ts:84` prints for any lease held over one
  second. No threshold refused those releases. Their cause is outside this
  investigation.
- **The 2026-11-25 lane publication timeout under machine load, and the flaky
  CPU-wait case in `src/lib/runtime/cpuAdmissionBudget.test.ts`.** Both test
  timeout correctness under load, which is outside this rule.

### 3.4 What the counted cases share

1. An absolute line with no base reading beside it: acceptance 2 of PR #4631,
   and the October gate lines.
2. A single run near the line on a shared machine.
3. Rules that turn any missed acceptance number into a blocking finding, and
   any finding into a fix round (§4.1, §4.2). On the deploy side, the gate
   itself made the decision until PR #3058.

## 4. Culprit rules

### 4.1 Reviewer: unmet acceptance blocks at any severity

At `src/lib/roles/defaults.ts:103` (`REVIEW_IMPACT_RULE`), which is composed
into the reviewer scaffold at `src/lib/roles/defaults.ts:280`:

> Defects inside it and unmet acceptance block at any severity, including
> functional P2. Severity alone permits no deferral.

It combines with `src/lib/roles/defaults.ts:100` (`REVIEW_VERDICT`):

> Pass with notes if no finding remains; fail on any finding, including
> WRONG-PREMISE/OVER-BUILT.

Effect: a timing number written into acceptance becomes a blocking finding at
any overshoot. The PR #4631 reviewer applied exactly this.

Proposed replacement. In `REVIEW_IMPACT_RULE`, the two quoted sentences
become one:

> Defects inside it and unmet acceptance block at any severity, including
> functional P2; latency or long tasks block only at 2× base or if users would
> feel it, else a note.

Budget:

- The reviewer scaffold is 11,743 characters against the 12,000 cap in
  `src/lib/roles/limits.ts`.
- `src/lib/pipelines/roles.test.ts` requires more than 200 characters of
  headroom for every role and variant.
- The replacement adds 48 characters, which leaves 209.
- Dropping "Severity alone permits no deferral." pays for most of the new
  clause. That sentence repeats "block at any severity".
- The next addition to the reviewer scaffold will need its own trim.

`REVIEW_VERDICT` needs no change. A reading below the rule is a note, and
notes do not fail a round. The existing rule "Notes need base proof, repro,
impact and follow-up acceptance" already names what such a note carries: the
reading, the base reading and the case that produced them. Two edge cases:

- If base cannot be measured, as in PR #4631 where base hung, the head
  compares favourably.
- If there is no base at all (new code), the "users would feel it" half
  decides.

### 4.2 Fix round: fix every handed finding

`src/lib/roles/registry.ts:111` (`APPLY_FIXES_GUIDANCE`):

> Fix round: your brief is a list of findings. Fix every handed finding and
> anything you notice yourself within the pinned specification, OVER-BUILT
> cuts and P0 findings included, and add or adjust focused checks where the
> project has them.

Its finish line is at `src/lib/roles/defaults.ts:147`
(`FIX_ROUND_FINISH_LINE`):

> You are done when each is fixed, or left unfixed with the evidence in your
> summary that it is wrong, and the project's own checks for what you touched
> pass.

Effect: a finding that is correct but falls below the operator's rule can
only end in a code change.

Proposed: insert this sentence after the first sentence of
`APPLY_FIXES_GUIDANCE`:

> A handed latency or long-task finding below 2× base that users would not
> feel gets no code change: record the reading under Notes.

Budget: +131 characters. The longest builder variant (frontend fixes) has 590
characters of headroom and keeps 459. This sentence is a backstop for a
reviewer on an older scaffold, or for a brief that hands such a finding
anyway.

### 4.3 Deployer: the stop list has no latency rule

The deployer scaffold at `src/lib/roles/defaults.ts:359`:

> Stop on failed health, a resource wait that does not clear, an unexpected
> migration or dependency change, an error spike, or a step nobody approved.

The gate has complied since PR #3058. A deployer that reads `timingWarnings`
in the procedure's verdict, however, has no rule for them. No case was found;
the edit closes the deploy gap the operator named.

Proposed, appended after that sentence:

> Latency alone stops a deploy only at 2× the serving release or when users
> would feel it; report a smaller rise.

Budget: +112 characters. The deployer keeps 3,854 characters of headroom.

### 4.4 Acceptance wording the platform documents

`src/lib/mcp/server.ts:4772`, the `spec` field of `create_pipeline`:

> Acceptance criteria shared by every stage.

This is the one place the platform tells the seat how to write acceptance. No
template in `docs/` or `.claude/skills/` writes a millisecond acceptance line.

Proposed:

> Acceptance criteria shared by every stage. State latency bounds against
> base: they block at 2× base or when users would feel it; an absolute number
> is a target, and a miss is a note.

No test pins this description or the size of the tool listing.

### 4.5 Seat mandate: the brief bullet (deferred)

`src/lib/orchestrator/prompt.ts:664`:

> \- Brief: outcome, acceptance, stage deliverables. …

The seat wrote acceptance 2 of PR #4631 under this bullet, which says nothing
about timing. Changing it is costly:

- it needs mandate version 74 (`src/lib/orchestrator/prompt.ts:125` holds 73);
- it needs a new pinned fingerprint and an exact-match upgrade pair;
- the delivered mandate plus its launch overhead has 31 bytes of room left
  against the bound asserted in `src/lib/orchestrator/prompt.test.ts:671`.

With §4.1 in place, an absolute acceptance number no longer blocks, and §4.4
reaches the seat when it writes a spec. Deferred (§8).

### 4.6 Verifier (deferred)

`src/lib/roles/defaults.ts:292`:

> … the verdict is fail when any claim is WRONG (each one a finding) …

A claim such as "placement stays under 50 ms" that reads 50.6 ms would be
WRONG and fail the stage. No such case was found. Deferred (§8). The verifier
has 4,811 characters of headroom if a case appears.

### 4.7 Rules examined and left as they are

- **Working rule 10 (`src/lib/roles/defaults.ts:55`) and
  `BUILDER_FINISH_LINE` (`src/lib/roles/defaults.ts:146`):** "every acceptance
  criterion holds". A builder aiming at an absolute target is fine; the block
  happens at review.
- **`SERVER_RULES` and `SERVER_JUDGING` (`src/lib/roles/defaults.ts:135-136`):**
  they ask for a before-and-after measurement on hot paths and set no limit.
- **The orchestrator scaffold (`src/lib/roles/defaults.ts:261`):** nothing on
  timing.
- **The candidate performance gate:** compliant since PR #3058
  (`docs/design/candidate-performance-gate.md:3-7` and `:39`).
- **Profile, measure and benchmark scripts under `scripts/`:** they report
  readings and refuse nothing on duration.

## 5. Tests with absolute limits

### 5.1 The one that blocked: the PR #4631 hover case

PR #4631 was still open at the time of writing. It adds a spend-marks hover
case to `src/components/kanban/kanbanBoard.browser.test.tsx`. For each hover
it fails when:

- the popover takes over 1,000 ms to open;
- a placement holds the page over 50 ms;
- a task over 250 ms runs while the pointer rests on the marks.

The 50 ms check failed one run in three during review. A base comparison
cannot work for this case, because base hung the tab for 12.7 s.

The 1,000 ms and 250 ms checks catch delays a user feels, and they stay. The
50 ms check becomes a recorded reading. The case already pushes every
placement into its readings. The change:

- remove the failure for a placement over 50 ms;
- print the slowest placement beside the 50 ms target in the case output.

§7 says which lane makes that change.

### 5.2 Base-relative precedents already in the drivers

- `src/components/kanban/kanbanBoard.browser.test.tsx:19836` judges frame
  timing only on a quiet machine: idle cadence at most 20 ms and host load at
  most 0.25.
- `src/components/conversation/conversationWindow.browser.test.tsx:2636-2645`
  compares the row's frames with three runs of a control pane. The tolerance
  is the control's own spread, or 10 %.

These are the shape the operator asked for.

### 5.3 Inventory on main, with no recorded block

The transcript index on this machine holds no failure, flake or added round
for any of these:

| Location | Assertion |
|---|---|
| `src/components/kanban/kanbanBoard.browser.test.tsx:3803`, `:3806` | derivation ≤ 50 ms |
| `src/components/kanban/kanbanBoard.browser.test.tsx:19938`, `:20082`, `:20104` | frame > 50 ms fails, judged only on a quiet machine |
| `src/components/conversation/conversationWindow.browser.test.tsx:2633-2634` | reading median and mean ≤ 0.5 ms |
| `src/components/mobile/issue1671Evidence.browser.test.tsx:10095` | rest reading < 100 ms |
| `src/lib/cooperative.test.ts:107`, `:197`, `:198` | longest gap < 120 ms; p95 gap < 50 ms; longest gap < 500 ms |
| `src/lib/search/transcriptSearch.test.ts:1621` | first search < 350 ms |
| `src/lib/search/transcriptSearch.test.ts:1878`, `:1960`, `:1991` | event-loop gap < 500 ms |
| `src/app/api/search/transcripts/route.test.ts:125` | elapsed < 350 ms |
| `src/lib/orchestrator/seatCommand.test.ts:115` | loop gap < 50 ms |
| `src/lib/state/lockWait.test.ts:150` | wait slice ≤ 50 ms |
| `src/lib/selfUpdate/retention.test.ts:348` | blocked ≤ 50 ms |
| `src/lib/runtime/releaseInterruption.test.ts:3588` | elapsed < 50 ms |
| `src/lib/agent/registry.servingWriters.test.ts:89` | elapsed < 50 ms |
| `src/lib/pipelines/controllerLease.reproduction.test.ts:119`, `:122` | hold < 200 ms; writer < 1,000 ms |
| `src/lib/pipelines/startupResponsiveness.test.ts:443`, `:454`, `:466` | ≤ 350 ms; < 1,000 ms; < 1,200 ms |
| `src/runtime-host/candidateBrowserRun.test.ts:182` | server max < 500 ms |

Most other `elapsed < N` assertions bound a deadline or a timeout and test
correctness, so this inventory leaves them out. Under the specification only
tests that flaked or blocked change. These stay (§8).

## 6. Skill tracked in this repository

`.claude/skills/delegatus-conveyor/SKILL.md:21-28` (Merge bars) has no timing
bar. Add this bullet after the UI bar at line 26:

> \- **Latency bar** (every lane): a latency or long-task reading blocks a
> merge, a deploy, a fix round or a re-review only when it grew by 100 % or
> more against base, or when users would feel it. A smaller overshoot of an
> absolute number, including one written into acceptance, goes into the PR
> body as a note and the lane continues. Write timing acceptance against
> base, and give performance tests a base comparison with a tolerance.

## 7. Coordination with PR #4631

PR #4631 changes `TooltipBubble.tsx`, `TaskSpend.tsx`,
`spendPopoverPlacement.ts` (removed since), `useColumnDwell.ts`, their tests and
`kanbanBoard.browser.test.tsx`. Edits 1–5 in §10 touch none of those files.
Only edit 6 overlaps.

| Order | Lane that merges second | What it changes |
|---|---|---|
| PR #4631 merges before this lane | This lane | Merge `origin/main` into the lane branch (no rebase). Then, in the spend-marks hover case of `kanbanBoard.browser.test.tsx`: remove the failure for a placement over 50 ms, print the slowest placement beside the 50 ms target, and keep the 1,000 ms open failure and the 250 ms resting-task failure. |
| This lane merges before PR #4631 | PR #4631 | The seat hands that lane the same change before its next review. |
| PR #4631 closes unmerged | Neither | Nothing. |

PR #4631 merged first. This lane takes the hover change and records the
slowest placement alongside the 50 ms target in the browser test output and
`hover-readings.json`.

## 8. Deferred — not currently justified

- **The seat mandate brief bullet (§4.5).**
  - It has 31 bytes of room and needs a version bump with an upgrade pair.
  - §4.1 and §4.4 cover the path.
  - Revisit if an absolute timing acceptance written by the seat blocks again
    after this build lands.
- **The verifier (§4.6).** No case was found.
- **The tests in §5.3.**
  - None has a recorded flake or block.
  - When one blocks, convert it to a base comparison with a tolerance, in the
    style of §5.2.
- **Design documents that propose absolute targets:**
  - `docs/design/composer-session-isolation.md:89`;
  - `docs/design/send-latency-and-message-states.md:269`;
  - `docs/audits/orchestrator-context-and-latency.md:325`.

  They record past proposals and gate nothing.
- **Issues for the tooling gaps in §1.** This read-only stage cannot file
  them; the seat decides.

## 9. Validation against the requirement

| Requirement | Where it is met |
|---|---|
| Timing blocks a merge or a re-review only at ≥ 100 % growth against base, or when users feel it | Edit 1 (reviewer) |
| The same for a fix round | Edit 2 (fix round), backed by edit 1 |
| The same for a deploy | The gate already complies (PR #3058); edit 3 covers the deployer |
| A smaller overshoot becomes a PR note and work continues | Edits 1, 2, 3 and 5; edit 6 for the one test that blocked |
| A reviewer may judge a small overshoot irrelevant and pass | Edit 1, with `REVIEW_VERDICT` unchanged |
| Acceptance wording the platform documents is relative | Edit 4 |
| Perf tests compare against base with a tolerance | Edit 6 turns the one blocking limit into a recorded reading; §5.3 lists the limits that never blocked, deferred as the specification allows |
| Deliverable 1(a): cases with date, lane or PR, number, action and cost; machines not searched; queries to forward | §3 and §1 |
| Deliverable 1(b): culprit rules with locations, and out-of-repo passages with replacements | §4, §5 and §6; §11 |
| Out of scope respected | Nothing measured changes, no test is removed, no file outside the repository is edited by the build |
| Budgets | Reviewer headroom 209 (the test needs over 200); builder 459; deployer 3,854; the seat mandate is untouched |

## 10. Edit list for the build stage

1. **`src/lib/roles/defaults.ts`, `REVIEW_IMPACT_RULE`.**
   - Replace "Defects inside it and unmet acceptance block at any severity,
     including functional P2. Severity alone permits no deferral."
   - With "Defects inside it and unmet acceptance block at any severity,
     including functional P2; latency or long tasks block only at 2× base or
     if users would feel it, else a note."
2. **`src/lib/roles/registry.ts`, `APPLY_FIXES_GUIDANCE`.**
   - After "…and add or adjust focused checks where the project has them.",
     insert "A handed latency or long-task finding below 2× base that users
     would not feel gets no code change: record the reading under Notes."
3. **`src/lib/roles/defaults.ts`, deployer scaffold.**
   - After "…an error spike, or a step nobody approved.", insert "Latency
     alone stops a deploy only at 2× the serving release or when users would
     feel it; report a smaller rise."
4. **`src/lib/mcp/server.ts`, `create_pipeline` `spec` description.**
   - Replace it with "Acceptance criteria shared by every stage. State
     latency bounds against base: they block at 2× base or when users would
     feel it; an absolute number is a target, and a miss is a note."
5. **`.claude/skills/delegatus-conveyor/SKILL.md`.**
   - Add the Latency bar bullet from §6 after the UI bar.
6. **The PR #4631 hover case.** Only in the order §7 assigns to this lane.
7. **Checks.**
   - Add no test that checks prompt or description wording; AGENTS.md
     forbids phrase checks. The size guard that matters already exists.
   - Run `src/lib/pipelines/roles.test.ts` and
     `src/lib/roles/registry.test.ts` by path through
     `scripts/gate-slot.sh`. Give each file its own fresh `HOME`,
     `XDG_CONFIG_HOME`, `LLV_STATE_DIR` and `TMPDIR`.
   - Confirm that both files exist and that the run reports two files.
   - If edit 6 applies, run only the hover case of the kanban browser driver
     under its documented isolation (`LLV_KANBAN_BROWSER_TEST=1`,
     `CHROME_BIN`).
   - No full type check, no build, and no sweep of `src/lib/agent/` or
     `src/app/api/runtime/`.

## 11. Skill passages outside the repository, for the seat

The build stage must not edit these. They live in the user-level Claude
skills directory on this machine, and the seat loads them.

1. **`agent-conveyor`**, a plain file dated 2026-07-13, written for projects
   other than this one. Step 4, merge bars:

   > \- **DATA bar** (state, concurrency, migrations, money, anything hard to
   > roll back): clean APPROVE required; keep extending rounds (up to ~9–13)
   > instead of merging with findings.
   >
   > \- **UI bar** (styling, copy, layout): 5–7 substantive rounds; only
   > non-core cosmetic findings remaining → merge and file a follow-up issue
   > quoting the leftover findings verbatim. Post-approval trailing commits
   > that are tests/comments/assets only → merge without another round.

   Proposed: add after the UI bar:

   > \- **Latency bar**: a latency or long-task reading blocks a merge, a
   > deploy, a fix round or a re-review only at 2× base or when users would
   > feel it; a smaller overshoot of an absolute number is a PR note and the
   > lane continues.

   Apply it only if the operator's rule covers other projects. The 9–13 and
   5–7 round counts also disagree with the tracked Delegatus skill, which
   defaults to 3; the seat decides whether to align them.
2. **Installed `delegatus-conveyor`**, a plain copy dated 2026-09-26 that
   differs from the tracked file by 38 lines. Merge bars, lines 23–24:

   > \- **DATA bar** (runtime/flows/agent/scanner/data-integrity): clean
   > APPROVE required; extend rounds (`extend {rounds:N}`) up to ~9–13 instead
   > of merging with findings.
   >
   > \- **UI bar** (components/styling/mobile): 5–7 substantive rounds; if
   > only non-core/cosmetic findings remain → merge + file a follow-up tail
   > issue quoting the verdict verbatim. Post-approval trailing commits that
   > are tests/comments/screenshots only → merge without another round.

   Proposed: once edit 5 lands, replace the installed copy with the tracked
   `.claude/skills/delegatus-conveyor/SKILL.md` from main. Its Merge bars
   carry the current round rubric and the latency bar.
3. **Installed `llv-conveyor`.** It links to a checkout on a branch last
   committed on 2026-08-08 and differs from the tracked file by 75 lines. It
   carries the same two lines at 23–24. The tracked copy is a rename stub
   pointing to `delegatus-conveyor`.
4. **Installed `review-loop`.** It links to the same checkout and differs from
   the tracked file by 145 lines. Line 11 reads "the cycle repeats until the
   reviewer approves". The tracked copy marks the skill retired and points to
   pipeline stages.
5. **Installed `delegatus-orchestration`**, a plain copy dated 2026-09-26 that
   differs from the tracked file by 12 lines. It has no timing passage;
   refresh it with the others.

For items 3 and 4, either point the links at a current export of main, or
update the checkout they follow. The seat chooses.
