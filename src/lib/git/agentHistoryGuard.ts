import { stageAttemptGuardScript } from "./stageAttemptGuard";
import { stageGitCommandScript } from "./stageGitCommand";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const hooks = ["applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit",
  "prepare-commit-msg", "commit-msg", "post-commit", "pre-rebase", "post-checkout", "post-merge",
  "pre-push", "pre-receive", "update", "proc-receive", "post-receive", "post-update",
  "reference-transaction", "push-to-checkout", "pre-auto-gc", "post-rewrite", "sendemail-validate",
  "fsmonitor-watchman", "p4-changelist", "p4-prepare-changelist", "p4-post-changelist", "p4-pre-submit",
  "post-index-change"];
const roots = new Map<string, string>();
/** An environment as a launch reads it: any variables, none of them required. */
export type AgentEnvironment = Readonly<Record<string, string | undefined>>;
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

// Commit hooks must also work when Git runs on the host outside the launch
// namespace. Use only the shell tools already needed by the guard.
const normalizeAttribution = String.raw`render_attribution() {
  comment_char=$(git config --get core.commentChar 2>/dev/null || printf '#')
  case "$comment_char" in auto|"") comment_char='#' ;; esac
  enabled=0
  if attribution_enabled; then enabled=1; fi
  LC_ALL=C awk -v comment_char="$comment_char" -v managed="$managed_attribution" -v enabled="$enabled" '
  function blank(text) { return text ~ /^[ \t\r]*$/ }
  function machine_trailer(text,    colon, kind, value, name, address, mailbox) {
    if (text ~ /^[ \t]/) return ""
    colon=index(text, ":")
    if (!colon) return ""
    kind=tolower(substr(text, 1, colon-1))
    sub(/[ \t]+$/, "", kind)
    if (kind == "co-authored-by") kind="Co-Authored-By"
    else if (kind == "signed-off-by") kind="Signed-Off-By"
    else return ""
    value=substr(text, colon+1)
    sub(/^[ \t]+/, "", value)
    sub(/[ \t\r]+$/, "", value)
    if (!match(value, /<*[^<> \t]+>*$/)) return ""
    name=substr(value, 1, RSTART-1)
    sub(/[ \t]+$/, "", name)
    if (!name || name ~ /[<>[:cntrl:]]/) return ""
    address=substr(value, RSTART)
    gsub(/^[ \t<]+|>+$/, "", address)
    mailbox=tolower(address)
    if (mailbox ~ /@users\.noreply\.github\.com$/) return ""
    if (mailbox != ("support" "@" "github.com") &&
        mailbox !~ /^(noreply|no-reply)@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z]+$/) return ""
    return kind ": " name " <" address ">"
  }
  function trailer_line(text, generic) {
    return (generic && text ~ /^[A-Za-z0-9][A-Za-z0-9-]*[ \t]*:[ \t]*[^[:space:]]/) ||
      text ~ /^(Refs|Fixes|Closes|Resolves|Reviewed-by|Acked-by|Tested-by|Reported-by|Link)[ \t]*:[ \t]*[^ \t\r]/ ||
      tolower(text) ~ /^(co-authored-by|signed-off-by)[ \t]*:[ \t]*[^<>]+$/ ||
      text ~ /^\(cherry picked from commit [0-9a-f]+\)[ \t]*$/ || machine_trailer(text)
  }
  function trailer_paragraph(start, finish, generic,    i) {
    for (i=start; i<=finish; i++) {
      if (trailer_line(line[i], generic)) continue
      if (line[i] ~ /^[ \t]/ && i>start && (trailer_line(line[i-1]) || line[i-1] ~ /^[ \t]/)) continue
      return 0
    }
    return 1
  }
  {
    line[NR]=$0
    if (!scissors && index($0, comment_char) == 1 && $0 ~ /------------------------ >8 ------------------------/) scissors=NR
  }
  END {
    end=scissors ? scissors-1 : NR
    while (end>0 && (blank(line[end]) || index(line[end], comment_char) == 1)) end--
    first=end
    while (first>1 && !blank(line[first-1])) first--

    # The publication gate accepts any trailer token in the last paragraph.
    # Only fold known trailer paragraphs from separate -m options so a body
    # example with a label and a quoted credit stays in the body.
    footer=first>1 && trailer_paragraph(first,end,1)
    if (footer) {
      while (first>1) {
        previous=first-1
        while (previous>0 && (blank(line[previous]) || index(line[previous], comment_char) == 1)) previous--
        start=previous
        while (start>1 && !blank(line[start-1])) start--
        if (start<=1) break
        if (!trailer_paragraph(start,previous)) break
        first=start
      }
    }

    managed_key=tolower(managed)
    for (i=1; i<=NR+1; i++) {
      if (i == end+1 && end && enabled && managed && !seen[managed_key]) {
        if (!footer) print ""
        print managed
      }
      if (i>NR) break
      if (footer && i>=first && i<=end) {
        if (blank(line[i])) continue
        candidate=line[i]
        continuation=i+1
        while (continuation<=end && line[continuation] ~ /^[ \t]/) {
          continuation_text=line[continuation]
          sub(/^[ \t]+/, "", continuation_text)
          candidate=candidate " " continuation_text
          continuation++
        }
        canonical=machine_trailer(candidate)
        if (canonical) {
          key=tolower(canonical)
          if ((!enabled && key == managed_key) || seen[key]++) { i=continuation-1; continue }
          print (key == managed_key ? managed : canonical)
          i=continuation-1
          continue
        }
        if (candidate ~ /^(Refs|Fixes|Closes|Resolves|Reviewed-by|Acked-by|Tested-by|Reported-by|Link)[ \t]*:/) {
          key=candidate
          sub(/[ \t]*:.*/, "", key)
          value=candidate
          sub(/^[^:]*:[ \t]*/, "", value)
          print key ": " value
          i=continuation-1
          continue
        }
      }
      print line[i]
    }
  }' "$@"
}
normalize_attribution() {
  temporary=$(mktemp "$1.delegatus-XXXXXX") || exit 1
  trap 'rm -f "$temporary"' EXIT
  render_attribution "$1" > "$temporary" || exit 1
  if ! cmp -s "$temporary" "$1"; then cat "$temporary" > "$1" || exit 1; fi
  rm -f "$temporary"
  trap - EXIT
}
attribution_semantics() {
  printf '%s\n' "$1" | LC_ALL=C awk '{
    key=tolower($0); sub(/:.*/, "", key)
    if (key == "co-authored-by") sub(/^[^:]*:/, "co-authored-by:")
    else if (key == "signed-off-by") sub(/^[^:]*:/, "signed-off-by:")
    print
  }'
}
check_attribution() {
  message=$(git show -s --no-show-signature --no-color --no-notes --format=%B "$1") || refuse
  normalized=$(printf '%s\n' "$message" | render_attribution) || refuse
  [ "$(attribution_semantics "$message")" = "$(attribution_semantics "$normalized")" ] || {
    if [ -f "$applying" ]; then
      echo "Delegatus: refusing a patch with noncanonical commit attribution; run git am without --no-verify." >&2
    else
      echo "Delegatus: refusing a commit with noncanonical commit attribution." >&2
    fi
    exit 1
  }
}
`;

