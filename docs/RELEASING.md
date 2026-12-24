# Releasing

The publish workflow builds one universal Mac disk image, tests it in fresh
accounts on Apple Silicon and Intel, and attaches `Delegatus-<version>-mac.dmg`
and its checksum only after both smoke legs pass. The initial app uses ad-hoc
signing. An Apple Developer account enables Developer ID signing, hardened
runtime entitlements and notarization; it is required before removing the
documented **Open Anyway** step.

The Linux launcher workflow builds one `delegatus_<version>_all.deb` for
amd64 and arm64 from the release tag and publisher integrity. It compares two
builds for reproducibility, runs lintian, and smoke-tests the same package in
Ubuntu 24.04, Ubuntu 26.04 and Debian 13 containers on amd64, plus Ubuntu
26.04 on arm64. Each smoke installs with apt, opens the app under Xvfb, keeps
screenshots, checks server readiness, reuse and refusal, and removes the
package while retaining user data. Every verdict has a negative control.
`publish.yml` attaches the package and its sha256 beside the DMG only after
the Linux checks pass. The package is unsigned; there is no apt repository.
Install with `sudo apt install ./delegatus_<version>_all.deb`, then open
**Delegatus** from the applications menu.

## Production Viewer deployment

Production application releases are admitted by the durable runtime host:

```bash
scripts/rebuild.sh
```

