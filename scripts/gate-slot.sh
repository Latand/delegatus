#!/usr/bin/env bash
# Heavy commands wait for CPU queue readiness and a free shared machine slot,
# then run in their own scope in the CPU work slice
# (docs/design/cpu-placement.md). The slot lock files are the ones the installed
# /var/tmp/llv-gate uses, so both gates count against one set of slots.
set -euo pipefail
# Reject an ambiguous pool before recording, routing or taking a slot.
if [[ ${1:-} != --wait && -n ${LLV_GATE_LOCK_DIR:-} ]]; then
  absolute='^/'
  if [[ $OSTYPE == msys || $OSTYPE == cygwin ]]; then
    absolute='^([a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+([\\/]|$))'
  fi
  if [[ ! $LLV_GATE_LOCK_DIR =~ $absolute ]]; then
    echo "gate-slot: LLV_GATE_LOCK_DIR must be an absolute path" >&2
    exit 2
  fi
fi
# Only the explicitly selected Linux export uses this contract. The first
# process after the clean caller shell is the policy reader, never Bun.
if [[ ${1:-} == --record-isolated ]]; then
  shift
  [[ ${BASH_SOURCE[0]} == "$PWD/scripts/gate-slot.sh" && $PWD == "$(pwd -P)" ]] ||
    { echo "isolated record refused" >&2; exit 69; }
  exec /usr/bin/python3 -I -S "$PWD/scripts/isolated-exec.py" record "$@"
fi
gate_bun=${LLV_GATE_BUN:-bun}
if [[ -z ${LLV_GATE_BUN:-} && -f /.dockerenv && -x /usr/local/bin/bun-container && $(command -v bun) == /usr/local/bin/bun ]]; then
  gate_bun=/usr/local/bin/bun-container
fi
# Recording/waiting is outside admission: a waiter must never take a slot.
if [[ ${1:-} == --record || ${1:-} == --wait ]]; then
  exec "$gate_bun" "$(dirname "${BASH_SOURCE[0]}")/gate-wait.ts" "$@"
fi
admit_bun=("$gate_bun")
owned_bun=("$gate_bun")
isolated_wrapper=no
if [[ ${1:-} == --isolated-wrapper ]]; then
  shift
  [[ -n ${LLV_ISOLATED_SOURCE:-} && ${LLV_GATE_RUNNER:-} == off &&
     ${1:-} == "$PWD/.gate/bin/bun" && ${2:-} == test ]] ||
    { echo "isolated wrapper refused" >&2; exit 69; }
  isolated_wrapper=yes
  admit_bun=(/usr/bin/python3 -I -S "$PWD/scripts/isolated-exec.py" admission)
  owned_bun=(/usr/bin/python3 -I -S "$PWD/scripts/isolated-exec.py" runner)
fi
slots=${LLV_GATE_SLOTS:-6}
if [[ ! "$slots" =~ ^[1-9][0-9]*$ ]]; then
  echo "LLV_GATE_SLOTS must be a positive integer" >&2
  exit 2
