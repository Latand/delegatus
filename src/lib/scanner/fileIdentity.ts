import type { Stats } from "node:fs";

import { evictScannerFile, globalCache } from "./caches";

export interface FileDescriptionIdentity {
  size: number;
  mtimeMs: number;
  sidecarSize: number | null;
  sidecarMtimeMs: number | null;
  /** Which files those sizes and times belong to (`fileBinding`). */
  binding: string;
  complete: boolean;
}

/** What tells a replaced or rewritten file from the one read before when the
    size and the modification time agree. The change time is the kernel's own
    and no copy tool can carry it over. The device number is left out: it may
    differ after a reboot, and a catalog would then describe every file again. */
export function fileBinding(stat: Pick<Stats, "ino" | "ctimeMs">, sidecar: Pick<Stats, "ino" | "ctimeMs"> | null = null): string {
  return `${stat.ino}:${stat.ctimeMs}${sidecar ? `|${sidecar.ino}:${sidecar.ctimeMs}` : ""}`;
}

type Bound = { size: number; mtimeMs: number; binding: string };
const bindings = globalCache<Bound>("file-binding-v1");
const BINDING_CAP = 65_536;

/** The scanner's caches answer for a path, a size and a modification time. A
    file that was replaced under all three loses what they held; one that grew
    keeps it, since the caches tell that apart themselves. */
export function bindScannerCaches(pathname: string, stat: Pick<Stats, "size" | "mtimeMs" | "ino" | "ctimeMs">, binding = fileBinding(stat)): void {
  const held = bindings.get(pathname);
  if (held?.binding === binding && held.size === stat.size && held.mtimeMs === stat.mtimeMs) return;
  if (held && held.size === stat.size && held.mtimeMs === stat.mtimeMs) evictScannerFile(pathname);
  bindings.delete(pathname);
  if (bindings.size >= BINDING_CAP) bindings.delete(bindings.keys().next().value!);
  bindings.set(pathname, { size: stat.size, mtimeMs: stat.mtimeMs, binding });
}
