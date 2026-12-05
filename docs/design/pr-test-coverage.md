# Required pull request test coverage

The Bun runtime workflow runs the selected tests on pull requests into `main`. GitHub Actions publishes the existing `runtime-gate` check, which requires the Bun and native Codex jobs and, on a pull request, a successful `pull-request-tests` job. This is the CI coverage slice of #4137.

On 2026-12-04 the GitHub branch protection API returned strict protection for `main` with `typecheck`, `privacy-publication`, `privacy-tracker-audit` and `runtime-gate` required. GitHub Actions (app 15368) supplied `runtime-gate`, `typecheck` and `privacy-publication`. [GitHub required checks and commit identity](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)

| Selection | Inputs and execution |
| --- | --- |
| Touched tests | The current pre-push plan supplies changed tests, module test families such as `engine.*` and shared-input rules. The comparator runs full files on the PR head and samples the same files at the merge base when needed. A known complete baseline failure is reported separately from new failures. Unfinished coverage fails the PR job. |
| Linux | The current platform scope and file list apply on Ubuntu. The job verifies the Linux backend and compares the selected files through the same comparator. Each file belongs to one selection. |
| Browser | The board, conversation and phone drivers follow changes to their directories, execution dependencies, shared test inputs, stylesheet and public assets. Each selected driver runs in a fresh checkout with its own opt-in flag and Google Chrome. The job requires an executed JUnit case and a successful driver verdict. |

The selector reproduced the following file counts from the three design samples on 2026-12-04. Exact denotes the proposed future changed-file and direct-sibling profile. Browser counts denote whole drivers.

| Sample head | Merge base | Exact | Touched | Linux | Browser |
| --- | --- | ---: | ---: | ---: | ---: |
| Mobile, `27cd19e3` | `3148f794` | 14 | 139 | 18 | 3 |
| Engine, `0dce05ab` | `30270548` | 6 | 122 | 18 | 3 |
| Markdown preview, `e5c26829` | `8030fadd` | 2 | 14 | 18 | 3 |

## Evidence on the delivery pull request

The selection job logs the event head, event base and resolved merge base and records its file counts in the job summary. The held control in `scripts/bun-runtime-workflow.test.ts` runs the same selection command on shallow Git fixtures. A source change selects one exact test and two hosted tests. The hosted-only sibling test retains one known failure while adding a new assertion failure on the regression head. The control checks the comparator output and executes the required verdict step for both the failing and ready heads. A third fixture checks that a partial observation cannot certify the result.

For acceptance, record the hosted control output and the selection and `runtime-gate` verdicts for the published head. Before changing local selection, confirm GitHub reports the required check for the current PR head and holds a PR with a failing verdict. The local test phase budget and verified main-failure exceptions belong to the next slice.
