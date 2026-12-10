import { existsSync, readFileSync } from "node:fs";

export const WSL_INTEROP_FILE = "/proc/sys/fs/binfmt_misc/WSLInterop";

/** @typedef {Readonly<Record<string, string | undefined>>} WslEnvironment */

/** @param {string} procVersion */
function isWsl1Kernel(procVersion) {
  return /^Linux version 4\.4\.\d+(?:-\d+)?-Microsoft(?:\s|$)/i.test(procVersion);
}

/** @param {WslEnvironment} env @param {string} procVersion @param {NodeJS.Platform} platform */
export function isWslFrom(env, procVersion, platform, interop = false) {
  return platform === "linux" && (Boolean(env.WSL_DISTRO_NAME?.trim()) || interop ||
    isWsl1Kernel(procVersion) || /^Linux version \S*(?:microsoft-standard|wsl)/i.test(procVersion));
}

/** @param {string} file */
function readText(file) {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

/** @param {{ platform: NodeJS.Platform, env: WslEnvironment, exists?: (file: string) => boolean, read?: (file: string) => string }} host */
export function detectWslKind({ platform, env, exists = existsSync, read = readText }) {
  if (platform !== "linux") return null;
  const version = read("/proc/version");
  if (isWsl1Kernel(version)) return "wsl1";
  return isWslFrom(env, version, platform, exists(WSL_INTEROP_FILE)) ? "wsl" : null;
}

/** @param {Parameters<typeof detectWslKind>[0]} host */
export function detectWsl(host) {
  return detectWslKind(host) !== null;
}