That command is the entire release, run from any checkout of the repository — a worktree included. Nothing wraps it and no `git pull` precedes it: the request names a revision, and the runtime host builds that revision from its own canonical Git mirror rather than from the working tree, so the branch you have checked out, and whether it is dirty, make no difference (#1309).

With both the argument and `LLV_DEPLOY_REVISION` absent, `scripts/rebuild.sh` reads the canonical `refs/heads/main` tip itself with `git ls-remote` against the canonical remote — which fetches no objects and moves no ref in the checkout — and posts that exact commit, so no SHA is ever retyped between a note and a deploy: a mangled tail deployed a revision that never existed for six hours (#1032, #1033). It prints the resolved SHA before requesting admission.

`scripts/rebuild.sh` always names its target as `revision`, and `POST /api/runtime/deployments` accepts a full 40-character commit SHA. The endpoint also accepts a unique prefix of at least seven hex characters on the tracked branch. An ambiguous or missing prefix is refused before admission. A package install requires the resolved revision to be published. The script accepts that SHA in either case and posts it lowercase; the default resolves the tip to one before sending. Nothing that reads as a started deployment — `deployment key: …`, `deployment admitted: …` — is printed until the endpoint has returned a valid receipt; a refused request prints its error on stderr and exits non-zero (#1309).

`deploy_exact_sha` submits `trackedRevision` to this endpoint. Every length from 7 through 40 must resolve on the configured branch. A launched deployer also supplies its granted `approvedRevision`, which the deployment owner checks before starting or joining work.

A pinned redeploy or rollback still names its commit: `scripts/rebuild.sh <full commit SHA>`, or `LLV_DEPLOY_REVISION`. A revision the canonical repository does not carry is refused at admission with `revision <sha> not found in the canonical repository (fetched from <remote>)`.

Reuse `LLV_DEPLOY_IDEMPOTENCY_KEY` after a client timeout to receive the original receipt.

`POST /api/runtime/deployments` takes the same target two ways: `{"revision": "<full commit SHA>", "idempotencyKey": "..."}` pins a commit, and `{"ref": "refs/heads/<branch>", "idempotencyKey": "..."}` names a branch of the canonical repository, which the host adapter resolves in the canonical mirror. A request carrying both is refused. Only `refs/heads/*` of the canonical repository is accepted — no tags, no remote-tracking refs, no revision expressions. Whichever way the request named its target, the deployment ledger records the requested target and the exact resolved SHA that was built and promoted.

The canonical remote defaults to `https://github.com/Latand/delegatus.git` for both the adapter's mirror and `scripts/rebuild.sh`. Set `LLV_VIEWER_CANONICAL_REMOTE` when a different public or private mirror is required.

The runtime host serializes deployment requests and journals every phase before invoking the host adapter. Its stable listener reads `state/viewer-release.json` for each new connection, so promotion and rollback use an atomic target-file rename. Candidate and previous Viewer containers stay under Docker ownership on alternate loopback ports.

Enable this mode only after the [bootstrap listener migration](docker.md#bootstrap-listener-ownership) has health-gated an alternate managed release, placed its identity in `state/viewer-release.json`, and freed `127.0.0.1:8898` for runtime-host:

```bash
export DELEGATUS_CONFIG_DIR="$(bun scripts/app-config-dir.mjs)"
export LLV_DOCKER_GID="$(stat -c %g /var/run/docker.sock)"
LLV_RUNTIME_EVENTS=1 LLV_VIEWER_DEPLOYMENTS=1 docker compose --profile runtime-host up -d runtime-host
```

The runtime-host container uses UID/GID `1000:1000` by default and receives
the Docker socket GID as a supplementary group. `LLV_UID`, `LLV_GID`,
`LLV_ENV_FILE` and the app dir (`DELEGATUS_CONFIG_DIR`,
passed on as `LLV_CONFIG_DIR`) flow into nested Compose resolution so
candidate containers preserve supported host overrides. The Docker namespace
shim restores the complete credential set before invoking the host CLI.

The built-in host adapter lives at `/app/scripts/runtime-host-viewer-adapter.ts`. It maintains a clean canonical Git mirror under the durable state directory, resolves the requested branch ref or SHA to an exact commit (peeling `^{commit}`, which is what proves the object is actually present), creates a detached source worktree, builds a versioned Docker image, starts a distinct candidate container with the runtime-host socket configured, checks process readiness plus remote authorized/unauthorized behavior and every referenced CSS/JavaScript asset, and atomically changes the listener target. Post-promotion failure restores the journaled previous target. Successful cleanup retains the serving and immediate rollback containers; failed and superseded managed candidates are retired.

Each adapter action has a deadline. `verify-promoted` waits for the promoted
Viewer's own startup to report ready, and its five minutes count time without
progress: each startup phase or adoption count the Viewer has not reported
before in that wait restarts them, a phase that only recurs does not, and
twenty minutes bound the whole wait. A Viewer still adopting live agent hosts
keeps its promotion; one whose startup has stopped moving is rolled back.
Runtime-host records the adapter PID
and process-start identity durably, launches it with a parent-death signal, and
reconciles that exact process group before replaying a journaled phase after a
restart.

The serving candidate remains running after promotion. The immediate rollback
Viewer container stays stopped with its image, Compose snapshot, and reserved
port preserved. Rollback starts that container, passes its direct health gate,
and then atomically changes the stable target. This keeps rollback durable
without duplicating Viewer scanner memory and CPU between releases.

Runtime-host hand-over has its own completion gate. The predecessor leaves the
deployment active in `host-handoff` after it stages the successor and releases
the singleton fence. The successor records fence acquisition, journal open,
handoff cleanup, consumer recovery, socket listening, and ready phases with its
generation, PID start identity, host epoch, and timestamps. A separate framed
socket probe must receive a matching response from that generation within three
seconds before the successor writes terminal `succeeded`. Dockerd repeats the
same generation-aware probe every ten seconds and marks the container unhealthy
after three consecutive misses.

The previous managed runtime-host generation stays stopped as the durable
rollback target. A later successful hand-over replaces that target and removes
the older retained generation, so retention remains bounded to one.

### Local database copies before a switch

A deployment waits for a local copy of `state.sqlite` and `agent-registry.sqlite`, taken after the candidate passes its health check and while the current release still serves. A copy from the last hour counts. When a copy cannot be made, for example because free space is below twice the database, the deployment fails before the switch, the candidate is retired and the deployment's error names the reason. Free the space and deploy again.

An update applied with the command from the Update dialog follows the same rule when the command runs. Run it once while Delegatus still serves: it takes the copies and asks you to stop the launcher. Stop it and run the command again within the hour; the update then starts at once. If the launcher is already stopped and the copies are older than an hour, the command takes them first, which can add several minutes on a large installation. If a copy cannot be made, it starts the previous release again and prints the reason.

Between deployments the two databases are copied when they changed: every six hours while a recent copy outside this machine is proven, and every hour otherwise. The proof is a marker file that your outside backup job touches after each successful run. Name it in `state-backup-settings.json` in the state directory:

```json
{ "largeStoreIntervalHours": 6, "offsiteCopyMarker": "/var/lib/state-copy/last-success" }
```

`touch` it as the job's last step, so a failed run leaves the old time in place, and keep it readable for the account Delegatus runs under:

```bash
set -euo pipefail
copy_state_off_this_machine   # your own backup command
touch /var/lib/state-copy/last-success
```

The interval of six hours holds while the marker is at most two hours old, so the job has to succeed more often than that. An older, missing or unreadable marker, and a file without the key, mean hourly copies. `"offsiteCopyMarker": null` records that you run without an outside copy and keeps the configured interval. `largeStoreIntervalHours` is a number from 0.25 to 24.

The next pass, within a minute, uses an edit or a changed marker; no restart is needed. Each change between the two modes, and an unusable value, raises one storage incident. Retention and the loss bound are in [the state store design](design/state-sqlite-migration.md#73-backups-cadence-and-retention).

### Runtime-host rollback when its listener is failing

The rollback route reads durable files and talks to dockerd directly. It does
not submit a deployment through the runtime-host listener.

Render the recovery plan first:

```bash
bun scripts/rollback-runtime-host.ts
```

The plan names the failed generation and the retained predecessor. Execute it
only after checking those identities:

```bash
bun scripts/rollback-runtime-host.ts --execute
```

The ordered recovery is durable across executor death:

1. Write the rollback intent and repoint the release record to the retained generation.
2. Enable and start the retained container under dockerd.
3. On boot, that retained generation reads the intent, disables the failed generation's restart policy, and stops it.
4. The retained generation acquires the singleton fence, removes the failed container, and clears the intent.

Viewer release containers and their structured or engine hosts remain running
through this runtime-host-only recovery.

The adapter protocol invokes one fixed executable with one action argument and
sends one JSON object on stdin. Every action must be idempotent because restart
recovery can replay it.

For `resolve-revision`, match a 7–40 character hex prefix against the complete history of the configured tracked branch. Fetch missing history from the canonical remote when the checkout or managed mirror is shallow. Return `{ "revision": "<full commit SHA>" }` for a unique match. If the prefix is ambiguous or absent, exit successfully with `{ "revisionRefused": "<reason>" }`. The caller receives `deploy_revision_refused` with outcome `not-executed`. If the history is still incomplete or Git fails to fetch or read it, exit nonzero with the diagnostic. The host can resolve a revision while a build or promotion runs. Keep the lookup independent of those processes and their release state.

`ViewerReleaseIdentity` is an object with string fields `image`, `container`,
`endpoint`, and `revision`.

| Action | JSON input |
| --- | --- |
| `resolve-revision` | `{ "trackedRevision": string }` resolves 7–40 hex characters against commits reachable from the fetched tracked branch. `{ "revision": string }` accepts `origin/main`, a canonical branch ref, a tracked-branch prefix, or a full canonical SHA for a pinned redeploy or rollback. |
| `build-candidate` | `{ "deploymentId": string, "revision": string }` |
| `start-candidate` | `{ "candidate": ViewerReleaseIdentity }` |
| `current-release` | `{}` |
| `verify-candidate` | `{ "candidate": ViewerReleaseIdentity }` |
| `promote` | `{ "candidate": ViewerReleaseIdentity }` |
| `verify-promoted` | `{ "candidate": ViewerReleaseIdentity }` |
| `rollback` | `{ "previous": ViewerReleaseIdentity, "candidate": ViewerReleaseIdentity }` |
| `retire` | `{ "release": ViewerReleaseIdentity }` |
| `retain-only` | `{ "releases": ViewerReleaseIdentity[] }` |
| `stage-host-successor` | `{ "candidate": ViewerReleaseIdentity }` |
| `verify-host-successor` | `{ "candidate": ViewerReleaseIdentity }` |
| `complete-host-handoff` | `{ "generation": { "image": string, "revision": string, "container": string } }` |

`retire` removes the supplied failed or superseded release container and may
remove its unused image. `retain-only` preserves the supplied serving and
rollback releases and removes every other managed Viewer container and unused
image. Browser request data cannot select executables, Docker arguments,
Compose projects, or shell text.

Deployment state is available through `POST /api/runtime/deployments`, `GET /api/runtime/deployments/:id`, the runtime snapshot, and the existing SSE stream. The Viewer shows the latest phase in a compact status pill.

The legacy direct Compose replacement workflow is unsupported after listener migration.

### Compose schema changes ship in two deploys

The deployer that builds a candidate is the adapter inside the **running**
runtime-host image, not the revision being deployed. It reads the target's
`docker-compose.yml` and turns the `viewer` service into the candidate's
`docker run` arguments itself, through the keys it knows: `SERVICE_KEYS`,
`ViewerComposeService` and `viewerCandidateDockerArgs` in
`src/runtime-host/candidateContainer.ts`. A key it does not know is refused,
because silently dropping it would start a candidate without a property the
file declares. The refusal comes at the start of `build-candidate`, before any
image is built, and reads `Viewer Compose service has uncovered fields: <key>;
the running deployer cannot apply them to a candidate …`.

So a change that adds a key to the `viewer` service, or a key to one of its
volumes, ships in two deploys:

1. Teach the deployer the key: add it to `SERVICE_KEYS` (or `VOLUME_KEYS`),
   parse it in `viewerComposeServiceFromConfig`, and pass it on in
   `viewerCandidateDockerArgs`, with a case in `candidateContainer.test.ts`.
   Leave `docker-compose.yml` without the key. Deploy this revision and wait
   for `succeeded`: that phase comes after `host-handoff`, when a runtime-host
   generation built from this revision owns the listener and runs its adapter.
2. Add the key to `docker-compose.yml` and deploy that revision.

The same holds for any other change to how the deployer reads the service:
the deploy that carries it is still built by the previous adapter.

## Dependency updates

Dependabot opens one grouped npm pull request a week, plus security updates as they land ([`.github/dependabot.yml`](../.github/dependabot.yml)). Its npm ecosystem rewrites `package.json` and leaves `bun.lock` alone, which the lockfile-integrity rule in [`supply-chain.yml`](../.github/workflows/supply-chain.yml) rejects and `bun install --frozen-lockfile` refuses outright, so [`dependabot-lockfile.yml`](../.github/workflows/dependabot-lockfile.yml) runs `bun install --lockfile-only` on the Dependabot branch and pushes the result as `chore(deps): refresh bun.lock` with the repository `GITHUB_TOKEN`. The commit names `bun.lock` explicitly, so it carries that file and nothing else, and it is authored by the GitHub Actions bot the token belongs to.

It runs on `pull_request_target`, which is what a workflow needs to write anything on a Dependabot pull request: GitHub gives a workflow Dependabot triggered through `pull_request` a read-only `GITHUB_TOKEN`, and `pull_request_target` is the one pull-request event its [restriction list](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-on-actions) omits, barring a pull request whose base branch Dependabot itself created. That event also reads the workflow file from the base branch, so a Dependabot pull request opened before this merged is covered on its next event without being rebased first.

The job runs only for a pull request opened by `dependabot[bot]` from a branch of this repository, and it is the only job here that receives `contents: write`. A branch a person named `dependabot/…` does not reach it, and neither does a fork — the checkout deliberately does not set `allow-unsafe-pr-checkout`, so `actions/checkout` refuses a fork head under this event whatever the job's own condition says. The first step reads the head branch's protection state and fails the job when the branch is protected, before the branch's `package.json` is installed, and the token reaches no step until after that install. The push is an ordinary one from the revision the install read, so Git refuses a branch that a Dependabot force-push has already moved: the run that force-push starts resolves the lockfile again, and a lockfile only ever lands on the `package.json` it was resolved from.

GitHub raises no `synchronize` for a push made with that token, so nothing would inspect the commit the refresh just wrote. The refresh dispatches `supply-chain.yml`, `privacy-publication.yml` and `privacy-tracker-audit.yml` against the branch afterwards; each dispatched run reads the branch head, which is the commit its own check run lands on. Those three workflows accept `workflow_dispatch` for that reason alone, and their pull-request paths are untouched.

A Dependabot pull request opened before this workflow merged still carries older copies of the three gate workflows on its own branch, and a dispatch reads the workflow file from the branch it names, so those dispatches are refused there and the refresh fails. That is deliberate. The lockfile commit stands, and its head is a commit no gate has read; GitHub starts no workflow run of any kind for a push made with that token, so a refresh that reported success there would leave a head whose required checks never started. Comment `@dependabot rebase` before the lockfile commit lands to pull the current workflows onto the branch — Dependabot stops rebasing a pull request once anything else has pushed to it. If the commit has already landed, close and reopen the pull request: `reopened` reaches all three gates on the head as it stands, and the refresh itself finds `bun.lock` already resolved and dispatches nothing.

## Package release

Automatic releases are configured in the project's seat tick panel. They start
at 30 visible changes and a twelve-hour gap by default, from the newest main
revision production has served for six hours without a rollback. Every release
retakes the README pictures. Asking before publication is on until the operator
chooses «Випустити й більше не питати» or turns the checkbox off.

1. Start the release branch at the verified cut. Keep it there; do not merge
   or rebase newer product changes into it. Refresh the bootstrap itself before running it, so older cuts also receive a
   compatible capture driver, verifier and publication hook.

   ```sh
   git fetch --no-tags origin main
   git restore --source=FETCH_HEAD -- scripts/bootstrap-release-tools.ts
   bun scripts/bootstrap-release-tools.ts
   ```

   Limit the release PR's own changes to `CHANGELOG.md`, `package.json`,
   `bun.lock`, `patches/**`, `README.md`, `docs/media/readme/**` and `scripts/**`.
2. Write the changelog from `git log --first-parent <last-release-cut>..<cut>`, including
   closed batch-merged PRs. The annotated tag records the previous release cut
   in `Release-Cut: <full-sha>`; older tags without that field use the tag commit.
   Pick minor for additions/changes, patch for
   fixes/security. Breaking changes require an operator decision. Bump
   `package.json` and open the release PR with a `Release-Cut: <full-cut-sha>`
   line in its body.
3. Build and run `scripts/capture-readme-media.ts` under isolated state through
   `scripts/gate-slot.sh`. Set `LLV_README_EVIDENCE_DIR="$LLV_EVIDENCE_DIR/readme"`
   in the preparation lane to retain the original run record. Commit the eight vectors together with the generated
   `capture-run.json` and `provenance.json`. Regenerate the full set to correct
   any capture metadata. Have the pictures checked visually, then have the
   complete release reviewed.
4. The ordinary merge queue refreshes and merges the reviewed PR. The review
   and publish stages in the successor lane use the clean checkout at that
   exact integrated commit. Both set `LLV_README_EVIDENCE_DIR` to the preparation
   lane’s retained `readme` directory and run
   `bun scripts/release-verify.ts --preflight --cut <full-cut-sha> --tag vX.Y.Z --pr <number>`
   with the version from that commit's `package.json`. Preflight verifies the
   merged PR, current `origin/main`, ancestry from the cut and README provenance.
   Provenance is compared with the capture driver and seed at the merged PR's
   reviewed head; the original production cut remains the changelog boundary.
   It checks the release PR's own delta and verifies that the frozen cut is an
   ancestor of the integrated main commit. A squash may include product PRs
   merged after the cut. The release tag records the cut, so those later PRs
   remain eligible for the next changelog.
5. Obtain the operator's go when the release setting requires it. Recheck
   release blockers and rerun the same preflight immediately before any push.
   Before pushing a tag, dispatch `prepare-npm-inventory.yml` from `main` with
   the exact integrated commit SHA and wait for its run to succeed. That run
   packs the release revision, verifies its packaged revision, and retains the
   path inventory as a workflow artifact. A missing, failed, or mismatched run
   blocks the tag push.
   Follow its action:

   - `create-and-push` permits creating and pushing the annotated `vX.Y.Z` tag
     on the verified commit with messages `Delegatus X.Y.Z` and
     `Release-Cut: <full-cut-sha>`.
   - `push-existing` permits pushing the matching local tag object.
   - `verify-remote` proceeds directly to publication verification.
6. Every `v*` tag starts `publish.yml` and `docker-image.yml`. After immutable
   tag verification, `publish.yml` publishes to npm through OIDC and creates
   a GitHub Release in parallel jobs. The GitHub Release is titled
   `Delegatus X.Y.Z` and uses that version's `CHANGELOG.md` section, including
   its reference links, as its notes. Only that job receives `contents: write`,
   using the repository's `GITHUB_TOKEN`; no additional secret is needed.
   The GitHub Release job downloads the successful exact-SHA workflow artifact
   and attaches its inventory after the release appears. The npm job waits for
   that asset before packing and publishes only after comparing the packed
   paths with it.
   `macos-newcomer.yml` follows successful npm publication through
   [GitHub's workflow_run trigger](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run).
   It installs the exact version from the publisher's immutable receipt,
   including when publication was recovered by a dispatch from main.
7. Run `bun scripts/release-verify.ts --tag vX.Y.Z`. It waits up to 90 minutes
   for npm version/latest/integrity, all three Docker tags with amd64 and arm64
   on the same manifest, and successful macOS installation. It is read-only
   and safe to repeat after an interruption.

### npm prepare archive inventory

The managed release path runs `prepare-npm-inventory.yml` before the tag push.
It checks out the integrated SHA, runs `npm pack`, verifies the packaged
manifest revision, and saves only the tarball's package paths as the inventory.
Its artifact name and inventory filename include that full SHA.

For a manual recovery, run the same pack from a clean checkout of the exact
integrated SHA. Verify the archive's packaged revision before naming the
inventory.

```bash
set -euo pipefail
release_revision="$(git rev-parse HEAD)"
inventory_dir="$(mktemp -d)"
inventory="$inventory_dir/npm-prepare-$release_revision.txt"
package_dir="$inventory_dir/package"
mkdir -p "$package_dir"
npm pack --pack-destination "$package_dir"
mapfile -t tarballs < <(find "$package_dir" -maxdepth 1 -type f -name '*.tgz' -print)
test "${#tarballs[@]}" -eq 1
PREPARE_ARCHIVE="${tarballs[0]}"
tar -xOzf "$PREPARE_ARCHIVE" package/package.json > "$inventory_dir/package.json"
node scripts/package-revision.mjs --verify "$inventory_dir/package.json" "$release_revision"
tar -tzf "$PREPARE_ARCHIVE" > "$inventory"
```

Once the tag's GitHub Release exists, attach the inventory to that release.
Set `RELEASE_TAG` to the verified tag. The normal publisher performs this
upload from the retained workflow artifact; these commands are for recovery.

```bash
gh release upload "$RELEASE_TAG" "$inventory"
```

If the asset does not arrive during the npm job's wait, attach it and dispatch
the workflow with the existing tag. CI accepts only packed paths present in the
prepare inventory, plus one-for-one matches for generated Next filenames
whose build IDs or chunk identifiers changed under `dist/standalone/.next/`.

- `server/chunks/` JavaScript files with numeric webpack IDs.
- `static/chunks/` JavaScript files with a 16-digit lowercase hexadecimal content hash.
- `_buildManifest.js` and `_ssgManifest.js` under `static/<21-character Next build ID>/`.

A path with a `.git` or `workflow-source` component fails even if the prepare
archive contains it. The comparison checks paths. The package inspection still
checks required entries and the packaged release revision.

### Recover a merged release without a tag

`release-version-mismatch` means that main's package version differs from the
latest stable release tag and no live release owns the version bump. The seat
can see it in `seat_tick_settings`. The controller holds new release requests
until the version and tag agree.

If main is ahead, the controller can resume publication from step 4 for the
same version and frozen production cut. When GitHub records a release PR as
merged and the preparation has no local merge receipt, the controller binds
the PR to the preparation's delivery branch, including a completed fix-only
successor that took ownership. It checks the cut in the PR body against the
saved release run and compares both the saved reviewed head and forge-reported
head against one range ending at that PR's integration commit. A squash is
bound to its first parent; a rebase range is bound to the reviewed first-parent
commit count. A watcher receipt for a PR merged outside the engine triggers
this content proof during live handoff and again at publisher admission. The
engine's own merge handoff remains valid. When several merged PRs share the release title,
the controller recovers only the unique PR that matches the preparation, cut
and content. The publish-only review and the usual release checks and approval
still apply. The seat can also resume from step 4 after verifying the merged
PR, frozen cut and integrated commit.

If the evidence cannot be recovered, or the version bump was unintended,
bring a release-metadata correction through the normal review and merge queue
to restore the tagged version on main. If main is behind the latest tag,
reconcile the version on main with the immutable release through the same queue.

Never retag, delete the tag or publish a version again. A failed publish can be
recovered by dispatching `publish.yml` with the existing immutable tag; it skips
an npm version that already exists and also runs the GitHub Release job.
An existing GitHub Release is skipped, so rerunning the tag creates no duplicate.
A missing or empty changelog section fails only the GitHub Release job. Dispatch
from a revision containing this workflow to recover an older tag. Otherwise
release a patch. Automatic releases stay off until enabled, and missing capture
tools hold the lane before it starts. The screenshot driver remains the existing one.

High-severity dependency exceptions require a reason and expiry in
[`security/audit-allowlist.json`](../security/audit-allowlist.json); expired
entries fail the audit gate. The `prepack` script builds the standalone package
for `npm pack` and CI publication. Package-relative tarball paths include
`dist/standalone/server.js`.
