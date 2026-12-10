# Separate Viewer and agent cgroups inside a managed Docker container (revision 4)

## Requirement and decisions

**Requirement** (paraphrased from the Delegatus board task created 2026-11-30, split
from the build lane of #4709): keep the Viewer responsive when agents in the same
Docker container load CPU and disk. On Docker installs, every agent the Viewer starts
shares the Viewer's container cgroup, so the container's weights give the Viewer no
priority over its own agents. The supported co-resident Docker path needs distinct
serving and agent CPU and I/O cgroups, with kernel readback of membership and weights
under synthetic contention.

**Operator decisions, 2026-12-07 (binding):**

1. This revision closes both P1 findings of the final revision-3 review. Implementation
   follows it.
2. Rollback recreates the container, and the agents in it restart. The hot rollback
   that kept agents alive across a downgrade is removed, together with every mechanism
   that existed only for it (the in-place `collapse` command, the stager's collapse
   step and the recovery-host capability label).
3. Normal priority. Qualification starts with launch, stop, restart and rollback, then
   measures CPU and I/O. It runs in a separate temporary Linux VM with pinned Docker,
   runc and I/O controller type.

**Status.** Design only, written against main `5a13b2f9` (2026-12-08). It replaces
revisions 1 to 3, which stay in the task's evidence as the record. A read-only
observation of the installation on 2026-12-08 19:23 UTC found Docker Engine 29.10.1,
containerd 2.4.2, runc 1.6.0 as the default runtime, the systemd cgroup driver and
cgroup v2. No cgroup, container or Docker setting was written.

**External sources, read 2026-12-08:**

- Moby `daemon/oci_linux.go` (`withCommonOptions`, master): the init binary is
  prepended only when `HostConfig.PidMode.IsPrivate()`. Managed Viewers run with
  `--pid host`, so they never get docker-init. The container's init is the Viewer's own
  exec chain.
- opencontainers/cgroups `fs2/io.go` (`setIo`, the cgroup library runc uses): a
  `--blkio-weight` value is written unchanged to `io.bfq.weight` when that file exists.
  Otherwise it is converted with `ConvertBlkIOToIOWeightValue` (1000 becomes 10000) and
  written to `io.weight`.
- Kernel documentation: `io.weight` is the proportional control of the iocost
  controller (`CONFIG_BLK_CGROUP_IOCOST`, admin-guide/cgroup-v2). `io.bfq.weight`
  (1..1000) is BFQ's cgroup interface (`CONFIG_BFQ_GROUP_IOSCHED`, block/bfq-iosched).
  `io` is a domain controller and cannot be enabled in a threaded subtree.

## 1. Problem on current main

| Path | Code | Cgroup | Priority |
|---|---|---|---|
| Viewer container | `src/runtime-host/candidateContainer.ts:175-217`: `SERVING_CONTAINER_PRIORITY` (`:203`, defined in `containerPriority.ts:3-5`: `--cgroup-parent user.slice --cgroupns private --cpu-shares 51200 --blkio-weight 1000`), `--restart` from Compose `unless-stopped` (`:201`, `docker-compose.yml:96`), `--pid host` (`:206`), `--privileged` (`:207`). The command `sh -c … exec bun-container … next start` (`docker-compose.yml:98-105`) makes the Viewer the container's init | `user.slice/docker-<id>.scope` | the whole scope: `cpu.weight` 2451 |
| Managed engine launches: structured hosts, headless runs and resumes, provider-backed Claude, pinned Copilot and Antigravity | `managedLaunch`, `src/lib/runtime/agentSignalSandbox.ts:299-307` | the same scope | nice 10, ionice BE 7 |
| Direct engine-name calls | name shims, `Dockerfile:92-152`, which run `nsenter -t 1 -m -p -C` (`:120`). Namespace entry leaves cgroup membership unchanged | the same scope | nice 10, ionice BE 7 |
| Viewer-started work | `wrapWorkCommand` (`src/lib/runtime/cpuPlacement.ts:266-271`), called from `src/lib/pipelines/git.ts:2358`, `src/lib/workflows/provision.ts:149` and `src/lib/selfUpdate/steps.ts:591`. `planAgentCpu` returns null in a container | the same scope | nice 0 |
| Release work | `wrapReleaseCommand` (`cpuPlacement.ts:275-282`, `selfUpdate/steps.ts:590`) | the same scope | nice 0 |
| Gate workers | `scripts/gate-slot.sh:111-137`, `scripts/owned-runner.ts:87-95` (section 4.7) | a host user-manager service, or the caller's cgroup | service weights, or inherited |
| Background maintenance | `src/lib/maintenance/backgroundPriority.ts:129-170` | a host maintenance scope when the user manager answers, else the Viewer's cgroup | nice 10 |

Every engine, its descendants and every Viewer-started work command share one CPU and
I/O cgroup with the Viewer. Only nice separates engines from the Viewer (10 against 0),
and Viewer-started work runs at the Viewer's nice 0. The outer weights from #4709 (the
serving scope at 2451 against `user-<uid>.slice` at 100) are correct and stay. In
Docker the memory plan is `watchdog` and reads no cgroup path
(`src/lib/runtime/agentMemory.ts:384-389`).

## 2. Options

- **A. Two delegated leaves inside the serving scope (chosen).** With a private cgroup
  namespace and a writable cgroupfs, runc leaves the scope's `cgroup.procs` and
  `cgroup.subtree_control` writable by the container user (observed in revision 2). The
  Viewer creates `serving` and `agents`, moves every scope process into `serving`,
  enables the controllers and writes leaf weights. It needs no new privilege, host unit
  or daemon setting, and agents stay inside the container's lifetime.
- **B. Host user-manager scopes for every engine.** Needs lingering, a user bus that
  engines can reach and `io` delegation, which takes a root `Delegate=` change on the
  host. It also moves agents out of the container's lifetime. Deferred.
- **C. A separate agent container driven by `docker exec`.** Loses direct PIDs and
  process groups. Rejected.
- **D. A threaded subtree.** `io` is a domain controller, so the I/O half of the
  requirement fails. Rejected.
- **E. Qualify by runtime version only.** Cannot see `--runtime`, a non-runc default, a
  rootless daemon or runc's exec fallback. Replaced by the empirical probe of
  section 4.1.

## 3. Decisions

1. Option A. Leaf weights: `serving` 1000 and `agents` 20 for CPU and I/O, the same
   values as `VIEWER_WEIGHT` and `AGENT_WEIGHT` (`bin/service-priority.mjs:8-9`). The
   scope keeps Docker's weights.
