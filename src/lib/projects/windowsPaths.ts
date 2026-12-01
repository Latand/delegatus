/**
 * Windows paths for a Viewer that runs inside WSL 2. Pure and free of Node
 * modules, so the create-project picker applies the same rule as the server.
 *
 * Under WSL the Windows drives are mounted at `/mnt/<letter>` (or under the
 * `[automount] root` that `/etc/wsl.conf` names), so `D:\projects\app` is the
 * Linux directory `/mnt/d/projects/app`. An operator copies the Windows form
 * out of Explorer; this turns it into the Linux path the Viewer can read. The
 * server tries `wslpath -u` first (`wslEnvironment.ts`) and falls back to this.
 */

/** What a conversion needs to know about the WSL the Viewer runs in. */
export interface WslPaths {
  /** Where the Windows drives are mounted, with a trailing slash (`/mnt/`). */
  mountRoot: string;
  /** `WSL_DISTRO_NAME`: the only distribution whose `\\wsl$\…` share names local files. */
  distro: string | null;
}

/** The Windows drives the server found mounted and readable, for the picker. */
export interface WslPickerInfo extends WslPaths {
  drives: readonly string[];
}

const DRIVE = /^([A-Za-z]):(?:[\\/](.*))?$/;
const SHARE = /^[\\/]{2}(?:wsl\$|wsl\.localhost)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;

function linuxTail(rest: string | undefined): string {
  return (rest ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * The Linux form of a Windows path, by the manual rule. Pure.
 *
 * - `D:\projects\app` and `D:/projects/app` become `<mountRoot>d/projects/app`.
 * - `\\wsl$\<distro>\srv\repos` and `\\wsl.localhost\<distro>\srv\repos`
 *   become `/srv/repos`, and only when `<distro>` is this distribution
 *   (compared case-insensitively): another distribution's files are not on
 *   this filesystem, so its share is left as typed.
 *
 * Anything else, and every input without a WSL context, is returned unchanged.
 */
export function linuxPathFromWindows(input: string, wsl: WslPaths | null | undefined): string {
  if (!wsl) return input;
  const value = input.trim();
  const drive = DRIVE.exec(value);
  if (drive) {
    const rest = linuxTail(drive[2]);
    return `${wsl.mountRoot}${drive[1].toLowerCase()}${rest ? `/${rest}` : ""}`;
  }
  const share = SHARE.exec(value);
  if (share) {
    if (!wsl.distro || share[1].toLowerCase() !== wsl.distro.toLowerCase()) return input;
    return `/${linuxTail(share[2])}`;
  }
  return input;
}

/** A Windows place copied out of Explorer: a drive path with a separator
    (`D:\projects`, `D:/projects`) or a `\\wsl$\…` / `\\wsl.localhost\…` share. */
export function isWindowsPlace(query: string): boolean {
  const trimmed = query.trim();
  return /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\(?:wsl\$|wsl\.localhost)\\/i.test(trimmed);
}

/** Whether a Linux path sits on a mounted Windows drive (`/mnt/d`, `/mnt/d/x`),
    where git and bun run much slower than in the WSL filesystem. Pure. */
export function onWindowsDrive(directory: string, mountRoot: string): boolean {
  const value = directory.trim();
  if (!value.startsWith(mountRoot)) return false;
  return /^[a-z](?:\/|$)/.test(value.slice(mountRoot.length));
}
