#!/usr/bin/env bun
/**
 * Runs one publication step on the test machine through dg-run and exits
 * with that machine's verdict (docs/design/remote-gate-runner.md §8.15).
 *
 *   bun scripts/dg-run-step.ts --dg-run PATH --project NAME [--light]
 *     [--base COMMIT] [--deadline EPOCH_MS --reserve MS] --report FILE -- COMMAND...
 *
 * Before anything leaves this machine, the working tree is captured and the
 * capture goes through the tree's own privacy gate (the scan of
 * scripts/gate-runner/client.ts, with its cache and single flight). A refusal
 * fails the step with the gate's reason and nothing is sent.
 *
 * What is sent is an isolated copy of exactly the scanned tree, limited to the
 * files `dg-run --tracked-only` would send from the checkout, and for the
 * compiler and the linter also without the evidence, prose and media neither
 * opens. The copy shares the checkout's objects and is removed when the step
 * ends, on a stop signal, or, after a kill, by the next step. With `--base`
 * the copy also carries a binary patch from the base commit's tree to it.
 * On the test machine the script below rebuilds a repository holding the base
 * and the head, checks both tree ids, installs the dependencies into the
 * project's cache and runs COMMAND, with COMMIT replaced by the rebuilt base,
 * under a private HOME, TMPDIR and state directory and a Viewer control URL on
 * a closed port.
 *
 * Every launch passes dg-run an explicit `--queue-timeout` and `--timeout`.
 * The queue budget comes from the runner's own account of its slot class just
 * before the launch (`dg-run -p NAME status`): one typical job length for each
 * wave of jobs ahead of this one (the other class's too while the host holds
 * this one back) plus one more, at least 10 and at most 90
 * minutes (20 when the status cannot be read). Lane publications and hand
 * pushes take the same budget, so a later request keeps its place in the
 * runner's first-come queue instead of giving it up after a few minutes.
 * While the job waits for a slot, the wait is recorded in every CPU wait
 * ledger the caller named (LLV_CPU_WAIT_ROOTS), as a CPU admission wait is:
 * the step, the hook, its slot supervisor and the publisher all exclude it
 * from their execution budgets, so a long queue never shortens the run.
 * With `--deadline` (the step's deadline in the publication) the execution
 * timeout is what is left of it, and a running job is stopped before the
 * deadline moved by the credited wait. Without a ledger the queue cannot be
 * credited, so it comes out of the deadline and leaves the step's execution
 * reserve (`--reserve`, at most half of what is left). Without a deadline
 * execution gets an hour. dg-run's own defaults (up to three hours of queue)
 * are never used. While the job is queued, a progress line names the time
 * waited, the budget and the runner's last queue position.
 *
 * The exit status is COMMAND's own, taken only from dg-run's result record
 * after the remote side said COMMAND started. Anything else ends with exit 75
 * and a named line, `gate-runner: no verdict: <kind>: <cause>`:
 * `remote-runner-queue-timeout` when no slot came within the queue budget,
 * `remote-runner-deadline` when the deadline left no room or arrived while it
 * ran, and `remote-runner-unavailable` for the rest (dg-run missing, an
 * unfinished scan, a broken transport, a failed rebuild or install, an
 * `interrupted` attempt). Nothing runs on this machine in its place.
 *
 * dg-run leaves some tracked paths out of what it sends (directories such as
 * build/ or dist/, files such as *.log, and anything it takes for private
 * material). The remote check then sees a smaller tree than the one scanned
 * here, so every left-out path is written into the receipt, and a left-out
 * path the check could read (source or JSON a compiler or linter reads, a test
 * snapshot, a path the command names or a file beside one) ends with
 * `remote-runner-unavailable` naming it, never with the check's verdict.
 *
 * Runtime and native steps name tools this checkout does not ship:
 *
 *   --bun VERSION    the Dockerfile's pinned Bun. The remote side uses the
 *                    machine's Bun when it is that version, else installs
 *                    bun@VERSION into the project's package cache (/cache).
 *                    The argument @DG_RUN_BUN@ in COMMAND names its absolute path.
 *   --codex VERSION  @openai/codex@VERSION, installed the same way;
 *                    @DG_RUN_CODEX@ names its executable.
 *   --build MODE:TOKEN  the Viewer build and its four consumers share one
 *                    project, so their jobs run one after another against
 *                    one package cache. `save` stores what COMMAND added to
 *                    the tree (the build output) under TOKEN there after a
 *                    pass; `use` restores it before COMMAND; `last` restores
 *                    it and removes it after. A consumer that finds no build
 *                    under its TOKEN has no verdict.
 *
 * The argument @DG_RUN_ROOT@ in COMMAND names the remote copy's directory.
 *
 * FILE receives one JSON object: the job id, the remote exit status, the
 * status line, the seconds queued, the trees, the left-out paths and, without
 * a verdict, its kind and cause, or the privacy gate's refusal.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findTree, privacy, ship, type Shipment, type Tree } from "./gate-runner/client";
import { cpuBudgetTimer, cpuInheritedWaitMs } from "../src/lib/runtime/cpuAdmissionBudget";
import { cpuWaitRoots, cpuWaitWriter } from "../src/lib/runtime/cpuWaitReporter";
import { STEP_TOKEN, stopStep } from "./local-gate";
import { cpuOwnerIdentity, cpuOwnerStatus } from "../src/lib/runtime/signalSandboxContext";

/** Arguments the remote side replaces: the pinned Bun, the Codex executable
    and the copy's own directory, which only exist there. */
export const BUN_ARG = "@DG_RUN_BUN@";
export const CODEX_ARG = "@DG_RUN_CODEX@";
export const ROOT_ARG = "@DG_RUN_ROOT@";
export type BuildMode = "save" | "use" | "last";

export const NO_VERDICT = 75;
/** A privacy refusal is a refusal of the change, as it is at the push. */
export const PRIVACY_REFUSED = 1;
/** The execution budget without a deadline. */
export const EXECUTION_LIMIT_MS = 60 * 60_000;
/** Queue budgets (dg-run's own default is three hours, or one for --light).
    A typical job in each slot class, from how fast its queue moved on
    2026-12-23. Regular: two steps behind about 12 jobs moved some 10 places in
    40 minutes over six slots, near 24 minutes a job, and lost places 1 and 2
    to a budget built on 8. Light: about 18 places in 23 minutes over six
    slots, near eight minutes a job. */