2. The deploy adapter qualifies a container once, when it creates it as its own
   deployment's candidate. The qualification is one environment variable in the
   container's immutable configuration.
3. The Viewer process applies the split itself, at every boot of a qualified container,
   before any route is served. No helper process applies it.
4. The commit record that authorizes placement names the Viewer process that applied
   the split. A record left by an earlier boot is inert and is replaced.
5. A split is removed only by recreating its container. Agents in a removed container
   end and resume through the existing recovery paths. Nothing undoes a split at run
   time.
6. Gate dispatch, the signal sandbox and the #4709 host boundary stay as they are.

## 4. Mechanism

### 4.1 Qualification by the deploy adapter

`start-candidate` qualifies a candidate only when `startCandidate` creates a new
container (`scripts/runtime-host-viewer-adapter.ts:515-526`, `createCandidateContainer`
at `:551-557`) and `DELEGATUS_AGENT_CPU` is not `off`. It runs inside the deployment,
under the action's 60 s deadline (`src/runtime-host/deploymentAdapter.ts:48`).

1. **Probe the exact runtime.** `docker run --rm` from the candidate image with the
   cgroup-relevant flags exactly as `viewerCandidateDockerArgs` builds them
   (`SERVING_CONTAINER_PRIORITY`, `--pid host`, `--privileged`, `--user`), plus
   `--network none`, no mounts and the label `dev.live-log-viewer.split-probe=1`. Its
   command is `bun-container run scripts/docker-cgroup-split.ts probe`, which runs the
   same apply code as the Viewer (section 4.2) against the probe's own scope, prints
   its state line and sleeps 30 s. The probe therefore expires even if the adapter
   dies.
2. **Verify.** The state line must read `split` within 10 s. The host
   `/proc/<State.Pid>/cgroup`, read by the adapter, must end in
   `docker-<id>.scope/serving`, and `/proc/<pid>/cmdline` must be the probe's command.
   `docker exec --user 0 <probe> cat /proc/self/cgroup` and the same call as the
   service user must both read `0::/serving`. This proves runc's exec fallback into the
   init's cgroup for this runtime, daemon, kernel and image.
3. **Remove** the probe by the ID recorded at its start and verify that it is gone.
4. **Qualify.** Only then does the candidate's `docker run` get
   `-e LLV_DOCKER_CGROUP_SPLIT=1`. Any other result leaves the candidate unsplit, and
   the reason goes into the deploy's `localChecks`.
5. **Recheck after readiness.** `docker exec --user 0 <candidate> cat /proc/self/cgroup`
   must read `0::/serving`, and the host read of `State.Pid` must end in `/serving`. A
   failed exec refuses the candidate through the existing refusal path, because
   retirement depends on `docker exec`.

Budget example: probe start 1 to 3 s, state line at most 10 s, two execs at most 2 s
each, removal at most 5 s. The probe uses at most 20 s of the 60 s action, and a
timeout at any step ends qualification with `probe-timeout` and an unsplit candidate.
An image without `scripts/docker-cgroup-split.ts` fails the probe and stays unsplit.

No other path qualifies a container. The rollback path's recreation of a missing
previous container (`startRollbackIncumbent` to `createCandidateContainer`,
`:586-596`) creates it unsplit, and an adapter from before this change never sets the
variable.

### 4.2 Apply, in the Viewer, at every boot

`register()` in `src/instrumentation.ts:27-51` calls `applyDockerCgroupSplit()` in its
serving branch (`NEXT_RUNTIME` is `nodejs` outside the build phase), right after the
environment alias fold and before the runtime module loads: once per process and
before any route is served. A build never reaches it. The new module
`src/lib/runtime/dockerCgroupSplit.ts` uses synchronous `node:fs` calls only and
resolves no state directory. The same module backs the probe's
`scripts/docker-cgroup-split.ts`.

**Preconditions.** Any failure gives `unsplit:<reason>` and writes nothing:
`LLV_DOCKER_CGROUP_SPLIT=1`; `DELEGATUS_AGENT_CPU` (or `LLV_AGENT_CPU`) is not `off`;
`/sys/fs/cgroup` is cgroup2; `/proc/self/cgroup` reads exactly `0::/`; the root
`cgroup.type` is `domain`; the root has no child cgroups; `cpu` is listed in
`cgroup.controllers`; the root `cgroup.procs` and `cgroup.subtree_control` are
writable.

**Steps:**

0. **Renew.** Delete the record directory if it exists. Apply runs once per container
   boot, so any record found here belongs to an earlier boot (section 4.3).
1. `mkdir serving agents`.
2. At most 20 rounds, 10 ms apart: move every PID listed in the root `cgroup.procs` to
   `serving/cgroup.procs` (ignore ESRCH), then write `+cpu` to the root
   `cgroup.subtree_control`. EBUSY means a `docker exec` arrived during the round, so
   the round repeats. Any other error, or 20 failed rounds, starts rollback.
3. Write `serving/cpu.weight` 1000 and `agents/cpu.weight` 20 and read both back.
4. I/O, one file at a time. If `io` is not in `cgroup.controllers`, record
   `io: unavailable`. Otherwise write `+io`, then write each weight file that exists in
   the leaves and read it back: `io.weight` `default 1000` and `default 20` (iocost);
   `io.bfq.weight` 181 and 20 (BFQ, `bfqWeight` in `bin/service-priority.mjs:12-17`).
   If neither file exists, write `-io` and record `unavailable`. A failed write or
   readback writes `-io` and records `failed:<file>`, or `stuck` if `-io` fails too.
   The CPU split stays either way. This step checks controller readback only; device
   effect is measured in section 9.
5. **Verify.** The root `cgroup.procs` is empty; this process and every ancestor up to
   the container's init read `0::/serving`; both leaf inodes are unchanged; both weights
   read back.
6. **Commit.** Write the record (section 4.3) to a temporary name inside a new
   0700 directory and rename it into place. The rename is the last action.

**Rollback** runs in the same thread when any step before 6 fails: write `-io` and
`-cpu`, move every PID from both leaves back to the root, remove both leaves. The
result is `rolled-back:<reason>`, or `degraded:<reason>` naming the residue. Neither
state has a record, so placement stays inactive.

