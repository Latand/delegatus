# Heavy runs and workers in Delegatus

On 15 December 2026 the operator asked Delegatus to queue heavy work from any project, support workers as simple as an SSH host and keep CPU and RAM within 80%. Personal machines should run only agents, unit tests and light checks by default. This paraphrases feedback on the review and testing form at 09:36 UTC.

**Delegatus selects a worker. Admission is automatic within policy.** On 16 December Legatus confirmed a shared limit of **two concurrent heavy runs** on the work machine across all projects. Start other workers with one slot each.

## From request to release

Stages, agents, seats, scripts, hooks, controller publications and deploys share **one atomic queue per machine**. Extend `CpuAdmissionQueue` (`src/lib/runtime/cpuAdmission.ts:570–791`) with one trusted writer and store across aliases and containers. Bound light commands in managed shells and queue unknown work.

1. **Submit.** A `QUEUE` manifest binds a request key to the canonical project, caller, operation, immutable inputs and base, toolchain, command, working directory, outputs, data classes, resource limits, deadline and cleanup bound. Return a ticket immediately. Join identical retries and reject changed inputs under the same key.
2. **Place.** Choose earliest finish including transfer among workers meeting permission, locality, capability, cost and window constraints. Persist one destination and generation. Wait asynchronously outside Viewer requests and transactions. Recover lost replies by key. Reassign only after confirmed withdrawal or termination. Reject stale generations.
3. **Rotate.** Prioritize production, releases and stands with deadlines, then operator-visible failures, then everything else. Each project offers one eligible job by authorized class, earliest deadline and arrival. Use round robin within the highest available class, with a persistent cursor per machine and class. Two backlogs can start A, B, A, B. Skipped jobs retain their age.
4. **Claim.** Sample outside SQLite and try a kernel slot without blocking. In one transaction recheck generation, permissions, turn, windows, sample freshness, budgets and slot count. Bind the real supervisor’s boot and process start identity, reserve capacity and advance the cursor together. A lost race releases the provisional slot without spending a turn. Recompute before granting slot two.
5. **Execute.** Launch immediately. Keep the slot with the live process tree through cleanup in `scripts/owned-runner.ts`. Release on drain. No `pgrep`, dummy holders or cooldown sleeps. After a crash reconcile the exact service invocation and cgroup, guardian or provider job. Withhold uncertain capacity until cleanup is proven. Reconcile side effects before retrying.

## Limits and protected windows

Sample once per second. Require 90 seconds of continuous coverage and a latest sample at most two seconds old. Missing signals and counter resets block starts. Apply the **8 December stops** before smoothing. Neither urgency nor the existing ten-minute pressure timeout can override any stop.

| Signal | Block a start |
| --- | --- |
| Any package temperature reading in the window | ≥ 99 °C |
| Mean temperature over 90 seconds | > 92 °C |
| Increase in thermal throttle events over 90 seconds | > 50 |
| Latest one-minute load average (`load1`) | ≥ 20 |

These are the work machine's values of its [thermal policy](../thermal-policy.md). Another machine derives its own from its CPU's critical temperature, and the operator overrides them per machine.

The median of five temperatures must stay below any configured start ceiling. Check CPU cores and RAM bytes independently on the host and each limiting parent scope.

`median of five background samples + active reservations + requested limit ≤ 0.80 × capacity`

Subtract measured usage of known active scopes before adding their full reservations. Count uncertain use conservatively. Check the latest projection too. Enforce quotas and memory ceilings through setup, descendants and cleanup. Keep stricter limits and the parallel load proposal’s fresh check at each grant. If outside load breaks the budget, block starts, reduce managed parallelism and alert Legatus.

Reserve Viewer restarts and protected test sessions (stands) by owner, UTC interval, setup and recovery margins, machines and services. A remote stand reserves its controlling Viewer too. Confirm once active work can clear and all participants acknowledge the reservation. Partial reservations and overruns block conflicts in both slots.

Admit conflicting work only if its maximum runtime, cleanup and clock uncertainty fit before the window. At 10:40 an 18-minute run with three minutes of cleanup must wait for an 11:00 reservation. Recheck before switching. Preserve exact revision approval. The runtime host or [detached checkout switch](../deploy-checkout.md) owns verification and rollback across restarts.

## Legatus controls

Show each project’s counts, class, oldest wait, worker, blocker, windows and estimated start and finish ranges. Simulate rotation, transfers, slots, cooldowns and reservations using median and 90th-percentile durations from the last 20 comparable receipts. Label initial estimates and unknown waits.

Legatus can reserve windows, raise priority with a reason and expiry, pause the lowest-priority job (newest first on ties) and resume it. Checkpoint running work and confirm cleanup before releasing capacity. Let protected stands, publications and switches finish. Check live access via `src/lib/orchestrator/legatusSeat.ts` for board, MCP and script actions. Audit actor, reason and revision. Promotions preserve safety, permissions and spending limits.

## Workers and evidence

The operator sets each worker’s project allow-list outside checkouts. An empty list denies all. Check caller rights, canonical project, inputs and destination at placement, transfer and launch. The worker independently checks before accepting data and starting. Unknown classification blocks export. Revocation blocks transfers and starts, including retries and fallbacks.

**Private or client data stays on a machine dedicated to that project or client.** Include history, prompts, memory, caches, artifacts and logs. Scan exports locally. Pin the destination and verify all files before installation. Reject unexpected files and escaping links. Isolate home, state, configuration, scratch and caches. Keep push and provisioning credentials at the controller and short-lived secrets out of arguments and logs.

