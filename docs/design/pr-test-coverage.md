# Required pull request test coverage

The Bun runtime workflow runs the selected tests on pull requests into `main`. GitHub Actions publishes the existing `runtime-gate` check. It requires the `runtime-controls` and `bun-runtime` jobs, the native Codex shards for the event and, on a pull request, a successful verdict from every `pull-request-tests` shard. The Chrome drivers never run on a pull request. They run by dispatch in the separate `Browser drivers` workflow. This is the CI coverage slice of #4137.

On 2026-12-04 the GitHub branch protection API returned strict protection for `main` with `typecheck`, `privacy-publication`, `privacy-tracker-audit` and `runtime-gate` required. GitHub Actions (app 15368) supplied `runtime-gate`, `typecheck` and `privacy-publication`. [GitHub required checks and commit identity](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)

| Selection | Inputs and execution |
| --- | --- |
| Touched tests | The current pre-push plan supplies changed tests, module test families such as `engine.*` and shared-input rules. The comparator runs full files on the PR head and samples the same files at the merge base when needed. A known complete baseline failure is reported separately from new failures. Unfinished coverage fails the PR job. |
| Linux | The current platform scope and file list apply on Ubuntu. The first shard verifies the Linux backend. The selected files go through the same comparator. Each file belongs to one selection. |
| Shards | `pull-request-plan` selects the union of touched and Linux tests at the event head and merge base without a build or dependency install. The plan asks GitHub for the current tip of the base branch and takes its merge base with the head. Every shard receives that commit from the plan, so a moving `main` cannot split one run. The base commit and the file count in the event are not used, because GitHub can keep both at an old `main`. The matrix gives every `pull-request-tests` job its index and the same total. Each job repeats that selection and deterministic packing. The gate requires a successful plan, consecutive shard IDs from 1, and a successful matrix. |
| Browser | Not part of any pull request run. Each driver frames every state in both languages and themes. On a hosted runner a driver took 25 to 56 minutes, single cases up to ten, and none finished inside 55 minutes. On every UI pull request it would hold shared runners that required jobs queue behind. `gh workflow run browser-drivers.yml --ref <branch> -f driver=<file> [-f tests=<name pattern>]` runs one driver with its opt-in flag and Google Chrome against the branch's merge base with `main`. That base is the conversation driver's parser baseline. Paired composer timings need a locally built base bundle, so a hosted run checks the isolation smoke cell. Its TMPDIR is a short `prc-*` directory directly under the OS temp root, apart from the isolated home and state, because Chrome places its singleton socket under TMPDIR and Linux limits a socket path to 107 bytes. The owned budget defaults to 170 minutes, inside the job's 180-minute limit. |

Start with one job per unique file up to six, with one job even for an empty selection. Increase the count until the longest estimated head phase fits 540 seconds (60% of the minimum 15 minutes), up to 26 parallel jobs. A pull request changing over 150 files always gets 26. At the cap the comparator still enforces all its deadlines and refuses incomplete coverage.

Weights in `scripts/ci-pr-tests.ts` use the slowest complete `touched-tests: head file` wall time per file from #5629 and #5630, rounded up to seconds. The 112 measured engine files reached 269.145 seconds, with a 90th percentile near 172 seconds. Allow 180 seconds for unseen engine files, 120 for other unlisted nested fixtures and 20 for remaining unlisted files.

Pack nested fixtures first, then ordinary files, longest first onto the lightest shard in each pass. The packing weight counts nested files and the longest ordinary file in full. Divide the remaining work by four, or by two if the selection includes any `src/lib/pipelines/engine.*` file.

For each candidate count, replay the comparator's path order over each shard's combined touched and Linux files. A shard with engine files has two slots and other shards have four. A nested file reserves up to three slots in one request. On a two-slot shard it waits for both workers to finish, so idle time can accumulate before every nested file. Only one nested file can be pending or running at a time. Other workers can queue ordinary files behind it, ahead of the next nested file. The 540-second test and the printed plan use the larger of the packing weight and the replay time, with displayed seconds rounded up.

The selector reproduced the following file counts from the three design samples on 2026-12-04. Exact denotes the proposed future changed-file and direct-sibling profile.

| Sample head | Merge base | Exact | Touched | Linux |
| --- | --- | ---: | ---: | ---: |
| Mobile, `27cd19e3` | `3148f794` | 14 | 139 | 18 |
| Engine, `0dce05ab` | `30270548` | 6 | 122 | 18 |
| Markdown preview, `e5c26829` | `8030fadd` | 2 | 14 | 18 |

## Required critical path

The operator's target is 300 seconds from the first required job's start to the last required verdict. The build and controls start alongside PR planning. The PR shards wait for the plan and the required verdict waits for all applicable jobs.

| Job | Work |
| --- | --- |
| `runtime-controls` | Red controls and held verdict tests, Claude stream delivery, deployment handoff, cleaner isolation, MCP answer sizes, the README capture rules in Chrome against stub pages, and the runtime-host rehearsal. None of them reads the build. |
| `bun-runtime` | One Viewer build and `npm pack`, then the installed-package smoke, the README layout check over the built Viewer, and the served build with the Codex socket round trip, run at once with their own roots and logs. On a pull request the build sets `LLV_NEXT_BUILD_TYPES=off` and skips Next's own type pass. The required `typecheck` check runs `next typegen` and then types the whole repository, a superset of the production configuration, against Next's route and page validators. |
| `native-codex-latest` | An ordinary pull request's native contracts on the newest reviewed pin, read at the head, in three shards balanced by measured hosted time. |
| `native-codex-runtime` | The full three-pin window for batch pull requests, main pushes, nightly runs and dispatch, three shards per pin, after `codex-versions`. |

Hosted run 50031723729 (head `c625a6d9`) took 806 seconds on this path. That run spent 646 seconds in the serial `bun-runtime` job: build 266 s (100 s compile and 59 s TypeScript), package smoke 61 s and README layout 99 s. It spent 401 seconds in one native job after a 177-second wait for `codex-versions`. On standard 4-vCPU runners the build remains the floor. The 100-second compile in that run restored an exact compiler cache. A new head misses it, and baseline run 50028026540 compiled the same tree cold in 186 seconds. Without the type pass, the build is about 205 seconds warm and about 290 seconds cold. Setup takes about 20 seconds and the package smoke, the longest post-build check, takes about 61 seconds, so a new head lands near 400 seconds. A cross-revision compiler-cache fallback was removed in #5095 after builds that restored one failed, and it stays removed.

## Evidence on the delivery pull request

The plan logs the event head, the base branch's tip and the resolved merge base; every shard summary names the head and that merge base. The selection job records its file counts in the job summary. The held control in `scripts/bun-runtime-workflow.test.ts` runs the same selection command on shallow Git fixtures. A source change selects one exact test and two hosted tests. The hosted-only sibling test retains one known failure while adding a new assertion failure on the regression head. The control checks the comparator output and executes the required verdict step for both the failing and ready heads. A third fixture checks that a partial observation cannot certify the result.

For acceptance, record the hosted control output and the selection and `runtime-gate` verdicts for the published head. Before changing local selection, confirm GitHub reports the required check for the current PR head and holds a PR with a failing verdict. The local test phase budget and verified main-failure exceptions belong to the next slice.