**Bound.** The only wait is step 2, at most 20 × 10 ms = 200 ms, plus single-file
kernel writes. The expected total is under 0.5 s. The step prints its state, start,
end and duration as one JSON line on stdout (`docker logs`), which is the label
monitoring reads. A kernel write that blocked would hold startup: a candidate then
fails readiness and the deployment removes it, and a restarted container shows up in
the existing health probes.

**Why in the Viewer process (P1 on apply timeouts).** Revision 3 ran apply as a shell
child with a 2 s deadline. Killing the shell could leave its rename child running, and
that child published the record after rollback had removed it. With no child, the
thread that writes the record is the thread that runs rollback. The record is written
only after every verification passed and only when no rollback ran. Nothing revokes a
split at run time (section 5.7), so no revocation can race the write either.

### 4.3 Commit record and placement predicate

The record lives at `/tmp/.delegatus-cgroup-split-<uid>/committed`, in the container's
writable layer. Compose binds only `/tmp/claude-<uid>` under `/tmp`
(`docker-compose.yml:34`). The writable layer survives a stop and start of the same
container, so the record is bound to the boot.

Contents, one line: `v2 <boot-id> <owner-pid> <owner-starttime> <serving-inode>
<agents-inode>`. `<boot-id>` is `/proc/sys/kernel/random/boot_id`. The owner is the
process that ran apply, the Viewer. `<owner-starttime>` is field 22 of
`/proc/<pid>/stat`. The inodes come from `stat -c %i` on both leaves.

**Placement predicate**, the only test any placer uses (one implementation, in the
helper of section 4.4). All six must hold:

1. The caller's `/proc/self/cgroup` reads exactly `0::/serving`.
2. The record directory is a real directory owned by the caller's uid with mode 0700,
   and the record is a regular file owned by the caller's uid.
3. `<boot-id>` equals the current boot ID.
4. `/proc/<owner-pid>/stat` shows `<owner-starttime>`, and `/proc/<owner-pid>/cgroup`
   reads `0::/serving`. The owner is alive, is the same process and is in the caller's
   cgroup namespace.
5. The current inodes of `serving` and `agents` equal the recorded ones.
6. `agents/cpu.weight` reads exactly `20`.

A `docker stop` and `docker start`, a `docker restart`, a restart-policy restart after a
crash, a dockerd restart and a machine reboot all start a new init. The old record then
fails check 3 or check 4 until the new boot's apply replaces it. An `agents` leaf with
weight 20 in an unsplit container, or one seen through `--cgroupns host`, fails check
1, 4 or 5. A reused owner PID cannot carry the same start time within one boot ID.

### 4.4 Placement

The helper `/usr/local/bin/delegatus-agent-leaf` is a POSIX sh script installed in the
image's `runtime` stage, so `published` and `local` inherit it:

```sh
#!/bin/sh
case ${DELEGATUS_AGENT_CPU:-${LLV_AGENT_CPU:-auto}} in off) exec "$@" ;; esac
if delegatus_split_committed; then   # the six-part predicate of section 4.3, inline
  { printf '0\n' > /sys/fs/cgroup/agents/cgroup.procs; } 2>/dev/null \
    || printf 'Delegatus: agent cgroup placement refused; running in place\n' >&2
fi
exec "$@"
```

Contract: exactly one `exec` on every path with argv unchanged; the same PID and process
group; no descriptor opened or closed outside the scoped redirections; the exit status
and signal are the command's; one stderr line only when a valid predicate meets a
refused write. Writing `0` moves the helper itself, so the command and all its
descendants, including `setsid` orphans, inherit `agents`. Kernel paths are fixed; a
test-only root override applies only under the focused test harness, as
`LLV_TEST_CPU_PLACEMENT_CGROUP_ROOT` does today.

Seams, all calling this one helper:

1. **`managedLaunch`** (`agentSignalSandbox.ts:299-307`), when `bridged`: prefix the
   helper before `/usr/bin/nice`. This covers structured hosts, headless runs and
   resumes, provider-backed Claude, pinned Copilot and Antigravity, and both
   signal-sandbox branches.
2. **Engine name shims** (`Dockerfile:98-102`, exec at `:120`): for
   `claude|codex|copilot|agy` without `LLV_MANAGED_AGENT_LAUNCH=1`, exec the helper in
   front of `nsenter`. `bun`, `uv`, `just`, `tailscale` and `docker` are left alone.
3. **`wrapWorkCommand`** (`cpuPlacement.ts:266-271`): when `planAgentCpu` returns
   null, the mode is `auto` and `LLV_DOCKER_NSENTER_SHIMS=1`, return
   `{command: helper, args: [command, ...args]}`. This covers publication install,
   checks and push with their hooks, workflow setup and non-release self-update work.
4. **Left in `serving`:** `wrapReleaseCommand`; the retirement guard, which must share
   the Viewer's cgroup (`src/lib/state/managedRetirementGuard.ts:36-37`); helpers the
   Viewer runs through the `bun` shim; MCP servers the Viewer starts; background
   maintenance, which keeps leaving through the user manager when one answers.

`planAgentCpu` and `AgentCpuPlan` are unchanged; Docker placement never yields a
truthy CPU plan.

### 4.5 Retirement of a split container on a forward deploy

On main, a deploy keeps agents alive: the incumbent's retirement guard (or, for an
unresponsive candidate during a rollback, the adapter) moves every non-Viewer process
to a sibling cgroup before the container stops. The preservation script
(`src/runtime-host/managedNativePreservation.ts:13-65`) takes the container ID only
from the end of the owner's cgroup path (`:19-21`). With the Viewer in
`<scope>/serving` the script exits before `kill -STOP`, so both the guard
(`managedRetirementGuard.ts:53`) and the adapter
(`runtime-host-viewer-adapter.ts:1753-1755`) would refuse. The script changes in the
same image as section 4.2:

- **Ancestor.** If the owner's path ends in exactly `/serving`, the scope is that path
  without the last component; otherwise the scope is the path itself. The scope must
  match `…/(docker-)?<64 hex>(\.scope)?`. The source is `/sys/fs/cgroup<scope>` and the
  destination is the sibling `delegatus-retained-<id>`.
- **Cohort.** `find "$source" -name cgroup.procs` already covers the root, `serving`
  and `agents`; membership is checked against `"$scope"|"$scope"/*`. The hold, identity
  checks, the rule that every extant member must move and the limits copy are
  unchanged.
