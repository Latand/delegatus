import fs from "node:fs";
import { z } from "zod";
import { statePath } from "@/lib/configDir";
import { readOperatorSettings, withLegatusDecisionSetting } from "@/lib/operator/settings";
import { governWorkerLimits } from "@/lib/operator/workerLimit";
import { currentLegatusSeat } from "@/lib/orchestrator/legatusSeat";
import { projectWorkerCounts } from "@/lib/orchestrator/workerCount";
import { projectAliasSnapshot, withProjectAliasSnapshot } from "@/lib/projects/aliases";
import { oldestCapacityWorkSql } from "@/lib/state/capacityQueue";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { cpuCounters, cpuUse, sampleCapacity, type CapacitySample } from "./capacitySignals";
import { assertSeatTickWork } from "./seatTickWork";

const MINUTE = 60_000;
const PERIOD = 5 * MINUTE;
const GIB = 1024 ** 3;
const percent = z.number().min(0).max(100).nullable();
const time = z.number().int().nonnegative();
const gaugeSchema = z.object({
  at: time, cpuPercent: percent, memoryPercent: percent, availableBytes: time.nullable(),
  swapPercent: percent, userPercent: percent, psi: percent, temperatureC: z.number().finite().nullable(),
  decision: z.enum(["hold", "raise", "lower", "critical"]), reason: z.string().max(300),
  criticalSince: time.nullable(), limitHold: z.string().nullable(),
});
type Observation = z.infer<typeof gaugeSchema>;
export type CapacityGauge = Observation & { targetPercent: { min: number; max: number } };

const checkpoint = z.object({
  enabledAt: z.string(), cpu: cpuCounters.nullable(), lowSince: time.nullable(), highSince: time.nullable(), gauge: gaugeSchema,
});
type Checkpoint = z.infer<typeof checkpoint>;
const filename = () => statePath("legatus-capacity.json");

function readCheckpoint(): Checkpoint | null {
  try { return checkpoint.parse(JSON.parse(fs.readFileSync(filename(), "utf8"))); }
  catch { return null; }
}

export function readCapacityGauge(): CapacityGauge | null {
  const setting = readOperatorSettings().legatus;
  if (!setting?.enabled) return null;
  const previous = readCheckpoint();
  return previous?.enabledAt === setting.changedAt ? { ...previous.gauge, targetPercent: { min: 75, max: 80 } } : null;
}

type QueuedWork = { project: string; diskRoot: string | null };
function oldestQueuedWork(): QueuedWork | null {
  const db = sharedStateReadonlyDatabase(statePath("state.sqlite"));
  return db.query<QueuedWork, []>(oldestCapacityWorkSql).get();
}

function runningWorkers() {
  const db = sharedStateReadonlyDatabase(statePath("state.sqlite"));
  // Only live lane identities. The ordinary worker counter also includes live
  // seat children and applies its canonical-parent and deputy exclusions.
  return projectWorkerCounts({
    pipelines: () => db.query<{ project: string; state: string }, []>(`SELECT
      json_extract(r.value_json,'$.project') AS project, w.kind AS state
      FROM pipeline_controller_work w JOIN state_rows r ON r.collection='pipelines' AND r.row_key=w.row_key
      WHERE w.kind IN ('running','provisioning') AND json_extract(r.value_json,'$.closedAt') IS NULL
      AND json_extract(r.value_json,'$.hiddenAt') IS NULL AND json_extract(r.value_json,'$.dismissedAt') IS NULL`).all(),
  }, { resolveSeatDirectories: false });
}

interface GovernorPorts {
  now(): number;
  sample(): Promise<CapacitySample>;
  queue(): QueuedWork | null;
  diskFreeBytes(directory: string): Promise<number>;
  counts(): ReturnType<typeof projectWorkerCounts>;
  current(project: string, conversationId: string, epoch: number): boolean;
}
const production: GovernorPorts = {
  now: Date.now, sample: sampleCapacity, queue: oldestQueuedWork, counts: runningWorkers,
  async diskFreeBytes(directory) {
    const disk = await fs.promises.statfs(directory);
    return disk.bavail * disk.bsize;
  },
  current(project, conversationId, epoch) {
    assertSeatTickWork();
    const seat = currentLegatusSeat(conversationId);
    return viewerReleaseOwnsTraffic() && seat?.project === project && seat.seatEpoch === epoch;
  },
};

