/** Memory bounds of the background maintenance processes
 * (docs/design/background-maintenance.md). A leased helper asks to be replaced
 * above the recycle mark, a walk yields at its next checkpoint above the yield
 * mark, and the owner ends the helper's process tree above the cap. */
export const SWEEP_RECYCLE_RSS_BYTES = 320 * 1024 ** 2;
export const SWEEP_YIELD_RSS_BYTES = 640 * 1024 ** 2;
export const SWEEP_RSS_CAP_BYTES = 768 * 1024 ** 2;
/** A full catalog scan has been seen at 1.5 GiB on a large install. */
export const FILE_SCAN_RSS_CAP_BYTES = 3 * 1024 ** 3;
/** The resident account-migration inventory restarts above this. */
export const MIGRATION_RSS_CAP_BYTES = 1536 * 1024 ** 2;
/** One account-quota pass: the registry open, the provider readers and the commit. */
export const QUOTA_RSS_CAP_BYTES = 1024 * 1024 ** 2;
export const RETENTION_RSS_CAP_BYTES = SWEEP_RSS_CAP_BYTES;
export const MEMORY_SAMPLE_INTERVAL_MS = 1_000;