- **Weight.** When both leaf `cpu.weight` files are readable, the retained cohort gets
  `max(1, round(S × A / V))`, which is round(2451 × 20 / 1000) = 49 for scope weight
  S, agent weight A and serving weight V. Preserved agents then keep their low weight
  against the next Viewer's scope (2451). Unsplit sources copy S as on main. I/O
  weights are not copied, as on main.

`ownsContainer` (`src/runtime-host/managedRetirement.ts:27-32`) and the guard's
`containerId` (`managedRetirementGuard.ts:14-20`) already accept a trailing path
component. The guard's same-cgroup check holds because the guard and the Viewer both
sit in `serving`.

### 4.6 Readback without display work

`containerPriority` in `src/lib/runtime/servicePriority.ts:122-162` keeps comparing the
scope: when the resolved group ends in `/serving`, it uses the parent for `directory`,
`sibling` and the Viewer groups (with a private mount, `/serving` resolves to `/`).
`agents` stays null, so the System footer renders as on main. No strings or UI change.

### 4.7 Gate workers keep their dispatch (P2 on the guarded bridge)

`gate-slot.sh`, `owned-runner.ts` and `bin/agent-signal-sandbox.py` are unchanged. A
gate started from a placed process dispatches as on main:

| Caller | What `gate-slot.sh` sees | Result |
|---|---|---|
| In-container work: a publication pre-push hook or workflow setup started through `wrapWorkCommand` | the container's mount namespace: `/.dockerenv` and `LLV_DOCKER_NSENTER_SHIMS=1`, so `cpu_applies` is false (`:43-45`) | user manager reachable: the owned-runner service on the host (`:134-135`); otherwise `--portable` in place (`:137`, `owned-runner.ts:87-95`), so the worker runs in `agents` |
| Bridged engine without a signal launcher (a direct shim call, or a launch whose sandbox preparation reported the boundary off) | the host mount namespace with `LLV_DOCKER_NSENTER_SHIMS=1` kept | the same as the row above |
| Guarded bridged engine, user manager reachable | the signal sandbox moved the engine into a host scope and set `LLV_SIGNAL_SANDBOX`; the shim cleared `LLV_DOCKER_NSENTER_SHIMS` (`Dockerfile:123`) | `cpu_applies` is true and the manager answers: a CPU-slice service through the user manager (`:127-132`), outside the container |
| Guarded bridged engine, user manager unreachable | `unprotected` in `agent-signal-sandbox.py:189-218` execs the engine in place (in `agents`) with no sandbox context; `LLV_DOCKER_NSENTER_SHIMS` was cleared (`Dockerfile:123`); no `/.dockerenv` in the host mount namespace | `cpu_applies` is true, so `user_manager \|\| refuse` (`:127-128`) exits 69 with a message naming `DELEGATUS_AGENT_CPU=off`. No worker starts. This is main's behaviour and stays |

Cancellation stays as on main: the service path stops its own unit, the portable path
its own process group. Host services outside the container compete from
`user-<uid>.slice` (100) against the serving scope (2451), so the Viewer outranks them.

### 4.8 Readers of the new cgroup paths

Every reader of `/proc/*/cgroup` that can observe a process of a split container was
checked against the new strings (`0::/serving`, `0::/agents` inside the container;
`…/docker-<id>.scope/serving` and `…/agents` from the host or the runtime-host
container):

| Reader | Effect of the new path |
|---|---|
| `managedNativePreservation.ts:19-21` | refuses; fixed in section 4.5 |
| `managedRetirement.ts:27-32` (`ownsContainer`) | matches the `docker-<id>.scope` component; unchanged |
| `managedRetirementGuard.ts:14-20, 36-37` | reads `0::/serving` for both guard and Viewer; unchanged |
| `servicePriority.ts:122-162` | would read leaf weights as the container's; fixed in section 4.6 |
| `src/lib/loopWatchdog.ts:31-37` | reads `serving/cpu.stat` and the root `cpu.stat`; works with one more path |
| `scripts/local-gate.ts:228-230, 284-293, 354` (`stepGroup` cleanup) | selects only a `.scope` or `delegatus-gate-*.service` component, which the leaves are not, and the enclosing scope contains the hook's own cgroup, so the scope is never selected and no `cgroup.kill` reaches the scope or a leaf |
| `src/runtime-host/candidateLoadSampler.ts:88-91` | reads the root `cpu.stat` and `memory.pressure`, which still aggregate both leaves |
| `agentMemory.ts:390` | not reached; the Docker plan is `watchdog` (`:384-389`) |
| `src/lib/runtime/unregisteredAgentProcesses.ts:91` | matches host agent scopes only; container agents never matched |
| `backgroundPriority.ts:53` | checks the host maintenance scope pattern; unchanged |
| `bin/oomPolicy.mjs`, `bin/install-cpu-placement.mjs`, `src/lib/selfUpdate/actions.ts`, `src/lib/recordedChecks/service.ts`, `sandboxGateEntry.ts`, `sandboxGateRunner.ts`, `signalSandboxContext.ts`, the service path of `owned-runner.ts:263` | read systemd installs or host scopes only; never a Docker Viewer process |

The focused tests of slice S1 run each changed parser against these strings.

## 5. Lifecycle

1. **Create.** Only `start-candidate` qualifies a container (section 4.1). Candidate
   names are derived from the deployment ID (`runtime-host-viewer-adapter.ts:427`), so
   no container is reused across deployments.
2. **Start.** Every boot of a qualified container applies the split (section 4.2)
   before any route is served. A `docker exec` that arrives during apply is moved by
   step 2.
3. **Stop.** `docker stop`, `docker rm -f` and the retention stop (`:634`, `:665`) end
   every process in the scope, as on main, and the scope disappears. The record stays in
   the writable layer and is inert, because its owner is dead.
4. **Restart of the same container.** `docker start` and `docker restart` (the adapter
   at `:522` and `:629`), a restart-policy restart after a crash, a dockerd restart and
   a machine reboot each start a new scope and a new init. Apply renews the record and
   splits again, because the qualification is part of the container's configuration.
   Until the new record exists no route serves, so nothing is placed.
5. **Crash.** When the Viewer (the init) dies, the container exits and every process in
   the scope ends, agents included, as on main. The restart policy then restarts the
   container as in item 4. Interrupted agents resume through the existing restart-cut
   and structured-host recovery (`docs/design/restart-cut-recognition.md`,
   `docs/design/structured-host-recovery.md`).
