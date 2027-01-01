import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { promisify } from "node:util";
import { attemptTempRemaining, checkAttemptTempDeadline, sweepMonotonicNow } from "./attemptTempDeadline";
import { AttemptTempBudgetDeferred, attemptTempFailureDetail, namespaceHeld } from "./attemptTempDiagnostics";
import { ATTEMPT_BINDING } from "./attemptTempPaths";

const exec = promisify(execFile);
const REPLY_LIMIT = 4 * 1024 * 1024;
export const run = async (command: string, args: string[], timeout = 15_000) => {
  checkAttemptTempDeadline();
  try {
    const result = await exec(command, args, { timeout: Math.max(1, Math.floor(attemptTempRemaining(timeout))),
      killSignal: "SIGKILL", maxBuffer: REPLY_LIMIT, encoding: "utf8" });
    if (attemptTempRemaining() <= 0) throw Object.assign(new AttemptTempBudgetDeferred("tick deadline exhausted; retry next tick"),
      { stdout: result.stdout });
    return result;
  } catch (error) {
    const stopped = error as { killed?: boolean; signal?: string; code?: unknown };
    if (attemptTempRemaining() <= 0 && !(error instanceof AttemptTempBudgetDeferred)
      && (stopped.killed && stopped.signal === "SIGKILL" && stopped.code == null))
      throw Object.assign(new AttemptTempBudgetDeferred("tick deadline exhausted; retry next tick"),
        { cause: error, stdout: (error as { stdout?: unknown }).stdout });
    throw error;
  }
};

/** The cleanup container cannot run at all: no docker, no installed utility
 * image, or a refusal by the daemon or the image before the script started.
 * Retrying does not help; the sweep holds the root for the operator. */
export const PRIVILEGED_CLEANUP_UNAVAILABLE = "privileged cleanup unavailable";
export const cleanupUnavailable = (detail: string) => new Error(`${PRIVILEGED_CLEANUP_UNAVAILABLE}: ${detail}`);
export const privilegedCleanupUnavailable = (error: unknown) => String((error as Error)?.message ?? error).includes(PRIVILEGED_CLEANUP_UNAVAILABLE);

const utilityImages = ["busybox:*", "alpine:*", "debian:*", "ubuntu:*", "postgres:*", "redis:*"];
export async function attemptTempUtilityImage(remaining?: () => number): Promise<string> {
  if (process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE) return process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE;
  for (const pattern of utilityImages) {
    const found = (await run("docker", ["image", "ls", "--filter", `reference=${pattern}`, "--format", "{{.ID}}"], remaining?.())).stdout.trim().split(/\s+/)[0];
    if (found) return found;
  }
  throw new Error("no installed container cleanup utility image");
}

export type CleanupOperation = "inspect" | "remove" | "measure" | "evidence" | "snapshot";
/** Freshness of data only the namespace can read: nothing in it changed at or
 * after `cutoffMs`. `git` also holds every Git marker, as the Cleaner's own
 * walk does for what this user can read. */
export type NamespaceIdle = { cutoffMs: number; git: boolean };
export const NAMESPACE_DIRECTORY_LIMIT = 100_000;
const MARKER_LIMIT = 10_000;
const MARKERS = `'(' -name .delegatus-keep -o -path '*/worktrees/*/gitdir' -o -name .git ')'`;
const quoted = (script: string) => `'${script.replaceAll("'", "'\\''")}'`;

