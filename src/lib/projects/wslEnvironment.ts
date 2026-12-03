import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { linuxPathFromWindows, type WslPaths, type WslPickerInfo } from "@/lib/projects/windowsPaths";

/**
 * The WSL 2 environment a Viewer runs in, server side: whether it is WSL at
 * all, where the Windows drives are mounted, which of them are mounted and
 * readable, and the `wslpath -u` conversion. Off WSL every function here
 * answers "nothing", so native Linux, macOS and Windows behave as before.
 */

type Env = Readonly<Record<string, string | undefined>>;

export interface WslContext extends WslPaths {
  /** The mount table the drive listing reads (`/proc/self/mounts`). */
  mountsFile: string;
}

const DEFAULT_MOUNT_ROOT = "/mnt/";
const WSLPATH_TIMEOUT_MS = 1500;

function readText(filename: string): string {
  try { return fs.readFileSync(filename, "utf8"); }
  catch { return ""; }
}

/** Whether these signals name WSL: a `WSL_DISTRO_NAME` session or a Microsoft
    kernel in `/proc/version`, and only on Linux. Pure. */
export function isWslFrom(env: Env, procVersion: string, platform: NodeJS.Platform): boolean {
  if (platform !== "linux") return false;
  return Boolean(env.WSL_DISTRO_NAME?.trim()) || /microsoft/i.test(procVersion);
}

/** The `[automount] root` value of a `wsl.conf` text, with a trailing slash. Pure. */
export function automountRootFromWslConf(text: string): string {
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[#;].*$/, "").trim();
    if (!line) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) { section = header[1].trim().toLowerCase(); continue; }
    if (section !== "automount") continue;
    const entry = /^root\s*=\s*(.+)$/i.exec(line);
    if (!entry) continue;
    const value = entry[1].trim().replace(/^["']|["']$/g, "");
    if (!path.posix.isAbsolute(value)) return DEFAULT_MOUNT_ROOT;
    return value.endsWith("/") ? value : `${value}/`;
  }
  return DEFAULT_MOUNT_ROOT;
}

let cached: { context: WslContext | null } | null = null;

/** The running Viewer's WSL context, read once per process; null off WSL. */
export function wslContext(): WslContext | null {
  if (cached) return cached.context;
  const wsl = isWslFrom(process.env, readText("/proc/version"), process.platform);
  cached = {
    context: wsl
      ? {
          mountRoot: automountRootFromWslConf(readText("/etc/wsl.conf")),
          distro: process.env.WSL_DISTRO_NAME?.trim() || null,
          mountsFile: "/proc/self/mounts",
        }
      : null,
  };
  return cached.context;
}

/** Test seam: pin the context (`null` is "not WSL"), or forget it with `undefined`. */
export function setWslContextForTests(context: WslContext | null | undefined): void {
  cached = context === undefined ? null : { context };
}

/** `/proc/mounts` writes a space in a mount point as `\040`. */
function unescapeMountPoint(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/**
 * The Windows drives under `mountRoot` that are mounted (a mount point in
 * `mounts`, the text of a mount table) and readable by this process, as
 * `<mountRoot><letter>`, alphabetical. One stat and one access check per
 * mounted letter; nothing is listed.
 */
export function listWindowsDrives(mountRoot: string, mounts: string): string[] {
  const points = new Set<string>();
  for (const line of mounts.split("\n")) {
    const target = line.split(" ")[1];
    if (target) points.add(unescapeMountPoint(target).replace(/(.)\/+$/, "$1"));
  }
  const drives: string[] = [];
  for (let code = 97; code <= 122; code += 1) {
    const drive = `${mountRoot}${String.fromCharCode(code)}`;
    if (!points.has(drive)) continue;
    try {
      if (!fs.statSync(drive).isDirectory()) continue;
      fs.accessSync(drive, fs.constants.R_OK | fs.constants.X_OK);
    } catch {
      continue;
    }
    drives.push(drive);
  }
  return drives;
}

/** The mounted, readable Windows drives of this Viewer; empty off WSL. */
export function windowsDrives(context: WslContext | null = wslContext()): string[] {
  if (!context) return [];
  return listWindowsDrives(context.mountRoot, readText(context.mountsFile));
}

/** What the picker is told about WSL, or null off WSL (the answer then stays as on main). */
export function wslPickerInfo(context: WslContext | null = wslContext()): WslPickerInfo | null {
  if (!context) return null;
  return { mountRoot: context.mountRoot, distro: context.distro, drives: windowsDrives(context) };
}

export type WslpathRunner = (value: string) => Promise<string | null>;

/** `wslpath -u <value>` under a short deadline: its absolute answer, or null
    when the tool is missing, fails, times out or answers something else. */
export function runWslpath(value: string, options: { command?: string; timeoutMs?: number } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        options.command ?? "wslpath",
        ["-u", value],
        { timeout: options.timeoutMs ?? WSLPATH_TIMEOUT_MS, encoding: "utf8", windowsHide: true },
        (error, stdout) => {
          const answer = String(stdout ?? "").trim();
          resolve(!error && answer.startsWith("/") && !answer.includes("\n") ? answer : null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * The Linux form of a Windows path for this Viewer. Off WSL, and for anything
 * that is not a convertible Windows path (a Linux path, a relative one,
 * another distribution's share), the input comes back unchanged. Otherwise
 * `wslpath -u` answers, and the manual rule when it cannot.
 */
export async function toLinuxPath(
  input: string,
  context: WslContext | null = wslContext(),
  run: WslpathRunner = runWslpath,
): Promise<string> {
  if (!context) return input;
  const manual = linuxPathFromWindows(input, context);
  if (manual === input) return input;
  const viaTool = await run(input.trim());
  return viaTool ? viaTool.replace(/(.)\/+$/, "$1") : manual;
}