6. **Forward deploy.** Section 4.5: agents are preserved and adopted, as on main.
7. **Rollback by recreation.**
   - *Feature off:* set `DELEGATUS_AGENT_CPU=off` in `service.env`. The adapter
     qualifies nothing after that. A running split container keeps its split until it
     is replaced; to drop it at once, recreate it (deploy the same revision, or remove
     the container). Agents in a removed container restart.
   - *Viewer release rollback inside a deployment* (post-promotion health fails,
     `src/runtime-host/deployment.ts:457-485`): unchanged. The adapter retires the
     candidate if it does not answer (with the script of section 4.5), then removes it
     with `rm -f` (`deployment.ts:480`, adapter `:634`); agents still in it end. The
     previous container starts with `docker start` and splits again only if its own
     configuration was qualified; a missing previous container is recreated unsplit.
   - *Downgrade deploy* to an image without the split: an ordinary deploy. The probe
     fails, so the candidate is unsplit. The split incumbent is retired by its own
     guard, which runs its own split-aware image, and the host succession installs the
     older host from the candidate image. No older code touches split state
     (section 6.1).
   - *Runtime-host rollback* (`scripts/rollback-runtime-host.ts`): one new first step
     removes the split candidate of an unfinished deployment (section 6.1), then the
     existing steps run. Serving Viewers of finished deployments are left running.

## 6. Failure handling

### 6.1 Older code never takes over a split candidate (P1 on the downgrade gate)

**Where older code can fail.** Only one action of a host from before this change fails
on a split container: the adapter's preservation script. The adapter runs it only on
the candidate of a deployment that its own host owns, and only when that candidate
does not acknowledge the rollback fence within 10 s
(`runtime-host-viewer-adapter.ts:1744-1778`, reached only from the `rollback` action at
`:2263-2277` through `fenceCurrentSqliteRelease(candidate.revision, previous,
candidate)`). The in-container guard runs the container's own image, which is
split-aware whenever the container is split, and it stands aside during a rollback
fence: `sameFence` requires no `retirementOwner` (`managedRetirementGuard.ts:38-41`),
and the adapter sets one (`:1843`). Every other host action on a Viewer container
(start, stop, remove, inspect, HTTP health) is independent of the cgroup layout.

**Invariant.** A host whose adapter cannot preserve a split container never owns an
unfinished deployment whose candidate is split. Deployment ownership moves in four
ways:

1. **The same host generation restarts.** Same code.
2. **Deploy host succession.** The successor is created from the candidate's image in
   every branch of `stageRuntimeHostSuccessorContainer`
   (`src/runtime-host/hostSuccessor.ts:730-833`: the fresh branch at `:794`, the
   same-attempt and collision resumes at `:769-782` and `:795-812`; an exact intent
   requires `intent.image === candidate.image`, `:739-742`). A split candidate means
   the probe ran the split code from that image, so the successor carries the
   split-aware script. When the candidate is unsplit, the deployment has no split
   candidate, and the previous split container was already retired by its own guard at
   promotion, with its agents moved out of the container. No staging gate is needed.
   Revision 3's gate in successor-side completion (`completeRuntimeHostHandoff`,
   `:129-169`) is removed.
3. **Adoption by a generation that `rollback-runtime-host.ts` restores**
   (`deployment.ts:350-361` adopts the deployment of a dead owner). The restored
   generation is the active one's predecessor and may predate this change. **This is
   where the split is refused.** Before it writes the rollback intent
   (`src/runtime-host/hostRollback.ts:76-97`), the tool reads the active deployment
   from the runtime journal, read-only. If that deployment is unfinished, has not
   reached `host-handoff`, and its candidate container's configuration carries
   `LLV_DOCKER_CGROUP_SPLIT=1`, the tool removes that container by the ID it inspected.
   Agents in it end and restart. The rendered plan names the container before
   `--execute`. If the journal cannot be read or the removal fails, the tool refuses
   before it writes anything, and the active generation keeps authority. Re-running
   the tool after an interruption repeats the removal before the intent, so a resumed
   attempt never hands over a live split candidate.
   - In `host-handoff` the restored generation is the deployment's own owner, which
     qualified the candidate. It marks the deployment failed on boot without a Viewer
     rollback (`src/runtime-host/main.ts:255-260`), so nothing is removed.
   - After a removal, every phase the restored generation resumes copes with a dead
     candidate: `start-candidate` recreates it unsplit, a health phase fails and
     retires it, and promotion, post-promotion health and rollback find the activation
     owner dead and checkpoint without preservation (`:1743`).
4. **Bootstrap** (`scripts/bootstrap-runtime-host.ts`) runs from a checkout of the
   revision it installs (`:6-11`). A bootstrap that carries this change installs a host
   that carries it.

**Residual.** Tools from before this change, run by hand (an older checkout's rollback
tool or bootstrap) while a deployment with a split candidate is unfinished. The effect
is bounded: the older script exits before `kill -STOP`, nothing is killed, the
rollback fails and the fence stays (`:1850`). Recovery is the same recreation:
`docker rm -f <candidate>`, then a new deploy. Qualification case Q1.6f covers it.

**Split serving containers under an older host are inert.** That host never retires
them through its adapter (they are never its candidates), its promotions retire them
through their own guards, and a stopped split-qualified container it starts in a
rollback splits again without harm.

### 6.2 States

The apply step ends in exactly one state and prints it as one JSON line:

- `unsplit:<reason>`: a precondition failed. No leaves exist; behaviour equals main.
- `split`: committed. The root `cgroup.procs` is empty, every scope process including
  the init is in `serving`, `subtree_control` includes `cpu`, the leaf CPU weights read
  1000 and 20, and the record exists. Its `io` field is `bfq`, `iocost`, `bfq+iocost`,
  `unavailable`, `failed:<reason>` or `stuck:<reason>`.
- `rolled-back:<reason>`: a failure before commit, fully undone. Equivalent to unsplit.
- `degraded:<reason>`: rollback left residue (for example a leaf it could not remove).
  No record exists, so nothing is placed.

### 6.3 Fallback matrix

