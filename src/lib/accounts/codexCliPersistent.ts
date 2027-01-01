import { installedCodexVersion, probeCodexVersion } from "./codexPinnedProtocol";

/** The first Codex CLI whose reasoning efforts include `persistent`. */
const FIRST_VERSION = [0, 177, 0] as const;
const FRESH_MS = 60_000;
/** A failed probe is asked again soon: the CLI may have been mid-update. */
const FAILED_MS = 5_000;

export function versionHasPersistent(version: string | null | undefined): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "")?.slice(1).map(Number);
  if (!parts) return false;
  const at = parts.findIndex((part, index) => part !== FIRST_VERSION[index]);
  return at < 0 || parts[at]! > FIRST_VERSION[at]!;
}

type Reader = (binary: string) => string | null;
const probe: Reader = (binary) => { try { return installedCodexVersion(binary, process.env); } catch { return null; } };
let reader = probe;
const held = new Map<string, { version: string | null; at: number; refreshing?: boolean }>();

/**
 * The version of the Codex CLI a launch would run; null when it does not say.
 * An account's model catalog is a file any CLI may have written, so it never
 * proves what this binary takes. The executable is asked once and then again in
 * the background, because a container shim's own file does not change with the
 * CLI behind it. `fresh` asks now, for the launch itself.
 */
export function codexCliVersion(options: { binary?: string; fresh?: boolean } = {}): string | null {
  const binary = options.binary ?? process.env.LLV_CODEX_BINARY ?? "codex";
  const last = held.get(binary);
  const age = last ? Date.now() - last.at : Infinity;
  if (last && !options.fresh) {
    if (age >= (last.version === null ? FAILED_MS : FRESH_MS) && !last.refreshing && reader === probe) {
      last.refreshing = true;
      void probeCodexVersion(binary, process.env).catch(() => null)
        .then((version) => { held.set(binary, { version, at: Date.now() }); });
    }
    return last.version;
  }
  const version = reader(binary);
  held.set(binary, { version, at: Date.now() });
  return version;
}

/** Null asks the real CLI again. */
export function setCodexCliVersionForTest(version: Reader | string | null): () => void {
  const previous = reader;
  reader = typeof version === "string" ? () => version : version ?? probe;
  held.clear();
  return () => { reader = previous; held.clear(); };
}
