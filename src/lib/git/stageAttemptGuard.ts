import crypto from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import type { ExecPort } from "@/lib/workflows/provision";
import type { ReleaseTagPolicy } from "@/lib/pipelines/releaseTagPolicy";
import { isForgeAppRepository } from "./agentForgeCredentials";
import { FORGE_PUSH_BASE, parseRepository } from "../../../bin/forge-app-token.mjs";

export function stageGitReceiptDirectory(launchId: string): string {
  return statePath("pipeline-git-attempts", crypto.createHash("sha256").update(launchId).digest("hex"));
}

/** Where the work sends its commits: a remote name or URL, null when it
 * publishes nothing, undefined when the caller cannot tell. */
export type CommitDestination = string | null | undefined;

const DESTINATION_FILE = "commit-destination";

/** The lane's destination, recorded at launch beside the attempt's receipts so
 * a runtime host in another process, or after a restart, reads the same one.
 * An unreadable record is unknown, which counts every remote. */
export async function stageCommitDestination(receipt: string): Promise<CommitDestination> {
  try {
    const { destination } = JSON.parse(await fs.readFile(path.join(receipt, DESTINATION_FILE), "utf8"));
    return destination === null || typeof destination === "string" ? destination : undefined;
  } catch { return undefined; }
}

/** One merge batch whose gate passed inside this attempt: the branch it may be
 * pushed to, the main it was built on and its members in commit order. */
export type StageBatchGate = { branch: string; main: string; tip: string; members: { number: number; head: string }[] };

const stageBatchGateFile = (directory: string, tip: string) => path.join(directory, "batches", tip);

/** Written by scripts/merge-batch.ts when a gate passes, or when that same
 * membership is rebuilt on a newer main. The pre-push guard below reads it and
 * recomputes the batch from the remote; the receipt alone admits nothing. */
export function recordStageBatchGate(directory: string, batch: StageBatchGate): void {
  const file = stageBatchGateFile(directory, batch.tip);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const pending = `${file}.${crypto.randomUUID()}`;
  writeFileSync(pending, [`branch ${batch.branch}`, `main ${batch.main}`,
    ...batch.members.map(({ number, head }) => `member ${number} ${head}`)].join("\n") + "\n", { flag: "wx", mode: 0o600 });
  renameSync(pending, file);
}

export function stageBatchGateRecorded(directory: string, tip: string): boolean {
  return existsSync(stageBatchGateFile(directory, tip));
}

// Already installed hooks read this backpointer. Keep it present and make
// its target incapable of naming an owner. Leave the worktree pointer and
// commit receipts in place for missing-binding diagnostics and settlement.
const RETIRED_STAGE_OWNER = "/dev/null";

export async function retireStageGitGuard(launchId: string | null | undefined): Promise<void> {
  if (!launchId) return;
  const directory = stageGitReceiptDirectory(launchId);
  const owner = path.join(directory, "owner");
  try {
    if (await fs.readFile(owner, "utf8") === RETIRED_STAGE_OWNER) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A launch without a receipt directory never prepared a binding.
    try { await fs.access(directory); }
    catch (missing) { if ((missing as NodeJS.ErrnoException).code === "ENOENT") return; throw missing; }
  }
  const pending = path.join(directory, `owner-retiring-${crypto.randomUUID()}`);
  try {
    await fs.writeFile(pending, RETIRED_STAGE_OWNER, { flag: "wx", mode: 0o600 });
    await fs.rename(pending, owner);
  } finally { await fs.rm(pending, { force: true }); }
}

/** A publication repair asks a finished producer for one more turn. Its receipt
 * takes commits again until that repair settles, and only while the worktree
 * still names this launch: a later attempt's binding is never taken back.
 * False means a commit by this launch would be refused or leave no receipt. */
