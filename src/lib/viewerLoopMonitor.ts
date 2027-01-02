import { createLoopOpening, createOpeningScopes } from "./loopOpening";
import { requestWorkload } from "./requestWorkload";
import { startReadAttributionSampler } from "./readAttribution";
import { performanceSpans, performanceSites, performanceProcess } from "./performanceSpans";
import { startLoopWatchdog } from "./loopWatchdog";
import { AsyncLocalStorage } from "node:async_hooks";
import { awaitLeasedOperation, currentOperationLease, trackLeasedOperation } from "./operationLease";
import { createLoopHeapSignals, readLoopMemoryUsage } from "./loopHeapSignals";
import type { createLoopProfiler, LoopGapProfile } from "./loopProfiler";
import { startupDiagnosticsQuiet } from "./startupDiagnostics";
import { cacheSizes } from "./cacheTelemetry";
import { observeCooperativeQueue } from "./cooperative";

export type ViewerOperation = "pipelines.from-conversation.preview" | "pipelines.from-conversation.capture" | "pipelines.from-conversation.create" | "state.index-repair" | "operator-decisions.import" | "temp.sweep" | "resources.read" | "worktrees.sweep" | "history.prepare" | "history.read" | "history.project-row" | "memory.curation-admission" | "pipelines.repository-initialization" | "memory.curation-panel" | "tasks.note" | "mcp.receipts" | "mcp.receipts.retention" | "mcp.tasks.executor" | "memory.engine-start" | "memory.curation-status" | "runtime.startup-row" | "controller.account-migration" | "orchestrator.deputy" | "voice.orchestrator-read" | "telegram.review-polls" | "accounts.migration-target" | "pipelines.startup-admission" | "pipelines.mutation" | "pipelines.controller-mutation" | "runtime.delivery.deputy-authority"
  | "loop-profiler.collect" | "loop-profiler.trim" | "loop-profiler.settings" | "diagnostics.heap" | "telegram.dm-task-recovery" | "telegram.group-intake"
  | "cloud.environment-preparation" | "accounts.claude-decisions"
  | "voice-tools.catalog" | "accounting.timing-flush"
  | "projects.start"
  | "transcript.index" | "catalog.search" | "memory.discovery" | "memory.refresh" | "scanner.worker"
  | "memory.privacy.compile" | "memory.privacy.match" | "memory.privacy.worker"
  | "memory.source-read" | "memory.source-write" | "memory.select" | "memory.history-drain"
  | "transfer.export" | "transfer.preview" | "transfer.apply" | "transfer.recover" | "transfer.verify"
  | "memory.import.status" | "memory.import.advance" | "memory.import.sync" | "memory.import.curation" | "memory.import" | "memory.import.backup" | "memory.import.candidates" | "memory.import.retention"
  | "tasks.seat-recovery-cleanup" | "tasks.waiting-form-refs" | "tasks.system-run" | "telegram.report-task-settle" | "memory.curation-cleanup"
  | "delivery.inbox-batch" | "composer.upload"
  | "http.render" | "http.stream" | "links.task-export" | "links.proposals" | "role-memory.view" | "role-memory.panel"
  | "registry.delivery-key" | "orchestrator.relay-recovery" | "orchestrator.authority" | "memory.delivery-evidence"
  | "registry.read" | "registry.write" | "registry.prepare" | "runtime.startup" | "runtime.startup-bind" | "runtime.spawn-recovery" | "agent.deferred-spawn" | "state.rollback-checkpoint"
  | "pipelines.controller-read" | "pipelines.controller-decode" | "pipelines.controller-materialize"
  | "pipelines.controller-checkpoint" | "pipelines.controller-select" | "pipelines.delivery-liveness"
  | "memory.curation-authority" | "memory.curation-read"
  | "memory.curation-panel.metadata" | "mcp.tasks.indexed-page"
  | "recorded-check.observe" | "pipelines.retirement-evidence" | "pipelines.retirement-check" | "pipelines.prior-writer-stop" | "pipelines.evidence" | "pipelines.archive-list" | "pipelines.get" | "pipelines.laneChanges" | "files.get" | "files.health" | "controller.scan" | "controller.pipelines" | "controller.flows" | "activity.ingest" | "controller.account-quota" | "controller.account-credit-guard" | "controller.held-delivery-drain" | "account-credit-guard.store"
  | "runtime-journal.maintenance"
  | "orchestrator.deploy-attribution" | "orchestrator.deploy-attribution.write"
  | "runtime.rpc" | "runtime.delivery-list" | "runtime.delivery-wake"
  | "claude.headless-json" | "agent.stdin-file" | "relay.page-read" | "relay.media-input" | "relay.attachments" | "relay.attachments.read" | "relay.attachments.upload"
  | "external-relay.owner-history" | "external-relay.owner-media" | "external-relay.clone-send" | "external-relay.clone-directory" | "external-relay.clone-poll" | "external-relay.clone-setup" | "external-relay.clone-avatar" | "mcp.project-prefix" | "issue-report.resolve" | "self-update.revision-prefix"
  | "relay.owner-continuation.send" | "relay.owner-turn.observe" | "relay.owner-publications" | "external-relay.chains" | "relay.service-tools" | "relay.tool-index"
  | "prototype.publish" | "prototype.copy" | "prototype.state" | "prototype.delivery" | "prototype.telegram"
  | "attention.finished-cleanup" | "attention.finished-cleanup.archive" | "attention.reconcile" | "temp.sweep" | "forge.auto-merge" | "forge.sweep" | "forge.app-connect"
  | "agents.reconcile"
  | "self-update.deployment-checks"
  | "hosts.retirement" | "self-update.retention" | "spawn-notice.prune" | "delivery-progress.restore" | "delivery-progress.prune"
  | "resources.read" | "seat.panel" | "seat.transcript" | "attention.read" | "pipelines.revalidate" | "runtime-journal.receipt-sweep"
  | "done.sweep" | "done.media" | "done.frame-source" | "secret-requests.sweep"
  | "seat-tick.prepare" | "seat-tick.liveness" | "seat-tick.children" | "seat-tick.reports" | "seat-tick.worker-asks" | "seat-tick.rule-reports" | "seat-tick.check" | "seat-tick.payload" | "seat-tick.audit"
  | "state.document" | "tasks.proactive.admission"
  | "memory.search" | "memory.open" | "memory.local-profile" | "memory.profile.sync"
  | "codex.protocol-admission" | "codex.cli-update" | "mcp.page-cursors"
  | "worktrees.discovery" | "worktrees.candidate" | "worktrees.accounting"
  | "pipelines.controller-job" | "pipelines.provisioning" | "pipelines.controller-lane" | "pipelines.controller-schedule" | "pipelines.publication-recovery"
  | "pipelines.controller-artifacts" | "pipelines.operator-stop-evidence"
  | "telegram.membership-check" | "telegram.outbound-state" | "telegram.outbound-publication" | "links.telegram-publication" | "orchestrator.recipient-authority" | "orchestrator.seat-channel"
  | "seat-tick.pause-conditions" | "structured-user.publish" | "structured-user.provenance" | "structured-user.retention"
  | "turbo.sweep" | "turbo.sweep.read" | "turbo.sweep.apply" | "turbo.sweep.settle";
