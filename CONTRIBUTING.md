# Contributing

Outside pull requests are welcome. This page covers the one thing that is
easier to get right before you commit than after: the identity your commits
carry.

## Your commit identity reaches the default branch

Git records an author and a committer on every commit, and a squash merge lifts
both into a `Co-authored-by:` trailer on the commit that lands on `main`. This
repository is public, so that trailer is published — and the
`privacy-publication` check reads it before the merge composes it.

An identity passes when its address is on the forge's
`users.noreply.github.com` host, which GitHub issues for exactly this reason,
or when it is a machine-attribution mailbox. A personal address is reported as
`email_address` with a `merge_boundary:` line naming the commit, and the merge
is blocked until the branch is re-authored.

To use your no-reply address, turn on **Keep my email addresses private** under
GitHub's email settings, then point the checkout at the address it shows you:

```sh
git config user.email '<the no-reply address GitHub shows you>'
git config user.name '<your name or handle>'
```

Commits already written can be re-authored with `git rebase --exec`, or with
`git commit --amend --reset-author` for a single one.

## Everything else the check reads

The same check reads the files you changed and the commit messages you wrote.
Keep account handles, addresses, tokens, absolute home paths, and transcript
excerpts out of both — [docs/privacy-publication.md](docs/privacy-publication.md)
describes what it looks for and why. Run it before you open the pull request:

```sh
bun run privacy:check
```

Findings name a class and a count, never the value that matched, so a failing
run tells you where to look without republishing what it found.

## Commits from launched agents

Delegatus sets the Git author and committer for lane commits to the GitHub
noreply address of the installation's active GitHub CLI account. Sign in with
`gh auth login --hostname github.com` to enable commits. Settings → Privacy
controls the Delegatus co-author trailer, which is on by default. Standalone
tools such as the batch merger keep this repository's machine policy.
Delegatus leaves Git configuration untouched.
See [Pipeline dependencies and commit identity](docs/design/pipeline-package-installs.md).

An agent must add a new commit on top of work authored by someone else. The
launch environment installs Git hooks that refuse
amends and other history changes which remove commits authored by a different
identity, including `--reset-author` and `--no-verify` amends. New commits,
merges and amendments of the selected identity's commits remain available.
The same protection applies to detached HEAD history; moving a detached HEAD
back past another author's work is refused. Existing repository hooks still
run, including the publication gate. If `core.hooksPath` points at the guard,
a symlink to it, or an older generated guard retained from a previous launch,
it chains to the checkout's `.githooks` instead. A forwarded hook that invokes
the guard again is chained only once; author and stage checks still run on
every entry. This environment policy is intended for cooperating agents and
does not isolate hostile shell commands. Author reuse through `commit -C`,
`cherry-pick` and `am` is also refused when it would create a commit carrying
another author's identity. Hooks live under the launching home's cache so
container-launched agents can reach them on the host.

For projects using machine authorship, configure the installation's publication
identity with
`DELEGATUS_PUBLICATION_NAME` and `DELEGATUS_PUBLICATION_EMAIL` in the launching
Viewer and runtime host environment. The legacy `LLV_` spellings also work;
the `DELEGATUS_` spelling takes precedence. Use a machine display name and a
mailbox whose local part is exactly `noreply` or `no-reply`. Personal mailboxes,
the forge's merge composer mailbox, empty values and malformed identities
refuse the launch with an error that withholds the configured values. These
settings apply to newly launched agents after the next deploy.

## Release tags from pipeline stages

Release preparation merges current `origin/main` before review, bringing the
current verifier and project hook into older production cuts. The release lane
ends after the shots and release reviews pass. The ordinary merge queue admits
that completed lane, refreshes its branch when main moves, waits for protection
checks and merges the PR without an admin bypass.

The release controller reads the queue's persisted `merge.state`, `mergeCommit`
and `prNumber` on its next reconciliation. It retains the same live release
record and task, then creates a separate publish lane at that main commit with
a durable replay key. Hold, release/tick/merge switches, gap and change-count
gates still apply. The integrated main tree receives a passing review before
the Deployer's `mode=release` stage can publish. A moved checkout requires review.

Run `bun scripts/release-verify.ts --preflight --cut <cut-sha> --tag vX.Y.Z --pr <number>`.
An open PR stops publication. Preflight refreshes `origin/main` and requires the
reviewed checkout to be at the PR's exact integrated commit on main. It
checks release-only changes against the merge's first parent so inherited main
changes do not block an older cut. Create the annotated tag on its explicit
`tagCommit`, then use `git push origin refs/tags/vX.Y.Z`. The native stage guard
requires a passing review, the exact published delivery head and tree, and the
tag target already on main. An existing matching local tag can be pushed as
it is; a matching remote tag is verified without another push. The project hook
accepts an identical-tree main ancestor even when a squash has a different SHA.
Both npm and Docker workflows refuse off-main release tags.

The guard refuses lightweight or nested tags, other names or targets, tag
deletion or replacement, and every branch push from this release stage. Other
roles and modes have no tag exception; ordinary branch publication and its
attempt receipts retain their existing rules. The controller's approval and
preflight instructions still apply. The separate publish lane owns its tag and post-publication checks.

## GitHub writes from launched agents and from the engine

