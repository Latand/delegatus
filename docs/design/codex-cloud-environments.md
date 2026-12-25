# Automatic Codex Cloud environments

Cloud stages resolve an environment for the selected Codex subscription account.
The project runtime preference still defaults to local. Enabling Cloud needs no
environment ID. Existing explicit IDs keep their precedence:

1. An account override stored by `codex_cloud_environment`.
2. The legacy project-wide `codexCloudEnvironmentId`.
3. A verified automatic binding for the account, GitHub repository and base ref.

Legacy scalar choices resolve across the canonical project's predecessor keys.
An explicit canonical value wins, including an empty value that clears the
manual choice. Otherwise the first stored value in lexical predecessor-key
order wins. Every project name uses this same precedence without rewriting
the settings file.

`src/lib/projects/codexCloudEnvironments.ts` owns the installation-local SQLite
collection. Settings transfers retain the legacy scalar; automatic bindings and
setup receipts stay local. Reads resolve the canonical project and its alias
predecessors, retaining each binding's original storage key and revision.
Account pages merge indexed predecessor ranges with canonical cursors. Setup
custody and manual choices survive alias registration and process restart.
Manual overrides occupy separate rows and automatic updates use explicit keyed
upserts. Compare-and-set writes return the current override on conflict.

## Provider boundary

`src/lib/pipelines/cloudEnvironmentClient.ts` implements the observed desktop
protocol behind injected authentication, HTTP and WebSocket transports. This is
an undocumented provider interface. It uses the account's native ChatGPT login,
keeps credentials in memory, refuses HTTP redirects, limits JSON responses to
one MiB and owns a 25-second session deadline. Provider bodies never become
persisted failure messages.

Both user and workspace configuration catalogs are read in picker and ordinary
views. Each view follows up to 20 pages of 100 configurations. Repository lookup
uses the desktop's numbered `wham/github/list-repositories` pages, at most 20
pages of 20 repositories, and verifies the result through repository metadata.
An incomplete catalog refuses creation. Repository identity and base ref are
checked even when a configuration supplies a mount path. Display names do not
establish repository ownership. Submission rereads repository metadata and the
base ref before starting a thread, including configurations with a mount path;
a changed configuration stops the requested Cloud stage before model work.

An existing ready configuration is preferred, with private configurations first
and configuration ID breaking ties. A new private configuration contains the
account's repository ID and base ref. Previously verified setup/start scripts
and network policy can supply the project template. Otherwise networking uses
the restricted package-manager preset. Secrets, VPN connections and other
account-specific requirements are excluded.

## Repository setup

Preparation reads the bound ref through the existing GitHub contents reader.
It resolves the commit once, lists its root tree and reads only the immutable
blobs for `Dockerfile`, `package.json`, `.bun-version`, `.node-version`, `.nvmrc`
and `.tool-versions`. Lockfiles need only a presence check. Reads have one
20-second deadline; truncated trees, oversized manifests and symbolic links
refuse preparation with a saved readiness reason. Repository text is never
executed on the preparing machine.

Exact Bun and Node versions come from those declarations, including Docker
image tags, a literal global Bun install, package engines, packageManager and
Volta pins. Ranges supply requirements but cannot select a version. Missing or
conflicting pins refuse readiness instead of installing a floating release.
The generated Linux setup installs into `/usr/local`, verifies exact versions
under `env -i` with the system PATH, then runs the lockfile's frozen install.
Bun uses `--frozen-lockfile`, npm uses `ci`, and pinned pnpm and Yarn use their
respective frozen or immutable mode. No lockfile means no dependency install.
Conflicting lockfile families and unpinned pnpm or Yarn also refuse readiness.

The same setup provisions the rest of a polyglot repository from its root
declarations; each value is checked against an allowlist before it reaches the
script, and every step is verified like the Bun step under `env -i`.

These declarations never take readiness away from a repository whose root setup
(the Bun and Node pins, package manager and root lockfile above) is valid. One
that cannot be used is left out of the script whole and reported as skipped.
Only a repository with nothing else to set up is refused for it. An environment
the operator selected needs the root setup only: a generated script that carries
exactly it stays accepted, and additional steps it lacks are reported as
recommended. A repository without a root setup, for example one that declares
only Python, needs every step it declares. An automatic environment is repaired
to the full script through one approval.