type Operation = { name: ViewerOperation; start: number; end?: number; lease?: ReturnType<typeof currentOperationLease> };
const shared = process as typeof process & { __delegatusLoopMonitor?: ReturnType<typeof createViewerLoopMonitor> };

/** A slow journal must not grow the heap or block the loop that it measures.
 * Package terminals opt out of log output; the service keeps every line. */
export function createLoopLogSink(write = (line: string, done: () => void) => {
  if (startupDiagnosticsQuiet()) { done(); return; }
  process.stderr.write(`${line}\n`, done);
}) {
  const queue: string[] = [];
  let writing = false, dropped = 0;
  const drain = () => {
    const line = queue.shift();
    if (line === undefined) { writing = false; return; }
    try { write(line, () => { const next = setImmediate(drain); next.unref(); }); }
    catch { dropped++; const next = setImmediate(drain); next.unref(); }
  };
  return {
    dropped: () => dropped,
    enqueue(line: string) {
      if (queue.length >= 2 || Buffer.byteLength(line) > 64 * 1024) { dropped++; return; }
      queue.push(line);
      if (!writing) { writing = true; const next = setImmediate(drain); next.unref(); }
    },
  };
}

/** A packaged install's launcher asks for bounded volume (bin/cli.mjs): its
 * output often lands in a file nothing rotates, and a large old state wrote
 * 392 KB of these lines in 25 minutes. Each process then writes gap reports
 * up to a byte budget per hour, and its summary a minute after start and
 * every fifteen minutes after, counting the reports the budget held back.
 * Unset, which is how a checkout's service runs, every line is written as
 * before. */