In a repository this installation declared as an App repository, a push, a
pull request creation or edit, a merge and a branch update made by a launched
agent or by the pipeline engine go out as the Delegatus GitHub App, with a
short-lived installation token asked for that one repository and for exactly
`contents: write`, `pull_requests: write` and `metadata: read`. None of those
writes falls back to a person's credentials: when the App credential is
missing, locked, suspended or refused, the write stops with a message that
starts `Delegatus refused this GitHub write` and nothing is sent.

**The declaration** is `forge-app-repositories.json` in the state directory, a
JSON array of `owner/name`, for example `["acme/widgets"]`. It is off by
default: with no file, no repository is declared and a launch adds no shim, no
rewrite and no variable. A designated seat or the operator's session calls
`github_app_connect` to request another repository or missing installation
permissions. Delegatus publishes one decision form with GitHub's required links,
watches for approval, stores and proves the credential, then adds the repository.
The optional `permissions` map names the GitHub keys and read/write levels needed.
An expired request reports the keys or repository access still missing. The file is
read at every launch, so a change needs no restart, and a file that is not such
a list refuses the launch instead of reading as empty. Every repository that is
not listed keeps the credentials and the commands it had.

**The covered kinds** are a written list, `FORGE_APP_GH_COMMANDS` and
`FORGE_APP_API_WRITES` in `bin/forge-app-token.mjs`: `gh pr create`, `pr edit`,
`pr merge`, `pr update-branch`, and the same four through `gh api`. A kind the
App holds no permission for (an issue, a workflow dispatch, a run rerun, a
release, a comment) is not on the list, is not rerouted, and runs as it always
did. Adding a kind is a decision about the App's permissions.

One issue is filed by Delegatus itself: the bug report an operator approved
(`issue_report`, `src/lib/issueReports/publish.ts`). In a declared App
repository it goes out as the App on a token asked for `issues: write` and
`metadata: read` alone (`FORGE_APP_ISSUE_PERMISSIONS`), so the App needs the
`issues` permission granted before a report can be filed there; without it the
report is refused and nothing is sent as a person. An agent's own
`gh issue create` is not covered and runs as it always did.

Settling an issue after its lane lands uses the separate
`FORGE_APP_ISSUE_DELIVERY_PERMISSIONS` token: `issues: write`,
`pull_requests: read`, and `metadata: read`. It confirms the private PR's
landing and the issue's closer before closing or reopening an issue. The
helper's `token --issue-delivery` purpose requests this exact set. Its
installation must grant both issue access and PR reads; a refusal ends in
the lane's issue-delivery attention signal.
For delivery through another branch or a locally squashed batch, the separate
`token --issue-landing` reader requests only `contents: read` and
`metadata: read` (`FORGE_APP_ISSUE_LANDING_PERMISSIONS`). It proves the default
branch ancestry and reviewed patch before settlement. Missing read access
also refuses settlement without falling back to personal credentials.

One action has one classification in every spelling `gh` accepts: `pr new`
for `pr create`, a pull request given as its URL (which names the repository
from any directory, before `--repo`), a REST path or its absolute
`https://api.github.com/` URL, flags joined to their values (`-ftitle=x`,
`-XPUT`), and both placeholders, `{owner}/{repo}` and `:owner/:repo`, filled
from `GH_REPO` or the checkout. The repository is read the way `gh` reads it:
an empty `--repo` or `-R` and an empty `GH_REPO` are absent, so the next source
in `gh`'s order (the flag, `GH_REPO`, the checkout) names it; a subdomain of
github.com, a user name and a port in a URL are dropped; and a pull request URL
is read by its start, whatever follows the number. A covered kind whose
repository is named in a form the shim cannot read (a repository number, one placeholder beside a
written name) is refused, and so is one typed in a checkout whose first GitHub
remote is undeclared while another is declared, until `--repo` names it. An
alias the operator defined with `gh alias set` is not expanded.

- **`gh` in an agent's shell** is a shim (`bin/forge-app-token.mjs gh`) once a
  repository is declared. For a covered kind aimed at a declared repository it
  mints a token, starts `gh` with it as `GH_TOKEN` and an empty configuration
  directory, and revokes it when `gh` exits. Every other command reaches `gh`
  with the arguments and the environment it was typed with. `gh` 2.45 reads a
  pull request's classic project cards before `gh pr edit`, which an
  installation token may not; the shim then names the REST form,
  `gh api -X PATCH repos/<owner/name>/pulls/<number>`, which is covered too.
  The shim is found because its directory is first on `PATH`, and an engine
  types commands into a login shell whose profile may put directories of its
  own in front. So each agent launch asks `bash -lc` (and `$SHELL`) which `gh`
  and which `git` it finds in the launch environment and is refused, with the
  path it found, when either is any file but its shim. Keep `gh` and `git` in
  a directory the login profile does not prepend, such as `/usr/bin`.
- **`git push` to a declared repository** is rewritten, in the agent's
  environment only, to a push URL that one credential helper answers, with
  every other helper cleared for that URL. SSH remotes are rewritten the same
  way. Fetches, and pushes to every other repository, keep the remote and the
  credentials they had. The rewrite written at launch matches a remote spelled
  as the declaration spells it or in lower case. It matches by prefix, so a
  sibling whose name starts with a declared one is caught too; the helper
  answers that push from git's ordinary helpers, over HTTPS. A refusal answers
  `quit=true`, also from a shim that finds no helper file or no `bun` or
  `node`, so git never goes on to askpass or a terminal prompt.
