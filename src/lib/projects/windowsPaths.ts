import fs from "node:fs";
import path from "node:path";

/**
 * Windows folders for a Viewer that runs inside WSL 2.
 *
 * Under WSL the Windows drives are mounted at `/mnt/<letter>` (or under the
 * `[automount] root` that `/etc/wsl.conf` names), so `D:\projects\app` is the
 * Linux directory `/mnt/d/projects/app`. An operator copies the Windows form
 * out of Explorer; these helpers turn it into the Linux path the Viewer can
 * read, and read the operator's own project roots (`DELEGATUS_PROJECT_ROOTS`),
 * which may be written in either form.
 */

type Env = Readonly<Record<string, string | undefined>>;

export interface WslContext {
  /** Whether the Viewer runs inside WSL. */
  wsl: boolean;
  /** Where the Windows drives are mounted, with a trailing slash. */
  mountRoot: string;
}

const DEFAULT_MOUNT_ROOT = "/mnt/";

function readText(filename: string): string {
  try { return fs.readFileSync(filename, "utf8"); }
  catch { return ""; }
}

/** The `[automount] root` value of a `wsl.conf` text, normalized with a trailing slash. Pure. */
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

/** Whether these signals name a WSL kernel or a WSL session. Pure. */
export function isWslFrom(env: Env, kernelRelease: string, platform: NodeJS.Platform): boolean {
  if (platform !== "linux") return false;
  if (env.WSL_DISTRO_NAME?.trim() || env.WSL_INTEROP?.trim()) return true;
  return /microsoft|wsl/i.test(kernelRelease);
}

let cachedContext: WslContext | null = null;

/** The running Viewer's WSL context, read once per process. */
export function wslContext(): WslContext {
  if (cachedContext) return cachedContext;
  const wsl = isWslFrom(process.env, readText("/proc/sys/kernel/osrelease"), process.platform);
  cachedContext = {
    wsl,
    mountRoot: wsl ? automountRootFromWslConf(readText("/etc/wsl.conf")) : DEFAULT_MOUNT_ROOT,
  };
  return cachedContext;
}

/** Test seam: forget the cached context. */
export function resetWslContextForTests(): void {
  cachedContext = null;
}

/**
 * The Linux form of a Windows path, for a Viewer inside WSL. Pure.
 *
 * - `D:\projects\app` and `D:/projects/app` become `<mountRoot>d/projects/app`.
 * - `\\wsl$\<distro>\srv\repos` and `\\wsl.localhost\<distro>\srv\repos`
 *   become `/srv/repos`: they are this distribution's own files seen from
 *   Windows.
 *
 * Anything else, and every input outside WSL, is returned unchanged, so a
 * Linux path keeps its meaning and the existing checks still apply to it.
 */
export function linuxPathFromWindows(input: string, context: WslContext): string {
  if (!context.wsl) return input;
  const value = input.trim();
  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(value);
  if (drive) {
    const rest = (drive[2] ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    return `${context.mountRoot}${drive[1].toLowerCase()}${rest ? `/${rest}` : ""}`;
  }
  const share = /^[\\/]{2}(?:wsl\$|wsl\.localhost)[\\/][^\\/]+(?:[\\/](.*))?$/i.exec(value);
  if (share) {
    const rest = (share[1] ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    return `/${rest}`;
  }
  return input;
}

/**
 * The operator's own project roots: `DELEGATUS_PROJECT_ROOTS` (legacy
 * `LLV_PROJECT_ROOTS`), a `;`-separated list. Under WSL an entry may be a
 * Windows path. Relative entries and the filesystem root are ignored: `/` as
 * a bound would be the whole machine. Pure.
 */
export function configuredProjectRoots(env: Env, context: WslContext): string[] {
  const raw = env.DELEGATUS_PROJECT_ROOTS ?? env.LLV_PROJECT_ROOTS ?? "";
  const roots: string[] = [];
  for (const part of raw.split(/[;\n]/)) {
    const entry = part.trim();
    if (!entry) continue;
    const candidate = linuxPathFromWindows(entry, context);
    if (!path.isAbsolute(candidate)) continue;
    const normalized = path.resolve(candidate);
    if (normalized === path.parse(normalized).root) continue;
    if (!roots.includes(normalized)) roots.push(normalized);
  }
  return roots;
}