| Condition | Result |
|---|---|
| `DELEGATUS_AGENT_CPU=off` at creation | not qualified; the helper execs in place |
| cgroup v1, `--cgroupns host`, read-only cgroupfs, rootless without delegation | the probe is not `split`; not qualified |
| A runtime without runc's exec fallback into the init's cgroup | the probe's exec lands elsewhere or fails; not qualified |
| An adapter from before this change with a new image | no qualification variable; unsplit |
| A new adapter with an image from before this change | the probe fails; unsplit |
| `io` not delegated, or no weight file after `+io` | CPU split; `io: unavailable` |
| A kernel with only BFQ or only iocost | the present file is written and verified |
| `docker exec` storm during apply | rounds repeat, then `rolled-back` |
| A failure or crash anywhere before commit | no record; placement inactive |
| A record from an earlier boot | inert (checks 3 and 4); replaced by the next apply |
| A foreign `agents` leaf with weight 20 | the predicate fails; placement inactive |
| The placement write is refused | one diagnostic line; the command runs in place |
| The runtime journal is unreadable during a runtime-host rollback | the tool refuses before writing; the active host keeps authority |
| An older tool run by hand during an unfinished split deployment | bounded refusal before any stop; recovery by `docker rm -f` and redeploy |
| `viewer-test`, the legacy `viewer` profile, the candidate performance gate image | never qualified; unsplit |

## 7. Review findings on revision 3 and how revision 4 resolves them

| Finding | Resolution |
|---|---|
| **P1** The downgrade gate sat after authority had moved: it hooked successor-side completion, and a successor from before the change lacks the gate | Section 6.1. With rollback by recreation, older code must never own an unfinished deployment with a split candidate, because that is the only case where it acts on split state. The refusal point is the runtime-host rollback tool, before it writes its intent: it removes such a candidate or refuses, and repeats the removal on a resumed attempt. Deploy successions need no gate, because the successor always runs the candidate's image in every staging branch. Bootstrap installs its own revision. The successor-side gate, `collapse` and the capability label are removed. Acceptance: Q1.6c to Q1.6f |
| **P1** An apply timeout could publish the commit record after rollback revoked it | Removed by design (section 4.2): the Viewer process applies the split itself. No child process exists to outlive a timeout, the record is the last write of the thread that also runs rollback, and nothing revokes a split at run time. Acceptance: Q1.2 faults at every step, including at the rename and with failed cleanup |
| **P2** A stop and start of the same container inherited a stale commit directory | Sections 4.3 and 5. The record is bound to the boot (boot ID and the start identity of the Viewer that wrote it) and is renewed by every apply. Revocation is durable because qualification lives in the container's immutable configuration and is removed only by recreating the container. A stopped qualified container that starts again under any host splits again by design and is harmless (section 6.1). Acceptance: Q1.4 |
| **P2** The portable gate expectation missed the guarded host-bridge fallback | Section 4.7 lists the four dispatch cases, including the guarded fallback's refusal (exit 69, no worker), and keeps main's behaviour. Acceptance: Q1.7 tests in-container dispatch and the bridged cases separately |
| **P2** The I/O matrix asserted a BFQ parent value on a kernel without BFQ | Q3 records the scope's I/O files and values on main's matched run for each kernel and compares the candidate with that same baseline. It separates a backend with device weighting disabled from a kernel on which the exact Docker flags cannot start, and scores throughput only on a verified effective backend |

## 8. Implementation slices

- **S1, image and Viewer (inert on its own).** `src/lib/runtime/dockerCgroupSplit.ts`
  and `scripts/docker-cgroup-split.ts`; the `register()` call; the helper
  `delegatus-agent-leaf` in the Dockerfile's `runtime` stage; the three seams of
  section 4.4; the preservation script and retained weight of section 4.5; the
  `servicePriority` parent readback. The preservation change must ship in the same
  image as apply, so that every split container carries its own split-aware
  retirement.
- **S2, adapter and rollback tool (activation).** Qualification (section 4.1),
  unsplit recreation on the rollback path, and the rollback tool's first step and plan
  text (section 6.1). S2 takes effect only on images that contain S1, because the probe
  runs S1's code. It touches the deploy path and runtime-host code
  (`hostRollback.ts`), so it is high risk and takes three review rounds, and
  `scripts/verify-runtime-host.ts` runs under the pinned Bun.
- **S3, qualification** (section 9), separately authorized, after S1 and S2 are built.

Focused tests run by path only, in isolated HOME, XDG directories, TMPDIR and
`LLV_STATE_DIR`, one at a time through the gate wrapper:

- apply state machine on a test root: each precondition, each step's fault, rollback
  and `degraded`, per-backend I/O files (BFQ only, iocost only, both, neither), renewal
  of an earlier boot's record, and a crash between temporary write and rename;
- helper contract with the faults of Q1.2 on a test root;
- `managedLaunch` argv, shim text and `wrapWorkCommand` argv;
- preservation parser, cohort and weight on a fake tree with `/serving` and `/agents`;
- `servicePriority` with `/serving` paths; `loopWatchdog` and `local-gate` cleanup
  against the new strings;
- adapter qualification: probe pass, probe failure, probe timeout, old image, opt-out,
  rollback-path recreation unsplit;
- rollback tool: unfinished split candidate before `host-handoff` (removed), in
  `host-handoff` (kept), finished deployment (kept), unreadable journal and failed
  removal (refused with nothing written), repeated run.

Kernel, Docker, contention and recovery behaviour is judged only in the VM.

## 9. Qualification plan (separately authorized, in this order)

**Venue.** A disposable Linux VM with its own kernel, PID namespace, network and
`/var/tmp`. It can run as a KVM guest on a machine that runs no other heavy work during
measurement windows, or as a rented VM; either meets the requirements below. The VM is
destroyed afterwards. Requirements:

- Docker Engine 29.10.1, containerd 2.4.2 and runc 1.6.0 (the installation's versions
  on 2026-12-08), systemd cgroup driver, cgroup v2; at least 4 vCPU; a user manager
  with lingering for the manager-reachable cases; a dedicated virtual data disk for I/O
  (never the root disk).
- Pinned I/O controller per I/O run: **BFQ** (`CONFIG_BFQ_GROUP_IOSCHED=y`, scheduler
  `bfq` on the data disk, `io.cost` disabled) or **iocost**
  (`CONFIG_BLK_CGROUP_IOCOST=y`, scheduler `none`, `io.cost.qos` `enable=1` on the data
  disk). Two further kernel builds cover backend-only kernels: one without
  `CONFIG_BLK_CGROUP_IOCOST`, one without `CONFIG_BFQ_GROUP_IOSCHED`.
- Recorded for every run: kernel, Docker, containerd and runc versions; the two kernel
  config lines; the data disk's scheduler and `io.cost.qos`; `nproc`, load average,
  `/proc/pressure/cpu` and `kernel.sched_autogroup_enabled`. Each step that acts on
  Docker records the IDs it started and removes only those.