export const LOOP_DIAGNOSTICS_ENV = "LLV_LOOP_DIAGNOSTICS";
export const BOUNDED_LOOP_DIAGNOSTICS = { windowMs: 3_600_000, gapBytes: 64 * 1024, summaryEveryMs: 15 * 60_000 } as const;
const boundedDiagnostics = () => process.env[LOOP_DIAGNOSTICS_ENV] === "bounded";
export const LOOP_MEMORY_RETENTION = { samples: 120, intervalMs: 15_000 } as const;
/** Payload charges can overlap and omit allocator overhead. Compare them to
 * the heap as a diagnostic estimate only. Bun external memory overlaps it. */
function loopCacheSizes(heapUsed: number | null) {
  const sizes = cacheSizes();
  const chargedBytes = sizes.caches.reduce((sum, row) => sum + row.bytes, 0);
  const unmeasured = sizes.caches.reduce((sum, row) => sum + row.unmeasured, 0);
  return { ...sizes, cacheCoverage: { chargedBytes, unmeasured,
    estimatedUnattributedHeapBytes: heapUsed === null ? null : Math.max(0, heapUsed - chargedBytes) } };
}

type MemorySample = typeof performanceProcess & ReturnType<typeof loopCacheSizes> & {
  utcMs: number; monotonic: number; role: string;
  rss: { bytes: number; utcMs: number; anonBytes: number | null; fileBytes: number | null } | null;
  memoryUsage: ReturnType<ReturnType<typeof createLoopHeapSignals>["memoryUsage"]>;
  gaps: { count: number; totalMs: number; maxMs: number; operations: string[]; sites: string[]; omitted: number; droppedOperations: number };
};

/** Completed operations survive until the next timer: their synchronous work
    can have returned before that timer is allowed to run. */