**A step can also fail while it runs**: a nested lockfile no longer matches its
manifest, `uv` is missing from the setup's PATH, a download is blocked. The
environment is pending while its approval runs. When the approval of the full
script fails, the version the provider still has ready is published again if it
carries the current root setup, and the binding's reason names the steps it goes
without. The same holds when the operation does not end inside its ten-minute
window. The operation of such a repair is read once more after its window, so one
that succeeded while the Viewer was down is completed. When the script that
failed was to remove or replace a step, the reason says the approval failed and
which older setup stays in place.

The binding remembers the failed script (`leftOut`), also across a restart and a
renewed sign-in, and does not approve it again. A changed script gets a new
approval, and so does a declaration that was withdrawn and returns. A kind that
cannot be read is assumed to be what the failed script holds: an outage starts no
approval, and a change in a declaration that can be read gets one, even where the
listing of subdirectories is always truncated. The unread kind then keeps what is
in place. Lockfile bodies are never read, so correcting a lockfile alone leaves
the script as it was; selecting the environment, letting it validate and clearing
the selection makes the approval due again.

**The declarations can change while an approval runs.** The operation of the
earlier script is still waited for, and its success is completed. However else it
ends (a failed setup, an operation that cannot be found, a missing GitHub
connection, the end of its window), its receipt is dropped at once and nothing is
remembered against the new script. The ready version is published if it carries
the current root setup, its reason names the steps that wait for their approval,
and the next preparation starts one approval for the new script. The same holds
when the declarations go back to the script already in place: the environment stays
pending until the running approval ends, so making the change again finds that
approval and starts no second one. The receipt of a
completed approval never serves a later one either, also when a renewed sign-in or
a failed read has withdrawn the version it made.

**An approval can also end without a verdict on the script.** It is then postponed
instead of failed: the ready version is published, the reason names the steps and
the cause, and the receipt is kept, so the approval resumes where it stopped.

- An operator's draft, or another hand-written setup in the way, postpones it at
  once. Every later visit looks whether the draft is gone and then resumes.
- A window that ended before the operation started postpones it at once.
- Any other error (a missing GitHub connection, an operation that cannot be found,
  a draft whose replacement is lost too, a refused change, an unconfirmed effect)
  keeps its own reason for the window's first two tries and postpones the approval
  with the third. Tries count on across windows, so visits far apart reach the
  third as well.

The last two resume on the first visit after fifteen minutes: a stage's, or the
background validation a day later. A resumed approval has one try, and a failure
publishes the same version again within that visit. A version that could not be
read back is published on the next visit, two seconds later. When the window was
over by then, that reading gets a window of its own, in which the failed reading is
the first try, so the background worker makes the next visit without a new demand.
A version that stays unreadable keeps the ordinary three tries and the cooldown.

A failed read of the repository's files, or a provider that cannot be reached at
all, says nothing about the approval and never uses up its last try. It is retried
after two seconds, with three tries of its own before the cooldown. The visit after
it publishes the ready version, and the one after that resumes the approval.

A new environment, or one whose root pin changed, has no ready version to return
to. After the full script fails there, the next attempt approves the root setup
alone, under the same three tries and cooldown. That holds too when the setup has
failed while its operation still says `RUNNING`.

What a script sets up is never judged by its checksum or by matching its text.
`readGeneratedSetup` reads the declarations back out of the script and derives
them again, with the checks a repository's own values get. Only when that gives
exactly the same bytes is the script a generated one whose steps count. An edited
script, or one with a recomputed checksum around other commands, is neither
accepted for a selected environment nor used as a source of steps. The script
carries no markers for this. Recognised are the scripts this generator writes
for declarations it accepts, which includes the root-only scripts of earlier
releases. A script whose declaration is no longer accepted does not read back:
an automatic environment's is regenerated through one approval, and a selected
environment's is reported as `setup_script_missing`. The checksum alone still
decides, as before, whether an automatic environment's script may be replaced.
It shows that the text matches its checksum, not who computed it.

**A failed read is not an absent declaration.** The files of the root setup are
read first, and a failure there fails the snapshot, which is retried. A failed,
truncated or malformed read of an additional declaration (a Rust or Python file,
the package directory or its list, the listing of subdirectories) marks its kind
as unavailable. The steps of that kind then come from the script in place: the
one the provider runs now, or during an approval the one being approved. An
outage therefore starts no approval, removes no step and refuses no ready
environment. Malformed means that a listing entry lacks its path, type, mode,
hash or size, that a listing does not say whether it was truncated, or that a
file is not valid Base64 of exactly the listed size. The root listing is checked
the same way: beside a malformed entry every additional kind counts as unread,
and an entry without a path fails the snapshot, because it could be a root file.
When nothing usable was found and a kind is unavailable, the
preparation is retried as `repository_setup_unavailable`.

