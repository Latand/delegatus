import path from "node:path";
import { procBackend } from "@/lib/proc";

/** Starts every line that names a process an ownership check found running.
 * The refusal itself carries only PIDs, which say nothing once the run is
 * over; the comparator copies these lines beside it. */
export const OWNED_PROCESS_REPORT = "owned process still running: ";
const COMMAND_LIMIT = 200;
const ROOT = path.resolve(import.meta.dir, "../../..") + path.sep;

/** Command line of a live process, on one line and without directory names
 * outside this checkout. */
export function ownedProcessCommand(argv: readonly string[]): string {
  const words = argv.map(word => (word.startsWith(ROOT) ? word.slice(ROOT.length)
    : path.isAbsolute(word) && !/\s/.test(word) ? path.basename(word) : word).replace(/[\s\0]+/g, " ").trim());
  const command = words.filter(Boolean).join(" ");
  if (!command) return "command unavailable";
  return command.length > COMMAND_LIMIT ? `${command.slice(0, COMMAND_LIMIT)}…` : command;
}

/** Where a test or the product code under it started a child: the innermost
 * frames of this checkout, outside this directory's own spawn wrappers. */
export function spawnOrigin(stack: string | undefined): string {
  const frames = [...(stack ?? "").matchAll(/\(?((?:\/|[A-Za-z]:[\\/])[^()\n]*?):(\d+):\d+\)?$/gm)]
    .filter(([, file]) => file!.startsWith(ROOT) && !file!.includes("node_modules"))
    .map(([, file, line]) => `${file!.slice(ROOT.length)}:${line}`)
    .filter(frame => !/^src[\\/]lib[\\/]testing[\\/]testChildren\.ts:/.test(frame));
  return frames.length ? `started at ${frames.slice(0, 3).join(" < ")}` : "origin unavailable";
}

export function ownedProcessReport(pid: number, origin: string): string {
  return `${OWNED_PROCESS_REPORT}${pid}: ${ownedProcessCommand(procBackend.readArgv(pid))}; ${origin}`;
}