fi
if [[ $# -eq 0 ]]; then echo "usage: gate-slot.sh command [args...]" >&2; exit 2; fi
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=11264}"
poll=${LLV_GATE_POLL_SECONDS:-2}

# CPU placement: the same defaults as src/lib/runtime/cpuPlacement.ts. Each
# setting is read as DELEGATUS_X, then as the LLV_X an entry point folds it into.
# owned-runner always applies CPUWeight=10 and IOWeight=10 to the check service,
# including the no-placement and namespace handoff paths.
# That launcher also enforces the measured TasksMax from gate-tasks.ts and
# reports each gate unit's task peak before its cgroup is collected.
slice=${LLV_GATE_SLICE:-delegatus-agents-work.slice}
# The machine's online CPUs whatever this process's affinity, like onlineCpuCount.
cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
whole=$(( cpus * 3 / 4 )); (( whole >= 1 )) || whole=1
aggregate=${DELEGATUS_WORK_CPU_QUOTA:-${LLV_WORK_CPU_QUOTA:-$(( whole * 100 ))}}; aggregate=${aggregate%\%}
scope_quota=${DELEGATUS_WORK_SCOPE_CPU_QUOTA:-${LLV_WORK_SCOPE_CPU_QUOTA:-300}}; scope_quota=${scope_quota%\%}
for value in "$aggregate" "$scope_quota"; do
  if [[ ! "$value" =~ ^[1-9][0-9]*$ ]]; then echo "gate-slot: CPU quotas must be positive percentages" >&2; exit 2; fi
done
refuse() {
  echo "gate-slot: CPU containment for gates is unavailable: $1. Set DELEGATUS_AGENT_CPU=off to run without CPU placement." >&2
  exit 69
}
cpu_applies() {
  [[ ${DELEGATUS_AGENT_CPU:-${LLV_AGENT_CPU:-auto}} != off && $(uname -s 2>/dev/null) == Linux && ! -f /.dockerenv && ${LLV_DOCKER_NSENTER_SHIMS:-} != 1 ]]
}
user_manager() {
  command -v systemd-run >/dev/null && command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1
}
own_cgroup() {
  local line
  { while IFS= read -r line; do [[ $line == 0::* ]] && { echo "${line#0::}"; return 0; }; done < "${LLV_GATE_CGROUP_FILE:-/proc/self/cgroup}"; } 2>/dev/null
  return 1
}
# The user manager accepts CPU properties even where an ancestor keeps the cpu
# controller off (DisableControllers=cpu, an undelegated slice), and the scope
# then runs with no controls; only the kernel files prove the quotas hold.
# A worker leaf inherits its service's ceiling. Require a finite gate ancestor
# below the work slice and a finite work-slice ceiling.
cpu_quota_effective() {
  local root=${LLV_GATE_CGROUP_ROOT:-/sys/fs/cgroup} group own="" above="" control_group work_group candidate_quota
  group=$(own_cgroup) && [[ $group == */"$slice"/* ]] || { echo "the gate's cgroup ${group:-(unreadable)} is outside $slice"; return 1; }
  work_group=${group%%/"$slice"/*}/$slice
  control_group=$group
  while [[ -n $control_group && $control_group != "$work_group" ]]; do
    candidate_quota=""
    { read -r candidate_quota _ < "$root$control_group/cpu.max"; } 2>/dev/null || true
    if [[ $candidate_quota =~ ^[0-9]+$ ]]; then own=$candidate_quota; break; fi
    control_group=${control_group%/*}
  done
  { read -r above _ < "$root$work_group/cpu.max"; } 2>/dev/null
  [[ $own =~ ^[0-9]+$ && $above =~ ^[0-9]+$ ]] && return 0
  echo "the kernel applied no CPU quota to $group (cpu.max ${own:-absent}, $slice cpu.max ${above:-absent}); the cpu controller is off on an ancestor"
  return 1
}
verified_exec() {
  local reason
  reason=$(cpu_quota_effective) || refuse "$reason"
  exec "$@"
}
# The command runs through this script once more inside its new scope, which
# checks the kernel's controls before it execs the command in place.
if [[ ${1:-} == --in-cpu-scope ]]; then shift; verified_exec "$@"; fi

# The pre-push parent owns local privacy and dispatches its heavy --admitted
# half itself. Admitting the parent here would classify it as ineligible and
# turn the runner off before that dispatch. Keep its existing execution and
# cleanup fence without taking a local slot. Its owning service contains
# privacy and the remote client; heavy checks take their slot on the runner.
pre_push_parent() {
  local script expected root directory
  if [[ $# -eq 3 && ( ${1##*/} == bun || ${1##*/} == bun-container || ${1##*/} == bun.exe ) && ${2##*/} == local-gate.ts && $3 == pre-push ]]; then
    script=$2; expected=scripts/local-gate.ts
  elif [[ $# -ge 2 && ( ${1##*/} == bash || ${1##*/} == sh ) && ${2##*/} == pre-push ]]; then
    script=$2; expected=.githooks/pre-push
  elif [[ ${1##*/} == pre-push ]]; then
    script=$1; expected=.githooks/pre-push
  else
    return 1
  fi
  [[ -f $script ]] || return 1
  directory=$(cd -- "$(dirname -- "$script")" && pwd -P) || return 1
  root=$(git -C "$directory" rev-parse --show-toplevel 2>/dev/null) || return 1
  root=$(cd -- "$root" && pwd -P) || return 1
  [[ $directory/${script##*/} == "$root/$expected" && -d $root/scripts/gate-runner ]]
}
# Inside an agent signal domain the gate service enters the caller's
# namespaces before the command runs (src/lib/runtime/sandboxGateEntry.ts), so
# the command keeps the gate's limits and the agent's signal boundary. Only
# without a user manager does it run in a leaf of the agent's own scope, whose
# memory cap then applies; that fallback is announced, never silent.
run() {
  # A caller that names no deadline sends a heavy command of its own: a build
  # or a whole suite of any project. The runner's own default of fifteen
  # minutes stopped healthy ones and their work was run again, so such a
  # command gets an hour. Hooks and comparators pass their own deadlines.
  export LLV_OWNED_RUN_TIMEOUT_MS="${LLV_OWNED_RUN_TIMEOUT_MS:-3600000}"
  if [[ -n ${LLV_GATE_WAIT_STARTED:-} ]]; then
    printf 'running\n' > "$LLV_GATE_WAIT_STARTED"
    unset LLV_GATE_WAIT_STARTED
  fi
  # Queue messages go through the recorder. Once admitted, both streams use
  # the open log so a dead recorder cannot break the supervisor's output.
  claim_recorded_dispatch() {
    local phase_file=${LLV_GATE_TERMINAL_PHASE_FILE:-} phase_temp dispatch_file=${LLV_GATE_TERMINAL_DISPATCH_FILE:-}
    if [[ ${isolated_wrapper:-} == yes ]]; then
      phase_file=$LLV_GATE_TIMING_DIRECTORY/gate-phase
      dispatch_file=$LLV_GATE_TIMING_DIRECTORY/gate-dispatched
    elif [[ -z ${LLV_GATE_TERMINAL_BINDING:-} ]]; then
      return 0
    fi
    if [[ -z $phase_file ]]; then echo "gate-slot: recorded dispatch claim is missing" >&2; exit 69; fi
    phase_temp=$(mktemp "${phase_file}.XXXXXXXX")
    printf 'dispatch\n' > "$phase_temp"
    if ln "$phase_temp" "$phase_file" 2>/dev/null; then
      rm -f -- "$phase_temp"
    else
      rm -f -- "$phase_temp"
      if [[ $(<"$phase_file") != dispatch ]]; then exit 137; fi
    fi
    if [[ -n $dispatch_file ]]; then printf 'admitted\n' > "$dispatch_file"; fi
    exec 2>&1
  }
  # A nested worker has already passed this publication admission.
  unset LLV_GATE_PUBLICATION_ADMIT_BY
  if [[ -n ${LLV_SIGNAL_SANDBOX:-} ]] && ! user_manager; then
    echo "gate-slot: no reachable systemd user manager, so no gate service with MemoryMax=${LLV_GATE_MEM:-14G}; running in a bounded leaf of this agent's own scope instead, under the agent's memory cap" >&2
    claim_recorded_dispatch
    exec "${owned_bun[@]}" "$(dirname "${BASH_SOURCE[0]}")/owned-runner.ts" --namespace "$@"
  fi
  if cpu_applies; then
    user_manager || refuse "no reachable systemd user manager"
    systemctl --user set-property --runtime "$slice" CPUWeight=100 "CPUQuota=${aggregate}%" CPUQuotaPeriodSec=20ms >/dev/null 2>&1 \
      || refuse "the user manager refused the quota for $slice"
    export LLV_OWNED_RUN_CPU_SLICE="$slice" LLV_OWNED_RUN_CPU_QUOTA="$scope_quota"
    claim_recorded_dispatch
    exec "${owned_bun[@]}" "$(dirname "${BASH_SOURCE[0]}")/owned-runner.ts" /bin/bash "${BASH_SOURCE[0]}" --in-cpu-scope "$@"
  fi
  if user_manager; then
    claim_recorded_dispatch
    exec "${owned_bun[@]}" "$(dirname "${BASH_SOURCE[0]}")/owned-runner.ts" "$@"
  fi
  claim_recorded_dispatch
  exec "${owned_bun[@]}" "$(dirname "${BASH_SOURCE[0]}")/owned-runner.ts" --portable "$@"
}
# Bind the bypass to the wrapper that took this branch. The marker can
# cross exec and service handoff, but it cannot identify a descendant.
unset LLV_GATE_HOOK_WRAPPER_IDENTITY
if pre_push_parent "$@"; then
  if [[ -r /proc/$BASHPID/stat ]] && IFS= read -r wrapper_stat < "/proc/$BASHPID/stat"; then
    read -ra wrapper_fields <<< "${wrapper_stat##*) }"
    export LLV_GATE_HOOK_WRAPPER_IDENTITY="$BASHPID:${wrapper_fields[19]}"
  fi
  # Only this dispatch bypasses a slot. A nested or generic heavy dispatch
  # must clear the recorder's phase before it can obtain its own grant.
  export LLV_GATE_RECORD_WAIT_ONLY="${LLV_GATE_RECORD_WAIT_REQUEST:-}"
  if [[ -n "$LLV_GATE_RECORD_WAIT_ONLY" && -n ${LLV_GATE_RECORD_WAIT_PARENT:-} ]]; then
    export LLV_OWNED_RUN_PARENT_IDENTITY="$LLV_GATE_RECORD_WAIT_PARENT"
  fi
  unset LLV_GATE_RECORD_WAIT_REQUEST LLV_GATE_RECORD_WAIT_PARENT
  run "$@"
fi
recorded_wait_only=${LLV_GATE_RECORD_WAIT_ONLY:-}
unset LLV_GATE_RECORD_WAIT_REQUEST LLV_GATE_RECORD_WAIT_PARENT LLV_GATE_RECORD_WAIT_ONLY

# Keep the ticket until a slot is locked and its admission is committed.
# CPU waits precede the owned runner's execution deadline.
lock_dir=${LLV_GATE_LOCK_DIR:-/var/tmp}
mkdir -p "$lock_dir"
admission="$(dirname "${BASH_SOURCE[0]}")/cpu-admission.ts"
# A nested command continues an already admitted job. The helper validates
# the parent start identity and its kernel-held slot before reusing it.
reuse_code=0
"${admit_bun[@]}" "$admission" --reuse-slot || reuse_code=$?
if [[ $reuse_code == 0 ]]; then run "$@"; fi
if [[ $reuse_code != 75 ]]; then exit "$reuse_code"; fi
# A top-level heavy command may run on the gate runner instead
# (docs/design/remote-gate-runner.md §8.3). The runner file sits under the
# passwd home, which agents' private HOME and XDG_CONFIG_HOME do not hide. The
# client either exits with the remote verdict or writes "here", and the command
# is then admitted and run on this machine as before. A saturation decision
# is advisory: it skips no pressure, queue, slot or containment checks below.
runner_client="$(dirname "${BASH_SOURCE[0]}")/gate-runner/client.ts"
# Recorded invocations bind their run ID to a local service receipt before
# dispatch. Keep those runs on this host so remote setup cannot lose custody.
if [[ ${LLV_GATE_RUNNER:-} != off && -z ${LLV_GATE_TERMINAL_BINDING:-} && ( ${NODE_ENV:-} != test || -n ${LLV_GATE_WAIT_STARTED:-} ) && -f $runner_client && $(uname -s 2>/dev/null) == Linux ]] \
  && [[ -n ${LLV_GATE_RUNNER:-} || -n ${LLV_GATE_RUNNER_CONFIG:-} || -f "$(getent passwd "$(id -u)" | cut -d: -f6)/.config/delegatus/gate-runner.json" ]]; then
  runner_decision=$(mktemp "${TMPDIR:-/tmp}/gate-runner-decision.XXXXXXXX")
  # The client runs as a job so a TERM or INT sent to this shell reaches it:
  # it stops the remote run and confirms the stop before it exits.
  LLV_GATE_RUNNER_DECISION=$runner_decision "$gate_bun" "$runner_client" "$@" <&0 &
  runner_pid=$!
  trap 'kill -TERM "$runner_pid" 2>/dev/null || true' TERM
  trap 'kill -INT "$runner_pid" 2>/dev/null || true' INT
  runner_code=0
  while :; do
    runner_code=0; wait "$runner_pid" || runner_code=$?
    kill -0 "$runner_pid" 2>/dev/null || break
  done
  trap - TERM INT
  runner_here=$(<"$runner_decision"); rm -f -- "$runner_decision"
  if [[ $runner_here != here ]]; then exit "$runner_code"; fi
  export LLV_GATE_RUNNER=off
fi
# MSYS/Cygwin shell PIDs differ from the Windows PIDs the native Bun helper
# probes. The shell's virtual proc file supplies its native PID.
owner_pid=$$
winpid_file="${LLV_GATE_PROC_ROOT:-/proc}/$$/winpid"
if [[ -r "$winpid_file" ]]; then owner_pid=$(< "$winpid_file"); fi
if [[ ! "$owner_pid" =~ ^[1-9][0-9]*$ ]]; then
  echo "gate-slot: the shell's native owner PID is invalid" >&2
  exit 2
fi
# The shell's pauses after a lost lock race are admission time too. Keep one
# ledger interval alive until the successful claim, including helper handoffs.
wait_dir=""
end_cpu_wait() {
  if [[ -n "$wait_dir" ]]; then
    touch "$wait_dir/done"
    wait "$wait_pid" || true
    rm -rf -- "$wait_dir"
    wait_dir=""
  fi
}
if [[ -n ${LLV_CPU_WAIT_ROOTS:-} && ${LLV_CPU_WAIT_ROOTS:-} != '[]' ]]; then
  wait_dir=$(mktemp -d "${TMPDIR:-/tmp}/delegatus-cpu-wait.XXXXXXXX")
  "${admit_bun[@]}" "$admission" --watch-wait "$wait_dir" "$owner_pid" &
  wait_pid=$!
  trap end_cpu_wait EXIT
  trap 'end_cpu_wait; exit 130' INT TERM
  while [[ ! -f "$wait_dir/ready" ]]; do
    kill -0 "$wait_pid" 2>/dev/null || { echo "gate-slot: CPU wait monitor did not start" >&2; exit 70; }
    sleep 0.02
  done
fi
# Propagate helper failures; only a lost slot race retries.
claim() {
  local code=0
  "${admit_bun[@]}" "$admission" --claim "$queue_key" "$owner_pid" "$@" || code=$?
  if [[ $code != 0 && $code != 75 ]]; then exit "$code"; fi
  return "$code"
}
try_lock() {
  local code=0
  if command -v flock >/dev/null; then flock -n "$1" || code=$?
  else "${admit_bun[@]}" "$admission" --lock-fd "$1" || code=$?; fi
  if [[ $code != 0 && $code != 1 ]]; then exit "$code"; fi
  return "$code"
}
# Linux flock can hold an exclusive lock on a read-only descriptor. Open the
# same inode from the host and the Viewer's read-only bind. Only a writable
# caller can provision a missing file, and a concurrent creator wins.
shared_lock_file() {
  [[ -f $1 ]] ||
    { [[ ! -e $1 && ! -L $1 ]] && (set -o noclobber; : >"$1"); } ||
    [[ -f $1 ]]
}
# Keep the claim across the owned runner's execution and cleanup, even where
# exec cannot preserve the shell's native PID. The runner inherits the Unix
# lock descriptors for its own lifetime and for nested-slot proof.
run_claimed() {
  local runner="" signal="" result
  trap 'signal=TERM; if [[ -n $runner ]]; then kill -TERM "$runner" 2>/dev/null || true; fi' TERM
  trap 'signal=INT; if [[ -n $runner ]]; then kill -INT "$runner" 2>/dev/null || true; fi' INT
  end_cpu_wait
  run "$@" <&0 &
  runner=$!
  if [[ -n $signal ]]; then kill -s "$signal" "$runner" 2>/dev/null || true; fi
  while :; do
    result=0; wait "$runner" || result=$?
    kill -0 "$runner" 2>/dev/null || break
  done
  runner=""
  "${admit_bun[@]}" "$admission" --release-slot "$queue_key" "$owner_pid" || {
    echo "gate-slot: could not release the completed command's slot" >&2
    if [[ $result == 0 ]]; then result=1; fi
  }
  exit "$result"
}
queue_key="command:bounded:drained:$$:$RANDOM:$RANDOM"
slot_search=$slots
# Prepared types reserve the first shared slot across the headroom check
# and the whole plan. Two cold container publishers cannot both spend the
# same memory sample while their compilers are still starting.
if [[ -n ${LLV_GATE_PUBLICATION_MEMORY_BYTES:-} ]]; then slot_search=1; fi
while :; do
  if [[ -n $recorded_wait_only ]]; then
    LLV_GATE_RECORD_WAIT_ONLY="$recorded_wait_only" "${admit_bun[@]}" "$admission" --wait "$queue_key" "$owner_pid"
  else
    "${admit_bun[@]}" "$admission" --wait "$queue_key" "$owner_pid"
  fi
  if [[ $OSTYPE == msys || $OSTYPE == cygwin ]]; then
    # Native Windows uses the shared queue's atomic claim and the native
    # wrapper PID as its slot proof.
    if claim portable; then run_claimed "$@"; fi
  else
    # Serialize current final claims. The cap lock identifies this particular
    # slot's protocol and stays held alongside fd 9 for the runner's lifetime.
    claim_file="$lock_dir/llv-heavy-gate.claim.lock"
    if ! { shared_lock_file "$claim_file" && exec 8<"$claim_file"; } 2>/dev/null; then
      echo "gate-slot: cannot open the shared claim lock; provision it in the writable host lock directory" >&2
      exit 69
    fi
    if try_lock 8; then
      usable=false
      for ((i=1; i<=slot_search; i++)); do
        slot_file="$lock_dir/llv-heavy-gate.slot$i.lock"
        cap_file="$lock_dir/llv-heavy-gate.slot$i.cap$slots.lock"
        if ! { shared_lock_file "$slot_file" && exec 9<"$slot_file"; } 2>/dev/null; then continue; fi
        if ! { shared_lock_file "$cap_file" && exec 7<"$cap_file"; } 2>/dev/null; then
          exec 9<&-
          continue
        fi
        usable=true
        if try_lock 9; then
          if try_lock 7 && claim "$i"; then
            exec 8<&-
            run_claimed "$@"
          fi
          break
        fi
        exec 9<&- 7<&-
      done
      exec 9<&- 7<&-
      if [[ $usable == false ]]; then
        echo "gate-slot: cannot open a shared slot and cap lock pair for LLV_GATE_SLOTS=$slots; provision the pair in the writable host lock directory" >&2
        exit 69
      fi
    fi
    exec 8<&-
  fi
  sleep "$poll"
done