A ready binding shows this in its `reason`, as `Skipped setup: …` and
`Recommended setup missing from the selected environment: …`, or for an automatic
environment `Additional setup left out after its approval failed: …`,
`Additional setup postponed (<cause>): …` and `Older setup stays in place …`. The project
settings response, `GET /api/projects/cloud-environments` and the
`codex_cloud_environment` tool return it. A binding with nothing to report has
no reason. The settings page does not render it.

The additional declarations are:

- **Rust.** `rust-toolchain.toml` or `rust-toolchain` (channel, `minimal` or
  `default` profile, components, targets) and `.tool-versions` `rust`. A channel
  is `stable`, `X.Y`, `X.Y.Z` or `nightly-YYYY-MM-DD`; undated `beta` and
  `nightly`, a `path` toolchain and conflicting files skip Rust. A root
  `Cargo.toml` with no pin installs `stable`, the one place a floating release
  is accepted. rustup installs into `/usr/local/rustup` and the toolchain's
  binaries are linked into `/usr/local/bin`, so a task needs no rustup home.
  A C linker must already exist.
- **Python.** `.python-version` (one `X.Y` or `X.Y.Z` line) and `.tool-versions`
  `python`, installed with `uv python install` into `/usr/local/share/uv/python`
  and linked as `python`, `python3` and `python3.X`. `uv` is taken from the image.
  Anything inexact, several versions or conflicting files skip Python.
- **The whole declaration counts.** A `.tool-versions` line with fallback
  versions names all of them, so different ones skip that toolchain. A
  Rust file is parsed whole by Bun's TOML parser, so invalid TOML anywhere in it
  skips Rust, as does an unknown key or a value of another shape in
  `[toolchain]`. Each part of a version has at most four digits, so the
  largest accepted script stays far below its persisted limit.
- **Other `.tool-versions` entries** are not read; only bun, nodejs, python and
  rust are. This is deferred, not refused.
- **Lockfiles in subdirectories.** One recursive tree read, only when the root
  has directories, finds lockfiles one or two directories deep (not under
  `node_modules`, `vendor`, `third_party`, build output or fixture directories,
  and not dot directories). Each runs its frozen install in its own directory,
  at most eight; the rest are skipped. Nested Bun and npm need the root Bun or
  Node pin, and pnpm or Yarn need the root `packageManager`; a directory without
  its pin, or with two lockfile families, is skipped.
- **System packages.** `.delegatus/apt-packages` lists Debian package names, one
  per line with `#` comments, at most 32; an invalid or longer list is skipped.
  They install with `apt-get` before
  the toolchains and each is checked with `dpkg-query`. Versions are the
  distribution's; there is no pin.

An additional file that is a symbolic link, a directory or larger than 64 KiB is
skipped and reported too: that is an answer, not a failed read. The same holds
for a lockfile in a subdirectory, and for a root `Cargo.toml` when nothing else
declares Rust; their size does not matter, because they are never read.

A hand-written script is still preserved and
still blocks readiness: an operator-approved custom script mode is deferred.

Matching ready environments are checked for the same generated setup before
they can be reused. Empty setup and intact generated setup are repaired in
place: create a draft, read its base version and revision, PATCH only its
install script, and use the existing approval operation. A lost PATCH reply
is recovered by reading the draft before another write. Expected revisions
protect concurrent edits; start skills, networking and other configuration
fields remain with the provider. The script checksum distinguishes intact
generated setup from operator edits. A hand-written script or an edited
generated script is preserved, and readiness names the required setup steps.
Explicit environment selections remain authoritative and require their owner
to supply missing root setup. Approval failures retain their existing typed reason
and never establish readiness for the script that failed.

An environment's script is read from the reply's `install_script`, or from a
nested `version` or `latest_version` object whose `id` equals the reply's
`version_id`. A version that was never approved and leaves the script null or
out reads as empty, since no setup ever ran there. A script that stays
unreadable on an approved version, or any non-text or oversized value, ends in
`setup_script_unavailable`, whose reason names the part (active or draft) and
the shape the provider sent (absent, null, not text, over 64 KiB), never its
value. One unreadable catalog entry does not hide a later readable one; it
only stops creating another environment beside it.