* **Local.** Require enrollment. Return fallbacks to the dispatcher. Never rerun on a missing verdict.
* **SSH or cloud host.** Reuse bundle checks in `scripts/gate-runner/client.ts` and tree and exit verification in `serve.ts`. Allow pinned `git fetch`, rsync over SSH or a checked archive without Git. A trusted helper runs the declared command.
* **CI.** Persist the provider job reference. Require equivalent admission, resource limits, telemetry and cleanup.
* **Cloud agents.** Reuse `codex_cloud_environment`, `claude_cloud_task` and the recovery paths for `codex-cloud` and `claude-cloud` in `src/lib/pipelines/engine.ts`. Send only approved prompts, settings and memory. Command workers receive no agent context.

When all eligible workers are busy, **wait with a forecast**. Eligible tests may overflow in rotation to the temporary dedicated four-core cloud runner approved on 15 December. Allow one such runner at a time. Every other paid cloud use requires a separate operator form per run.

Record intent before creation and reconcile lost replies by provider lookup. Request **immediate deletion** after each run, including setup failure, timeout and cancellation. An independent timer retries and verifies deletion across restarts. Alert Legatus and block replacement spending while deletion is uncertain.

Each attempt gets a short receipt with worker, caller, project, operation, generation, input digest, wait, actual UTC start and end, exit code or signal, peak temperature, CPU time, memory peak, cleanup and verdict. Distinguish confirmed non-starts from unknown outcomes. Success requires authenticated matching evidence and confirmed cleanup. Stream redacted logs with resumable offsets to authorized storage. Expire logs and replicas **14 days** after termination or sooner if required. Retain receipts separately.

## Integration and rollout

* **Stages and hooks.** Route direct and recorded checks, builds, suites, browsers and heavy hook steps through `scripts/gate-slot.sh`. Waiters take no slot. Nested work must prove parent ownership and fit its budget. The `LLV_GATE_TEST_RUNNERS` cap of four applies inside a grant. Dispatch before `scripts/local-gate.ts:1159–1167` disables remote execution.
* **Controller.** Use the parallel publisher’s `admitMachine` and `requeueMachineWait` in `src/lib/pipelines/git.ts` to expose and resume waits. Admit before dependency setup or `--publication-prepare`, including retries and batches. Limit waits to four hours or an earlier deadline. Count overlapping waits once via `cpuAdmissionBudget.ts`. Pre-start expiry defers without spending a recovery attempt. Claim fresh preparation evidence before waiting outside Git. Revalidate inputs, head and destination before issuing the single-use 60-second transport receipt. Preserve `.githooks/pre-push` ref checks, fresh privacy checks and remote read-back.
* **Deploys and transfers.** Queue heavy packing at source and setup, builds, rehearsals and switches where they run. Release one machine before waiting on another.
* **Review.** Follow the parallel `docs/design/tests-once-after-review.md` §§3–6. Existing lanes keep their schedule. New lanes allow only parsing and compilation before review. Queue costly compilation. Early pushes get privacy checks and an untested draft. Run the full plan once after final review, then publish. Repaired revisions go directly to checks. Keep required hosted checks.

### Migration from flock

1. Map callers and shared lock files across namespaces. Originally `/tmp/<project>-queue.lock` preceded `/tmp/work-heavy.lock` with a 120-second project cooldown. The installed wrapper also uses `/tmp/work-heavy-2.lock`, releases the project lock on admission and holds the slot another 15 or 60 seconds. The parallel publisher uses one machine lock.
2. Compare proposed decisions with real starts. Link each supervisor’s CPU time to caller and start, then compare totals with host busy CPU over matching intervals as in the [remote runner investigation](remote-gate-runner.md) §1.2.
3. Pilot on the existing shared test server with public inputs. Freeze submissions, drain holders, import tickets and windows once and switch all producers together. Disable legacy writers and replace cooldown holders with timestamps.
4. Qualify the two-slot work machine, temporary runner and CI separately. To roll back, drain first and restore one common protocol with windows, holds and receipts intact.

### New server dependencies

The pilot can proceed before the operator supplies these details.

* CPU and RAM capacity, quotas, sensors, isolation and clock agreement.
* Verified connection, tools, project permissions, dedicated machines and storage.
* Measured run bounds, Viewer location, switch window and rollback target.

### Acceptance

Race all producers across aliases. Verify rotation, slot limits and stand protection. Test each threshold at equality and just above, including a spike hidden by a cool median. Exercise expired waits and receipts, revocation before fallback, and disconnects during creation, execution and deletion. Require zero unauthorized transfers, one receipt per attempt and log expiry with receipts retained.

## Deferred — not currently justified

A separate global scheduler, automatic scaling beyond approved overflow, live process migration, arbitrary remote shells and unrestricted copying of agent homes or memory.

## Питання до оператора та ухвалені рішення

Легат ухвалив виділені рекомендації 16 грудня. Повторна відповідь не потрібна.

1. Хто дозволяє звичайний запуск? **Система автоматично за погодженими правилами** або Легат перед кожним запуском.
2. Де вперше випробувати чергу? **На наявному спільному тестовому сервері з проєктом без приватних і клієнтських даних**, на окремій машині для перевірок або на орендованій машині.
3. Що робити, коли всі дозволені машини зайняті? Лише чекати або **показувати прогноз очікування й за потреби запускати дозволені тести на тимчасовій хмарній машині**. Машину видаляємо одразу після прогону.
4. Де обробляти приватні дані або дані клієнта? **Лише на машині, виділеній для цього клієнта чи приватного проєкту**, або в ізольованому середовищі на спільній машині.
5. Як погоджувати інші платні запуски в хмарі? Вимкнути їх, **погоджувати кожен запуск окремою формою** або встановити місячний ліміт.
6. Скільки зберігати докладні журнали? Тиждень, **два тижні** або місяць. Короткі квитанції зберігати окремо.