function evaluate(sample: CapacitySample, previous: Checkpoint | null, at: number, enabledAt: string, queue: GovernorPorts["queue"]) {
  const elapsed = previous ? at - previous.gauge.at : Infinity;
  // Do not infer a sustained condition across a missed check or a reboot.
  const prior = elapsed > 0 && elapsed <= PERIOD + MINUTE ? previous : null;
  const cpu = cpuUse(prior?.cpu ?? null, sample.cpu, elapsed);
  const memory = sample.memory;
  const gauge: Observation = {
    at, cpuPercent: cpu?.cpuPercent ?? null, userPercent: cpu?.userPercent ?? null,
    memoryPercent: memory ? (1 - memory.ramAvailable / memory.ramTotal) * 100 : null,
    availableBytes: memory?.ramAvailable ?? null, swapPercent: memory ? (memory.swapTotal ? 100 * memory.swapUsed / memory.swapTotal : 0) : null,
    psi: sample.psi, temperatureC: sample.temperatureC, decision: "hold", reason: "Machine signals unavailable", criticalSince: null, limitHold: null,
  };
  const next: Checkpoint = { enabledAt, cpu: sample.cpu, highSince: null, lowSince: null, gauge };
  const decision = (kind: CapacityGauge["decision"], reason: string, target: QueuedWork | null = null) => {
    gauge.decision = kind;
    gauge.reason = reason;
    return { next, target };
  };

  const { psi, temperatureC } = sample;
  if (!prior || !cpu || !memory || gauge.memoryPercent === null || gauge.swapPercent === null || psi === null || temperatureC === null) {
    gauge.criticalSince = previous?.gauge.criticalSince ?? null;
    return decision("hold", "Machine signals unavailable");
  }
  if (cpu.cpuPercent > 85) next.highSince = prior.highSince ?? prior.gauge.at;
  if (memory.ramAvailable < 2 * GIB || temperatureC >= 90) {
    gauge.criticalSince = previous?.gauge.criticalSince ?? at;
    return decision("critical", memory.ramAvailable < 2 * GIB ? "Less than 2 GiB of RAM available" : "Temperature at or above 90 °C");
  }
  if (memory.ramAvailable < 4 * GIB || memory.ramAvailable < 0.15 * memory.ramTotal) return decision("lower", "Available RAM below 4 GiB or 15%");
  if (temperatureC >= 85) return decision("lower", "Temperature at or above 85 °C");
  if (psi >= 50) return decision("lower", "CPU pressure at or above 50%");
  if (next.highSince !== null && at - next.highSince >= 10 * MINUTE) return decision("lower", "CPU above 85% for 10 minutes");

  // Total host usage also bounds the competing users' share when a work
  // slice is absent. Leave the unmeasured breakdown null in the gauge.
  const competingUpperBound = cpu.userPercent ?? cpu.cpuPercent;
  if (Math.max(cpu.cpuPercent, gauge.memoryPercent, gauge.swapPercent) >= 70 || psi >= 30 || temperatureC >= 80 || competingUpperBound > 25) {
    return decision("hold", "Machine load or pressure leaves no headroom for a raise");
  }
  next.lowSince = prior.lowSince ?? at;
  if (at - next.lowSince < 15 * MINUTE) return decision("hold", "Waiting for 15 minutes of headroom");
  let head: QueuedWork | null;
  try { head = queue(); } catch { return decision("hold", "Queue unavailable"); }
  if (!head) return decision("hold", "No work queued");
  return decision("raise", "15 minutes below 70% with work queued", head);
}

export async function checkCapacity(project: string, conversationId: string, epoch: number, ports: GovernorPorts = production) {
  if (ports === production && process.platform !== "linux") return;
  const setting = readOperatorSettings().legatus;
  if (!setting?.enabled) return;
  const at = ports.now();
  const saved = readCheckpoint();
  const previous = saved?.enabledAt === setting.changedAt ? saved : null;
  // Coalesced foreground wakes share the five-minute cadence with the sweep.
  if (previous && at >= previous.gauge.at && at - previous.gauge.at < PERIOD - 1000) return;
  const sample = await ports.sample();
  if (!ports.current(project, conversationId, epoch)) return;
  const { next, target } = evaluate(sample, previous, at, setting.changedAt, ports.queue);
  if (target && target.diskRoot !== null) {
    const free = await ports.diskFreeBytes(target.diskRoot).catch(() => null);
    if (free === null || free < 150e9) {
      next.gauge.decision = "hold";
      next.gauge.reason = "Disk headroom below 150 GB or unavailable for queued lane";
    }
  }
  withLegatusDecisionSetting(() => {
    const current = readOperatorSettings().legatus;
    if (!current?.enabled || current.changedAt !== setting.changedAt || !ports.current(project, conversationId, epoch)) return;
    if (readCheckpoint()?.gauge.at !== saved?.gauge.at || ports.now() - at >= PERIOD) return;
    if (next.gauge.decision === "raise" && target) {
      const head = ports.queue();
      if (head?.project !== target.project || head.diskRoot !== target.diskRoot) {
        next.gauge.decision = "hold";
        next.gauge.reason = "Queued work changed during sampling";
      } else next.lowSince = at;
    }
    const kind = next.gauge.decision;
    // Reserve this observation before changing limits. A crash can defer one
    // adjustment until the next sample, never apply a step twice.
    const save = (holdReason?: string) => {
      if (!ports.current(project, conversationId, epoch)) return false;
      next.gauge.limitHold = holdReason ?? null;
      writeJsonDurably(filename(), next, { space: 0 });
      return true;
    };
    if (kind === "hold") { save(); return; }
    withProjectAliasSnapshot(projectAliasSnapshot({ strict: true }), () => {
      let action: Parameters<typeof governWorkerLimits>[0];
      if (kind === "critical") {
        try { action = { kind, ...ports.counts() }; }
        catch { save("Running worker count unavailable"); return; }
      } else if (target) action = { kind: "raise", project: target.project };
      else action = { kind: "lower" };
      governWorkerLimits(action, { kind: "legatus", conversationId, project, via: "capacity-governor" },
        next.gauge.reason, new Date(at).toISOString(), save);
    });
  });
}