### What readiness proves

The provider reports a version as ready (`latest_ready_version_id` equals
`version_id`) without saying that its setup ran: a configuration created with
an install script can already read ready before any approval. For a
configuration Delegatus created, readiness therefore needs the receipt to
record an approval operation that reported `SUCCEEDED` for the exact generated
script, followed by a read-back that shows that script on a ready version. A
ready version that carries the script without such a record stays unpublished
until its approval succeeds. A failed approval keeps `approval_failed`; an
approval that never finishes within the window ends as `setup_unverified`, which
says that the pinned toolchain is unproven.

Four stored facts decide this, and none is inferred from another:

| Field | What it proves |
| --- | --- |
| `setup.approval` | The request this release sent: script, draft, draft revision, then the operation that answered it, then `succeeded`. Evidence of a run, and only for its own script and configuration. |
| `setup.provenScriptHash` | The script of the last approval that succeeded on this configuration, kept while `setup.approval` holds a later request or none. The only other evidence of a run. |
| `setup.approvalRequired` | A ready version was seen without that evidence. It is recorded even while an operation runs, and changes nothing but the reason an expired window reports. |
| `retries`, `deadlineAt` | One retry window. It belongs to the row, not to a draft, a script or an operation. |

The script that has to be proven is the one the ready version carries. While
additional steps are left out, postponed or superseded (see "Repository setup"),
that is an earlier script than the one to approve, and its own approval is its
proof. An operation that succeeds after the declarations changed proves the
script it was begun for once a ready version carries that script, and never the
new one. `setup.createDispatched` stays on the receipt and says who created the
configuration. A configuration Delegatus created on which nothing is proven yet
has no version to go back to, so its failed or expired approval publishes nothing.

The receipt belongs to one configuration. When a selection, or its removal, moves
the row to another one, the receipt of a configuration Delegatus created is kept
whole in `setup.setAside` and taken up again when the row returns, with its proof
and its running approval. It proves nothing about the other configuration. A
selection of the created configuration itself leaves its approval running too, and
the approval is waited for once the selection is cleared. A creation whose reply
was lost is recognised by its saved name.

A window opens with the row, with a changed sign-in or choice, when the
configuration is retired, after a cooldown, when a published row stops being
ready, for reading a ready version back after a window that is over, and once for the root setup alone when it takes the place of a full
script whose approval failed beside a ready version. A failed approval, a lost reply, a replaced draft, a changed script and a
version that turns ready all continue the open window.

One rule identifies an approval: the generated script, the draft that carries
it and that draft's revision. `setup.approval` records all three before
`approve/begin` leaves. A request without an answer is sent again with the same
idempotency key, also across a restart. While the ready version can stay in use,
that happens even when another script is due by then: the provider names the
operation it already runs, and the new script waits for it. When the provider
refuses, the ready version is published and the new script gets the next approval.
The key changes when one of the three
changes or when the earlier request was answered. A script changed back to an
earlier one gets its own key too, because its draft has a new revision. An
operation begun for one script is never evidence for another. A draft that
answers 404 is replaced within the same attempt when no operation is recorded;
when its operation succeeded but can no longer be completed, that attempt counts
as one failure and the next one uses a replacement.

Receipts of releases before `setup.approval` stay readable and prove nothing.
Such a release could begin an operation for one script and keep the hash of
another, or send one key for two scripts, and a row it published by the ready
flag looks the same as a proven one. For a configuration Delegatus created, the
upgrade therefore withdraws readiness, drops the recorded operation and runs one
new approval, under a new key and without spending a failure.

A version that reads ready while its script reads null ends in
`setup_script_unavailable`, whether or not Delegatus has seen an approval, and
this is intended. The ready flag does not prove that the setup ran, but neither
does the null prove that the version has no script: the reply can be
withholding an operator's edit. Starting the approval would repair and promote
over a script nobody has read, and its read-back could not show the generated
script either. Preparation therefore writes nothing and retries under the
ordinary budget and cooldown, and goes on to the approval once the script can
be read.

The row schema is strict, so a release from before `setup.approval`,
`setup.approvalRequired`, `setup.provenScriptHash`, `setup.leftOut`,
`setup.setAside` and `setup_unverified` refuses, after a rollback, to read any row that carries one of
them.

