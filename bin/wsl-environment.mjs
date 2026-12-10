import { existsSync, readFileSync } from "node:fs";

export const WSL_INTEROP_FILE = "/proc/sys/fs/binfmt_misc/WSLInterop";

/** @typedef {Readonly<Record<string, string | undefined>>} WslEnvironment */

/** @param {WslEnvironment} env @param {string} procVersion @param {NodeJS.Platform} platform */
export function isWslFrom(env, procVersion, platform, interop = false) {
  return platform === "linux" && (Boolean(env.WSL_DISTRO_NAME?.trim()) || interop || /^Linux version \S*(?:microsoft-standard|wsl)/i.test(procVersion));
}

/** @param {string} file */
function readText(file) {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

/** @param {{ platform: NodeJS.Platform, env: WslEnvironment, exists?: (file: string) => boolean, read?: (file: string) => string }} host */
export function detectWsl({ platform, env, exists = existsSync, read = readText }) {
  if (platform !== "linux") return false;
  return isWslFrom(env, "", platform) || exists(WSL_INTEROP_FILE) || isWslFrom(env, read("/proc/version"), platform);
}
