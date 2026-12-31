# Batch branches

Every pull request used to run the whole CI matrix on every push: platform
tests in eight shards, Windows and macOS jobs, the pinned Bun runtime, native
Codex on eight versions and the image scope, about 25 jobs. Main is protected
with `strict`, so every merge sent the other open pull requests back through all
of it. With many lanes open, the shared runner pool queued for an hour and more.

Work now reaches main in batches. The heavy workflows run only for pull
requests into `main`; a batch collects on a `batch/*` branch first. (`stage` is taken: it is the
staging deployment target, docs/staging.md.)

## The flow

1. **Open a batch branch** from current main. Name it after its theme or its day, for
   example `batch/perf-2026-11-12`:

   ```sh
   git push origin origin/main:refs/heads/batch/perf-2026-11-12
   ```

   Several batches can be open at once.
2. **Point work pull requests at the batch branch**: `gh pr create --base batch/<name>`,
   or `gh pr edit <n> --base batch/<name>` for an open one. They run only the two
   privacy checks (`privacy-publication`, `privacy-tracker-audit`), which every
   public surface needs. The local pre-push gate still runs types, lint and the
   touched tests on every push. Merge each one into the batch branch with a
   squash, so the batch branch holds one commit per pull request. Make that
   squash locally (`git merge --squash`, commit, push) under your no-reply
   identity: GitHub's squash button records GitHub as the committer, and
   `privacy-publication` refuses such commits when the batch reaches main. A
   pull request whose commits reached the batch this way can be closed with a
   comment naming the batch commit. `batch/*` has no branch protection.
3. **Ship the batch** when it holds a batch (10 to 20 pull requests) or has to
   go out: open one pull request from `batch/<name>` into `main`. That pull
   request runs the full matrix once for the whole batch, including the
   required `typecheck` and `runtime-gate`. Merge it with a merge commit, so
   main keeps one commit per landed pull request.
4. **Other open batches** are behind main after a batch merges. Update each batch
   pull request once (`gh pr update-branch <n>`), which reruns its CI once.
5. **A red batch pull request** is fixed on the batch branch: a fix pull request
   into it, or a revert of the offending squash commit there. The batch pull
   request then reruns.
6. Delete the batch branch after it merges.

## Lane pull requests in batch mode

Pipeline lanes open their pull requests from `pipeline/*` branches straight
into `main`, so every lane push used to start the whole matrix, and on
2026-12-19 136 queued lane runs held a batch PR's required checks for more than
17 minutes. While the merger lands lanes through batches, set the repository
variable that keeps lane pull requests to the privacy checks:

```sh
gh variable set LANE_PR_CHECKS --body privacy-only
```

Every job of every workflow a pull request starts, apart from
`privacy-publication` and `privacy-tracker-audit`, then skips for a pull
request from a `pipeline/*` branch in this repository. Forks keep full checks.
The merge-batch PR that carries
those lanes to main, every other branch, and pushes to main run as before
(`scripts/lane-pull-request-checks.test.ts`). The skipped `typecheck` and
`runtime-gate` report as passed on the lane, which lets the merger select it;
the batch PR runs both in full before anything reaches main.

A skipped required job also lets GitHub merge that lane PR on its own. Delete
the variable (`gh variable delete LANE_PR_CHECKS`) before turning merge on
review back on for the project, so lanes merged one by one run the full
matrix again. Without the variable, or with any other value, lane pull
requests run everything.

Main's protection is unchanged: the same four required checks, `strict`, and
admins included. Pushes to main still run the Bun runtime and image workflows,
which the self-update gate and the published image depend on. The nightly
workflow still runs the full test suite on main.