Not observable through the provider interface: the setup log, the filesystem a
task receives, the user and `PATH` a task runs with, and whether a task starts
from a container cached before the approved version. An explicit environment
selection and a configuration Delegatus adopted rather than created carry only
the provider's own ready flag, because Delegatus cannot run their approval. A
task-start probe that runs the generated version tests is deferred. A receipt
in which an older release repaired a changed script no longer says that
Delegatus created the configuration, so it reads as adopted.

### Preparation callers

`prepareCloudEnvironment` in `src/lib/projects/codexCloudEnvironments.ts` is the
only production caller of backend `create`, `draft`, `configureDraft`, `begin`
and `complete`. The last two implement `approve/begin` and `approve/complete`.
Production preparation enters through `CloudEnvironmentController.visit`
using its `prepare` port, or `createHostedCloudStageClient.prepareEnvironment`.
The controller also opens the backend for read-only repository discovery.
Publication checks consume prepared bindings and never prepare environments.

Direct test callers are `codexCloudEnvironments.fixture.ts`,
`cloudEnvironmentRestart.fixture.ts`, `cloudEnvironmentController.test.ts`,
`codexCloudEnvironments.test.ts`, `codexCloudEnvironments.recovery.test.ts` and
`codexCloudEnvironments.status.test.ts`. The lifecycle, setup and approval tests use
the shared fixtures. Their repository snapshots and provider transports are
injected; they make no live GitHub or Cloud requests.

## Approval recovery

Creation persists intent before its POST, then checkpoints the configuration,
draft, draft revision and approval-operation identifiers. Approval initiation
reuses the saved idempotency key. Completion follows a successful operation and
is followed by a configuration readiness check. Runtime setup failure remains
decisive even when the operation still says RUNNING. A missing GitHub connector
therefore reports `github_connector_not_configured` explicitly.

A received HTTP 401 or 403 rejection releases only the refused creation or
draft dispatch marker, so preparation can retry after access returns. The
rejection survives process restarts through the existing retry and cooldown
checkpoints. If a peer advances the row revision, the refusal clears its marker
against the latest matching setup receipt under the keyed write lease. A newer
receipt is preserved. Failures of later reads never release an earlier
mutation's marker.

After a lost creation reply, recovery searches verified catalog metadata for
the saved creation intent. It refuses another creation if the outcome remains
uncertain. Draft recovery rereads the saved configuration; approval recovery
reuses its operation or idempotency key. The optional legacy setup reader imports
only recovery identifiers for an account-verified configuration and never writes
to the source directory. A changed authenticated principal retires its old setup
receipt before discovery under the new login. A changed repository or ref on an
automatic configuration retires that configuration's receipts before discovering
or creating a replacement. An explicit manual mismatch remains authoritative.

## Scheduling and execution

The serving release starts one background preparation worker after controller
admission and stops it on demotion. It consumes the completed project catalog,
walks a project/account cursor and dispatches one account at a time. The cursor
is persisted after a pass that reached the provider, so a restarted release
continues from there; a pass that had nothing due writes nothing.
Catalog sorting is refreshed when that catalog changes; account membership is
sampled every 30 seconds. Each scheduling pass considers at most eight project
positions. Preparation failures retry after two and four seconds; three failures
or a setup deadline enter a persisted 15-minute cooldown. Each reconciliation
window has a ten-minute deadline and a three-failure budget. A binding that
ended a window unavailable is terminal for the background worker: time alone
never retries it. After its cooldown, a trigger opens another bounded window
that reuses all setup receipts and the original creation intent. The triggers
are a pipeline stage that asks for that project/account environment, an
operator's environment choice, changed account credential metadata, and the
first look of a newly started release. A trigger that arrives inside the
cooldown stays outstanding and is served once when the cooldown ends. The
first look of a new release spends a single attempt, since releases start
several times a day; the other triggers open a full window. Stage
admission itself still prepares its binding under the same cooldown.