export const TYPICAL_JOB_MS: Readonly<Record<SlotClass, number>> = { regular: 24 * 60_000, light: 8 * 60_000 };
export const QUEUE_FLOOR_MS = 10 * 60_000;
export const QUEUE_CEILING_MS = 90 * 60_000;
/** When the runner's status cannot be read before the launch. */
export const QUEUE_UNKNOWN_MS = 20 * 60_000;
/** A run needs at least this much of the deadline to be launched. */
export const MIN_EXECUTION_MS = 2_000;
/** How often a queued job says it is still waiting. */
export const PROGRESS_MS = 60_000;
/** The status read before a launch is bounded: it decides only the budget. */
export const STATUS_TIMEOUT_MS = 15_000;
/** Time kept back from the deadline for the status read and the receipt. */
export const FINISH_MARGIN_MS = 15_000;
/** Transport failures are retried after these pauses; a queue timeout is not. */
export const RETRY_PAUSES_MS = [10_000, 30_000];
/** The copy's transfer directory. The remote side removes it before anything reads the tree. */
export const TRANSFER = ".delegatus-gate";

export type NoVerdictKind = "remote-runner-unavailable" | "remote-runner-queue-timeout" | "remote-runner-deadline";
export type SlotClass = "regular" | "light";
export interface Receipt { request?: string; project?: string; runnerProject?: string; job?: string; exit?: number; status?: string; queueSeconds?: number; queueTimeout?: number; timeout?: number; tree?: string; headTree?: string; baseTree?: string;
  /** What the queue budget was derived from, and whether the wait was credited to the caller's ledgers. */
  queueBasis?: string; queueCredited?: boolean;
  kind?: NoVerdictKind; cause?: string; privacy?: string; attempts: number; leftOut?: string[] }
export interface Options { request?: string; dgRun: string; project: string; light: boolean; report: string; base?: string; deadline?: number; reserveMs: number; pauses: number[]; command: string[];
  bun?: string; codex?: string; build?: { mode: BuildMode; token: string } }