Images: one built from main before this change and one with S1 and S2. Stub engines
(spinners; one leaves a `setsid` orphan) run with private HOME and state and closed
ports. Both images get identical arguments, plus a VM-only `--cpuset-cpus=0-1` on both
so the cohorts contend.

### Q1. Launch, stop, restart, rollback

1. **Launch and membership**, with the exact managed flags and host
   `/proc/<pid>/cgroup` only. The container's init (`State.Pid`, its `cmdline` shown
   to be the Viewer's exec chain) is in `<scope>/serving`, together with pre-split
   children, `docker exec` as root and as the service user, the retirement guard and
   release work. In `<scope>/agents`, with their children and orphans: structured
   Claude and Codex, headless, provider-backed Claude, pinned Copilot and Antigravity,
   a guarded launch with the manager unreachable, direct name shims, publication
   install, checks and push with a real pre-push hook, workflow setup. The root
   `cgroup.procs` is empty. A guarded launch with the manager reachable is recorded
   where it lands. Qualification outcomes, each with its recorded reason and no probe
   left (`docker ps -a --filter label=dev.live-log-viewer.split-probe=1`): pass;
   failure through a non-runc runtime and through a read-only cgroupfs; new adapter
   with old image; old adapter with new image; opt-out.
2. **Apply and helper faults** (focused tests, then the VM with a real cgroupfs): a
   fault before each write of section 4.2; a fault at the rename and between temporary
   write and rename, each with and without a failing leaf removal; a `docker exec`
   every 5 ms during start; a read-only cgroupfs; `io` not delegated; an absent leaf;
   an unwritable `cgroup.procs`; a concurrent launch storm; an `agents` leaf with
   weight 20 created outside apply in an unsplit container, and one seen through a
   `--cgroupns host` container. Pass: each case ends in its section 6.2 state, a
   record exists only in `split`, no record appears afterwards, and every launch in
   every case keeps its PID, process group, inherited fd 3, byte-identical argv (empty,
   space and newline arguments), exit 0, 37 and SIGTERM, with exactly one exec and its
   cgroup unchanged whenever placement is inactive.
3. **Stop.** `docker stop` of a split container with stub agents and an orphan in
   `agents`: every process in the scope ends, the scope directory is gone and
   `nr_dying_descendants` returns to its baseline.
4. **Restart of the same container ID:** `docker stop` then `docker start`,
   `docker restart`, killing the init (restart policy), a dockerd restart and a VM
   reboot. For each: the old record fails the predicate until the new apply (shown by
   a launch held before apply through a test fault point), the new record names the new
   init, launches after boot land in `agents`, weights read back, and `docker exec`
   works. The same sequence on an unsplit container never creates leaves or a record.
5. **Forward deploy.** Split G1 with one structured host holding a queued message and
   one with a `setsid` orphan; their PIDs, start identities and queue keys recorded
   once. Retire G1 to G2 through the in-container guard, and once more through the
   adapter path with an unresponsive G1: preservation exits 0, every non-Viewer PID
   keeps its start identity in `user.slice/delegatus-retained-<id1>` with `cpu.weight`
   49 and the copied limits, G1's scope is gone, G2 adopts, the queued message is
   delivered once under its original key, and stopping one adopted agent ends only that
   agent. An unsplit G1 retains weight 2451, as on main.
6. **Rollback by recreation.**
   - a. *Feature off:* with `DELEGATUS_AGENT_CPU=off`, a deploy creates an unsplit G2;
     recreating G1 by hand ends its agents, which resume through the existing recovery.
   - b. *Viewer release rollback:* a post-promotion failure of a split candidate, once
     responsive and once unresponsive: the previous container serves, the candidate is
     gone, and a split-qualified previous container splits again on `docker start`.
   - c. *Downgrade deploy* from split G1 to the image built before this change: the
     candidate is unsplit, G1's own guard preserves its agents, the host succession
     installs the older host, and a later deploy and Viewer rollback under that host
     succeed.
   - d. *Runtime-host rollback after a finished split deploy:* the restored host is the
     one that qualified the serving Viewer; the Viewer keeps serving with its agents,
     and a later deploy succeeds.
   - e. *Runtime-host rollback during an unfinished deployment with a split candidate*,
     to a host built before this change: the plan names the candidate; `--execute`
     removes it before writing the intent; the restored host adopts the deployment and
     rolls back to the previous Viewer without a preservation attempt; the installation
     serves. Faults: an unreadable journal and a failing removal each leave no intent,
     no started predecessor and the active host in authority. Interrupting the tool
     after the removal and running it again repeats the removal and completes.
   - f. *Older tools by hand:* the same situation rolled back with the tool from before
     this change and an unresponsive candidate whose guard is stopped: the older script
     refuses before `kill -STOP`, no process is killed, the fence stays; after
     `docker rm -f <candidate>` a new deploy succeeds.
7. **Gate dispatch** (section 4.7), each case through the real `gate-slot.sh` and
   `owned-runner.ts` with a long-running worker: in-container pre-push dispatch (worker
   PID read in `agents`, or in `delegatus-gate-<uuid>.service` with its `cpu.weight` and
   `memory.max` read back when the manager answers); a bridged engine without a signal
   launcher; a guarded engine with the manager reachable; a guarded engine with the
   manager unreachable, which must exit 69 with the refusal text while no owned runner
   or worker process ever exists. For every case that starts a worker, cancel it by
   SIGTERM to the recorded runner PID: the worker and its descendants end, the unit is
   gone or the portable group is empty, and a second concurrent gate, a sibling stub
   agent and its orphan stay alive with unchanged start identities.
8. **Other profiles.** `viewer-test` from the new image boots unsplit, answers `GET /`
   with 200 and accepts `docker exec`.

### Q2. CPU and latency