The worker prepares only the repository's default branch, so one binding
decides whether a pair is due: the unresolved-ref binding while the
default-branch lookup is failing, otherwise the default branch's own binding.
Bindings of other refs belong to the stages that prepared them and never make
the pair due. The default branch of each pair is remembered from the last
successful lookup and stored beside the cursor; a pair with no remembered
branch and no recorded failure owes one lookup. A failed lookup has the same
budget as a preparation: a ten-minute window of three failures, two and four
seconds apart, then the cooldown. A changed sign-in or choice opens a new
window, so the pair stays due until its binding is revalidated or that budget
is spent. Pending approval is
scheduled two seconds later. A confirmed terminal FAILED approval clears its
active operation receipt and advances a persisted approval-attempt counter. The
next permitted attempt uses a fresh idempotency key with the same configuration,
and with the same draft while that draft exists; a lost initiation reply reuses that attempt's key. Terminal failures
consume the same three-failure budget and cooldown across restarts. A failed
runtime observation with a running or uncertain operation keeps its receipt.
A confirmed terminal failure retires its operation even if runtime status is
missing, malformed or unavailable. Available matching runtime diagnostics can
refine the failure reason; operation identity and caller authority remain required.
Ready bindings are due for background validation
after 24 hours. Stage admission validates its selected binding again.

When a whole walk finds nothing due the worker goes quiet. Every 30 seconds it
compares the project list, the accounts' credential metadata and the bindings
revision with what the walk saw (a change of project or account during a walk
starts that walk's count again), and it walks again when one of them changed,
when the earliest binding timer arrives, when a trigger names a pair, or after
ten minutes (for a changed remote, account pool or legacy project choice).

Network work runs outside storage leases. Every effect rechecks the caller's
selection, account credential-file version, project remote and account eligibility.
Only the current release can write live state. Late mutation replies retain
custody receipts without activating a superseded binding. Principal hashes and
setup receipts stay out of the public readiness projection.

The pipeline selects account/environment pairs, checkpoints the pair before
submission and supplies the principal fingerprint to the hosted client. A
different subscription principal cannot start a thread or turn. A failed Codex
Cloud preparation or connect stops a Cloud-required stage with its reason. Local execution requires an explicit runtime override. Ambiguous
turn submissions retain remote custody. Known tasks retain their frozen account
and environment when later settings change. Publication checks use the frozen
task receipt or the selected account's prepared binding; hooks create no
environments.

## Read and manual override surfaces

`GET /api/projects/cloud-environments` returns a bounded saved-state page without
provider requests. `POST` sets or clears an account override using
`expectedRevision`. The MCP `codex_cloud_environment` tool uses these handlers;
reads accept `after` and `limit`, and writes require `clientRequestId` for durable
receipt replay. The response includes the override revision needed for a later
write. Setting an ID schedules validation and initially reports discovering.

`expectedRevision` is the override row's revision, shown as `overrideRevision`
on every read row and 0 until an override exists. It is never the `revision` of
an automatic binding, which each preparation advances. A refused write answers
`conflict` with the current `overrideRevision` (also when no override row
exists yet) and a `reason` naming this rule. The preparation that runs under an
override copies its outcome onto the override row without moving the row's
revision: `ready` with `validatedAt`, or `unavailable` with the automatic
row's code, reason and retries. A row still discovering past its `deadlineAt`
reads `unavailable` with `setup_deadline_exceeded`; it never stays discovering.

Workspace checks and operator/designated-project-seat authority run on the
server. Actor attribution comes from the request capability. The MCP binding
also rechecks mutation authority before dispatch and receipt replay. Other
project-settings writes retain their operator gate.

The settings response includes saved account readiness for a separate frontend
lane. This change adds no UI. The backend neither authorizes third-party GitHub
connections nor deletes remote environments. A missing prerequisite remains
visible in saved readiness and the pipeline's failure reason.

## Verification

The Cloud transport fixtures remap all provider HTTP to an owned loopback server
and use its WebSocket listener. They never authenticate against the real service.
Coverage includes empty-ID pipeline execution, creation/approval, account
separation, manual precedence, pagination, redaction, interrupted setup across
real process restarts, persisted deadlines, release demotion and SDK MCP calls
through the actual server, tool service, binding, HTTP route and SQLite store.

A configuration's ready version does not establish that a new deferred runtime
has connected to the environment registry. The stage client waits for a confirmed
`environment_offline` connect refusal within its startup retry budget. An
exhausted connect or another registry 409 records `unavailable` against that exact
binding revision, with `environment_offline` or `environment_connect_failed`.
A configuration that disappears after preparation records `environment_missing`.
These outcomes keep their reason across process restarts and never leave the
failed binding ready. See [the runtime contract](cloud-stage-runtime.md#deferred-registry-connect-and-execution-identity).