type PrivacyVerdict = { ok: true } | { ok: false; line: string; unfinished?: true };
export interface Dependencies {
  privacy(tree: Tree, shipment: Shipment, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<PrivacyVerdict>;
  /** The clock the budgets and the deadline stop read; tests inject one. */
  now?: () => number;
  /** The interval between progress lines while queued; tests shorten it. */
  progressMs?: number;
  /** Tests can advance the queue clock independently of the execution timer. */
  queueTimer?: (expire: () => void, ms: number) => ReturnType<typeof setTimeout>;
}

export function parseArguments(argv: readonly string[]): Options {
  const at = argv.indexOf("--");
  const flags = at < 0 ? argv : argv.slice(0, at), command = at < 0 ? [] : argv.slice(at + 1);
  const value = (name: string) => { const index = flags.indexOf(name); return index < 0 ? undefined : flags[index + 1]; };
  const dgRun = value("--dg-run") ?? "", project = value("--project"), report = value("--report"), base = value("--base");
  if (!project || !report || !command.length) throw new Error("usage: dg-run-step.ts --dg-run PATH --project NAME [--light] [--base COMMIT] [--bun VERSION] [--codex VERSION] [--build save|use|last:TOKEN] --report FILE -- COMMAND...");
  if (base !== undefined && !/^[0-9a-f]{40,64}$/.test(base)) throw new Error("--base takes a full commit id");
  const bun = value("--bun"), codex = value("--codex"), build = value("--build");
  for (const version of [bun, codex]) if (version !== undefined && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error("--bun and --codex take a release version");
  const buildMatch = build === undefined ? undefined : /^(save|use|last):([0-9A-Za-z-]{8,64})$/.exec(build);
  if (build !== undefined && !buildMatch) throw new Error("--build takes save, use or last, a colon and a token");
  const deadline = value("--deadline") === undefined ? undefined : Number(value("--deadline"));
  const reserveMs = Number(value("--reserve") ?? 0);
  if (deadline !== undefined && !Number.isFinite(deadline) || !(reserveMs >= 0)) throw new Error("--deadline takes epoch milliseconds and --reserve milliseconds");
  // `--pauses` shortens the retry pauses; only tests set it.
  const pauses = value("--pauses")?.split(",").map(Number) ?? RETRY_PAUSES_MS;
  if (pauses.some(pause => !Number.isFinite(pause) || pause < 0)) throw new Error("--pauses takes milliseconds");
  return { request: value("--receipt-id"), dgRun, project, light: flags.includes("--light"), report, ...(base ? { base } : {}), ...(deadline !== undefined ? { deadline } : {}), reserveMs, pauses, command,
    ...(bun ? { bun } : {}), ...(codex ? { codex } : {}), ...(buildMatch ? { build: { mode: buildMatch[1] as BuildMode, token: buildMatch[2]! } } : {}) };
}

/** One slot class as the runner reported it: its slots, the jobs running in
    them, the requests queued for them, and whether the next job waits
    whatever slots are free: `hostFull` for the host's cores or load,
    `heldBack` for an older request of the other class that keeps the cores or
    memory it waits for. `other` is the other class, whose queued requests then
    go first. */
export interface RunnerLoad { slots: number; running: number; queued: number; hostFull?: true; heldBack?: true; other?: { slots: number; running: number; queued: number } }

/** The load of `light`'s slot class from a `dg-run status --json` record, or
    undefined when the record does not carry it. */
export function runnerLoad(record: unknown, light: boolean): RunnerLoad | undefined {
  type PerClass = Partial<Record<SlotClass, unknown>>;
  const value = record as { regular_slots?: unknown; regular_jobs?: unknown; light_slots?: unknown; light_jobs?: unknown; queue?: PerClass; host_full?: PerClass; held_back?: PerClass } | null;
  if (!value || typeof value !== "object") return;
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  const read = (name: SlotClass) => {
    const slots = value[`${name}_slots`], running = value[`${name}_jobs`], queued = value.queue?.[name];
    return count(slots) && slots >= 1 && count(running) && count(queued) ? { slots, running, queued } : undefined;
  };
  const slotClass: SlotClass = light ? "light" : "regular";
  const own = read(slotClass);
  if (!own) return;
  // An older runner reports neither field, and there the classes do not wait for each other's cores.
  const hostFull = value.host_full?.[slotClass] === true, heldBack = value.held_back?.[slotClass] === true;
  const other = hostFull || heldBack ? read(light ? "regular" : "light") : undefined;
  return { ...own, ...(hostFull ? { hostFull } : {}), ...(heldBack ? { heldBack } : {}), ...(other?.queued ? { other } : {}) };
}

/** How long a job of `light`'s class may wait for a slot: a typical job
    length for every wave of jobs ahead of it (the queued requests fill the
    slots that many times over, and a full class makes one wave by itself),
    the same for the other class's waves when those go first, plus one job
    length of headroom, within the floor and the ceiling. */
export function queueBudget(load: RunnerLoad | undefined, light: boolean): { ms: number; basis: string } {
  const slotClass: SlotClass = light ? "light" : "regular";
  if (!load) return { ms: QUEUE_UNKNOWN_MS, basis: `${slotClass} queue depth unknown` };
  // A full host admits about as many jobs of a class as it runs now.
  const blocked = load.hostFull || load.heldBack;
  const wavesOf = ({ slots, running, queued }: { slots: number; running: number; queued: number }) =>
    Math.floor(queued / (blocked ? Math.max(1, Math.min(slots, running)) : slots)) + 1;
  const waves = !blocked && load.running < load.slots && load.queued === 0 ? 0 : wavesOf(load);
  // This request is the youngest, so all that the other class has queued goes first.
  const otherClass: SlotClass = light ? "regular" : "light";
  const otherMs = load.other ? wavesOf(load.other) * TYPICAL_JOB_MS[otherClass] : 0;
  // Even a shallow queue can be blocked for a full regular job. Two light
  // job lengths alone would abandon a busy slot after just 16 minutes.
  const floor = waves ? TYPICAL_JOB_MS.regular : QUEUE_FLOOR_MS;
  const ms = Math.min(QUEUE_CEILING_MS, Math.max(floor, otherMs + (waves + 1) * TYPICAL_JOB_MS[slotClass]));
  return { ms, basis: `${slotClass} ${load.running}/${load.slots} running, ${load.queued} queued${load.hostFull ? ", host cores or load full" : ""}${load.heldBack ? ", held back" : ""}${load.other ? `, ${load.other.queued} ${otherClass} queued ahead` : ""}` };
}

export interface Budgets { queueSeconds: number; timeoutSeconds: number; stopAt?: number; basis: string; credited: boolean }
/** dg-run's budgets for a launch now, in whole seconds, or why none fits.
    `credited`: the queue wait reaches the caller's ledgers, so it moves every
    enclosing deadline and the run keeps all that is left of it. Otherwise
    the queue comes out of the deadline and leaves the execution reserve. */
export function launchBudgets(options: Pick<Options, "deadline" | "reserveMs">, queue: { ms: number; basis: string }, credited: boolean, now = Date.now()): Budgets | { cause: string } {
  const { basis } = queue;
  if (options.deadline === undefined) return { queueSeconds: Math.floor(queue.ms / 1000), timeoutSeconds: EXECUTION_LIMIT_MS / 1000, basis, credited };
  const left = options.deadline - now;
  const margin = Math.min(FINISH_MARGIN_MS, left / 10);
  const usable = left - margin;
  const queueMs = credited ? queue.ms : Math.min(queue.ms, usable - Math.min(options.reserveMs, usable / 2));
  const queueSeconds = Math.floor(queueMs / 1000), timeoutSeconds = Math.floor(usable / 1000);
  if (usable < MIN_EXECUTION_MS || queueSeconds < 1) return { cause: `the publication deadline leaves ${Math.max(0, Math.floor(left / 1000))}s, too little to queue and run` };
  return { queueSeconds: Math.min(queueSeconds, 86_400), timeoutSeconds: Math.min(timeoutSeconds, 86_400), stopAt: now + usable, basis, credited };
}

/** Runs on the test machine in the shipped copy. $1 is this attempt's marker,
    $2 and $3 the expected head and base trees ($3 empty without a base), $4
    the base commit as this machine names it, $5 and $6 the pinned Bun and
    Codex versions (empty when the step needs none), $7 the build hand-off
    (`MODE:TOKEN` or empty); the rest is the command. */
export const REMOTE_SCRIPT = String.raw`
marker=$1 head_tree=$2 base_tree=$3 local_base=$4 bun_pin=$5 codex_pin=$6 build=$7; shift 7
fail() { echo "$marker setup-failed: $*"; exit 75; }
patch=$(mktemp)
if [ -n "$base_tree" ]; then
  [ -f "${TRANSFER}/base.patch" ] || fail "the base patch did not arrive"
  cp "${TRANSFER}/base.patch" "$patch" || fail "the base patch could not be read"
fi
rm -rf "${TRANSFER}" .git
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME=gate GIT_AUTHOR_EMAIL=gate@invalid GIT_COMMITTER_NAME=gate GIT_COMMITTER_EMAIL=gate@invalid GIT_AUTHOR_DATE='@0 +0000' GIT_COMMITTER_DATE='@0 +0000'
git init -q . || fail "git init failed"
git add -A -f -- . ':(exclude)node_modules' || fail "git add failed"
tree=$(git write-tree) || fail "git write-tree failed"
[ "$tree" = "$head_tree" ] || fail "the shipped tree is $tree, expected $head_tree"
base=""
if [ -n "$base_tree" ]; then
  cp .git/index .git/base-index || fail "the index could not be copied"
  GIT_INDEX_FILE=.git/base-index git apply --cached --binary -R "$patch" || fail "the base patch did not apply"
  rebuilt=$(GIT_INDEX_FILE=.git/base-index git write-tree) || fail "git write-tree failed for the base"
  rm -f .git/base-index
  [ "$rebuilt" = "$base_tree" ] || fail "the rebuilt base tree is $rebuilt, expected $base_tree"
  base=$(git commit-tree "$base_tree" -m base) || fail "the base commit could not be written"
  head=$(git commit-tree "$head_tree" -p "$base" -m head) || fail "the head commit could not be written"
  git update-ref refs/heads/gate "$head" && git symbolic-ref HEAD refs/heads/gate && git update-ref refs/remotes/origin/main "$base" \
    && git config remote.origin.url https://invalid.invalid/delegatus.git || fail "the refs could not be written"
fi
rm -f "$patch"
install_log=$(mktemp)
bun install --frozen-lockfile >"$install_log" 2>&1; status=$?
if [ "$status" -ne 0 ]; then tail -n 20 "$install_log" >&2; fail "bun install --frozen-lockfile exited $status"; fi
# Tools and the build hand-off live in the project's package cache, which
# dg-run mounts at /cache in every job of the project. Only tests move it.
store=${"$"}{DG_RUN_GATE_STORE:-/cache/delegatus-gate}
# npm installs into a fresh prefix that replaces the old one only once it is complete.
tool() {
  prefix="$store/$1"
  [ -x "$prefix/$3" ] && return 0
  mkdir -p "$store" || fail "the project cache cannot hold $2"
  next="$prefix.new.$$"; rm -rf "$next"
  npm install --prefix "$next" --no-save --no-audit --no-fund $4 "$2" >"$install_log" 2>&1 || { tail -n 20 "$install_log" >&2; rm -rf "$next"; fail "installing $2 failed"; }
  [ -x "$next/$3" ] || { rm -rf "$next"; fail "installing $2 left no $3"; }
  rm -rf "$prefix" && mv "$next" "$prefix" || fail "the installed $2 could not be kept"
}
pinned_bun=""
if [ -n "$bun_pin" ]; then
  if [ "$(bun --version 2>/dev/null)" = "$bun_pin" ]; then pinned_bun=$(command -v bun)
  else tool "bun-$bun_pin" "bun@$bun_pin" node_modules/.bin/bun ""; pinned_bun="$store/bun-$bun_pin/node_modules/.bin/bun"; fi
  [ "$("$pinned_bun" --version 2>/dev/null)" = "$bun_pin" ] || fail "the pinned Bun does not report $bun_pin"
fi
codex_bin=""
if [ -n "$codex_pin" ]; then
  case "$(uname -m)" in x86_64) cpu=x64 triple=x86_64;; aarch64) cpu=arm64 triple=aarch64;; *) fail "no Codex executable for $(uname -m)";; esac
  path_in="node_modules/@openai/codex-linux-$cpu/vendor/$triple-unknown-linux-musl/bin/codex"
  tool "codex-$codex_pin" "@openai/codex@$codex_pin" "$path_in" --ignore-scripts
  codex_bin="$store/codex-$codex_pin/$path_in"
fi
rm -f "$install_log"
build_mode=${"$"}{build%%:*} build_token=${"$"}{build#*:}
if [ "$build_mode" = use ] || [ "$build_mode" = last ]; then
  [ -f "$store/build/$build_token/complete" ] || fail "the Viewer build of this publication is not in the project cache"
  tar -xf "$store/build/$build_token/output.tar" || fail "the Viewer build could not be restored"
fi
here=$(pwd -P)
args=(); for arg in "$@"; do
  [ -n "$base" ] && arg=${"$"}{arg//"$local_base"/"$base"}
  [ -n "$pinned_bun" ] && arg=${"$"}{arg//${BUN_ARG}/"$pinned_bun"}
  [ -n "$codex_bin" ] && arg=${"$"}{arg//${CODEX_ARG}/"$codex_bin"}
  arg=${"$"}{arg//${ROOT_ARG}/"$here"}
  args+=("$arg")
done
set -- "${"$"}{args[@]}"
scratch=$(mktemp -d)
mkdir -p "$scratch/home" "$scratch/tmp" "$scratch/state"
printf '[user]\n\tname = gate-run\n\temail = noreply@example.invalid\n' > "$scratch/home/.gitconfig" || fail "the command's Git configuration could not be written"
echo "$marker started"
# Only the command gets the private directories: the scratch holds its HOME,
# and an rm guard refuses to delete a directory that holds the caller's home.
# The rebuild's Git identity, dates and configuration are its own: the
# command sees Git as an isolated step here does, so fixture commits keep
# the identities their tests give them.
(
  # The fixed identity and dates above only rebuild the base and the head.
  # Exported, they override the identity a test gives its own commits with
  # "git -c user.email=..." and date every commit at the epoch. The command
  # gets its identity from the private HOME's Git configuration instead,
  # which a test's own identity overrides, and the current time; a test that
  # commits without one still gets a no-reply address.
  unset GIT_CONFIG_NOSYSTEM GIT_CONFIG_GLOBAL GIT_TERMINAL_PROMPT GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL GIT_AUTHOR_DATE GIT_COMMITTER_DATE
  export HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/home/.config" XDG_CACHE_HOME="$scratch/home/.cache" XDG_STATE_HOME="$scratch/home/.local/state" XDG_DATA_HOME="$scratch/home/.local/share"
  export TMPDIR="$scratch/tmp" LLV_STATE_DIR="$scratch/state" LLV_VIEWER_CONTROL_URL=http://127.0.0.1:1 LLV_GATE_RUNNER=off NODE_ENV=test NO_COLOR=1 FORCE_COLOR=0
  [ -n "$pinned_bun" ] && export PATH="${"$"}{pinned_bun%/*}:$PATH"
  exec "$@"
); status=$?
rm -rf "$scratch"
if [ "$build_mode" = save ] && [ "$status" -eq 0 ]; then
  # What the build added or changed, less the dependency cache and the
  # compiler's own cache, which no consumer reads. Builds older
  # than three hours are left over from publications that stopped early.
  mkdir -p "$store/build" && find "$store/build" -mindepth 1 -maxdepth 1 -mmin +180 -exec rm -rf {} + \
    && rm -rf "$store/build/$build_token" && mkdir "$store/build/$build_token" \
    && git ls-files -z --others --modified --directory -- . ':(exclude)node_modules' >"$store/build/$build_token/list" \
    && tar --null --ignore-failed-read --exclude=.next/cache -T "$store/build/$build_token/list" -cf "$store/build/$build_token/output.tar" \
    && touch "$store/build/$build_token/complete" || { echo "gate-runner: the Viewer build could not be kept for its consumers" >&2; rm -rf "$store/build/$build_token"; }
fi
[ "$build_mode" = last ] && rm -rf "$store/build/$build_token"
exit $status
`;

/** dg-run's `--json` receipt records arrive on stderr beside the command's
    own stderr; a record names its job, project and tree. */
export function receiptRecord(line: string): { id: string; project: string; message: string; tree: string; exit?: number; queueSeconds?: number } | null {
  if (!line.startsWith("{")) return null;
  try {
    const value = JSON.parse(line);
    if (typeof value?.id !== "string" || typeof value.message !== "string" || typeof value.project !== "string" || typeof value.tree !== "string"
      || !value.id.trim() || !value.project.trim() || !value.tree.trim()) return null;
    return { id: value.id, project: value.project, message: value.message, tree: value.tree,
      ...(Number.isFinite(value.queue_seconds) && value.queue_seconds >= 0 ? { queueSeconds: value.queue_seconds } : {}),
      ...(Number.isInteger(value.exit) && value.exit >= 0 && value.exit <= 255 && value.action === "run" ? { exit: value.exit } : {}) };
  } catch { return null; }
}

/** Tracked paths dg-run leaves out that the command could read: source and
    JSON (compiler, linter and test inputs), test snapshots, bun.lock, and any
    path the command names, lies under, or sits in the directory of. */
export function checkInputsLeftOut(leftOut: readonly string[], command: readonly string[]): string[] {
  const named = command.filter(arg => !arg.startsWith("-")).map(arg => arg.replace(/^\.\//, "").replace(/\/+$/, "")).filter(Boolean);
  const besides = new Set(named.map(arg => path.posix.dirname(arg)).filter(dir => dir !== "."));
  return leftOut.filter(file => /\.(?:[cm]?[jt]sx?|json|snap)$/.test(file) || path.posix.basename(file) === "bun.lock"
    || named.some(arg => file === arg || file.startsWith(`${arg}/`))
    || [...besides].some(dir => file.startsWith(`${dir}/`)));
}

/** Tracked paths the compiler and the linter open no byte of: recorded
    evidence, prose and media. A JSON import is the one way the compiler reads
    data, and one that named evidence would fail there as unresolved, never
    pass. Every other command gets the whole selection, because a test may read
    any tracked file. */
export function unreadBySourceCheck(files: readonly string[], command: readonly string[]): Set<string> {
  const compiler = command[0] === "bunx" && command[1] === "tsc", linter = command.includes("scripts/eslint-changes.ts");
  if (!compiler && !linter) return new Set();
  return new Set(files.filter(file => /^evidence\/.*\.(?:json|jsonl|md|txt|log)$/.test(file) || /\.(?:md|mdx|svg|png|gif|webm|mp4|wav|mp3)$/.test(file)));
}

const COPY_NAME = /^dg-run-step-[A-Za-z0-9]{6}$/;
const COPY_OWNER = "owner.json";
/** Remove the copies of earlier steps that were killed outright. Only a copy
    whose recorded owner has provably ended goes; one that cannot be judged
    stays with its temporary directory. */
export function removeAbandonedCopies(parent: string): void {
  let names: string[];
  try { names = readdirSync(parent).filter(name => COPY_NAME.test(name)); } catch { return; }
  for (const name of names) {
    try {
      const directory = path.join(parent, name);
      if (lstatSync(directory).isDirectory() && cpuOwnerStatus(JSON.parse(readFileSync(path.join(directory, COPY_OWNER), "utf8"))) === "dead") rmSync(directory, { recursive: true, force: true });
    } catch { /* no owner record, or another step is removing it */ }
  }
}

/** Paths dg-run would send that Git does not track. */
export function untrackedInSnapshot(listed: string, tracked: string): string[] {
  const known = new Set(tracked.split("\0").filter(Boolean));
  return listed.split("\n").filter(Boolean).filter(file => !known.has(file));
}

class NoVerdict extends Error {}
const sh = (command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}) => {
  const result = spawnSync(command, args, { cwd: options.cwd, env: options.env, input: options.input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 300_000 });
  return { ok: result.status === 0, out: result.stdout ?? "", err: (result.stderr ?? "").trim() || result.error?.message || `exit ${result.status ?? result.signal}` };
};
const must = (what: string, result: ReturnType<typeof sh>) => {
  if (!result.ok) throw new NoVerdict(`${what} failed: ${result.err.split("\n").at(-1)}`);
  return result.out;
};
function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  for (const key of Object.keys(clean)) if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|CONFIG.*|NAMESPACE|IMPLICIT_WORK_TREE|GRAFT_FILE|SHALLOW_FILE|REPLACE_REF_BASE|NO_REPLACE_OBJECTS)$/.test(key)) delete clean[key];
  return clean;
}

