/**
 * What the Accounts step's Install button runs, per program
 * (docs/design/onboarding-v2.md §4.3). The table is compiled into the product:
 * a request names a program and nothing else, so no caller can supply an
 * address, a flag or a directory. Nothing here reads the file system, so the
 * interface imports the same table for the line beside the button.
 */

export type InstallProgram = "claude" | "codex" | "antigravity";

export const INSTALL_PROGRAMS: readonly InstallProgram[] = ["claude", "codex", "antigravity"];

export type InstallSource =
  /** A vendor's shell installer: downloaded to a file, and that file is run with bash. */
  | { kind: "script"; url: string; command: string; folder: readonly string[] }
  /** Codex: the package, through the Codex updater's prepare step, pinned to the newest reviewed version. */
  | { kind: "package"; name: string; registry: string; command: string; folder: readonly string[] };

/** `folder` is the place the install lands in, as segments under the home. */
export const INSTALL_SOURCES: Readonly<Record<InstallProgram, InstallSource>> = Object.freeze({
  claude: { kind: "script", url: "https://claude.ai/install.sh", command: "claude", folder: [".local", "bin"] },
  antigravity: { kind: "script", url: "https://antigravity.google/cli/install.sh", command: "agy", folder: [".local", "bin"] },
  codex: { kind: "package", name: "@openai/codex", registry: "https://registry.npmjs.org", command: "codex", folder: [".local", "bin", ".delegatus-codex"] },
});

export function parseInstallProgram(value: unknown): InstallProgram | null {
  return typeof value === "string" && (INSTALL_PROGRAMS as readonly string[]).includes(value) ? value as InstallProgram : null;
}

/** The site a script comes from, as the line beside the button names it ("claude.ai"). */
export function installSourceHost(source: InstallSource): string {
  return new URL(source.kind === "script" ? source.url : source.registry).hostname;
}

/** The folder as a row names it: under the home, so it carries no user name. */
export function installFolderLabel(source: InstallSource, separator = "/"): string {
  return ["~", ...source.folder].join(separator);
}

/**
 * Where the button runs (design §7 and §12.4).
 *
 * - `button`: Linux on x64 or arm64, the systems the three installers were run on.
 * - `command`: the row shows the command to copy. macOS until one run of the
 *   three installers on a Mac in an empty home is recorded; Windows, whose row
 *   shows the vendor's PowerShell line.
 * - `no_build`: a system the vendors publish no build for.
 */
export type InstallPlatformSupport = "button" | "command" | "no_build";

const BUILT_ARCHITECTURES: readonly string[] = ["x64", "arm64"];

export function installPlatformSupport(platform: string, arch: string): InstallPlatformSupport {
  if (platform === "win32") return "command";
  if (!BUILT_ARCHITECTURES.includes(arch)) return "no_build";
  if (platform === "linux") return "button";
  return platform === "darwin" ? "command" : "no_build";
}

/** The steps a row names while an install runs. */
export type InstallStep = "download" | "install" | "check";
export const INSTALL_STEPS: readonly InstallStep[] = ["download", "install", "check"];

/** Why an install ended without the program (design §4.3, "Failures"). */
export type InstallFailureCode = "download_failed" | "installer_failed" | "timeout" | "no_space" | "not_found_after_install" | "unsupported_platform";
export const INSTALL_FAILURE_CODES: readonly InstallFailureCode[] = ["download_failed", "installer_failed", "timeout", "no_space", "not_found_after_install", "unsupported_platform"];

export type InstallJobState = "running" | "succeeded" | "failed" | "canceled";

export type InstallFailure = {
  code: InstallFailureCode;
  /** The installer's exit code, when it ran and ended by itself. */
  exitCode: number | null;
  /** Whether the installer was started at all; before that nothing was changed. */
  started: boolean;
};

/** What the interface reads of one install. `details` is the owner's alone. */
export type InstallJobView = {
  operationId: string;
  program: InstallProgram;
  state: InstallJobState;
  step: InstallStep;
  elapsedMs: number;
  failure: InstallFailure | null;
  details: { source: string; folder: string; sha256: string | null; log: string[] } | null;
};

/** How the rows offer an install on this host, and why a button is withheld. */
export type InstallOffer = {
  mode: InstallPlatformSupport;
  reason: null | "member" | "staging" | "container" | "platform";
};
