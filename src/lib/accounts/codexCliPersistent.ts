import { probeCodexVersion } from "./codexPinnedProtocol";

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
const held = new Map<string, { version: string | null; at: number }>();
const reading = new Map<string, Promise<string | null>>();
let fixed: Reader | null = null;
const probe = (binary: string): Promise<string | null> => fixed ? Promise.resolve(fixed(binary)) : probeCodexVersion(binary, process.env).catch(() => null);
const binaryOf = (binary?: string) => binary ?? process.env.LLV_CODEX_BINARY ?? "codex";
const current = (last: { version: string | null; at: number }) => Date.now() - last.at < (last.version === null ? FAILED_MS : FRESH_MS);

/**
 * The version of the Codex CLI a launch would run; null when it does not say.
 * An account's model catalog is a file any CLI may have written, so it never
 * proves what this binary takes, and a container shim's own file does not change
 * with the CLI behind it. The executable is asked off the event loop and callers
 * asking together share one process. `fresh` asks now, for the launch itself.
 */
export function readCodexCliVersion(options: { binary?: string; fresh?: boolean } = {}): Promise<string | null> {
  const binary = binaryOf(options.binary);
  const last = held.get(binary);
  if (last && !options.fresh && current(last)) return Promise.resolve(last.version);
  const pending = reading.get(binary);
  if (pending) return pending;
  const read: Promise<string | null> = probe(binary).then((version) => {
    if (reading.get(binary) === read) { reading.delete(binary); held.set(binary, { version, at: Date.now() }); }
    return version;
  });
  reading.set(binary, read);
  return read;
}

/** The last answer, without waiting: undefined until the executable was asked once. An old
    answer stands while it is asked again. */
export function codexCliVersion(options: { binary?: string } = {}): string | null | undefined {
  const binary = binaryOf(options.binary);
  if (fixed && !held.has(binary)) held.set(binary, { version: fixed(binary), at: Date.now() });
  const last = held.get(binary);
  if (!last || !current(last)) void readCodexCliVersion({ binary });
  return last?.version;
}

/** Null asks the real CLI again. */
export function setCodexCliVersionForTest(version: Reader | string | null): () => void {
  const previous = fixed;
  const install = (next: Reader | null) => { fixed = next; held.clear(); reading.clear(); };
  install(typeof version === "string" ? () => version : version);
  return () => install(previous);
}