// A proof passes only when its own output accounts for every entry `find`
// named. BusyBox reports the last batch of `-exec … {} +` alone, so an exit
// status proves nothing about the earlier ones.
const FUNCTIONS = `
refuse() { echo "DELEGATUS_HOLD:$1" >&2; exit 75; }
count() {
  { find "$@" -print0; echo $? > /tmp/status; } | tr -dc '\\000' | wc -c > /tmp/count
  read status < /tmp/status; read total < /tmp/count; test "$status" = 0 || refuse namespace_proof_failed
}
accounted() { wc -l < "$1" > /tmp/lines; read seen < /tmp/lines; test "$seen" -eq "$total" || refuse namespace_proof_failed; }
passed() { if test -s /tmp/held; then read held < /tmp/held; refuse "$held"; fi; accounted /tmp/passed; }
same() { test "$(stat -c %d:%i /attempt)" = "$identity" || refuse root_identity_changed; }
mounts() {
  awk -v root="$survey/" 'index($5, root)==1{found=1} END{exit found ? 3 : 0}' /proc/self/mountinfo
  case $? in 0) ;; 3) refuse mount_boundary ;; *) refuse namespace_proof_failed ;; esac
}
survey() {
  count /attempt -xdev -type d
  test "$total" -le ${NAMESPACE_DIRECTORY_LIMIT} || refuse namespace_directory_limit
  find /attempt -xdev -type d -exec stat -c '%d:%i:%f:%y:%z' {} + > /tmp/directories
  accounted /tmp/directories
  LC_ALL=C sort /tmp/directories > /tmp/sorted && sha256sum /tmp/sorted > /tmp/digest || refuse namespace_proof_failed
  read digest rest < /tmp/digest
}
unlinked() { for file do if test -e "/attempt/$file" || test -L "/attempt/$file"; then refuse linked_evidence_hold; fi; done; }
`;
// Same bounded classifier the host applies to what it can read. find supplies
// file names as argv, so whitespace and newlines stay literal.
const CLASSIFIER = `
  hold() { echo "$1" >> /tmp/held; printf 'at %s\\n' "\${file#/attempt/}" >&2; exit 0; }
  for file do
    test "\${file##*/}" != .delegatus-keep || hold keep_marker
    test -f "$file" && test ! -L "$file" || hold git_boundary
    size=$(stat -c %s "$file") || hold namespace_proof_failed
    if test "\${file##*/}" = .git && test "$size" = 0 && printf '%s\\n' "\${file%/*}" | grep -Eq '/sdists-v[0-9]+(/|$)'; then
      echo . >> /tmp/passed; continue
    fi
    if test "$STRICT" = 1 && test "\${file##*/}" = .git; then hold git_boundary; fi
    test "$size" -le 4096 || hold git_boundary
    value=$(cat "$file") || hold namespace_proof_failed
    case "$file" in */worktrees/*/gitdir) target=$value;;
      *) case "$value" in "gitdir: "*) target=\${value#gitdir: };; *) hold git_boundary;; esac;; esac
    case "$target" in "$ORIGINAL"/*) target=/attempt\${target#"$ORIGINAL"};;
      /*) ;; *) target=\${file%/*}/$target;; esac
    case "$target" in /attempt/*) ;; *) hold git_boundary;; esac
    test -e "$target" || hold git_boundary
    target=$(readlink -f "$target") || hold git_boundary
    case "$target" in /attempt/*) ;; *) hold git_boundary;; esac
    echo . >> /tmp/passed
  done`;
const REPOSITORY = `
  for file do
    for name in HEAD config refs; do
      if test -e "\${file%/*}/$name" || test -L "\${file%/*}/$name"; then
        echo git_boundary >> /tmp/held; printf 'at %s\\n' "\${file#/attempt/}" >&2; exit 0
      fi
    done
    echo . >> /tmp/passed
  done`;
const markersProof = (git: boolean) => `
  count /attempt -xdev ${MARKERS}
  test "$total" -le ${MARKER_LIMIT} || refuse protection_marker_limit
  : > /tmp/held; : > /tmp/passed
  find /attempt -xdev ${MARKERS} -exec /bin/sh -c ${quoted(CLASSIFIER)} sh {} +
  passed` + (git ? `
  count /attempt -xdev -name objects
  : > /tmp/passed
  find /attempt -xdev -name objects -exec /bin/sh -c ${quoted(REPOSITORY)} sh {} +
  passed` : "");
const idleProof = (cutoffMs: number) => {
  const cutoff = Math.floor(cutoffMs / 1000);
  return `
  count /attempt -xdev -mindepth 1
  find /attempt -xdev -mindepth 1 -exec stat -c '%Y %Z %h %F' {} + | awk '{n++}
    $1>=${cutoff} || $2>=${cutoff} && ($4=="directory" || $3==1 && $4=="regular"){recent=1}
    END{printf "%d %d\\n", n, recent}' > /tmp/idle
  read seen recent < /tmp/idle
  test "$seen" -eq "$total" || refuse namespace_proof_failed
  test "$recent" = 0 || refuse recently_touched`;
};