export function createViewerLoopMonitor(log?: (line: string) => void, now = () => performance.now(), spans = performanceSpans, heapSignals = createLoopHeapSignals(readLoopMemoryUsage, undefined, now),
  watchdogFactory: () => ReturnType<typeof startLoopWatchdog> = () => startLoopWatchdog()) {
  const sink = createLoopLogSink();
  let writeLog = log ?? sink.enqueue;
  const context = new AsyncLocalStorage<Operation>();
  const readAttribution = spans.reads;
  const opening = createLoopOpening(() => {
    const op = context.getStore();
    return op?.end === undefined ? op?.name : undefined;
  }, requestWorkload.label, now);
  const scopes = createOpeningScopes<Operation>();
  const { active } = scopes;
  const intervalMs = 10;
  const resetOpening = (at: number) => {
    opening.reset(at + intervalMs);
    scopes.reset(opening.deadline);
  };
  let completed: Operation[] = [];
  let last = now();
  resetOpening(last);
  readAttribution.observeOpening(opening);
  requestWorkload.observeOpening(opening);
  let lastSummary = last;
  let summaries = 0;
  let budgetStart = last, budgetBytes = 0;
  let withheld = { count: 0, bytes: 0, maxGapMs: 0 };
  /* The profiler can emit a correlated report after a later tick, so the
     budget is charged when the line is written. */
  const writeGap = (line: string, gapMs: number) => {
    if (boundedDiagnostics()) {
      const at = now();
      if (at - budgetStart >= BOUNDED_LOOP_DIAGNOSTICS.windowMs) { budgetStart = at; budgetBytes = 0; }
      const bytes = Buffer.byteLength(line) + 1;
      if (budgetBytes + bytes > BOUNDED_LOOP_DIAGNOSTICS.gapBytes) {
        withheld = { count: withheld.count + 1, bytes: withheld.bytes + bytes, maxGapMs: Math.max(withheld.maxGapMs, gapMs) };
        return;
      }
      budgetBytes += bytes;
    }
    writeLog(line);
  };
  let sequence = 0, activeDropped = 0, completedDropped = 0, pendingDropped = 0;
  let watchdog: ReturnType<typeof startLoopWatchdog> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let profiler: ReturnType<typeof createLoopProfiler> | undefined;
  let sampledAt = last;
  const samples: MemorySample[] = [];
  // Request readers share the first poll, so a pause already in progress
  // at dispatch is clipped at dispatch. No history or active request list.
  let paused = 0, poll: { paused: boolean } | undefined;
  // Admission happens before registration. A poll stays undecided for at
  // most 500 ms, so each route can retain at most its two burst tokens.
  const pendingLines: Array<(late: boolean) => void> = [];
  const gapLimit = () => process.env.LLV_STATE_OWNER === "runtime-host" ? 250 : 500;
  let gapCount = 0, gapTotalMs = 0, maxGapMs = 0, omittedLabels = 0, droppedOperations = 0;
  const gapLabels = new Set<ViewerOperation>();
  const gapSites = new Set<string>();
  let cooperativeBefore = observeCooperativeQueue();
  const tick = () => {
    const at = now();
    /* The cooperative queue between the last tick and this one: how many
       slices the gap resumed and in how many turns. A stall made of many
       resumed slices is the queue's; one with none or one is something else
       (docs/design/viewer-stalls-root-cause.md, section 3.3). */
    const cooperativeNow = observeCooperativeQueue();
    const cooperative = { resumed: cooperativeNow.resumed - cooperativeBefore.resumed, turns: cooperativeNow.turns - cooperativeBefore.turns,
      depth: cooperativeNow.depth, maxDepth: cooperativeNow.maxDepth, longestWaitMs: cooperativeNow.longestWaitMs };
    cooperativeBefore = cooperativeNow;
    // The launcher pins each child to its own release, including checkout
    // installs with no container identity or hot-state activation record.
    const revision = performanceProcess.revision ?? [process.env.LLV_DIAGNOSTIC_REVISION, process.env.LLV_HOT_STATE_RELEASE_REVISION]
      .find(value => value && /^[a-f0-9]{7,40}$/.test(value)) ?? null;
    watchdog?.heartbeat();
    const gapMs = Math.max(0, at - last - intervalMs);
    const memory = heapSignals.sample(last, at, gapMs);
    // Snapshot bounded scalar counters once, shared by a gap and history sample.
    const late = gapMs > gapLimit();
    // Readers clip this poll at their saved end, before it joins the total.
    if (pendingLines.length) for (const emit of pendingLines.splice(0)) emit(late);
    if (poll) poll.paused = late;
    poll = undefined;
    if (late) paused += gapMs;
    const sizes = late
      || at - sampledAt >= LOOP_MEMORY_RETENTION.intervalMs ? loopCacheSizes(heapSignals.memoryUsage().heapUsed) : undefined;
    if (late) {
      const named = new Map<ViewerOperation, { name: ViewerOperation; durationMs: number; completed: boolean; count: number }>();
      for (const op of [...completed, ...active]) {
        if ((op.end ?? at) < last) continue;
        const durationMs = Math.round((op.end ?? at) - op.start);
        const entry = named.get(op.name);
        if (entry) {
          entry.durationMs = Math.max(entry.durationMs, durationMs);
          entry.completed ||= op.end !== undefined;
          entry.count++;
        } else named.set(op.name, { name: op.name, durationMs, completed: op.end !== undefined, count: 1 });
      }
      const reads = readAttribution.snapshot(at - last);
      const operations = [...named.values()].sort((a, b) => b.durationMs - a.durationMs).slice(0, 16).map(op => ({ ...op,
        readBytes: reads.operations.find(row => row.name === op.name)?.readBytes ?? 0,
        decodedJsonBytes: reads.operations.find(row => row.name === op.name)?.decodedJsonBytes ?? 0 }));
      gapCount++; gapTotalMs += gapMs; maxGapMs = Math.max(maxGapMs, gapMs);
      for (const name of named.keys()) {
        if (gapLabels.has(name)) continue;
        if (gapLabels.size < 16) gapLabels.add(name); else omittedLabels++;
      }
      const attribution = spans.snapshot(last);
      // Keep measured synchronous blockers when long awaited spans fill the
      // report. Remaining slots retain awaits/events in duration order.
      const longest = attribution.records.sort((a, b) =>
        Number(b.kind === "sync") - Number(a.kind === "sync") || b.maxMs - a.maxMs).slice(0, 64);
      for (const slice of longest) {
        const site = performanceSites[slice.site];
        if (!site || gapSites.has(site)) continue;
        if (gapSites.size < 16) gapSites.add(site); else omittedLabels++;
      }
      const scheduler = watchdog?.snapshot();
      const window = scheduler?.samples.filter(row => row.utcMs >= Date.now() - (at - last) - 200) ?? [];
      const first = window[0], final = window.at(-1);
      const rss = window.filter(row => row.rssBytes >= 0 && row.rssUtcMs >= 0);
      const rssFirst = rss[0], rssFinal = rss.at(-1);
      const pendingPasses = [...new Set(active.filter(op => op.name === "controller.pipelines").map(op => op.lease).filter(lease => lease !== undefined))]
        .map(lease => lease.snapshot());
      // Open promises can be asleep for the entire stall. Keep their wall
      // ages separate from the synchronous stack at the missed deadline.
      const openingReport = () => {
        const operations = scopes.snapshot(at);
        return { ...opening.snapshot(at), operations: operations.rows, operationsOmitted: operations.omitted };
      };
      const report = { gapMs: Math.round(gapMs),
        ...(Math.round(gapMs) >= 2000 ? { opening: openingReport() } : {}),
        operations, pendingPasses, ...memory, ...sizes,
        memoryUsage: heapSignals.memoryUsage(),
        role: process.env.LLV_STATE_OWNER === "runtime-host" ? "runtime-host" : "viewer",
        ...performanceProcess, revision, sequence: ++sequence, lastTick: last, tick: at, utc: new Date().toISOString(),
        pendingOperations: active.length, activeDropped, completedDropped, logDropped: sink.dropped(),
        requests: spans.requests(),
        cooperative,
        reads,
        attribution: { pending: attribution.pending, dropped: attribution.dropped, droppedMs: attribution.droppedMs,
          omitted: Math.max(0, attribution.records.length - longest.length),
          slices: longest.map(row => ({ ...row, site: performanceSites[row.site],
            overlapMs: Math.max(0, Math.min(row.end, at) - Math.max(row.start, last)) })),
          coverage: "partial", unresolved: "unknown-runtime-or-native" },
        scheduler: { available: scheduler?.available ?? false, samples: window.length,
          rss: { source: rssFirst ? "proc-status-worker" : "unavailable",
            beforeBytes: rssFirst?.rssBytes ?? null, afterBytes: rssFinal?.rssBytes ?? null,
            deltaBytes: rssFirst && rssFinal ? rssFinal.rssBytes - rssFirst.rssBytes : null,
            peakBytes: rss.length ? Math.max(...rss.map(row => row.rssBytes)) : null,
            afterAnonBytes: rssFinal && rssFinal.rssAnonBytes >= 0 ? rssFinal.rssAnonBytes : null,
            afterFileBytes: rssFinal && rssFinal.rssFileBytes >= 0 ? rssFinal.rssFileBytes : null,
            sampleFromUtcMs: rssFirst?.rssUtcMs ?? null, sampleToUtcMs: rssFinal?.rssUtcMs ?? null },
          // The worker records this while the main loop is still stale. Its
          // timestamp is not the recovery callback's timestamp. Sequence can
          // repeat across reports until a later stall replaces this record.
          stall: scheduler?.stall ? { ...scheduler.stall,
            site: performanceSites[scheduler.stall.site] ?? "unknown-runtime-or-native" } : null,
          runMs: first && final && first.runNs >= 0 && final.runNs >= 0 ? (final.runNs - first.runNs) / 1e6 : null,
          queueMs: first && final && first.queueNs >= 0 && final.queueNs >= 0 ? (final.queueNs - first.queueNs) / 1e6 : null,
          throttleMs: first && final && first.throttleUs >= 0 && final.throttleUs >= 0 ? (final.throttleUs - first.throttleUs) / 1000 : null,
          readBytes: first && final && first.readBytes >= 0 && final.readBytes >= 0 ? final.readBytes - first.readBytes : null,
          readCalls: first && final && first.readCalls >= 0 && final.readCalls >= 0 ? final.readCalls - first.readCalls : null,
          maxSamplingGapMs: window.length > 1 ? Math.max(...window.slice(1).map((row, index) => (row.monotonicUs - window[index]!.monotonicUs) / 1000)) : null,
          lastSampleAgeMs: final ? Date.now() - final.utcMs : null,
          // Sample counts describe the observed synchronous site. They do not
          // divide CPU time among nested spans or infer a native/GC stack.
          sites: [...new Set(window.map(row => row.site))].map(site => ({
            site: performanceSites[site] ?? "unknown-runtime-or-native",
            samples: window.filter(row => row.site === site).length,
          })),
        },
      };
      const emit = (jsProfile?: LoopGapProfile) => {
        const encode = () => `[viewer loop-gap] ${JSON.stringify({ ...report, jsProfile })}`;
        let line = encode();
        // Journald splits a stream at 48 KiB. Trade the shortest detail
        // slices for the opening stack before the sink's 64 KiB hard stop.
        if (report.opening && Buffer.byteLength(line) >= 48 * 1024) {
          const detail = report.attribution;
          let excess = Buffer.byteLength(line) - 48 * 1024 + 32; // room for the omission counts
          while (excess > 0 && detail.slices.length) {
            excess -= Buffer.byteLength(JSON.stringify(detail.slices.pop()));
            detail.omitted++;
          }
          // Detach from the memory history sample before shortening a
          // cache-heavy record. The original owner counts remain there.
          if (excess > 0 && report.caches) {
            report.caches = report.caches.slice();
            while (excess > 0 && report.caches.length) {
              excess -= Buffer.byteLength(JSON.stringify(report.caches.pop()));
              report.omitted = (report.omitted ?? 0) + 1;
            }
          }
          line = encode();
        }
        writeGap(line, report.gapMs);
      };
      if (!profiler?.correlate(last, at, report.gapMs, emit)) {
        emit(report.gapMs >= 2000 ? { status: "not-armed", reason: "profiler-not-started" } : undefined);
      }
    }
    droppedOperations += activeDropped + completedDropped;
    if (at - sampledAt >= LOOP_MEMORY_RETENTION.intervalMs) {
      samples.push({ ...performanceProcess, revision,
        role: process.env.LLV_STATE_OWNER === "runtime-host" ? "runtime-host" : "viewer",
        utcMs: Date.now(), monotonic: at, rss: watchdog?.latestRss() ?? null,
        memoryUsage: heapSignals.memoryUsage(),
        ...sizes!,
        gaps: { count: gapCount, totalMs: gapTotalMs, maxMs: maxGapMs, operations: [...gapLabels], sites: [...gapSites], omitted: omittedLabels, droppedOperations },
      });
      while (samples.length > LOOP_MEMORY_RETENTION.samples
        || (samples[0] && at - samples[0].monotonic >= LOOP_MEMORY_RETENTION.samples * LOOP_MEMORY_RETENTION.intervalMs)) samples.shift();
      sampledAt = at; gapCount = gapTotalMs = maxGapMs = omittedLabels = droppedOperations = 0; gapLabels.clear(); gapSites.clear();
    }
    completed = [];
    const bounded = boundedDiagnostics();
    if (at - lastSummary >= (bounded && summaries > 0 ? BOUNDED_LOOP_DIAGNOSTICS.summaryEveryMs : 60_000)) {
      writeLog(`[performance summary] ${JSON.stringify({ ...performanceProcess, revision, role: process.env.LLV_STATE_OWNER === "runtime-host" ? "runtime-host" : "viewer",
        monotonic: at, utc: new Date().toISOString(), requests: spans.requests(), logDropped: sink.dropped(),
        ...(bounded ? { loopGapsWithheld: { ...withheld, budgetBytes: BOUNDED_LOOP_DIAGNOSTICS.gapBytes, windowMs: BOUNDED_LOOP_DIAGNOSTICS.windowMs } } : {}) })}`);
      if (bounded) withheld = { count: 0, bytes: 0, maxGapMs: 0 };
      summaries++;
      lastSummary = at;
    }
    readAttribution.clear();
    spans.clearSpans();
    activeDropped = completedDropped = 0;
    last = at;
    // Keep the historical poll-to-poll gap metric. The next timeout
    // starts only after this poll, including its sink, has finished.
    if (timer) arm();
    else resetOpening(now());
  };
  function arm() {
    resetOpening(now());
    timer = setTimeout(tick, intervalMs);
    timer.unref();
  }
  return {
    resolvePause(end: number, emit: (late: boolean) => void) {
      const pending = end - last - intervalMs;
      if (timer && pending > 0 && pending <= gapLimit()) pendingLines.push(emit);
      else emit(pending > gapLimit());
    },
    pauseReader() {
      if (!timer) return () => null;
      const start = now(), before = paused, deadline = last + intervalMs;
      const first = poll ??= { paused: false };
      return (end = now(), late = end - last - intervalMs > gapLimit()) => {
        if (!timer) return null;
        const prefix = first.paused || (first === poll && late) ? Math.max(0, start - deadline) : 0;
        return Math.max(0, paused - before + (late ? end - last - intervalMs : 0) - prefix);
      };
    },
    pendingOperations() {
      const at = now();
      const byName = new Map<string, { name: string; count: number; oldestAgeMs: number }>();
      const oldest = active.map(op => ({ name: op.name, ageMs: Math.max(0, at - op.start) }))
        .sort((a, b) => b.ageMs - a.ageMs);
      for (const op of oldest) {
        const row = byName.get(op.name) ?? { name: op.name, count: 0, oldestAgeMs: op.ageMs };
        row.count++; byName.set(op.name, row);
      }
      return { count: active.length, byName: [...byName.values()], oldest: oldest.slice(0, 32),
        dropped: pendingDropped, limit: 128 };
    },
    memorySamples() {
      const cutoff = now() - LOOP_MEMORY_RETENTION.samples * LOOP_MEMORY_RETENTION.intervalMs;
      // Return detached scalar records; a diagnostic reader cannot edit history.
      return { retention: { ...LOOP_MEMORY_RETENTION }, samples: samples.filter(sample => sample.monotonic > cutoff)
        .map(sample => ({ ...sample, rss: sample.rss && { ...sample.rss },
          memoryUsage: { ...sample.memoryUsage, ...(sample.memoryUsage.bun ? { bun: { ...sample.memoryUsage.bun } } : {}) },
          cacheCoverage: { ...sample.cacheCoverage }, caches: sample.caches.map(row => ({ ...row })), gaps: { ...sample.gaps, operations: [...sample.gaps.operations], sites: [...sample.gaps.sites] } })) };
    },
    current(lifetime?: "active") {
      const op = context.getStore();
      // A detached callback still inherits the name after the operation has settled.
      return lifetime === "active" && op?.end !== undefined ? undefined : op?.name;
    },
    setProfiler(next: ReturnType<typeof createLoopProfiler>) { profiler?.stop(); profiler = next; },
    setLogSink(sink: (line: string) => void) {
      const previous = writeLog;
      writeLog = sink;
      return () => { writeLog = previous; };
    },
    run<T>(name: ViewerOperation, work: () => T): T {
      const op: Operation = { name, start: now(), lease: currentOperationLease() };
      if (!scopes.begin(op)) { activeDropped++; pendingDropped++; }
      const finish = () => {
        scopes.finish(op, now());
        // Detached callbacks can retain this context after the pass finishes.
        op.lease = undefined;
        completed.push(op);
        if (completed.length <= 128) return;
        let shortest = 0;
        for (let i = 1; i < completed.length; i++) {
          if (completed[i]!.end! - completed[i]!.start < completed[shortest]!.end! - completed[shortest]!.start) shortest = i;
        }
        completed.splice(shortest, 1);
        completedDropped++;
      };
      return readAttribution.run(name, () => context.run(op, () => {
        try {
          const result = work();
          if (result && typeof (result as unknown as Promise<unknown>).then === "function") {
            const pending = op.lease ? awaitLeasedOperation(name, () => Promise.resolve(result)) : Promise.resolve(result);
            return pending.finally(finish) as T;
          }
          finish();
          return result;
        } catch (error) { finish(); throw error; }
      }));
    },
    tick() {
      // An early profiler flush leaves the admitted timer intact. A late
      // flush consumes that timer and schedules its replacement once.
      if (timer) {
        if (now() < opening.deadline) return;
        clearTimeout(timer);
      }
      tick();
    },
    start() {
      if (timer) return watchdog?.ready;
      last = now();
      readAttribution.observeOpening(opening);
      requestWorkload.observeOpening(opening);
      sampledAt = last;
      startReadAttributionSampler();
      heapSignals.start();
      watchdog = watchdogFactory();
      spans.observeSite(watchdog.site);
      arm();
      return watchdog.ready;
    },
    stop() {
      readAttribution.forgetOpening(opening);
      requestWorkload.forgetOpening(opening);
      profiler?.stop(); profiler = undefined;
      if (timer) clearTimeout(timer);
      const late = now() - last - intervalMs > gapLimit();
      for (const emit of pendingLines.splice(0)) emit(late);
      timer = undefined;
      poll = undefined;
      heapSignals.stop(); completed = []; spans.observeSite();
      void watchdog?.stop().catch(() => {}); watchdog = undefined;
    },
  };
}
export const viewerLoopMonitor = shared.__delegatusLoopMonitor ??= createViewerLoopMonitor();
export const withViewerOperation = <T>(name: ViewerOperation, work: () => T): T => trackLeasedOperation(name, () => viewerLoopMonitor.run(name, work));