/** The copy dg-run sends: a repository whose objects are the capture's and
 * whose index is the scanned tree less what dg-run leaves out, its files copies
 * of the checkout's, proven to hold that tree. */
export function prepareCopy(root: string, scratch: string, shipment: Shipment, listed: string[], tracked: string[], base: string | undefined, env: NodeJS.ProcessEnv) {
  const clean = gitEnv(env);
  const sent = new Set(listed);
  // The head is exactly what dg-run sends. The base leaves out the tracked
  // paths dg-run leaves out of the head, and keeps the rest, the paths this
  // change deleted included.
  const filteredOut = tracked.filter(file => !sent.has(file));
  const subset = (treeish: string, name: string) => {
    const index = path.join(scratch, `${name}.index`);
    const withIndex = { ...clean, GIT_INDEX_FILE: index };
    must(`reading the ${name} tree`, sh("git", ["--git-dir", shipment.gitDir, "read-tree", treeish], { env: withIndex }));
    const leftOut = name === "head"
      ? must("listing the head tree", sh("git", ["--git-dir", shipment.gitDir, "ls-files", "-z"], { env: withIndex })).split("\0").filter(file => file && !sent.has(file))
      : filteredOut;
    // Mode 0 removes an entry; a path the tree lacks is left as it is.
    if (leftOut.length) must(`leaving out what dg-run does not send from the ${name} tree`, sh("git", ["--git-dir", shipment.gitDir, "update-index", "-z", "--index-info"],
      { env: withIndex, input: leftOut.map(file => `0 ${"0".repeat(40)}\t${file}\0`).join("") }));
    return must(`writing the ${name} tree`, sh("git", ["--git-dir", shipment.gitDir, "write-tree"], { env: withIndex })).trim();
  };
  const headTree = subset(shipment.tree, "head");
  const baseTree = base ? subset(`${base}^{tree}`, "base") : undefined;
  const copy = path.join(scratch, "copy");
  must("creating the copy", sh("git", ["init", "-q", copy], { env: clean }));
  const common = must("finding the repository's objects", sh("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, env: clean })).trim();
  writeFileSync(path.join(copy, ".git", "objects", "info", "alternates"), `${path.join(shipment.gitDir, "objects")}\n${path.join(common, "objects")}\n`);
  const inCopy = (args: string[], input?: string) => sh("git", ["-C", copy, "-c", "core.hooksPath=/dev/null", ...args], { env: clean, input });
  must("indexing the copy", inCopy(["read-tree", headTree]));
  // Copies, never hard links: a new link changes the inode's ctime, and dg-run
  // refuses a file whose ctime moved while it hashed it ("source changed during
  // snapshot"). The publication's steps prepare their copies at the same time
  // from one checkout, so linked copies broke each other's snapshots.
  for (const file of listed) {
    const target = path.join(copy, file);
    mkdirSync(path.dirname(target), { recursive: true });
    const source = path.join(root, file);
    try {
      if (lstatSync(source).isSymbolicLink()) symlinkSync(readlinkSync(source), target);
      else copyFileSync(source, target);
    }
    catch (error) { throw new NoVerdict(`copying ${file} failed: ${(error as Error).message}`); }
  }
  // Every file is read and hashed: the copy must hold exactly the scanned tree.
  sh("git", ["-C", copy, "update-index", "-q", "--refresh"], { env: clean });
  const drift = inCopy(["diff-files", "--name-only"]);
  if (!drift.ok || drift.out.trim()) throw new NoVerdict(`the working tree changed after the privacy scan (${drift.out.trim().split("\n")[0] || drift.err})`);
  if (baseTree) {
    const patch = must("writing the base patch", sh("git", ["--git-dir", shipment.gitDir, "diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", baseTree, headTree], { env: clean }));
    mkdirSync(path.join(copy, TRANSFER));
    writeFileSync(path.join(copy, TRANSFER, "base.patch"), patch);
    must("indexing the base patch", inCopy(["update-index", "--add", "--", `${TRANSFER}/base.patch`]));
  }
  return { copy, headTree, baseTree };
}

type Attempt = { verdict: true; receipt: Receipt } | { verdict: false; receipt: Receipt; retry: boolean };
const TIMEOUT_LINE = /^dg-run: job (\S+): \S+ queue timeout after (\d+)s/;

/** The queue wait this wrapper has credited to the caller's ledgers so far,
    across attempts: it moves the deadline every later attempt reads. */
interface Credit { ms: number }

async function attempt(options: Options, copy: string, trees: { head: string; base?: string }, env: NodeJS.ProcessEnv, attempts: number, out: (text: string) => void, err: (text: string) => void, now: () => number,
  credit: Credit, dependencies: Dependencies, signal: AbortSignal): Promise<Attempt> {
  const receipt: Receipt = { attempts, headTree: trees.head, ...(trees.base ? { baseTree: trees.base } : {}) };
  const slotClass: SlotClass = options.light ? "light" : "regular";
  const queue = queueBudget(runnerLoad(readStatus(options, env, STATUS_TIMEOUT_MS).record, options.light), options.light);
  const deadline = options.deadline === undefined ? undefined : options.deadline + credit.ms;
  const budgets = launchBudgets({ deadline, reserveMs: options.reserveMs }, queue, cpuWaitRoots(env).length > 0, now());
  if ("cause" in budgets) return { verdict: false, retry: false, receipt: { ...receipt, kind: "remote-runner-deadline", cause: budgets.cause } };
  receipt.queueTimeout = budgets.queueSeconds; receipt.timeout = budgets.timeoutSeconds; receipt.queueBasis = budgets.basis; receipt.queueCredited = budgets.credited;
  err(`gate-runner: dg-run budgets: queue up to ${budgets.queueSeconds}s for a ${slotClass} slot (${budgets.basis}), run up to ${budgets.timeoutSeconds}s; `
    + `${budgets.credited ? "the queue wait is excluded from the execution budget" : "no wait ledger, so the queue wait comes out of the deadline"}; `
    + `a caller's own timeout must exceed ${budgets.queueSeconds + budgets.timeoutSeconds}s\n`);
  const marker = `dg-run-step:${randomUUID()}`;
  const args = ["-C", copy, "-p", options.project, "--json", "--tracked-only", "--net", "--cache", "node_modules", ...(options.light ? ["--light"] : []),
    "--queue-timeout", String(budgets.queueSeconds), "--timeout", String(budgets.timeoutSeconds),
    "--", "bash", "-c", REMOTE_SCRIPT, "dg-run-step", marker, trees.head, trees.base ?? "", options.base ?? "", options.bun ?? "", options.codex ?? "",
    options.build ? `${options.build.mode}:${options.build.token}` : "", ...options.command];
  const token = randomUUID();
  const child = spawn(options.dgRun, args, { env: { ...env, [STEP_TOKEN]: [env[STEP_TOKEN], token].filter(Boolean).join(",") }, stdio: ["ignore", "pipe", "pipe"] });
  let started = false, setupFailure: string | undefined, runningAt: number | undefined, stopped = false, queueTimedOut = false, last: string | undefined;
  let queueTimer: number | ReturnType<typeof setTimeout> | undefined, requestedAt: number | undefined, waitedMs = 0;
  const writeWait = cpuWaitWriter(env);
  // Only the runner can confirm time in its queue. Snapshotting, connection
  // setup and gaps without a progress record all spend execution time.
  const confirmWait = (seconds: number) => {
    if (requestedAt === undefined || stopped) return;
    const elapsed = Math.min((runningAt ?? Date.now()) - requestedAt, seconds * 1000, budgets.queueSeconds * 1000);
    if (elapsed <= waitedMs) return;
    if (budgets.credited) writeWait(requestedAt, requestedAt + elapsed, true);
    waitedMs = elapsed;
  };
  let cleaned!: (code: null) => void;
  const cleanup = new Promise<null>(resolve => { cleaned = resolve; });
  let leak: string | null = null;
  const interrupt = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(queueTimer);
    // dg-run starts SSH in a separate session. The inherited attempt token
    // also finds a reparented transport when the client has already exited.
    const pid = child.exitCode === null && !child.signalCode ? child.pid : undefined;
    if (pid) child.kill("SIGINT");
    void stopStep(pid, token).then(problem => {
      leak = problem;
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (problem) child.unref();
      cleaned(null);
    });
  };
  const stopTimer = cpuBudgetTimer(budgets.stopAt === undefined ? EXECUTION_LIMIT_MS : Math.max(0, budgets.stopAt - now()),
    () => budgets.credited ? waitedMs : 0, interrupt);
  signal.addEventListener("abort", interrupt, { once: true });
  const progress = setInterval(() => {
    if (runningAt !== undefined || requestedAt === undefined || stopped) return;
    err(`gate-runner: queued ${Math.round(waitedMs / 1000)}s of up to ${budgets.queueSeconds}s for a ${slotClass} slot (${budgets.basis} at launch; last: ${last})\n`);
  }, dependencies.progressMs ?? PROGRESS_MS);
  const lines = (stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      pending += chunk;
      for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) { onLine(pending.slice(0, at)); pending = pending.slice(at + 1); }
    });
    return () => { if (pending) onLine(pending); };
  };
  const flushOut = lines(child.stdout!, line => {
    if (line === `${marker} started`) { started = true; return; }
    if (line.startsWith(`${marker} setup-failed: `)) { setupFailure = line.slice(marker.length + " setup-failed: ".length); return; }
    out(`${line}\n`);
  });
  const flushErr = lines(child.stderr!, line => {
    const timedOut = TIMEOUT_LINE.exec(line);
    if (timedOut && timedOut[1] === receipt.job && runningAt === undefined) {
      queueTimedOut = true;
      receipt.queueSeconds = Number(timedOut[2]);
      confirmWait(receipt.queueSeconds);
      err(`gate-runner: ${line}\n`);
      return;
    }
    const record = receiptRecord(line);
    if (!record || stopped) { err(`${line}\n`); return; }
    // The client has checked the opaque project and snapshot ids against
    // its request. Command stderr can include other dg-run jobs after this.
    if (!receipt.job && /^(requesting |waiting |running on )/.test(record.message) && record.exit === undefined) {
      receipt.job = record.id;
      receipt.runnerProject = record.project;
      receipt.tree = record.tree;
    }
    if (record.id !== receipt.job || record.tree !== receipt.tree || record.project !== receipt.runnerProject) {
      err(`${line}\n`);
      return;
    }
    last = record.message;
    if (record.exit !== undefined) {
      if (receipt.exit !== undefined || runningAt === undefined) setupFailure = "unexpected dg-run terminal record";
      if (record.queueSeconds !== undefined && runningAt !== undefined) {
        confirmWait(record.queueSeconds);
        receipt.queueSeconds = record.queueSeconds;
      }
      receipt.exit = record.exit;
      receipt.status = record.message;
    } else if (runningAt !== undefined) {
      err(`${line}\n`);
      return;
    } else if (record.message.startsWith("running on ")) {
      clearTimeout(queueTimer);
      if (record.queueSeconds !== undefined) confirmWait(record.queueSeconds);
      runningAt = Date.now();
      receipt.queueSeconds = record.queueSeconds ?? waitedMs / 1000;
      err(`gate-runner: dg-run: ${record.message}\n`);
    } else if (/^(?:waiting|requesting) /.test(record.message)) {
      if (requestedAt === undefined) {
        requestedAt = Date.now();
        queueTimer = (dependencies.queueTimer ?? setTimeout)(() => {
          if (runningAt !== undefined || stopped) return;
          queueTimedOut = true;
          receipt.queueSeconds = Math.round((Date.now() - requestedAt!) / 1000);
          interrupt();
        }, budgets.queueSeconds * 1000);
      }
      const queuedFor = /waited (\d+)s/.exec(record.message);
      if (record.queueSeconds !== undefined) confirmWait(record.queueSeconds);
      else if (queuedFor) confirmWait(Number(queuedFor[1]));
      err(`gate-runner: dg-run: ${record.message}\n`);
    }
  });
  let drain: ReturnType<typeof setTimeout> | undefined;
  const closed = new Promise<number | null>(resolve => {
    child.once("error", error => { setupFailure ??= `dg-run could not start: ${error.message}`; resolve(null); });
    child.once("exit", () => {
      // A detached descendant can keep a pipe open after the client exits.
      if (!stopped) drain = setTimeout(() => {
        setupFailure = "the transport kept the client pipes open after exit";
        interrupt();
      }, 1_000);
    });
    child.once("close", resolve);
  });
  if (signal.aborted) interrupt();
  const code = await Promise.race([closed, cleanup]);
  if (stopped) await cleanup;
  signal.removeEventListener("abort", interrupt);
  stopTimer(); clearInterval(progress); clearTimeout(queueTimer); clearTimeout(drain);
  flushOut(); flushErr();
  if (budgets.credited) credit.ms += waitedMs;
  const unavailable = (cause: string, retry = false): Attempt => ({ verdict: false, retry, receipt: { ...receipt, kind: "remote-runner-unavailable", cause } });
  if (leak) throw new Error(`dg-run cleanup failed: ${leak}`);
  if (receipt.exit !== undefined && code === receipt.exit && started && !stopped && !setupFailure && !queueTimedOut) return { verdict: true, receipt };
  if (queueTimedOut) return { verdict: false, retry: false, receipt: { ...receipt, kind: "remote-runner-queue-timeout", cause: `waited ${receipt.queueSeconds}s for a slot (queue budget ${budgets.queueSeconds}s; ${budgets.basis} at launch)` } };
  if (setupFailure) return unavailable(setupFailure);
  if (stopped) return { verdict: false, retry: false, receipt: { ...receipt, kind: "remote-runner-deadline",
    cause: runningAt !== undefined ? `the publication deadline arrived after ${Math.round((Date.now() - runningAt) / 1000)}s running (queued ${receipt.queueSeconds ?? 0}s)` : `the publication deadline arrived after ${receipt.queueSeconds ?? 0}s queued` } };
  if (started && receipt.exit !== undefined) return unavailable(`dg-run exited ${code ?? "on a signal"} but job ${receipt.job} reported exit ${receipt.exit}`);
  if (receipt.exit !== undefined) return unavailable(`the job ended with exit ${receipt.exit} before the command started (${receipt.status})`);
  return unavailable(`dg-run exited ${code ?? "on a signal"} without a result record (last: ${last ?? "no answer"})`, true);
}