export function cleanupScript(operation: CleanupOperation, proof: { idle?: NamespaceIdle; digest?: string; noEvidence?: boolean }): string {
  const tree = (proof.digest ? `
  survey; test "$digest" = '${proof.digest}' || refuse protection_changed` : "") + (proof.noEvidence ? `
  unlinked "$@"` : "") + markersProof(!!proof.idle?.git) + (proof.idle ? idleProof(proof.idle.cutoffMs) : "");
  // The host answers each READY after it repeated its own proofs. Only the
  // word it sends then reaches the deletion. That leaves the creation binding
  // to the host's own last step: a deletion cut short keeps its proof.
  const body = operation === "snapshot" ? 'same; mounts; survey; printf "%s\\n" "$digest"'
    : operation === "measure" ? "same; mounts; du -skx /attempt"
    : operation === "evidence" ? 'same; mounts; unlinked "$@"'
    : operation === "inspect" ? `same; mounts${tree}`
    : `prove() {
  same; mounts${tree}
}
while read -r step; do case "$step" in
  prove) prove "$@"; echo DELEGATUS_READY ;;
  remove)
    echo DELEGATUS_REMOVAL_STARTED
    find /attempt -xdev -depth -mindepth 1 ! -path /attempt/${ATTEMPT_BINDING} -delete; status=$?
    times > /tmp/usage
    awk 'NR==2{for(i=1;i<=2;i++){split($i,t,"m");c+=t[1]*60+t[2]}}END{printf "DELEGATUS_RM_CPU:%.3f\\n",c}' /tmp/usage
    exit "$status" ;;
  *) exit 75 ;;
esac; done
refuse handoff_ended`;
  return `${FUNCTIONS}
survey=$1; identity=$2; shift 2
read -r ORIGINAL || exit 75
export ORIGINAL; STRICT=${proof.idle?.git ? 1 : 0}; export STRICT
echo DELEGATUS_BEGIN
${body}
`;
}

/** Cleanup containers of this process, by the ID the engine gave them. Their
 * own mount is no reference to the tree they were started for. */
const owned = new Set<string>();
export const ownedCleanupContainer = (id: string) => owned.has(id);
const LABEL = "dev.live-log-viewer.attempt-cleanup";
const absent = (error: unknown) => /no such container|removal of container \S+ is already in progress/i.test(attemptTempFailureDetail(error));

/** A lost create reply can leave a container that never started. Its nonce
 * label proves it is this call's own; a name proves nothing. */