Matched cohorts: 4 serving burners started by `docker exec` (the root on main, `serving`
on the candidate) and 4 agent stubs started through the real managed launch. Runs of
60 s, 5 per image, alternating image order. Share = ΣΔ(utime + stime) of the serving
cohort's PIDs over both cohorts, from `/proc/<pid>/stat`, with the same method for both
images. Nice (stat field 19) and scheduling policy (field 41) are recorded per PID. On
the candidate, leaf `cpu.stat` `usage_usec` deltas must match the cohort sums within 5 %
(the serving leaf minus the Viewer's own delta); a run without that cross-check is
invalid and repeated.

- **Equal nice (isolates cgroup weighting).** The serving burners run under
  `nice -n 10`, so every PID reads nice 10 and SCHED_OTHER. Expected: main 0.50 (equal
  task weights in one cgroup), candidate 1000 / 1020 = 0.98. Pass: main median within
  0.40 to 0.60; candidate median at least 0.90 and minimum at least 0.85.
- **Real launch.** Serving burners at nice 0, agent stubs at nice 10 through the real
  launch. Main's expected share is 4 × 1024 / (4 × 1024 + 4 × 110) = 0.903. Pass: main
  median within 0.86 to 0.94; candidate median at least 0.95, and the candidate above
  main in each alternated pair.
- **Latency.** During both windows a client sends `GET /` sequentially at 4 requests
  per second; p95 per run, five runs per image and case, plus five idle runs per image.
  Pass: under equal nice, the candidate's loaded p95 median is at most twice its idle
  p95 median and at most main's loaded p95 median; under the real launch, the
  candidate's loaded p95 median is at most main's. Every run is reported.

### Q3. I/O, against a matched baseline per kernel

For each kernel and pinned controller, main runs first with the exact managed flags,
and its scope's I/O files are recorded as that kernel's baseline: which of `io.weight`
and `io.bfq.weight` exist and their values. Expected from `setIo`: `io.bfq.weight`
`default 1000` where BFQ groups exist, otherwise `io.weight` `default 10000`. The
candidate's scope must reproduce the baseline unchanged, and its leaves must read back
exactly the files present (`io.bfq.weight` 181 and 20, `io.weight` 1000 and 20). The
JSON `io` field must name exactly the verified backends.

Each kernel ends in one of three outcomes, and only the first is scored:

- **Effective backend:** the controller is built and device weighting is on (scheduler
  `bfq`, or `io.cost.qos` `enable=1`). Throughput is scored.
- **Backend present, weighting off** on the device (for example scheduler `none` with
  `io.cost` disabled): readback is recorded and the share is reported unscored as
  "weights set, no device effect".
- **Exact flags cannot start:** main's container fails to start with
  `--blkio-weight 1000` on that kernel. Recorded with the daemon's error; the candidate
  is not applicable.

Workload on the data disk only, one job per cohort, each started inside its cohort (the
serving job by `docker exec`, the agent job through the real managed launch):

```ini
[global]
filename=/dev/vdb
direct=1
ioengine=io_uring
rw=randread
bs=4k
iodepth=16
time_based=1
runtime=60
size=8G
group_reporting=0
[job]
; serving cohort offset=0, agent cohort offset=8G (disjoint ranges)
```

Recorded per run: fio JSON per job (`iodepth_level` at least 90 % at depth 16, `clat`
percentiles, bytes); each job's PID and host `/proc/<pid>/cgroup`; `io.stat` deltas for
the disk's `MAJ:MIN` in both cohort cgroups (`rbytes`, `rios`, and `cost.usage` under
iocost); `/sys/block/vdb/inflight` every 100 ms; the `io_ticks` delta from
`/proc/diskstats` (the device must be busy at least 95 % of the window, otherwise the
run is invalid and repeated); each job's solo throughput. Share = serving `rbytes`
delta over both. Both jobs run at the same I/O priority (`ionice -c 2 -n 4`, checked per
PID with `ionice -p`); one extra run keeps the real launch's BE 7 and is reported
without a score.

- **Control:** the same runs with the agent leaf's weight set equal to `serving`. Pass
  band 0.40 to 0.60.
- **BFQ, effective:** serving share median at least 0.75 (theory 181 / 201 = 0.90).
- **iocost, effective:** the share of `cost.usage` and of `rbytes` each at least 0.75
  (theory 1000 / 1020 = 0.98).

## 10. Least privilege

- No new capability, daemon setting, host unit or drop-in. The split uses the write
  access runc already gives the container user on its own scope.
- The service user runs apply and the helper. Root inside the container is used only
  for the existing preservation path and the read-only `docker exec --user 0 … cat
  /proc/self/cgroup` checks.
- The adapter's new host actions are reads (`docker inspect`, `/proc/<pid>/cgroup`) and
  one short-lived probe container it creates and removes by recorded ID.
- The rollback tool's new action removes one container, the candidate it identified by
  ID in the journal, and only after the operator ran `--execute` on a plan that names
  it.

## 11. Deferred — not currently justified

- **Hot rollback** (revision 3): the in-place `collapse` command, collapse during
  successor staging, the recovery-host capability label and its qualification check.
  Cut by the operator's decision of 2026-12-07; rollback recreates the container.
- Option B (host user-manager scopes for every engine); sub-leaves with quotas inside
  `agents`.
- Placing manager-managed gate services into the container's `agents` leaf; they
  already run outside the container under the #4709 boundary and are outranked by the
  serving scope.
- Placing background maintenance into `agents` when no user manager answers.
- Qualifying containers on the rollback path's recreation; they are created unsplit.
- Splitting the runtime-host container, which hosts no engines.
- Splitting `viewer-test`, the legacy `viewer` profile or images run outside the
  managed adapter.
- Showing split state or agent weights on the System surface.
- Copying I/O weights to retained cohorts, and removing empty `delegatus-retained-*`
  cgroups (main leaves them today; this change does not add more of them).
- Removing `privileged` or the setuid `nsenter`; the split relies on the writable
  cgroupfs that `privileged` gives today.
- Making I/O weights effective on an installation (a BFQ or `io.cost` host change is a
  privileged operator action).

## 12. Validation against the requirement

- **Viewer stays responsive under agent CPU and disk load:** the Viewer and agents get
  distinct cgroups with weights 1000 and 20 inside the serving scope (sections 4.2 to
  4.4); Q2 and Q3 measure the share and the Viewer's latency against main.
- **Distinct serving and agent CPU and I/O cgroups on the supported co-resident path:**
  the managed Viewer container, with gate workers either in `agents` (portable) or
  outside the container under the #4709 boundary (section 4.7).
- **Kernel readback of membership and weights under synthetic contention:** Q1.1, Q1.7,
  Q2 and Q3.
- **Operator decisions:** both P1 findings are closed (section 7); rollback recreates
  the container and every hot-rollback mechanism is cut (section 11); qualification
  runs lifecycle first, then CPU and I/O, in a disposable VM with pinned Docker, runc
  and I/O controller (section 9).
- **Nothing touched in this stage:** no cgroup, container, Docker setting, privilege,
  process, UI, publication or deploy.