/** `dg-run -p NAME status`: the runner's own account of its slots, its queue
    and this project's last job, as a line and the record it came from. */
function readStatus(options: Options, env: NodeJS.ProcessEnv, timeout: number): { line: string; record?: Record<string, unknown> } {
  const result = spawnSync(options.dgRun, ["-p", options.project, "--json", "status"], { env, encoding: "utf8", timeout });
  for (const line of (result.stderr ?? "").split("\n").reverse()) {
    try {
      const value = JSON.parse(line);
      if (value?.action !== "status") continue;
      const lastJob = value.last ? `last job ${value.last.id} ${value.last.state ?? ""}${value.last.exit !== undefined ? ` exit ${value.last.exit}` : ""}`.trim() : "no last job";
      return { line: `${value.message}; ${lastJob}`, record: value };
    } catch { /* not a record */ }
  }
  return { line: `status unavailable (dg-run status exited ${result.status ?? result.signal ?? "without a status"})` };
}
const runnerStatus = (options: Options, env: NodeJS.ProcessEnv) => readStatus(options, env, 60_000).line;

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd(),
  dependencies: Dependencies = { privacy }): Promise<number> {
  const out = (text: string) => process.stdout.write(text), err = (text: string) => process.stderr.write(text);
  const options = parseArguments(argv);
  const now = dependencies.now ?? Date.now;
  let leftOut: string[] | undefined;
  const finish = (receipt: Receipt, code: number) => {
    receipt.project = options.project;
    receipt.request = options.request;
    writeFileSync(options.report, `${JSON.stringify(leftOut ? { ...receipt, leftOut } : receipt)}\n`);
    if (receipt.privacy) err(`gate-runner: the privacy gate refused the shipment; nothing was sent: ${receipt.privacy}\n`);
    else if (receipt.cause) err(`gate-runner: no verdict: ${receipt.kind ?? "remote-runner-unavailable"}: ${receipt.cause}\n`);
    else err(`gate-runner: dg-run job ${receipt.job} exit ${receipt.exit} after ${receipt.queueSeconds ?? 0}s queued: ${receipt.status}\n`);
    return code;
  };
  if (!options.dgRun) return finish({ attempts: 0, cause: "dg-run is not installed on this machine" }, NO_VERDICT);
  const parent = env.TMPDIR || tmpdir();
  removeAbandonedCopies(parent);
  const scratch = mkdtempSync(path.join(parent, "dg-run-step-"));
  const cancellation = new AbortController();
  const stopped = (signal: NodeJS.Signals) => cancellation.abort(signal);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, stopped);
  try {
    try { writeFileSync(path.join(scratch, COPY_OWNER), JSON.stringify(cpuOwnerIdentity(process.pid))); }
    catch { /* without the record the copy goes with this process or its parent directory */ }
    let prepared: ReturnType<typeof prepareCopy>;
    const credit: Credit = { ms: 0 };
    try {
      const tree = findTree(cwd);
      if ("reason" in tree) throw new NoVerdict(`the checkout cannot be captured: ${tree.reason}`);
      if (tree.kind !== "git") throw new NoVerdict("the checkout is not a git work tree");
      let shipment: Shipment;
      try { shipment = ship(tree, scratch, undefined); }
      catch (error) { throw new NoVerdict(`the tree could not be captured: ${(error as Error).message}`); }
      // The tree's own privacy gate, before anything is listed or sent.
      // The hook already credited prior waits in --deadline. The environment
      // can still carry the original push time. Only new admission waits in
      // this step's ledger move the first launch, never the scan's own work.
      const beforeScan = cpuInheritedWaitMs(env);
      const scanned = await dependencies.privacy(tree, shipment, options.deadline === undefined ? env
        : { ...env, LLV_GATE_PUSH_DEADLINE: String(options.deadline) }, cancellation.signal);
      if (cancellation.signal.aborted) return NO_VERDICT;
      credit.ms = Math.max(0, cpuInheritedWaitMs(env) - beforeScan);
      if (credit.ms) err(`gate-runner: waited ${credit.ms} ms for privacy admission before the scan (excluded from execution)\n`);
      if (!scanned.ok && !scanned.unfinished) return finish({ attempts: 0, privacy: scanned.line }, PRIVACY_REFUSED);
      if (!scanned.ok) throw new NoVerdict(`the privacy scan did not finish: ${scanned.line}`);
      // The same selection `dg-run --list` shows: only tracked files leave.
      const listing = sh(options.dgRun, ["--tracked-only", "--list"], { cwd: tree.root, env });
      const tracked = sh("git", ["ls-files", "-z"], { cwd: tree.root, env: gitEnv(env) });
      if (!listing.ok || !tracked.ok) throw new NoVerdict(`the snapshot file list could not be read (${listing.ok ? tracked.err : listing.err})`);
      const extra = untrackedInSnapshot(listing.out, tracked.out);
      if (extra.length) throw new NoVerdict(`the snapshot would carry ${extra.length} untracked paths, first ${extra[0]}`);
      const selected = listing.out.split("\n").filter(Boolean), trackedFiles = tracked.out.split("\0").filter(Boolean);
      const unread = unreadBySourceCheck(selected, options.command);
      const listed = selected.filter(file => !unread.has(file));
      const sending = new Set(listed);
      leftOut = trackedFiles.filter(file => !sending.has(file));
      const inputs = checkInputsLeftOut(leftOut.filter(file => !unread.has(file)), options.command);
      if (inputs.length) throw new NoVerdict(`dg-run leaves out ${inputs.length} tracked ${inputs.length === 1 ? "path" : "paths"} this check could read, so the test machine would check a different tree: ${inputs.slice(0, 5).join(", ")}${inputs.length > 5 ? ", …" : ""}`);
      if (leftOut.length) err(`gate-runner: the copy leaves out ${leftOut.length} tracked ${leftOut.length === 1 ? "path" : "paths"} no check reads (first ${leftOut[0]}); the receipt lists them\n`);
      prepared = prepareCopy(tree.root, scratch, shipment, listed, trackedFiles, options.base, env);
      const sent = sh(options.dgRun, ["-C", prepared.copy, "--tracked-only", "--list"], { env });
      const expected = [...listed, ...(prepared.baseTree ? [`${TRANSFER}/base.patch`] : [])].sort().join("\n");
      if (!sent.ok || sent.out.split("\n").filter(Boolean).sort().join("\n") !== expected) throw new NoVerdict("the copy's file list differs from the checkout's");
    } catch (error) {
      if (error instanceof NoVerdict) return finish({ attempts: 0, cause: error.message }, NO_VERDICT);
      throw error;
    }
    let result!: Attempt;
    for (let attempts = 1; ; attempts++) {
      result = await attempt(options, prepared.copy, { head: prepared.headTree, ...(prepared.baseTree ? { base: prepared.baseTree } : {}) }, env, attempts, out, err, now,
        credit, dependencies, cancellation.signal);
      if (cancellation.signal.aborted) return NO_VERDICT;
      if (result.verdict) return finish(result.receipt, result.receipt.exit!);
      const status = runnerStatus(options, env);
      err(`gate-runner: dg-run attempt ${attempts} had no verdict: ${result.receipt.cause}; ${status}\n`);
      result.receipt.cause = `${result.receipt.cause}; ${status}`;
      if (!result.retry || attempts > options.pauses.length) break;
      const pause = options.pauses[attempts - 1]!;
      if (options.deadline !== undefined && now() + pause >= options.deadline + credit.ms) break;
      await new Promise<void>(resolve => {
        const resume = () => { clearTimeout(timer); cancellation.signal.removeEventListener("abort", resume); resolve(); };
        const timer = setTimeout(resume, pause);
        cancellation.signal.addEventListener("abort", resume, { once: true });
      });
      if (cancellation.signal.aborted) return NO_VERDICT;
    }
    return finish(result.receipt, NO_VERDICT);
  } finally {
    for (const signal of signals) process.removeListener(signal, stopped);
    rmSync(scratch, { recursive: true, force: true });
    if (cancellation.signal.aborted) {
      const signal = cancellation.signal.reason;
      process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGHUP" ? 1 : 15));
    }
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