export async function reopenStageGitGuard(launchId: string, worktree: string, exec: ExecPort): Promise<boolean> {
  const directory = stageGitReceiptDirectory(launchId);
  let start: { launchId?: string; worktree?: string };
  try { start = JSON.parse(await fs.readFile(path.join(directory, "start.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  const gitDirectory = await exec("git", ["rev-parse", "--absolute-git-dir"], worktree);
  if (start.launchId !== launchId || start.worktree !== worktree
    || gitDirectory.code !== 0 || !path.isAbsolute(gitDirectory.stdout.trim())) return false;
  const ownerFile = path.join(gitDirectory.stdout.trim(), "delegatus-stage-owner");
  try { if (await fs.readFile(ownerFile, "utf8") !== directory) return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (!await stageGitGuardIsRetired(launchId)) return true;
  const pending = path.join(directory, `owner-reopening-${crypto.randomUUID()}`);
  try {
    await fs.writeFile(pending, ownerFile, { flag: "wx", mode: 0o600 });
    await fs.rename(pending, path.join(directory, "owner"));
  } finally { await fs.rm(pending, { force: true }); }
  return true;
}

export async function stageGitGuardIsRetired(launchId: string): Promise<boolean> {
  try { return await fs.readFile(path.join(stageGitReceiptDirectory(launchId), "owner"), "utf8") === RETIRED_STAGE_OWNER; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** Settings that choose the program, proxy or certificate behind a remote's
 * correct URL. Transfer tuning is left out: it cannot change who answers. */
const TRANSPORT_SETTINGS = "^(core\\.(sshcommand|gitproxy)|http\\..*|remote\\..*\\.proxy)$";
const TRANSFER_TUNING = /^http\.(?:.*\.)?(?:postbuffer|version|lowspeedlimit|lowspeedtime|maxrequests|minsessions|useragent)$/;

/** The transport settings this checkout's own configuration holds, common and
 * worktree files with their includes. The operator's global configuration and
 * the caller's command line are theirs to set. A value can carry a credential,
 * so each setting is known by its digest. */
export async function stageTransportSettings(worktree: string, exec: ExecPort): Promise<{ key: string; digest: string }[]> {
  const read = await exec("git", ["config", "--show-scope", "--null", "--get-regexp", TRANSPORT_SETTINGS], worktree);
  if (read.code === 1) return [];
  if (read.code !== 0) throw new Error("the checkout's Git transport settings cannot be read");
  const fields = read.stdout.split("\0");
  const settings: { key: string; digest: string }[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const entry = fields[index + 1];
    const key = entry.split("\n", 1)[0];
    if (!["local", "worktree"].includes(fields[index]) || TRANSFER_TUNING.test(key)) continue;
    settings.push({ key, digest: crypto.createHash("sha256").update(entry).digest("hex") });
  }
  return settings;
}

/** Rehost the original attempt without claiming or refreshing its start head.
 * The launch id selects the receipt; a worktree's newest owner alone must
 * never grant an older conversation the successor's binding. */
export async function restoreStageGitGuard(launchId: string | null | undefined, worktree: string, exec: ExecPort): Promise<Record<string, string>> {
  if (!launchId) return {};
  const directory = stageGitReceiptDirectory(launchId);
  let start: { launchId?: string; worktree?: string };
  try { start = JSON.parse(await fs.readFile(path.join(directory, "start.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  if (start.launchId !== launchId || start.worktree !== worktree) throw new Error("stage Git rehost binding does not match its launch");
  const gitDirectory = await exec("git", ["rev-parse", "--absolute-git-dir"], worktree);
  if (gitDirectory.code !== 0 || !path.isAbsolute(gitDirectory.stdout.trim())) throw new Error("stage Git rehost cannot read the worktree Git directory");
  const ownerFile = path.join(gitDirectory.stdout.trim(), "delegatus-stage-owner");
  const owner = await fs.readFile(path.join(directory, "owner"), "utf8");
  if (owner === RETIRED_STAGE_OWNER) throw new Error("stage Git rehost binding is retired");
  if (owner !== ownerFile
    || await fs.readFile(ownerFile, "utf8") !== directory) throw new Error("stage Git rehost was superseded by another attempt");
  return { LLV_STAGE_GIT_RECEIPT: directory, LLV_STAGE_GIT_WORKTREE: worktree };
}

export async function prepareStageGitGuard(launchId: string, worktree: string, exec: ExecPort, now: string, assertActivation: () => void | Promise<void>, releasePolicy: ReleaseTagPolicy | null = null, destination?: CommitDestination): Promise<Record<string, string>> {
  const directory = stageGitReceiptDirectory(launchId);
  const gitDirectory = await exec("git", ["rev-parse", "--absolute-git-dir"], worktree);
  if (gitDirectory.code !== 0 || !path.isAbsolute(gitDirectory.stdout.trim())) throw new Error("stage Git guard cannot read the worktree Git directory");
  // A linked worktree owns its own Git directory. Removing it also removes
  // this fence; sibling worktrees and unrelated fixture repositories keep theirs.
  const ownerFile = path.join(gitDirectory.stdout.trim(), "delegatus-stage-owner");
  const readOwner = async () => {
    try { return await fs.readFile(ownerFile, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  };
  // The Git-directory lookup can outlive the activation that authorized this
  // preparation. Never adopt a successor as our expected predecessor.
  await assertActivation();
  const previousOwner = await readOwner();
  const head = await exec("git", ["rev-parse", "HEAD"], worktree);
  if (head.code !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) throw new Error("stage Git guard cannot read the starting head");
  // Settlement reads the remote through this configuration after the agent
  // could edit it; what it held before the agent ran is recorded here. A
  // failed read does not stop the launch: null excuses no setting later.
  const transport = await stageTransportSettings(worktree, exec).then(settings => settings.map(setting => setting.digest), () => null);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  let releaseTag: { head: string; remote: string; branch: string; tag: string; pushRemote: string } | { refused: string } | null = null;
  if (releasePolicy) {
    if ("refused" in releasePolicy) releaseTag = releasePolicy;
    else {
      const manifest = await exec("git", ["--no-replace-objects", "show", `${releasePolicy.head}:package.json`], worktree);
      let version: unknown;
      try { version = JSON.parse(manifest.stdout).version; } catch { /* Refuse an unreadable release version below. */ }
      const repository = parseRepository(releasePolicy.remote);
      const pushRemote = repository && isForgeAppRepository(releasePolicy.remote)
        ? `${FORGE_PUSH_BASE}/${repository}.git` : releasePolicy.remote;
      releaseTag = manifest.code === 0 && typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)
        && releasePolicy.head === head.stdout.trim()
        ? { ...releasePolicy, tag: `v${version}`, pushRemote }
        : { refused: "release tag requires HEAD at the reviewed commit with a stable package version" };
    }
  }
  let start = { launchId, worktree, head: head.stdout.trim(), startedAt: now, commitReceiptVersion: 1, previousOwner, releaseTag, transport };
  try { await fs.writeFile(path.join(directory, "start.json"), JSON.stringify(start), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const prior = JSON.parse(await fs.readFile(path.join(directory, "start.json"), "utf8"));
    if (prior.launchId !== launchId || prior.worktree !== worktree || prior.head !== start.head) throw new Error("stage Git guard starting head changed before dispatch");
    if (JSON.stringify(prior.releaseTag ?? null) !== JSON.stringify(releaseTag)) throw new Error("stage Git guard release binding changed before dispatch");
    start = prior;
  }
  // Plain files let the native hooks run without starting another interpreter.
  await fs.writeFile(path.join(directory, "base"), start.head, { mode: 0o600 });
  await fs.writeFile(path.join(directory, DESTINATION_FILE), JSON.stringify({ destination }), { mode: 0o600 });
  if (start.releaseTag) {
    const binding = start.releaseTag;
    await fs.writeFile(path.join(directory, "release-mode"), "refused" in binding ? binding.refused : "", { mode: 0o600 });
    if (!("refused" in binding)) {
      for (const [key, value] of Object.entries(binding)) {
        if (/[\r\n]/.test(value)) throw new Error("stage Git guard release binding contains a line break");
        await fs.writeFile(path.join(directory, `release-${key}`), value, { mode: 0o600 });
      }
    }
  }
  // Git's lock-file convention supplies exclusive admission and an atomic
  // handoff. A replay can finish its own interrupted claim, never reclaim a
  // worktree another attempt has since taken.
  const lock = ownerFile + ".lock";
  const handle = await fs.open(lock, "wx", 0o600);
  let handedOver = false;
  try {
    // Recheck durable activation under the exclusive claim lock, before any
    // owner mutation. The saved predecessor also fences interrupted replays.
    await assertActivation();
    const current = await readOwner();
    if (current !== directory && current !== (start.previousOwner ?? null)) throw new Error("stage Git guard was superseded by another attempt");
    const binding = path.join(directory, "owner");
    try { await fs.writeFile(binding, ownerFile, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const recorded = await fs.readFile(binding, "utf8");
      if (recorded === RETIRED_STAGE_OWNER) throw new Error("stage Git guard binding is retired");
      if (recorded !== ownerFile) throw new Error("stage Git guard owner does not match the worktree");
    }
    await handle.writeFile(directory);
    await handle.close();
    await fs.rename(lock, ownerFile);
    handedOver = true;
  } finally { await handle.close(); if (!handedOver) await fs.rm(lock, { force: true }); }
  return { LLV_STAGE_GIT_RECEIPT: directory, LLV_STAGE_GIT_WORKTREE: worktree };
}

/** These receipts attest cooperating stage commands, like the author guard.
 * They grant no authority to arbitrary remote commits or later review repair. */
export function stageAttemptGuardScript(): string {
  return `
stage_owner_check() { :; }
stage_release_binding_check() { :; }
stage_binding_refuse() {
  echo "stage Git guard $1 for lane \${2##*/} (hook $hook). For new work, run or retry the stage. If the stage is awaiting a decision, skip-stage accepts an existing head. Do not set LLV_STAGE_GIT_RECEIPT or LLV_STAGE_GIT_WORKTREE by hand." >&2
  exit 1
}
stage_written_marker=
stage_guard_exit() {
  status=$?
  if [ "$status" -ne 0 ] && [ -n "$stage_written_marker" ]; then rm -f "$stage_written_marker"; fi
  return "$status"
}
trap stage_guard_exit EXIT
stage_receipt=\${LLV_STAGE_GIT_RECEIPT:-}
stage_worktree=\${LLV_STAGE_GIT_WORKTREE:-}
if [ -z "$stage_receipt" ] || [ -z "$stage_worktree" ]; then
  # The per-worktree owner survives a lost environment. Diagnose at the hook
  # boundary, before a mutation can silently lose its creation receipt.
  stage_git_dir=$(git rev-parse --absolute-git-dir 2>/dev/null) || stage_git_dir=
  if [ -n "$stage_git_dir" ] && [ -f "$stage_git_dir/delegatus-stage-owner" ]; then
    diagnostic_receipt=$(cat "$stage_git_dir/delegatus-stage-owner") || exit 1
    missing=
    [ -n "$stage_receipt" ] || missing="LLV_STAGE_GIT_RECEIPT"
    [ -n "$stage_worktree" ] || missing="$missing LLV_STAGE_GIT_WORKTREE"
    case "$diagnostic_receipt" in /*)
      { printf '%s\\n' "hook=$hook missing=$missing" > "$diagnostic_receipt/binding-diagnostics"; } 2>/dev/null || : ;;
    esac
    diagnostic_lane=$(git rev-parse --show-toplevel 2>/dev/null) || diagnostic_lane=$(pwd -P)
    stage_binding_refuse "missing binding:$missing" "$diagnostic_lane"
  fi
fi
if [ -n "$stage_receipt" ] || [ -n "$stage_worktree" ]; then
  case "$stage_receipt:$stage_worktree" in /*:/*) ;; *) echo 'Invalid stage Git guard binding' >&2; exit 1 ;; esac
  receipt=$stage_receipt
  lane=$stage_worktree
  scratch=\${TMPDIR:-}
  stage_release_common=
  stage_release_cwd=
lane_git() (
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_PREFIX
  git -C "$lane" "$@"
)
stage_refuse() {
  unproved=\${1:-$(git rev-parse HEAD 2>/dev/null || printf unknown)}
  printf '%s\\n' "stage push refused: commit $unproved was not created in the attempt worktree during this attempt; commit in the lane worktree and let Delegatus publish" > "$receipt/refused"
  cat "$receipt/refused" >&2
  exit 1
}
# The branch, main and members come from the gate receipt. Everything a remote
# or an object can answer is recomputed here: main and every PR head are read
# from origin, and each commit must hold the exact tree Git produces by merging
# that PR head into its parent. The receipt is still a file of the same user,
# so "the gate passed" is attested by it and proved by the hosted checks.
stage_batch_refuse() {
  printf '%s\\n' "stage push refused: commit $new is not a gated merge batch of this attempt: $1" > "$receipt/refused"
  cat "$receipt/refused" >&2
  exit 1
}
# The remote moved or could not be read. That proves nothing against the batch,
# so the push stops without marking the attempt refused.
stage_batch_retry() {
  echo "stage batch push stopped: $1; run land again to rebuild and retry" >&2
  exit 1
}
stage_batch_branch() {
  printf '%s\\n' "$1" | grep -Eqx '(merge-batch|batch)/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}'
}
stage_batch_check() {
  batch_file=$receipt/batches/$new
  [ "$1" = "$lane_url" ] || stage_batch_refuse 'the destination is not the lane repository'
  [ -f "$batch_file" ] || stage_batch_refuse 'no passing gate receipt for this tip; build it with scripts/merge-batch.ts in this stage, pass gate --local, then land'
  batch_branch=$(sed -n 's/^branch //p' "$batch_file")
  batch_main=$(sed -n 's/^main //p' "$batch_file")
  batch_members=$(sed -n 's/^member //p' "$batch_file")
  [ "$remote_ref" = "refs/heads/$batch_branch" ] || stage_batch_refuse 'its gate receipt names another branch'
  stage_batch_branch "$batch_branch" || stage_batch_refuse 'invalid batch branch'
  printf '%s\\n' "$batch_main" | grep -Eqx '[0-9a-f]{40}' || stage_batch_refuse 'its gate receipt is malformed'
  if [ -z "$batch_members" ] || printf '%s\\n' "$batch_members" | grep -Evqx '[1-9][0-9]* [0-9a-f]{40}'; then stage_batch_refuse 'its gate receipt is malformed'; fi
  set -- refs/heads/main
  for number in $(printf '%s\\n' "$batch_members" | cut -d' ' -f1); do set -- "$@" "refs/pull/$number/head"; done
  # A transport can read stdin, which here still holds the other pushed refs.
  batch_remote=$(lane_git ls-remote --refs origin "$@" </dev/null) || stage_batch_retry 'origin cannot be read'
  printf '%s\\n' "$batch_remote" | grep -qxF "$(printf '%s\\t%s' "$batch_main" refs/heads/main)" || stage_batch_retry 'main moved after this tip was built'
  set -- $(git --no-replace-objects rev-list --topo-order --reverse "$batch_main..$new")
  batch_parent=$batch_main
  while read -r number head; do
    printf '%s\\n' "$batch_remote" | grep -qxF "$(printf '%s\\t%s' "$head" "refs/pull/$number/head")" || stage_batch_retry "the head of #$number moved"
    [ "$#" -gt 0 ] || stage_batch_refuse "it has no commit for #$number"
    made=$1
    shift
    [ "$(git --no-replace-objects rev-list --parents -n 1 "$made")" = "$made $batch_parent" ] || stage_batch_refuse 'it is not one commit per member on top of main'
    [ -f "$receipt/commits/$made" ] || stage_batch_refuse "commit $made was not created in this attempt"
    squashed=$(git --no-replace-objects merge-tree --write-tree --name-only --no-messages "$batch_parent" "$head") || stage_batch_refuse "#$number does not merge cleanly at $made"
    [ "$squashed" = "$(git --no-replace-objects rev-parse "$made^{tree}")" ] || stage_batch_refuse "commit $made differs from the reviewed head of #$number"
    batch_parent=$made
  done <<EOF
$batch_members
EOF
  [ "$#" = 0 ] && [ "$batch_parent" = "$new" ] || stage_batch_refuse 'it carries commits outside its members'
}
# The same mailboxes the controller's own publication admits, read in one pass
# over every commit of $1 that the remaining arguments do not already reach.
stage_public_mailboxes() {
  tip=$1
  shift
  newly=$(git --no-replace-objects log --no-use-mailmap --no-show-signature --format='%P%x09%ae%x09%ce%x09%an%x09%cn' "$tip" --not --ignore-missing "$@" --) || return 1
  [ -n "$newly" ] || return 0
  printf '%s\\n' "$newly" | LC_ALL=C awk -F '\\t' '
    function admitted(mailbox, merged) {
      if (mailbox == ("noreply" "@" "github.com")) return merged
      return mailbox ~ /^[^@ "<>]+@users[.]noreply[.]github[.]com$/ || mailbox ~ /^(noreply|no-reply)@([a-z0-9-]+[.])+[a-z0-9-]+$/
    }
    !admitted(tolower($2), 0) || !admitted(tolower($3), $1 ~ / /) || tolower($4 " " $5) ~ /[^ ]@[a-z0-9-]+[.][a-z0-9]/ { unsafe = 1 }
    END { exit unsafe }'
}
stage_tag_refuse() {
  printf '%s\\n' "stage tag push refused: $1" > "$receipt/refused"
  cat "$receipt/refused" >&2
  exit 1
}
stage_release_mode_check() {
  reason=$(cat "$receipt/release-mode") || stage_tag_refuse 'release binding unavailable'
  [ -z "$reason" ] || stage_tag_refuse "$reason"
}
stage_binding_retired() {
  [ "$(cat "$receipt/owner" 2>/dev/null)" = '${RETIRED_STAGE_OWNER}' ]
}
stage_owner_check() {
  # The history guard proved this directory is not a repository yet, so it
  # cannot be the lane this stage owns.
  [ -z "\${unfinished_git_dir:-}" ] || return 0
  # Only lane mutations need the fence. Fetches and unrelated fixture repos
  # retain their repository hooks and ordinary argv/stdin.
  if [ "$hook" = pre-push ] || { [ "$hook" = reference-transaction ] && [ "\${1:-}" = prepared ] && printf '%s\\n' "$input" | grep -Eq ' (HEAD|refs/heads/[^ ]+)$'; }; then
    current_common=$(git rev-parse --path-format=absolute --git-common-dir) || stage_refuse
    owned_common=$(lane_git rev-parse --path-format=absolute --git-common-dir) || stage_refuse
    if [ -n "$stage_release_common" ]; then
      [ "$current_common" = "$stage_release_common" ] && [ "$owned_common" = "$stage_release_common" ] \\
        && [ "$(pwd -P)" = "$stage_release_cwd" ] || stage_tag_refuse 'release worktree repository changed during publication'
    fi
    release_owner=
    if [ "$hook" = pre-push ] && { [ -f "$receipt/release-mode" ] || [ -n "$stage_release_common" ]; }; then release_owner=1; fi
    if [ "$current_common" = "$owned_common" ] && { [ -f "$receipt/owner" ] || [ -n "$release_owner" ]; }; then
      owner_file=$(cat "$receipt/owner") || {
        [ -z "$release_owner" ] || stage_tag_refuse 'release worktree ownership proof unavailable'
        stage_refuse
      }
      [ "$owner_file" != '${RETIRED_STAGE_OWNER}' ] || stage_binding_refuse 'binding is retired' "$lane"
      # Recognize the retired owner sentinel before treating it as a successor.
      [ "$owner_file" != /dev/null ] || stage_binding_refuse 'binding is retired' "$lane"
      if [ -n "$release_owner" ]; then
        owned_gitdir=$(lane_git rev-parse --absolute-git-dir) || stage_tag_refuse 'release worktree repository unavailable'
        [ -z "$stage_release_common" ] || [ "$(pwd -P)" = "$stage_release_cwd" ] || stage_tag_refuse 'release worktree repository changed during publication'
        [ "$owner_file" -ef "$owned_gitdir/delegatus-stage-owner" ] || stage_tag_refuse 'release worktree repository changed during publication'
      fi
      owner=$(cat "$owner_file") || {
        [ -z "$release_owner" ] || stage_tag_refuse 'release worktree ownership proof unavailable'
        owner=
      }
      # The receipt points at the worktree owner file; retirement is written
      # inside that file, so diagnose its contents before successor handling.
      [ "$owner" != '${RETIRED_STAGE_OWNER}' ] || stage_binding_refuse 'binding is retired' "$lane"
      if [ "$owner" != "$receipt" ]; then
        stage_binding_refuse 'a successor owns this worktree' "$lane"
      fi
      [ -z "$release_owner" ] || stage_release_mode_check
    fi
  fi
}
stage_owner_check "$@"
stage_release_binding_check() {
  [ "$hook" = pre-push ] || return 0
  [ -f "$receipt/release-mode" ] || [ -n "$stage_release_common" ] || return 0
  stage_owner_check "$@"
  [ "$current_common" = "$owned_common" ] || return 0
  reviewed=$(cat "$receipt/release-head") || stage_tag_refuse 'reviewed head unavailable'
  remote=$(cat "$receipt/release-remote") || stage_tag_refuse 'delivery remote unavailable'
  branch=$(cat "$receipt/release-branch") || stage_tag_refuse 'delivery branch unavailable'
  published=$(lane_git ls-remote --refs "$remote" "$branch") || stage_tag_refuse 'published release head cannot be verified'
  [ "$published" = "$(printf '%s\\t%s' "$reviewed" "$branch")" ] || stage_tag_refuse 'delivery branch no longer names the published reviewed head'
  stage_owner_check "$@"
  [ "$(lane_git rev-parse HEAD)" = "$reviewed" ] || stage_tag_refuse 'HEAD changed during release publication verification'
  stage_owner_check "$@"
}
# The Git process that runs a hook is its parent. Its PID with its start time
# names one invocation, so a recorded intent cannot outlive it into a later one.
invocation() {
  started=$(cut -d' ' -f22 2>/dev/null < "/proc/$PPID/stat" | tr -dc '0-9') || started=
  [ -n "$started" ] || started=$(ps -o lstart= -p "$PPID" 2>/dev/null | tr -c 'A-Za-z0-9\\n' '_') || started=
  [ -n "$started" ] || return 1
  printf '%s-%s\\n' "$PPID" "$started"
}
if [ "$hook" = reference-transaction ] && process=$(invocation); then
  intent_file=$receipt/intents/$process
  if [ "\${1:-}" = aborted ]; then
    rm -f "$intent_file"
  elif [ -f "$intent_file" ]; then
    intent=$(cat "$intent_file") || intent=
    printf '%s\\n' "$input" | while read -r old new ref; do
      case "$ref" in HEAD|refs/heads/*) ;; *) continue ;; esac
      case "$new" in *[!0-9a-f]*|'') continue ;; esac
      [ "\${#new}" = 40 ] || continue
      made=$(git show -s --no-show-signature --format='%T %P' "$new" 2>/dev/null) || continue
      printf '%s\\n' "$intent" | grep -qxF "$(printf '%s' "\${made% }" | tr ' ' '-')" || continue
      if [ "\${1:-}" = prepared ]; then
        # Do not credit a prepared ref update. The repository hook and this
        # guard's final ownership check can still abort it after this point.
        if stage_binding_retired; then stage_binding_refuse 'binding is retired' "$lane"; fi
      elif [ "\${1:-}" = committed ]; then
        marker="$receipt/commits/$new"
        mkdir -p "$receipt/commits" && : > "$marker" || exit 1
        stage_written_marker="$marker"
      fi
    done || exit 1
    case "\${1:-}" in
      committed|aborted) rm -f "$intent_file" ;;
    esac
  fi
fi
if [ "$hook" = post-commit ] || [ "$hook" = post-merge ] || [ "$hook" = post-applypatch ] || [ "$hook" = post-rewrite ] || [ "$hook" = prepare-commit-msg ]; then
  common=$(git rev-parse --path-format=absolute --git-common-dir) || exit 1
  lane_common=$(lane_git rev-parse --path-format=absolute --git-common-dir) || exit 1
  if [ "$common" = "$lane_common" ]; then
    producer=$(git rev-parse --show-toplevel) || exit 1
    owned=false
    [ "$producer" != "$lane" ] || owned=true
    if [ -n "$scratch" ]; then
      scratch=$(cd "$scratch" && pwd -P) || exit 1
      case "$producer/" in "$scratch/"*) owned=true ;; esac
    fi
    if [ "$owned" = true ] && [ "$hook" = prepare-commit-msg ]; then
      if stage_binding_retired; then stage_binding_refuse 'binding is retired' "$lane"; fi
      # Commit and merge run this before the commit object and the ref update
      # exist, --no-verify included, and the same process later runs the
      # reference-transaction hook above. Record the tree and parents it is
      # about to commit under that process.
      index=\${GIT_INDEX_FILE:-$(git rev-parse --git-path index)}
      if process=$(invocation) && mkdir -p "$receipt/intents" && copy=$(mktemp "$receipt/intents/.index-XXXXXX"); then
        if cp "$index" "$copy" && tree=$(GIT_INDEX_FILE=$copy git write-tree 2>/dev/null); then
          intent=$tree
          if parent=$(git rev-parse -q --verify HEAD); then intent=$intent-$parent; else parent=; fi
          merges=
          subsumed=false
          merge_file=$(git rev-parse --git-path MERGE_HEAD) || merge_file=
          if [ -n "$merge_file" ] && [ -f "$merge_file" ]; then
            while read -r merged; do
              merges=$merges-$merged
              # Keep the origin names this parent carried when it was merged.
              # Settlement checks them against the remote; they prove nothing.
              mkdir -p "$receipt/merged" && git for-each-ref --points-at="$merged" --format='%(refname)' refs/remotes/origin/ > "$receipt/merged/$merged" || exit 1
              [ -z "$parent" ] || ! git merge-base --is-ancestor "$parent" "$merged" 2>/dev/null || subsumed=true
            done < "$merge_file"
          fi
          intent=$intent$merges
          # Without --no-ff Git leaves out a HEAD that one of the merged heads
          # already contains, as in an octopus merge over the lane's own work.
          [ "$subsumed" = false ] || intent=$(printf '%s\\n%s' "$intent" "$tree$merges")
          printf '%s\\n' "$intent" > "$copy" && mv "$copy" "$receipt/intents/$process" 2>/dev/null || :
        fi
        rm -f "$copy"
      fi
    elif [ "$owned" = true ] && ! stage_binding_retired; then
      mkdir -p "$receipt/commits"
      if [ "$hook" = post-rewrite ]; then
        printf '%s\\n' "$input" | while read -r old made rest; do
          case "$made" in *[!0-9a-f]*|'') exit 1 ;; esac
          [ "\${#made}" = 40 ] || exit 1
          : > "$receipt/commits/$made"
        done || exit 1
      elif [ "$hook" = post-merge ]; then
        # Git retains MERGE_HEAD through post-merge only when this invocation
        # created a merge. Fast-forwards to existing merges have no merge state.
        merge_file=$(git rev-parse --git-path MERGE_HEAD) || exit 1
        if [ -f "$merge_file" ] && git rev-parse --verify -q HEAD^2 >/dev/null; then
          made=$(git rev-parse HEAD) || exit 1
          : > "$receipt/commits/$made"
        fi
      else
        made=$(git rev-parse HEAD) || exit 1
        : > "$receipt/commits/$made"
      fi
    fi
  fi
fi
if [ "$hook" = pre-push ]; then
  input=$(cat)
  common=$(git rev-parse --path-format=absolute --git-common-dir) || stage_refuse
  lane_common=$(lane_git rev-parse --path-format=absolute --git-common-dir) || stage_refuse
  lane_url=$(lane_git remote get-url --push origin 2>/dev/null) || lane_url=
  if [ "$common" = "$lane_common" ] || [ "$2" = "$lane_url" ]; then
  lane_head=$(lane_git rev-parse HEAD) || stage_refuse
  base=$(cat "$receipt/base") || stage_refuse
  [ "$common" = "$lane_common" ] || stage_refuse
  if [ -f "$receipt/release-mode" ]; then
    stage_release_common=$common
    stage_release_cwd=$(pwd -P) || stage_tag_refuse 'release worktree repository unavailable'
  fi
  printf '%s\\n' "$input" | while read -r local_ref new remote_ref old; do
    if [ -f "$receipt/release-mode" ]; then
      reason=$(cat "$receipt/release-mode") || stage_tag_refuse 'release binding unavailable'
      [ -z "$reason" ] || stage_tag_refuse "$reason"
      tag=$(cat "$receipt/release-tag") || stage_tag_refuse 'release tag unavailable'
      reviewed=$(cat "$receipt/release-head") || stage_tag_refuse 'reviewed head unavailable'
      remote=$(cat "$receipt/release-remote") || stage_tag_refuse 'delivery remote unavailable'
      push_remote=$(cat "$receipt/release-pushRemote") || stage_tag_refuse 'delivery transport unavailable'
      branch=$(cat "$receipt/release-branch") || stage_tag_refuse 'delivery branch unavailable'
      [ "$remote_ref" = "refs/tags/$tag" ] || stage_tag_refuse 'only the approved release tag ref may be pushed; branch pushes are forbidden'
      [ "$2" = "$remote" ] || [ "$2" = "$push_remote" ] || stage_tag_refuse 'release tag destination differs from the delivery remote'
      case "$new" in *[!0]*) ;; *) stage_tag_refuse 'deleting a release tag is forbidden' ;; esac
      case "$old" in *[!0]*) stage_tag_refuse 'moving or replacing an existing release tag is forbidden' ;; esac
      [ "$local_ref" = "$remote_ref" ] || stage_tag_refuse 'release tag source must be the approved local tag ref'
      [ "$lane_head" = "$reviewed" ] || stage_tag_refuse 'HEAD changed after release review'
      [ "$(lane_git --no-replace-objects cat-file -t "$new")" = tag ] || stage_tag_refuse 'release tag must be annotated'
      target=$(lane_git --no-replace-objects rev-parse "$new^{commit}") || stage_tag_refuse 'release tag commit unavailable'
      header=$(lane_git --no-replace-objects cat-file tag "$new" | sed -n '1,3p') || stage_tag_refuse 'annotated tag unavailable'
      expected=$(printf 'object %s\\ntype commit\\ntag %s' "$target" "$tag")
      [ "$header" = "$expected" ] || stage_tag_refuse 'annotated tag must name the approved release and directly target the reviewed head'
      [ "$(lane_git --no-replace-objects rev-parse "$target^{tree}")" = "$(lane_git --no-replace-objects rev-parse "$reviewed^{tree}")" ] || stage_tag_refuse 'annotated tag must directly target the reviewed head or its identical merged tree'
      stage_release_binding_check "$@"
      main=$(lane_git ls-remote "$remote" refs/heads/main) || stage_tag_refuse 'remote main unavailable'
      main=$(printf '%s' "$main" | awk '$2 == "refs/heads/main" { print $1 }')
      case "$main" in *[!0-9a-f]*|'') stage_tag_refuse 'remote main unavailable' ;; esac
      [ "\${#main}" = 40 ] || stage_tag_refuse 'remote main unavailable'
      lane_git --no-replace-objects merge-base --is-ancestor "$target" "$main" || stage_tag_refuse 'release tag commit is not on remote main; merge the reviewed release PR first'
      stage_release_binding_check "$@"
      continue
    fi
    case "$remote_ref" in refs/tags/*) stage_tag_refuse 'tag publication requires a release-mode deployer stage' ;; esac
    case "$new" in *[!0]*) ;; *) continue ;; esac
    # Direct stage pushes do not pass through the controller publication
    # comparator. Bind every commit introduced by this ref update to the
    # owner identity selected for this running stage, including a pre-upgrade
    # HEAD that has no creation receipt from the current attempt.
    if [ -n "\${LLV_REPOSITORY_PUBLICATION_IDENTITY:-}" ]; then
      expected_author_email=\${GIT_AUTHOR_EMAIL:-}
      expected_committer_email=\${GIT_COMMITTER_EMAIL:-}
      case "$LLV_REPOSITORY_PUBLICATION_IDENTITY" in *'"refusal"'*) stage_refuse 'installation owner identity is unavailable' ;; esac
      active_owner_account=$(gh api user --hostname github.com --jq '"\\(.id)+\\(.login)"') || stage_refuse 'installation owner authentication is unavailable'
      active_owner_domain='users.noreply.github.com'
      active_owner_email="\${active_owner_account}@\${active_owner_domain}"
      [ "$active_owner_email" = "$expected_author_email" ] || stage_refuse 'installation owner account changed after stage launch'
      [ "$expected_committer_email" = "$active_owner_email" ] || stage_refuse 'installation owner committer identity changed after stage launch'
      # Git supplies the actual push URL in $2. A tracking ref can belong
      # to a different fetch URL. Refuse a second rewrite on the read path.
      resolved=$(git ls-remote --get-url -- "$2" 2>/dev/null) || stage_refuse
      [ "$resolved" = "$2" ] || stage_refuse 'push destination could not be verified'
      heads=$(git ls-remote --heads -- "$2" 2>/dev/null </dev/null) || stage_refuse 'push destination history unavailable'
      tips=$(printf '%s\\n' "$heads" | awk 'NF {
        if (length($1) != 40 || $1 ~ /[^0-9a-f]/ || $2 !~ /^refs\\/heads\\//) exit 1
        print $1
      }') || stage_refuse
      case "$old" in *[!0]*) tips="$old $tips" ;; esac
      # Ignore unfetched remote tips only. They prove no local ancestry.
      introduced=$(git --no-replace-objects rev-list "$new" --not "$base" --ignore-missing $tips --) || stage_refuse
      for made in $introduced; do
        [ "$(git --no-replace-objects show -s --no-use-mailmap --format=%ae%n%ce "$made")" = "$expected_author_email
$expected_committer_email" ] || stage_refuse 'unpublished commit identity must match the installation owner noreply address'
      done
      # The attempt's base covers commits of earlier stages, which may carry the
      # Git settings' mailbox from before the account was connected. Whatever
      # this push newly publishes must hold a noreply address.
      stage_public_mailboxes "$new" $tips || stage_refuse 'unpublished commit identity must be a noreply address'
    fi
    batch_ref=false
    case "$remote_ref" in
      refs/heads/merge-batch/*) batch_ref=true ;;
      refs/heads/batch/*) if stage_batch_branch "\${remote_ref#refs/heads/}"; then batch_ref=true; fi ;;
    esac
    if [ "$batch_ref" = true ]; then
      stage_batch_check "$2"
    elif [ -f "$receipt/batches/$new" ]; then
      stage_batch_refuse 'a batch tip may be pushed only to its own merge-batch branch'
    elif [ "$new" != "$lane_head" ]; then
      git merge-base --is-ancestor "$base" "$new" || stage_refuse
      commits=$(git rev-list "$base..$new") || stage_refuse
      count=0
      for made in $commits; do
        count=$((count + 1))
        if [ ! -f "$receipt/commits/$made" ]; then
          # Imported upstream history is checked against the actual delivery
          # remote's base by the controller. A tracking ref only lets the
          # candidate reach that verification; it grants no adoption proof.
          published=$(git for-each-ref --contains="$made" --count=1 --format='%(refname)' refs/remotes/origin/) || stage_refuse "$made"
          [ -n "$published" ] || stage_refuse "$made"
        fi
      done
      [ "$count" -gt 0 ] || stage_refuse
    fi
    mkdir -p "$receipt/pushes"
    # One file per commit forgets an earlier ref. Settlement needs every tip
    # this lane gave a branch, so it never takes one for independent evidence.
    printf '%s %s\\n' "$new" "$remote_ref" >> "$receipt/pushed" || stage_refuse
    pending=$(mktemp "$receipt/pushes/.pending-XXXXXX") || stage_refuse
    printf '%s\\n%s\\n' "$remote_ref" "$2" > "$pending"
    mv "$pending" "$receipt/pushes/$new"
  done || exit 1
  fi
fi
fi
`;
}