- **`git` in an agent's shell** is a shim too. Every command but a push goes
  straight to the real `git`, with no process started in between. A push runs
  `bin/forge-app-token.mjs git`, which reads the checkout's remote URLs and the
  URLs typed on the command line and, for each that names a declared
  repository in a spelling the launch rewrite does not match (other letter
  case, a user name or a port in the URL, `www.github.com`, an explicit
  `pushurl`, a shorthand the checkout's own `insteadOf` expands), adds a
  rewrite of that exact spelling to the App's URL for that one command. Git
  asks for a credential before any hook runs, which is why this is done in
  front of `git` and not in `pre-push`. A push the shim cannot start the helper
  for is refused. A git alias that stands for `push` is not expanded.
- **The engine** (`src/lib/forge/autoMerge.ts`) merges through
  `AutoMergePorts.write`: `forgeAppWriter` for a declared repository,
  the plain `gh` runner for any other. A refusal blocks the merge with the
  refusal as its reason. When a branch is only behind, the runner merges the
  base tip with the owner's GitHub noreply identity and pushes it as a
  fast-forward with hooks skipped. The required checks run on the updated
  head. A conflicting branch refreshes through an owned pipeline that merges
  the base locally with the same owner identity and publishes through the gate.
  The runner never calls GitHub update-branch. The push that publishes a lane's branch
  (`src/lib/pipelines/git.ts`) and the push and `gh pr create` that finish a
  workflow (`src/lib/workflows/provision.ts`) run with `engineForgeWriteEnv()`,
  the same push rewrite and the same `gh` and `git` shims.
- **Batch landing** (`scripts/merge-batch.ts`) checks its principal against an
  installation endpoint. Run from a launched agent in a declared repository,
  that check and the merge both go through the shim.
  A refused check names the missing App routing and asks the installation
  owner to declare the repository, then launch a new merger: an existing
  agent keeps its launch environment. When routing is already declared, the
  refusal asks the owner to check the encrypted App credential and repository
  installation. Child-command diagnostics are withheld.

The App's registration and its verified installation id live in the operator's
encrypted Secret Service collection, as one item with the attributes
`service=delegatus-github-app` and `repository=<owner/name>`; the helper reads
it with `secret-tool`. Credentials stay out of state and logs, and a token
exists only in the memory and environment of the process that asked for it.
`forge-app-tokens.ndjson` in Delegatus state records each mint, credential use
for a git push, and revocation result with its time, purpose (`git push`, `gh`
or `token command`), repository, expiry and SHA-256 token fingerprint. A failed
or unreachable revocation records its status or an unknown outcome; Git push
credentials otherwise expire on their own. A mint or push credential use that
cannot be recorded is refused. Launched helpers receive the resolved audit
path before their configuration is sandboxed. `bun bin/forge-app-token.mjs token` prints one
on captured stdout and refuses a terminal. The declaration names repositories
and holds nothing secret.

A publication refused by GitHub with a git App denial or HTTP 403 after its
credential helper verified a fresh mint waits for GitHub to accept the App
push. It retries with a fresh token after one minute, then five minutes, then
at most fifteen minutes between attempts, through a one-hour window. The first
403 time is retained with the accepted head through restarts and delivery
takeover. Window exhaustion parks the lane with the GitHub access reason;
installation verification and permission refusals keep their existing recovery.

A push that edits `.github/workflows` needs `workflows` write. Git push
credentials read the verified installation's own permissions and ask for
`workflows` write only when the installation holds it. When the App
registration does not request it, GitHub itself refuses the workflow edit.
When the registration requests it but the installation has not yet accepted
the change, the grant is still pending, the token omits it and the edit stays
refused until it is accepted. Once the installation grants it, the push token
includes `workflows` write and workflow edits publish. `gh` and other tokens
never carry it. Nothing here changes git or
`gh` configuration on disk, so a person's own terminal behaves as before. The
shims are POSIX shell; on Windows a launched agent keeps the environment it had.

## Batch landing

The shipped Merger lands reviewed pull requests through the batch procedure a
project's instruction files name. This repository's procedure is
`scripts/merge-batch.ts`. Install frozen dependencies in the caller checkout,
then use the script: build with the pairs, gate, then land. The script owns a
temporary batch worktree and records its run in `$TMPDIR/merge-batch.json`;
inspect that record and its report. The script runs every gate command one at
a time; follow the assembled gate guidance for checks you run yourself, using
the project's own commands. After the batch lands, run `resolve N` for each
deferred PR, resolve its conflicts in the recorded worktree, stage only those
resolutions and run `resolve N` again to gate and fast-forward its branch.

Full local validation belongs to the ordered PR numbers, exact reviewed heads
and immutable stable patch-ids. A main-only move rebuilds those same patches,
preserves the actual validated tuple and records the carried main, tip and time.
Trusted candidate and PR-body privacy run before each publication; all required
hosted checks must finish green on the newest tip under strict protection.
Any membership change voids the validation: restart every gate, native test
inventory, changed reviewed detector snapshots and fresh native-main baseline;
carry no corpus, samples, pass list or detector selection into that validation.
Rebuild the touched-path union from the candidate diff and every input PR's immutable
reviewed patch base and head, including withheld, moved and deferred PRs. Use
`touchedTests` to select changed tests and adjacent `.test.ts`/`.test.tsx` files
from the actual merged candidate. Select reviewed test blobs only for files a
candidate PR changed in its immutable `reviewBase..head`; all other selected
files retain their native merged contents. Rediscover restored native files.
A reviewed detector of a PR outside the candidate is skipped with a note.
See [the batch procedure](docs/merge-batch.md) for changed-detector contract
adaptation and corpus selection. Full browser campaigns are opt-in
(`gate --browser`): each UI PR ran its own browser checks in review. Unrelated repository tests are
outside this gate. Deduplicate identical file versions only within that
validation.

Membership revalidation retains its three-round cap. Main-only refreshes spend
the finite `land` polling budget, persisted across command restarts. An
unattributable hosted red on a carried tip gets one full local attribution
gate within the revalidation cap; a red on a locally validated tip still stops.
Immediately before merging, the script rechecks paginated human reviews for
each member and the batch PR. An outstanding member request returns that PR
to its lane as a review culprit and fully gates the remainder. A human request
on the batch PR prevents its merge; bot requests alone do not veto it.

Failures, errors and between-test errors that a test file produces on native
main are pre-existing and never stop the batch; a file main cannot complete is
compared on the cases both sides completed. Candidate-only files and assertions
have no baseline evidence. New failures need three subsequent file
observations, including identities first seen during confirmation, within six
total rounds. A passing observation permits intermittency; missing or skipped
assertions provide no passing evidence. Removal probes preserve only the detector
being judged: the native merged test or a reviewed test its PR actually changed,
including any clean main-contract adaptation. All other files retain each
removal subject's native contents, and each probe installs its own dependencies.
This applies to single omissions, combined removals and the all-removed control.
Clearing omissions name the culprit or integration: needs both. A case that
passes on main and breaks on the candidate, a new between-test error included, drops only the PR
whose removal clears it; the script rebuilds and lands the rest. Record
attribution in an append-only log with its establishing tuple, failing
identities, confirmations and removal evidence; retain and print it after every
main refresh. A PR the batch landed is closed with a "Landed on main as <sha>
through #B" comment.

## Review exports

From the lane, run `bun scripts/review-export.ts <reviewed-commit>` with the
stage's `TMPDIR` set. It exports committed source into a new scratch checkout
and returns its directory, resolved commit and dependency status as JSON.
Matching manifests, Bun lockfiles and patch files let it borrow the lane's
`node_modules` through a link. Reviewers treat that link as read-only; caches
and build output belong in the scratch checkout. Never run an install there.
Local or workspace dependencies, changed inputs and absent dependencies return
`unavailable`, leaving the source ready for code review without an install.
If a required check needs that incompatible graph, report the access gap.
The stage's scratch teardown removes the export and its link together.

## Local hooks

Enable once in each clone (linked worktrees inherit the setting):

```sh
git config core.hooksPath .githooks
```

Pre-commit checks staged whitespace and eslint on staged source files. ESLint
reads working-tree content, including unstaged edits in a partially staged file.
Pre-push privacy reads each commit in the publication range: added lines with
three context lines, and each new binary blob, including content removed before
HEAD. It retains the committed known-value fingerprints, supplied learned-rule
texts, commit messages and identities. Working-tree, staged and untracked edits
are outside that privacy selection. `bun run privacy:check` uses the same
selection; commit the intended changes before running it. The required hosted
privacy check retains whole-file coverage. Pre-push also checks incremental TypeScript,
changed-file lint, and touched test files. ESLint in both hooks and the merger
compares each changed file with its version at the merge base with `origin/main`.
Only additional errors block: counts are matched per file, rule and message,
excluding locations/source frames embedded in React diagnostics. New files have
an empty baseline; deleted files are ignored. The output names introduced sites
and counts existing base errors in files with head errors. Warnings do not
block; tool/config failures do.
Privacy and TypeScript still check absolutely. Base linting runs only for
selected files with head errors, in the same gate slot as head linting.
Controller stage commits
allow fifteen minutes for hooks; a controller deadline keeps the passed attempt
in committing and retries with backoff, without asking the stage to repair
files or parking the lane. CPU admission and its wait accounting follow the
shared heavy-work gate policy.
Tests run by explicit file path under
an isolated home, config, state and temp root. Git repository variables exported
to hooks are removed from child checks so fixture repositories remain isolated.
On Unix the sandbox lives under `/var/tmp`, including when a pipeline inherits
a `TMPDIR` under the operator's scratch tree. Browser tests keep their rendered
capture drivers and are not selected by the hook.

Pre-push prints and applies a cap of four concurrent Bun test runners per
invocation. Set `LLV_GATE_TEST_RUNNERS` to an integer from 1 to 4 to supply an
explicit cap. The touched-test, Linux and native shared-contract comparators
each reserve the hook's test slots while they run, including both sides of
retries and confirmations.

Touched tests run the branch first.
Gate-harness and privacy files reserve up to three slots. A file's Bun test
runner occupies one of those slots. Its nested comparator shares the rest
across all comparison phases. Ordinary files can use unreserved slots.
Live nested process fixtures run in direct checks and nightly CI. A one-slot
hook uses report-based or in-process fixtures for those contracts when
available. When Linux portable runners share their parent service, a selection
containing gate-harness or privacy files uses one worker. Each file runs
in its own owned process and isolated roots. A green branch skips the baseline
entirely. For a red branch, the comparator samples whole files on the merge
base, using up to three of the available slots for the initial baseline sample.
When a gate fixture needs a baseline sample, the baseline comparator must
support descendant reservations before that fixture can start.

For Cloud runs, the setup checkout's trusted comparator must support the
requested runner cap. The Cloud command checks compatibility before starting
admitted checks. Update the setup checkout and rerun environment setup if
the compatibility check fails.

The publisher and direct hook share `src/lib/pipelines/gateBudget.ts`.
Changes to `src/lib/pipelines/engine.ts` and its `engine.*.ts` siblings,
`src/lib/pipelines/git.ts` or `src/lib/pipelines/parkedPublication.test.ts`
reserve 25 minutes for the push and 24 for its hook. Other changes retain 15
and 14 minutes. The publisher applies this rule
to repositories using `scripts/local-gate-tests.ts`; other repositories keep
their existing 15-minute limit. An unreadable diff in an opted-in repository
reserves the larger bounded window. All checks still owe a verdict, and an
explicit caller deadline takes precedence. File, phase and paired-confirmation
budgets remain unchanged.

The three verdicts read as follows.
`PRE-EXISTING`: the assertion failed the initial sample on both sides. Its
initial base sample may be reused under the cache rules below. It is
classified on those two samples, runs no further, and permits the push.
`FLAKY`: the assertion failed the initial head sample, passed the initial base
sample, and then gave mixed results on at least one side. It is listed with the
file, suite/test name and pass/fail counts for both sides, and permits the push.
`NEW`: the assertion fails every head sample and never fails on base. It
refuses the push.
Only an assertion that could end as `NEW` is confirmed: it runs up to three more
times on each side, filtered by its full test name in its file. A failure on
any base retry or a pass on any head retry makes it `FLAKY`. New tests have
zero base observations. Missing, skipped or incomplete retry results are gate
errors, never passing evidence.
A failure on both initial samples gets no reruns because neither label it could
end with blocks the push; reruns there bought only the label and cost three
filtered runs per side on every push that touched the file. An intermittent
test that happens to fail both initial samples is therefore printed as
`PRE-EXISTING` for that push.
A file whose run is broken on the base the same way as on the head never
blocks. "The same way" means the same diagnostic identity: the file, the kind
of diagnostic, and its first error line, with the checkout path and the
private sandbox path replaced by placeholders. That covers an error between
tests and a run that did not finish (no complete report, a timeout, a runner
exit that disagrees with its report). Such a diagnostic prints as
`PRE-EXISTING ... (the base run of this file is broken the same way)`. A
between-tests diagnostic only the head shows gets one isolated full-file
retry. If it disappears, it is `FLAKY`; if it repeats, it stays `NEW`. A
different diagnostic is retained as `NEW`; a new assertion still refuses the push.
Incomplete reports, ownership failures and failed cleanup retain their strict
verdict without this retry. A base file that did not finish while the head finished it,
or failed to finish differently, remains a gate error. During confirmation a
side may repeat the between-tests errors of its own initial sample; any other
runner or between-tests error in a retry is a gate error.
Fixed and removed/skipped assertions are listed within sampled failing files;
a wholly green file produces no baseline-only informational verdicts.
When several assertions share the same file, suite and test name, retry
evidence and the initial base/head comparison preserve their occurrence numbers;
a recovered occurrence is `FIXED` while a separately failing head occurrence
remains `NEW`.

When a complete comparison still reports new between-tests diagnostics and
also labels flakiness, the hook reruns that check phase once in fresh isolation
before parking the lane. Its new-failure count must match the diagnostic rows.
A new assertion, a runner failure, an incomplete comparison or failed ownership
cleanup vetoes this retry. A retry without a verdict preserves the first
refusal. Both attempts share the push execution budget and existing admission;
the retry never starts another push or repeats publication effects.

Clean head samples and failures already present in the initial base sample
incur no reruns. An occurrence with a complete passing head retry or failing
base retry is already `FLAKY` and leaves the later confirmation selections.
Unresolved occurrences still receive up to three rounds per side. The base and
head of a round run concurrently in separate sandboxes, with at most three
files per side. Both sides settle before evidence is judged, including when
one refuses. Duplicate names retain their occurrence identities; filtering one name can still execute
its other occurrences. The rounds share a five-minute budget across all
candidate files and both sides, including baseline checkout and dependency setup.
Counts on a `FLAKY` row stop at its classification. Each child command is capped
by the remaining budget; exhausting it blocks with a gate error. This adds at most
five minutes of subprocess execution/setup, plus ordinary report parsing and
sandbox cleanup. For an unresolved occurrence after an initially passing
base sample, three independent reruns detect a one-in-ten base failure with
probability `1 - 0.9^3 = 27.1%`.
Four independent base samples detect it with probability `34.39%` overall;
rare or correlated failures can still evade this bounded sampling. Head
recovery supplies a separate opportunity to identify intermittency.

Initial complete baseline assertion samples are cached only after two matching
fresh observations. The key includes the immutable base commit, file, failing
name filter, origin, dependency graph, comparator source closure, Bun binary,
platform, environment and budgets. Local/workspace dependencies, diagnostics
and incomplete runs are never cached. Every confirmation round stays fresh.
Baseline entries expire after 24 hours.

A clean pre-push records each completed check under the clone's common Git
directory (`delegatus-gate/passes`). A repeated hook, including publication,
can reuse it only for the same head commit and tree, merge base, command,
toolchain, environment and comparator sources. Ignored working-tree inputs
(such as generated TypeScript declarations) and installed dependency bytes are
also bound; Git metadata and compiler-owned incremental output are excluded.
Inputs are checked again before
reuse and after completion. Dirty trees never read or create pass receipts.
Privacy, frozen install and the advisory audit always run fresh. The runtime
build and its consumers reuse together; a partial runtime chain rebuilds.
Head commit and branch also bind history-sensitive tests. Pass receipts expire
after seven days. Each receipt family retains at most 256 records and 32 MiB; green head files, one record per test file for every lane, retain 8192 records and 256 MiB, and step passes retain 8192 records. Unavailable or malformed entries run the check again.
Each reuse prints the step, recorded time, tree and base with its reason.
Types, lint and tests run in one private, canonical environment
(`checkEnvironment` in `scripts/gate-cache.ts`). An agent's session, forge
authority and Viewer endpoint, a commit identity and push credentials never
reach them, whoever starts the hook. A caller hands another input to the checks
by naming it in `LLV_GATE_CHECK_ENV`; it is keyed like the rest. The signal
boundary counts only by its host epoch, so a stage agent's clean hook run is
reused when the Viewer publishes the same tree on that host.

ESLint uses its native content cache for head files, keyed by the dependency
and configuration digests. It retains eight generations of at most 4 MiB under
`delegatus-gate/eslint` in the common Git directory. Base text always gets a
fresh lint, and only for files with head errors. Neither cache changes hosted
required checks.

Mandatory privacy inspection runs without admission alongside the isolated
pre-push checks. Both verdicts must pass; either refusal or timeout stops the
other half and waits for owned process cleanup. Privacy keeps its refusal text
and exit behaviour. The heavy phase takes one shared slot: types then lint run
alongside touched tests then Linux checks, the runtime chain and native Codex. Each lane stops the others on failure, retains its own
verdict and uses the shared execution deadline. Nested capped steps reuse the
admitted slot while retaining their own process scope and quota. Pre-commit
lint runs directly for up to 40 staged files and takes admission for larger
selections.

The pre-push gate reuses the platform import closure to scope Linux tests.
Viewer/runtime-host and native Codex verification run locally only for
`Dockerfile`, `src/runtime-host/**` or `bin/**` changes. Every PR runs both jobs
under the Dockerfile pin; `runtime-gate` joins them into one stable context
and is a required check on main. A PR pushed before the workflow landed needs
another push or close and reopen to report it.
Scoped Linux tests use the same merge-base
comparison as touched tests, so a platform test `origin/main` already fails is
`PRE-EXISTING`. A push that changes no file against the merge base (a read-only
stage, a branch that only trails `origin/main`) runs privacy with
`--check-commits` and nothing else; a push that changes only `.md`, `.mdx` or
`.txt` files skips types. Any other changed file keeps every scoped check.
The native Codex phase runs the files that start the Codex executable once per
supported version (`verify-native-codex-runtime.ts --engine-only`) and the rest
once (`--shared-only`), with those checks running concurrently. Local publication
gives the shared selection its merge base through `LLV_GATE_COMPARE_BASE`; it uses the
same isolated comparator and bounded retries as touched tests. Hosted shared
verification keeps its absolute verdict. Both modes isolate every file's
roots and preserve nested service CPU placement and admission accounting.
A caller that kills the
push at a limit of its own hands the hook a Unix-millisecond deadline in
`LLV_GATE_PUSH_DEADLINE`; the controller's publication sets it a minute before
the selected 15- or 25-minute push limit. With a supplied deadline, the fetch
of `origin/main`, a cold-cache Bun or Codex install and every step use it.
A direct hook derives the same default after planning when no caller supplied
one; its initial fetch and planning precede that default. CPU queue waits extend it,
including waits during installation and earlier steps; once the remaining
execution budget is spent, nothing starts. A stopped step takes with it every process
that inherited its environment and every scope `gate-slot.sh` gave it; one that
survives fails the push with its PIDs. The shared native
contracts, which the hosted `Bun runtime pin` workflow also runs, are stopped
and named as left to that workflow; a decisive step still running is stopped
with `no verdict within the push budget`, naming the check, which the
publication retries as an interrupted push. A manual heavy phase has a fifteen-minute execution limit.
Comparator budget exhaustion retains green file checkpoints for these bounded
retries, and privacy reports containing only `configuration_error` retry as
interruptions when changed paths are known and exclude `scripts/privacy-*` and
`scripts/generate-privacy-*`; mixed privacy findings retain their refusal.
Bun and Codex fixtures are cached under
`${XDG_CACHE_HOME:-$HOME/.cache}/delegatus-gate`. Dependency or allowlist changes
also run the shared supply-chain check; CI audits weekly and by dispatch.

Run heavy commands through `scripts/gate-slot.sh`. Individual Bun test and
TypeScript workers also share a machine-wide FIFO permit pool, including both
sides of touched-test comparisons and nested owned runners. Its capacity is
online logical CPUs minus `DELEGATUS_GATE_CPU_HEADROOM` (or
`LLV_GATE_CPU_HEADROOM`), defaulting to one quarter of the CPUs rounded up,
with at least two reserved and at least one worker allowed. On 24 CPUs the
default is 18 workers. Set the headroom consistently in gate environments;
the smallest capacity requested by concurrent callers takes precedence for
new admissions. Existing workers finish before a lower capacity admits more.
Waiting workers do not execute tests or load the compiler. Wait time is
excluded from execution deadlines. Permits belong to kernel start identities;
dead holders and waiters are reclaimed by the next admission. The database is
under the native user's cache, independent of sandbox HOME, state and outer
gate locks. `LLV_CHECK_ADMISSION_FILE` selects a private pool for admission
regression fixtures; normal gates leave it unset.

Outer gates have six slots by default,
`LLV_GATE_SLOTS` to change the count, `LLV_GATE_MEM` for the systemd memory cap
(default `14G`), and a default Node heap of 11264 MiB (11 GiB). The pipeline
publisher passes both defaults to hooks on older branches; explicit caller
settings take precedence. The slot locks live in
`/var/tmp`, the files the installed `/var/tmp/llv-gate` uses, so both gates
share one set of slots; `LLV_GATE_LOCK_DIR` overrides the directory. Stage starts and gates share a durable FIFO CPU queue. After ten minutes,
the head can start under sustained pressure, with two seconds between admissions.
A prepared push gives its pre-push hook 180 seconds because the remote closes
an idle SSH push after about 360 seconds.

The Viewer sees the same lock inodes through its read-only `/var/tmp` bind.
On a new host, provision the claim file and at least one slot and matching
cap file from the writable host side using the configured `LLV_GATE_SLOTS`
value. For the default cap of six, those files are
`llv-heavy-gate.claim.lock`, `llv-heavy-gate.slot1.lock` and
`llv-heavy-gate.slot1.cap6.lock`. Each additional pair gives the Viewer
another slot to use. The hook reports an unavailable lock pool if it cannot
use the claim file or any pair. Container checks use the image's Bun and the
portable owned runner when a user systemd manager is unavailable.

A test, a driver or any instance on a state directory of its own queues its
stage starts in `<state>/cpu-gate`, never in the machine queue; a stage ticket
nobody polls for a minute is passed over, and so is a command ticket whose
owner the kernel cannot verify once it stops checking in.
Queue waits are excluded from hook and command execution budgets. On Linux a
gate then runs in its own scope in
`delegatus-agents-work.slice` with a 300% CPU quota; without a reachable user
systemd manager, or when the kernel shows no CPU quota on the gate's scope, it
refuses with exit 69 unless `DELEGATUS_AGENT_CPU=off`
(docs/design/cpu-placement.md). Without flock (macOS), the slot lock is omitted. Linux commands run in a transient service with
`KillMode=control-group`, a two-second TERM-to-KILL bound and a finite execution deadline
(`LLV_OWNED_RUN_TIMEOUT_MS`; a command sent through `gate-slot.sh` without one gets an hour, a
runner started any other way fifteen minutes) and a kernel watchdog. A recorded caller start
identity detects a hard-killed wrapper; detached descendants stay owned by the
service. Surviving children fail the command before the manager reaps them.
When no user systemd manager is reachable (including a container with a
read-only cgroup mount), Linux uses the identity-bound portable guardian and
announces that fallback on stderr. It preserves private test state, the spawn
ledger, bounded cleanup and the final identity check, but a descendant that
detaches between guardian polls can escape. A stage agent in a signal
domain gets the same service and limits: the service runs its command inside
the agent's own namespaces. Only without a reachable manager does such a gate
run in a leaf of the agent's scope, under the agent's memory cap, and it says
so on stderr. Portable runs use an
independent identity-bound guardian with best-effort execution and one warning
per owning run; a detached child can escape between guardian polls. The stronger
kernel lifetime guarantee applies only to Linux native containment, as recorded in
`docs/verification/test-child-lifetime.md`.
An existing `NODE_OPTIONS` is preserved. Production builds cap page-data
workers at two to fit the gate's three-CPU quota. The Viewer build and its
runtime consumers share a private source tree with read-only dependencies;
they neither contend on another build's `.next/lock` nor consume its output.
The publication Viewer build checks the full repository together with fresh
Next validators. It uses an 11 GiB Node heap floor and defaults to a 14 GiB
gate memory cap; an explicit `LLV_GATE_MEM` remains authoritative. Other gate
commands keep the budgets above. Production builds use the same 11 GiB heap floor.
Checkout self-update installation and compilation have immediate admission in a high-weight scope
beside the agent work slice. Nonempty command output renews a 30-minute silence
bound, with total bounds of one hour for install and two hours for compilation,
and bounded child cleanup. Package updates keep pressure admission and work quotas. The deployment
record preserves the failed phase and cause, including load at a build timeout.
See `docs/design/cpu-placement.md#release-build-admission-and-deadlines`.

The hook labels CPU admission for publication checks and prints its measured
queue wait, excluded from the execution budget.

For a command whose admission or execution can outlast a foreground tool call,
start one recording in the engine's background-command facility:

```sh
bash scripts/gate-slot.sh --record "$TMPDIR/check.log" bun run test <file>
```

After `recording started`, a native Codex stage calls `wait_for_check` once
with the absolute `log` path and a short `reason`. It waits through admission,
execution and cleanup under the recorder's original deadline. Keep the stage
alive until the call returns; this path needs no recorded-check custody.
Use it for individual checks, comparators and campaign drivers in every role.
Do not launch a separate progress observer or poll `write_stdin`. Claude stages
await their engine's background completion notification.

The shell waiter remains available for other callers:
`bash scripts/gate-slot.sh --wait "$TMPDIR/check.log"`. It takes at most
540 seconds and prints the state and a bounded log tail. A queued/running
answer with exit 124 means the command has no terminal receipt yet. A finished
answer returns the actual wrapper exit, including 124. Waiters take no slot.
A stage without the native tool may use one bounded shell wait, then report an
unfinished check as unknown. See [stage check waits](docs/design/stage-check-waits.md).

A Codex stage that yields while a check runs must first obtain verified custody.
Use the `buildManifest` export in `scripts/gate-wait.ts` (also exported by the
bundled gate) to bind the source and script bytes, ordered selection, registered
owned roots, configuration fingerprint, final completion manifest and original
absolute deadline. The completion manifest contains `selection`, `visited`,
`completed` and ordered `{name, exit}` outcomes. Start the manifest form once:

```sh
bash scripts/gate-slot.sh --record "$TMPDIR/check.log" --manifest "$TMPDIR/manifest.json" -- <command>
```

Call `recorded_check` with action `handoff`, that ticket and a stable request
key. Only `custody-accepted` confirms the native host and required roots are
held through the original deadline and bounded cleanup. The serving Viewer
observes completion across restarts and delivers one keyed result to the seat.
Read the current receipt and acknowledge its result and evidence digests with
`adopt-retained` before releasing the owned roots. Reading or notification
delivery alone releases nothing.

Receipt reads expose `execution` as `active`, `completed` or `unknown` for that
registered run. Active requires the original live owner identities; completed
requires its actual terminal report and confirmed cleanup. Missing or unverified
receipt proof remains unknown. An empty run list supplies no proof that a
producer has no outstanding native work.

A cancelled check can acknowledge its retained partial evidence after cleanup
is confirmed and missing outputs are proved absent under owned directories.
Its verification remains incomplete. Unreadable or indirect paths keep the
evidence hold.

Custody admits at most four active run or completion obligations per attempt
and 128 per installation. Acknowledgement releases evidence roots while a
pending completion keeps its compact backlog slot until delivery settles.
Registration metadata is limited to 24 KiB, reserving space for bounded result
and cleanup proofs within the 64 KiB receipt envelope. Reads return at most
16 evidence entries and a continuation. A capacity refusal preserves every
existing run and unread result.

Without accepted custody, preserve partial source, patches and evidence and
checkpoint as interrupted or unknown. Await reconciliation of the original
supervisor; PID absence supplies no terminal command receipt. Keep model
polling stopped. Legacy recordings remain readable and carry no handoff
guarantee. Use a fresh log path for each command.

Run an individual test as `bash scripts/gate-slot.sh bun run test <file>` with an
isolated home, config, state and temporary root. The preload registers real
Node and Bun children before spawn returns, checks for survivors, and reaps
them before deleting its temporary root. Direct and nested Linux test runners
enter their own service before test modules load. Portable runs use an independent
guardian. Fixtures with blocking barriers check their recorded
parent identity within the barrier; asynchronous fixtures check it on a timer.

Reviewers use the same baseline comparator directly, without invoking a push:

```sh
bash scripts/gate-slot.sh bun scripts/local-gate-tests.ts --base <captured-base-sha> <explicit-test-paths...>
```

Use the base commit captured for the review. For a PR without a captured base,
resolve `git merge-base origin/main HEAD` once and record that SHA. Select the
test files required by the changed behavior, including the file that failed;
never pass a directory. The helper runs each file separately on the base and
the current working tree in isolated environments. Its detached temporary
clone leaves the review checkout, refs and worktree registration untouched.
New test files have no base observations and are judged on the head alone.

Retain the command, base/head commit lines and named outcomes as review
evidence. Record any uncommitted reviewed changes separately: the head commit
line identifies HEAD, while the head sample executes the working tree.
`PRE-EXISTING` and `FLAKY` outcomes belong in review notes; a base failure alone
does not warrant a finding or a failing PR verdict. `NEW` failures still
block. Missing or incomplete comparison evidence is a check gap to resolve,
never proof that a failure existed on the base. Other independently evidenced
defects in the diff retain their findings.

`LLV_SKIP_HOOKS=1` skips both hooks for a recorded false positive. The batch
script also publishes its own batch branch and deferred resolutions after
trusted privacy with hooks skipped, like the engine's base updates; publish
integration branches through the script. A fetch failure uses
the last `origin/main`; a missing merge base fails the push. The hook warns
when main is ahead. The local hook and both required privacy checks inspect media metadata and provenance. macOS and Windows CI keep scoped
jobs with timeouts, and Bun verification remains available by dispatch.
Docker PR builds are limited to image inputs, push nothing, end at the
45-minute job timeout, and are cancelled when superseded or closed. Merge-batch branches skip image verification. App changes verify
amd64; image recipes and installation inputs verify both Linux
architectures. One PR build and one publication can run at once in separate
single-build slots, leaving publication independent of the PR queue.
Main and v* tag image publishing are preserved,
as are npm publishing and the in-image candidate rehearsal.

`scripts/rebuild.test.ts` exercises the actual host deploy command against a
port-0 server behind the team gate, including credentials, redirect refusal,
receipt replay and terminal exit codes. The changed test is selected by the
pre-push touched-tests gate. Run it by path in isolated home/config/state.

After this workflow switch, a merge already waiting on a removed check name
may need to be re-armed once. Main's branch protection requires four
checks, `privacy-publication`, `privacy-tracker-audit`, `runtime-gate` and
`typecheck`, with strict updates enabled: a branch must be up to date with main
before it merges.

## Running selected tests

Use `bun run test <explicit test files>` through `scripts/gate-slot.sh`, with
private HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR and a closed
LLV_VIEWER_CONTROL_URL. The package command passes a 60-second default timeout
to every file. Bun ignores a `[test] timeout` key, and a preload timeout reaches
only its first file on the pinned runtime. Explicit per-test timeouts still
apply. The pre-push comparator and merger pass the same CLI timeout.
