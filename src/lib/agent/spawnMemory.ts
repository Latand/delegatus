import { procBackend } from "@/lib/proc";
import type { SystemMemory } from "@/lib/proc/types";

/** The exhaustion reported in #1211 occurred around 1 GiB available RAM.
    Keep another GiB of headroom at launch; agent ceilings govern later work. */
export const LAUNCH_MEMORY_FLOOR_MIB = 2048;
const MIB = 1024 ** 2;

function launchMemoryShortage(memory: SystemMemory | null): number | null {
  if (!memory || !Number.isFinite(memory.ramAvailable) || memory.ramAvailable < 0
    || memory.ramAvailable >= LAUNCH_MEMORY_FLOOR_MIB * MIB) return null;
  return Math.floor(memory.ramAvailable / MIB);
}

export function readLaunchMemoryShortage(): number | null | Promise<number | null> {
  if (procBackend.name === "portable" && procBackend.resourceSystemMemory) {
    return procBackend.resourceSystemMemory().then(launchMemoryShortage);
  }
  return launchMemoryShortage(procBackend.systemMemory());
}

function spawnMemoryRefusal(availableMiB: number): string {
  return `Agent launch refused: ${availableMiB} MiB RAM available; at least ${LAUNCH_MEMORY_FLOOR_MIB} MiB required. Retry after memory is freed.`;
}

export class SpawnMemoryRefused extends Error {
  constructor(availableMiB: number) {
    super(spawnMemoryRefusal(availableMiB));
  }
}

/** Match the launch guard's diagnostic exactly when reading a failed receipt. */
export function spawnMemoryRefusalMiB(detail?: string | null): number | null {
  const available = Number(detail?.match(/^Agent launch refused: (\d{1,4}) MiB RAM available; at least /)?.[1]);
  return available < LAUNCH_MEMORY_FLOOR_MIB && detail === spawnMemoryRefusal(available) ? available : null;
}

/** Use reclaim-aware RAM, independent of lane count, swap and memory-limit
    mode. An unavailable measurement supplies no evidence for a refusal. */
export function assertSpawnMemoryAvailable(): void {
  const availableMiB = launchMemoryShortage(procBackend.systemMemory());
  if (availableMiB !== null) throw new SpawnMemoryRefused(availableMiB);
}

/** Keep the Linux check adjacent to exec and sample portable hosts off-loop. */
export function admitNativeLaunchMemory(): void | Promise<void> {
  const check = (availableMiB: number | null) => {
    if (availableMiB !== null) throw new SpawnMemoryRefused(availableMiB);
  };
  const shortage = readLaunchMemoryShortage();
  if (shortage instanceof Promise) return shortage.then(check);
  check(shortage);
}