/** Read at most one generated body. Foreign files can be arbitrarily large;
 * links and nonregular files never qualify as a cached executable. */
function verifiedHook(target: string, body: Buffer, digest: string): boolean {
  let fd: number | undefined;
  try {
    const entry = fs.lstatSync(target);
    if (!entry.isFile() || entry.size !== body.length
      || (process.platform !== "win32" && (entry.mode & 0o777) !== 0o700)) return false;
    fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size !== body.length || opened.ino !== entry.ino || opened.dev !== entry.dev) return false;
    const bytes = Buffer.alloc(body.length + 1);
    let read = 0;
    while (read < bytes.length) {
      const count = fs.readSync(fd, bytes, read, bytes.length - read, null);
      if (!count) break;
      read += count;
    }
    return read === body.length && crypto.createHash("sha256").update(bytes.subarray(0, read)).digest("hex") === digest;
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Git's transaction hook can refuse an amend even with --no-verify or
 * --reset-author. Scope it to the child environment; preserve repository hooks
 * and config, and refuse branch-history replacements that discard another author.
 * This is a cooperative agent guard, not a sandbox against hostile shell code.
 */
export function agentHistoryGuardEnv(source: AgentEnvironment, name: string, email: string, coauthor?: string,
  policy: { refusal?: string; omitCoauthor?: string; verifyCommitter?: boolean; offGitHub?: boolean; settingFile?: string } = {}): Record<string, string | undefined> {
  let count = Number(source.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(count) || count < 0 || count > 1024) throw new Error("Invalid agent Git environment");
  if (count > 0 && source.GIT_CONFIG_KEY_0 === undefined) throw new Error("Invalid agent Git environment");
  if (count > 0 && source[`GIT_CONFIG_KEY_${count - 1}`] === "core.hooksPath"
    && source[`GIT_CONFIG_VALUE_${count - 1}`] === source.LLV_AGENT_GIT_GUARD_DIR) count--;
  const env: Record<string, string | undefined> = {};
  for (let i = 0; i < count; i++) {
    for (const field of ["KEY", "VALUE"]) {
      const key = `GIT_CONFIG_${field}_${i}`;
      if (source[key] === undefined) throw new Error("Invalid agent Git environment");
      env[key] = source[key];
    }
  }
  const ident = quote(name + " <" + email + ">");
  const refusal = policy.refusal ? `echo ${quote("Delegatus: " + policy.refusal)} >&2; exit 1` : "";
  const committerCheck = policy.verifyCommitter ? `identity=$(git var GIT_COMMITTER_IDENT) || refuse
  [ "\${identity%>*}>" = ${ident} ] || refuse` : "";
  // The author came from Git settings, so nothing this agent commits may reach
  // GitHub. Git passes the address it is about to use, with its rewrites.
  const pushCheck = policy.offGitHub ? `if [ "$hook" = pre-push ]; then
  push_address=$(printf '%s' "\${2:-}" | tr 'A-Z' 'a-z')
  push_host=$(printf '%s' "$push_address" | sed -e 's#^[a-z][a-z0-9+.-]*://##' -e 's#^[^@/]*@##' -e 's#[:/].*$##')
  case "$push_address" in
    *ssh*://*|[!/]*:*) case "$push_address" in
      http://*|https://*|git://*|file://*) ;;
      *) case "$push_host" in ''|-*) ;; *)
        push_alias=$(ssh -G "$push_host" 2>/dev/null </dev/null | sed -n 's/^hostname //p' | tr 'A-Z' 'a-z') || push_alias=
        push_host=\${push_alias:-$push_host} ;;
      esac ;;
    esac ;;
  esac
  case "\${push_host%.}" in github.com|*.github.com)
    echo ${quote("Delegatus: push to GitHub refused. These commits carry the author from the Git settings, and GitHub work needs a GitHub account. Sign in with gh auth login --hostname github.com and start the work again.")} >&2
    exit 1 ;;
  esac
fi` : "";
  const script = `#!/bin/sh
set -eu
refuse() {
  echo "Delegatus: refusing to rewrite a commit whose author is not this configured identity; add a new commit on top instead." >&2
  exit 1
}
check_author() {
  author=$(git show -s --no-show-signature --no-color --no-notes --format='%an%n%ae' "$1") || refuse
  [ "$author" = ${quote(name + "\n" + email)} ] || refuse
}
hook=\${0##*/}
if [ "$hook" = post-rewrite ] || [ "$hook" = reference-transaction ]; then input=$(cat); fi
${pushCheck}
# git init names HEAD through this hook before the directory is a repository, so
# no Git command can answer about it yet. That one update creates no commit and
# replaces none. Anything else, and any directory Git can read, is still checked.
unfinished_git_dir=
if [ "$hook" = reference-transaction ] && [ -d "\${GIT_DIR:-}" ]; then
  case "$input" in
    *"
"*) ;;
    *" ref:refs/"*" HEAD")
      if { [ ! -e "$GIT_DIR/HEAD" ] || [ ! -e "$GIT_DIR/objects" ]; } \\
        && [ ! -e "$GIT_DIR/delegatus-stage-owner" ] && [ ! -e "$GIT_DIR/commondir" ] \\
        && ! git rev-parse --git-dir >/dev/null 2>&1; then unfinished_git_dir=$GIT_DIR; fi ;;
  esac
fi
${stageAttemptGuardScript()}
attribution_enabled() {
  if [ -f ${quote(policy.settingFile ?? "")} ] && awk '/"commitAttribution"[[:space:]]*:/ { in_setting=1 } in_setting && /"value"[[:space:]]*:[[:space:]]*false/ { disabled=1 } in_setting && /}/ { in_setting=0 } END { exit !disabled }' ${quote(policy.settingFile ?? "")}; then return 1; fi
  return 0
}
managed_attribution=${quote(coauthor ?? policy.omitCoauthor ?? "")}
${normalizeAttribution}
stage_final_check() {
  stage_owner_check "$@"
  stage_release_binding_check "$@"
}
if [ "$hook" = prepare-commit-msg ]; then
  # commit exports its effective author, including -C/-c inheritance. The
  # cherry-pick sequencer needs its own source check. --no-verify runs this hook.
  ${refusal}
  identity=$(git var GIT_AUTHOR_IDENT) || refuse
  [ "\${identity%>*}>" = ${ident} ] || refuse
  ${committerCheck}
  if picked=$(git rev-parse --verify -q CHERRY_PICK_HEAD); then check_author "$picked"; fi
  normalize_attribution "$1"
  pending=$(git rev-parse --git-path delegatus-attribution-pending) || refuse
  printf '%s %s\n' "$PPID" "$(git rev-parse --verify HEAD 2>/dev/null || printf unborn)" > "$pending" || refuse
fi
if [ "$hook" = commit-msg ]; then
  normalize_attribution "$1"
  pending=$(git rev-parse --git-path delegatus-attribution-pending) || refuse
  printf '%s %s\n' "$PPID" "$(git rev-parse --verify HEAD 2>/dev/null || printf unborn)" > "$pending" || refuse
fi
if [ "$hook" = applypatch-msg ]; then
  # git am owns this message hook; amend the mailbox message before commit
  # creation. --no-verify skips this hook, so reference-transaction below
  # independently checks the resulting message.
  :
  ${refusal}
  normalize_attribution "$1"
fi
if [ "$hook" = pre-applypatch ]; then
  # am keeps its author in the sequencer's quoted data, rather than exporting
  # it to hooks. Compare those assignments literally; never source the file.
  ${refusal}
  ${committerCheck}
  author_file=$(git rev-parse --git-path rebase-apply/author-script) || refuse
  author_data=$(sed -n '1,2p' "$author_file") || refuse
  [ "$author_data" = ${quote("GIT_AUTHOR_NAME=" + quote(name) + "\nGIT_AUTHOR_EMAIL=" + quote(email))} ] || refuse
fi
if [ "$hook" = reference-transaction ]; then
  if [ "\${1:-}" = prepared ]; then
    hook_parent=$PPID
    printf '%s\\n' "$input" | while read -r old new ref; do
      # Only a repository still being created takes a symbolic value unchecked.
      # Elsewhere it can point a branch at an older tip and drop commits.
      [ -z "$unfinished_git_dir" ] || continue
      case "$ref" in
        refs/heads/*) ;;
        HEAD) git symbolic-ref -q HEAD >/dev/null && continue ;;
        *) continue ;;
      esac
      # A deletion or rename moves names without creating a replacement commit.
      case "$new" in *[!0]*) ;; *) continue ;; esac
      # am skips pre-applypatch with -n/--no-verify, including on continuation.
      # Validate the actual commit before publishing it. Resolve state through
      # Git so linked worktrees use their own sequencer. An abort restores an
      # older tip rather than appending a patch, and must remain available.
      applying=$(git rev-parse --git-path rebase-apply/applying) || refuse
      validate_new=0
      pending=$(git rev-parse --git-path delegatus-attribution-pending) || refuse
      if [ -f "$pending" ]; then
        read -r pending_pid pending_head < "$pending" || refuse
        if [ "$pending_pid" = "$hook_parent" ] && { [ "$pending_head" = "$old" ] || { [ "$pending_head" = unborn ] && [ "\${old#0}" != "$old" ]; }; }; then
          validate_new=1
        fi
      fi
      if [ -f "$applying" ]; then
        check_applied_identity() {
          ${refusal || ":"}
          check_author "$1"
          ${policy.verifyCommitter ? `committer=$(git show -s --no-show-signature --no-color --no-notes --format='%cn%n%ce' "$1") || refuse
          [ "$committer" = ${quote(name + "\n" + email)} ] || refuse` : ""}
          check_attribution "$1"
        }
        parents=$(git show -s --no-show-signature --no-color --no-notes --format=%P "$new") || refuse
        case "$old" in
          *[!0]*) [ "$parents" != "$old" ] || check_applied_identity "$new" ;;
          *) check_applied_identity "$new" ;;
        esac
      else
        if [ "$validate_new" = 1 ]; then check_attribution "$new"; fi
      fi
      if [ "$validate_new" = 1 ]; then rm -f "$pending" || refuse; fi
      case "$old" in *[!0]*) ;; *) continue ;; esac
      git cat-file -e "$old^{commit}" || refuse
      removed=$(git rev-list "$new..$old") || refuse
      for commit in $removed; do
        check_author "$commit"
      done
    done || exit 1
  fi
fi
# Query the original hook configuration without this final environment entry.
# Keep the guarded environment in the forwarded hook and all of its children.
original=\${LLV_AGENT_GIT_ORIGINAL_HOOKS-}
if [ "\${LLV_AGENT_GIT_ORIGINAL_HOOKS+x}" = x ]; then
  original=$(git -c "core.hooksPath=$original" config --path --get core.hooksPath) || exit 1
else
original=$(GIT_CONFIG_COUNT=${count} git config --path --get core.hooksPath) || {
  status=$?
  [ "$status" = 1 ] || exit "$status"
  common=$unfinished_git_dir
  [ -n "$common" ] || common=$(git rev-parse --git-common-dir) || exit 1
  original="$common/hooks"
}
fi
[ -n "$original" ] || { stage_final_check "$@"; exit 0; }
target="$original/$hook"
# A repository may have persisted the launch override, including through a
# symlink or a parent worktree's config. Keep its checked-in hooks reachable.
if [ "$target" -ef "$0" ]; then target=".githooks/$hook"; fi
# A previous launch may have persisted an older generated directory. Its
# digest differs from this launch's directory, and its hook predates the chain
# marker, so forwarding to it would recursively execute that saved hook.
if [ -n "\${LLV_AGENT_GIT_GUARD_DIR:-}" ]; then
  current_guard=$(CDPATH= cd -P "$LLV_AGENT_GIT_GUARD_DIR" 2>/dev/null && pwd -P) || current_guard=
  current_root=\${current_guard%/*/*}
  target_directory=$(CDPATH= cd -P "\${target%/*}" 2>/dev/null && pwd -P) || target_directory=
  resolved_target=$target_directory/\${target##*/}
  case "$resolved_target" in
    "$current_root"/guard-*/????????????????????????/"$hook") target=".githooks/$hook" ;;
  esac
fi
[ -x "$target" ] || { stage_final_check "$@"; exit 0; }
[ ! "$target" -ef "$0" ] || { stage_final_check "$@"; exit 0; }
# A repository wrapper can invoke this guard again. Apply the guard above on
# every entry, but forward to the same repository hook only once per chain.
chain_target=$(CDPATH= cd -P "\${target%/*}" && pwd -P)/$hook
[ "\${LLV_AGENT_GIT_CHAINED_HOOK:-}" != "$chain_target" ] || { stage_final_check "$@"; exit 0; }
export LLV_AGENT_GIT_CHAINED_HOOK="$chain_target"
if [ "$hook" = reference-transaction ] || [ "$hook" = pre-push ] || [ "$hook" = post-rewrite ]; then
  if [ "$hook" = pre-push ] && [ -z "\${LLV_STAGE_GIT_RECEIPT:-}" ]; then exec "$target" "$@"; fi
  printf '%s\\n' "$input" | "$target" "$@"
  # A slow repository hook may outlive custody or the release's publication
  # evidence. Recheck both before the Git process sends the admitted refs.
  stage_final_check "$@"
elif [ "$hook" = prepare-commit-msg ] || [ "$hook" = commit-msg ] || [ "$hook" = applypatch-msg ]; then
  "$target" "$@"
  normalize_attribution "$1"
  stage_final_check "$@"
else
  exec "$target" "$@"
fi
`;
  const body = Buffer.from(script);
  const digest = crypto.createHash("sha256").update(body).digest("hex");
  const hash = crypto.createHash("sha256").update(body).update(stageGitCommandScript()).digest("hex").slice(0, 24);
  // CLI shims enter the host namespace. Only HOME is mounted at the same
  // writable path there; container /tmp is private and /var/tmp is read-only.
  const parent = path.resolve(source.HOME?.trim() || process.env.HOME?.trim() || os.homedir(), ".cache", "delegatus", "agent-git-hooks");
  let root = roots.get(parent);
  // A successor process may inherit a generated directory from its launcher.
  // Only reuse our exact layout and expected digest under this launch's HOME;
  // never repair an arbitrary path supplied as a guard directory.
  const inherited = source.LLV_AGENT_GIT_GUARD_DIR;
  if (!root && inherited && path.basename(inherited) === hash) {
    const candidate = path.dirname(inherited);
    if (path.dirname(candidate) === parent && /^guard-[A-Za-z0-9]+$/.test(path.basename(candidate))) {
      const entry = fs.lstatSync(candidate, { throwIfNoEntry: false });
      const directory = fs.lstatSync(inherited, { throwIfNoEntry: false });
      if (entry?.isDirectory() && directory?.isDirectory()) root = candidate;
    }
  }
  if (!root) {
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    root = fs.mkdtempSync(path.join(parent, "guard-"));
  }
  const rootEntry = fs.lstatSync(root, { throwIfNoEntry: false });
  if (rootEntry && !rootEntry.isDirectory()) throw new Error("Invalid generated Git hook root");
  roots.set(parent, root);
  const directory = path.join(root, hash);
  const existing = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error("Invalid generated Git hook directory");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const hook of hooks) {
    const target = path.join(directory, hook);
    if (verifiedHook(target, body, digest)) continue;
    const pending = target + "." + crypto.randomUUID();
    try {
      fs.writeFileSync(pending, body, { mode: 0o700, flag: "wx" });
      fs.renameSync(pending, target);
    } finally { fs.rmSync(pending, { force: true }); }
    if (existing) console.warn(`Delegatus: repaired generated Git hook ${hook}; expected sha256 ${digest}`);
  }
  const stageBinding = source.LLV_STAGE_GIT_RECEIPT ? {
    LLV_STAGE_GIT_RECEIPT: source.LLV_STAGE_GIT_RECEIPT,
    LLV_STAGE_GIT_WORKTREE: source.LLV_STAGE_GIT_WORKTREE,
  } : {};
  const command: Record<string, string> = {};
  if (source.LLV_STAGE_GIT_RECEIPT && process.platform !== "win32") {
    const shim = Buffer.from(stageGitCommandScript());
    const target = path.join(directory, "git");
    const hash = crypto.createHash("sha256").update(shim).digest("hex");
    if (!verifiedHook(target, shim, hash)) {
      const pending = target + "." + crypto.randomUUID();
      try { fs.writeFileSync(pending, shim, { mode: 0o700, flag: "wx" }); fs.renameSync(pending, target); }
      finally { fs.rmSync(pending, { force: true }); }
    }
    command.PATH = [directory, ...(source.PATH ?? process.env.PATH ?? "").split(path.delimiter)
      .filter(entry => !/[/\\]delegatus[/\\]agent-git-hooks[/\\]guard-[^/\\]+[/\\][^/\\]+$/.test(entry))].join(path.delimiter);
  }
  return { ...env, ...stageBinding, ...command, GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${count}`]: "core.hooksPath",
    [`GIT_CONFIG_VALUE_${count}`]: directory, LLV_AGENT_GIT_GUARD_DIR: directory };
}