async function abandonedContainer(nonce: string, timeout: number) {
  try {
    const ids = (await run("docker", ["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${LABEL}=${nonce}`], timeout)).stdout.trim().split(/\s+/).filter(Boolean);
    if (ids.length === 1 && /^[a-f0-9]{64}$/.test(ids[0]!)) await run("docker", ["rm", "--force", ids[0]!], timeout);
  } catch { /* It never starts, and holds no data of its own. */ }
}

export type CleanupRequest = {
  directory: string; original: string; identity: string; operation: CleanupOperation; image: string;
  script: string; linked: readonly string[]; remaining: () => number;
  /** Repeats the caller's awaited proofs once the container is up. */
  authorize?: () => Promise<void>;
  /** The last, synchronous word after every proof. A throw refuses. */
  dispatch?: () => Promise<() => void>;
  /** The deletion command left for the container; its effect is not yet known. */
  mutationStarted?: () => void;
};

/** Runs one cleanup script in a container of the installed engine. A removal
 * reaches its deletion only through a handoff: the container starts, proves the
 * tree and waits; the caller proves its own side again; both repeat once, and
 * only then does the caller send the word. An engine that is slow to start
 * therefore spends no authority. */
export async function runCleanupContainer(request: CleanupRequest): Promise<string> {
  const { directory, operation, remaining } = request, removal = operation === "remove";
  if (/[,\n]/.test(directory) || /\n/.test(request.original)) throw cleanupUnavailable("invalid container cleanup input");
  const cleanupReserveMs = 1000;
  if (remaining() <= cleanupReserveMs + 250) throw new AttemptTempBudgetDeferred("tick deadline leaves no bounded namespace cleanup window");
  // The daemon can start work after its client was killed. Translate the
  // remaining monotonic window to the Linux boot clock shared by the mount
  // namespace, then sample that clock again inside the container. Reserve the
  // timeout kill grace and the coarse /proc/uptime sampling interval too.
  const uptime = Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000;
  if (!Number.isFinite(uptime)) throw new Error("namespace boot clock unavailable");
  const cutoff = Math.floor(uptime + remaining() - cleanupReserveMs - 250);
  const clientCutoff = sweepMonotonicNow() + Math.max(1, remaining() - cleanupReserveMs);
  const deadlineScript = 'cutoff=$1; shift; '
    + `seconds=$(awk -v cutoff="$cutoff" '{ ms=cutoff-$1*1000; if(ms<=0) exit 75; printf "%.3f", ms/1000 }' /proc/uptime) `
    + '|| { echo DELEGATUS_DEADLINE_EXHAUSTED >&2; exit 75; }; '
    + 'exec timeout -k 0.2s "$seconds" /bin/sh "$@"';
  // Only this owned tree is mounted. A removal gets it twice: writable without
  // the mounts below it, and read-only with them, so that a mount only the
  // daemon can see refuses instead of being emptied. No pull, network, socket,
  // privileged mode or host namespace is granted. Reading needs no more than
  // the right to traverse; the rights to change stay with the remover.
  const nonce = randomUUID(), bind = `type=bind,source=${directory},target=`;
  const create = ["create", "--rm", "--interactive", "--name", `delegatus-attempt-${nonce}`, "--label", `${LABEL}=${nonce}`,
    "--pull=never", "--network=none", "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
    "--cap-drop=ALL", ...(removal ? ["--cap-add=DAC_OVERRIDE", "--cap-add=FOWNER"] : ["--cap-add=DAC_READ_SEARCH"]),
    "--security-opt=no-new-privileges", "--pids-limit=32", "--memory=128m", "--cpus=1", "--user=0",
    ...(removal ? ["--mount", `${bind}/attempt,bind-recursive=disabled`, "--mount", `${bind}/survey,readonly`] : ["--mount", `${bind}/attempt,readonly`]),
    "--entrypoint", "/bin/sh", request.image, "-c", deadlineScript, "sh", String(cutoff), "-c", request.script, "sh",
    removal ? "/survey" : "/attempt", request.identity, ...request.linked];
  let id: string;
  try {
    let created: { stdout: string };
    try { created = await run("docker", create, Math.max(1, remaining() - cleanupReserveMs)); }
    catch (error) {
      // Engines before 25 spell the same option differently.
      if (!removal || !/(?:unexpected key|unknown option|invalid field)\W+bind-recursive/i.test(attemptTempFailureDetail(error) + String((error as { stderr?: unknown }).stderr ?? ""))) throw error;
      created = await run("docker", create.map(arg => arg.replace(",bind-recursive=disabled", ",bind-nonrecursive=true")), Math.max(1, remaining() - cleanupReserveMs));
    }
    id = created.stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("container engine returned no container ID");
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== "ENOENT" && typeof code !== "number") await abandonedContainer(nonce, Math.min(750, Math.max(1, attemptTempRemaining(750))));
    if (error instanceof AttemptTempBudgetDeferred) throw error;
    if ((error as { killed?: boolean }).killed) throw Object.assign(new AttemptTempBudgetDeferred("namespace tick deadline exhausted; retry next tick"), { cause: error });
    throw cleanupUnavailable(attemptTempFailureDetail(error));
  }
  owned.add(id);
  let stdout = "", stderr = "", ended: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | undefined;
  let sent = false, refusal: unknown, wake = () => {};
  try {
    // The client names only the ID, and the original path arrives on stdin, so
    // that no process of this cleanup looks like a user of the tree.
    const child = spawn("docker", ["start", "--attach", "--interactive", id], { stdio: ["pipe", "pipe", "pipe"] });
    const keep = (text: string, chunk: string) => text.length > REPLY_LIMIT ? text : text + chunk;
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout = keep(stdout, chunk); wake(); });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = keep(stderr, chunk); });
    child.stdin.on("error", () => { /* The container ended first; its exit says why. */ });
    child.on("error", error => { ended ??= { code: null, signal: null, error }; wake(); });
    child.on("close", (code, signal) => { ended ??= { code, signal }; wake(); });
    // A killed client's pipes can outlive it; its reply is over either way.
    child.on("exit", (code, signal) => { setTimeout(() => { ended ??= { code, signal }; wake(); }, signal ? 0 : 500).unref(); });
    const timer = setTimeout(() => child.kill("SIGKILL"), Math.max(1, clientCutoff - sweepMonotonicNow()));
    const until = async (done: () => boolean) => {
      while (!ended && !done()) await new Promise<void>(resolve => { wake = resolve; if (ended || done()) resolve(); });
      return !ended;
    };
    const ready = (times: number) => until(() => stdout.split("DELEGATUS_READY\n").length > times);
    try {
      child.stdin.write(request.original + "\n");
      if (removal) {
        child.stdin.write("prove\n");
        if (await ready(1)) {
          await request.authorize?.();
          child.stdin.write("prove\n");
          if (await ready(2)) {
            const last = await request.dispatch?.();
            if (sweepMonotonicNow() >= clientCutoff) throw new AttemptTempBudgetDeferred("namespace tick deadline exhausted; retry next tick");
            last?.();
            sent = true;
            child.stdin.write("remove\n");
          }
        }
      }
    } catch (error) { refusal = error; child.kill("SIGKILL"); }
    child.stdin.end();
    await until(() => false);
    clearTimeout(timer);
  } finally {
    // Anything but an exit this client saw leaves the container to us. Only the
    // recorded ID names it: a name can belong to somebody else by now.
    try {
      if (!ended || ended.signal || ended.error || refusal || !stdout.includes("DELEGATUS_BEGIN"))
        await run("docker", ["rm", "--force", id], Math.max(1, Math.min(750, remaining())));
    } catch (error) {
      if (!absent(error) && !(error instanceof AttemptTempBudgetDeferred))
        refusal ??= new Error(`owned cleanup container removal failed: ${attemptTempFailureDetail(error)}`, { cause: error });
    }
    owned.delete(id);
    const refused = ended?.code === 75 && !stdout.includes("DELEGATUS_REMOVAL_STARTED");
    if (sent && !refused) request.mutationStarted?.();
  }
  if (refusal) throw refusal;
  if (ended!.code === 0) return stdout;
  const failure = Object.assign(ended!.error ?? new Error(`container cleanup ${operation} failed`), { code: (ended!.error as { code?: unknown } | undefined)?.code ?? ended!.code,
    signal: ended!.signal, stdout, stderr });
  // GNU timeout answers 124, or 137 after its kill; BusyBox passes the signal on.
  const late = sweepMonotonicNow() >= clientCutoff - 1500;
  if (ended!.code === 124 || late && (ended!.signal === "SIGKILL" || ended!.code === 137 || ended!.code === 143) || stderr.includes("DELEGATUS_DEADLINE_EXHAUSTED"))
    throw Object.assign(new AttemptTempBudgetDeferred("namespace tick deadline exhausted; retry next tick"), { cause: failure });
  const held = /DELEGATUS_HOLD:([a-z_]+)/.exec(stderr)?.[1];
  if (held && !sent) throw namespaceHeld(held, stderr.replace(/DELEGATUS_HOLD:[a-z_]+/g, "").trim().split("\n").slice(-3).join("; "));
  // Without its first line the script never ran: the daemon or the image refused.
  if (!stdout.includes("DELEGATUS_BEGIN")) throw cleanupUnavailable(attemptTempFailureDetail(failure));
  throw new Error(attemptTempFailureDetail(failure), { cause: failure });
}
