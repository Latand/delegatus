import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Managed Linux callers reach the installed CPU admission helper through a
 * host-local `bun` launcher in LLV_GATE_BUN. The launcher pins its executable
 * separately from the caller's optional check input. */
export const gateAdmissionLauncherParent = (home = os.homedir()) => path.join(home, ".cache", "delegatus", "gate-admission");

function isLauncherPath(value: string) {
  const directory = path.dirname(value), parent = path.dirname(directory);
  return path.basename(value) === "bun" && /^[0-9a-f]{64}$/.test(path.basename(directory))
    && path.basename(parent) === "gate-admission" && path.basename(path.dirname(parent)) === "delegatus"
    && path.basename(path.dirname(path.dirname(parent))) === ".cache";
}

/** Resolve once, before the launcher's directory can shadow Bun. The image
 * runs publication locally under bun-container, but its agents enter the
 * host where neither that binary nor the image's nsenter shim belongs. */
export function resolveGateAdmissionBun(requested: string | undefined, searchPath = process.env.PATH): string {
  const bridge = process.env.LLV_DOCKER_NSENTER_SHIMS === "1";
  const name = requested || "bun";
  const candidates = name.includes("/") ? [path.resolve(name)]
    : (searchPath ?? "").split(path.delimiter).filter(path.isAbsolute).map(dir => path.join(dir, name));
  if (!requested && !bridge && process.versions.bun && path.isAbsolute(process.execPath)) {
    candidates.unshift(process.execPath);
  }
  // npm symlinks the command into bin. Docker writes the shim through that
  // link, so its package path and other aliases must be excluded too.
  const shimPath = "/usr/local/bin/bun";
  const shim = bridge ? fs.statSync(shimPath, { throwIfNoEntry: false }) : undefined;
  for (const candidate of candidates) {
    try {
      if (bridge && candidate === shimPath) continue;
      const file = fs.statSync(candidate);
      if (!file.isFile() || (shim && file.dev === shim.dev && file.ino === shim.ino)) continue;
      if (isLauncherPath(fs.realpathSync(candidate))) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      // Preserve an explicit versioned symlink as argv[0].
      return candidate;
    } catch { /* Try the next executable on the generation path. */ }
  }
  throw new Error("Gate admission launcher cannot resolve an executable Bun interpreter");
}

/** The interpreter a routed LLV_GATE_BUN stands for: `undefined` when the
 * value is no admission launcher, `null` when the caller named no interpreter.
 * Check keys and Cloud inputs read this instead of the per-release launcher
 * path, so routing changes neither. */
export function gateAdmissionInterpreter(value: string | undefined): string | null | undefined {
  if (!value || !isLauncherPath(value)) return undefined;
  try { return fs.readFileSync(path.join(path.dirname(value), "interpreter"), "utf8") || null; }
  catch { return undefined; }
}

/** Replace a routed LLV_GATE_BUN with what it stands for. */
export function withoutGateAdmissionLauncher<T extends Partial<NodeJS.ProcessEnv>>(env: T): T {
  const interpreter = gateAdmissionInterpreter(env.LLV_GATE_BUN);
  if (interpreter === undefined) return env;
  const result: Partial<NodeJS.ProcessEnv> = { ...env };
  if (interpreter === null) delete result.LLV_GATE_BUN;
  else result.LLV_GATE_BUN = interpreter;
  return result as T;
}
