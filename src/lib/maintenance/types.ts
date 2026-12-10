/* Browser-safe shapes of the System panel's background work section. */
import type { MaintenancePassKind, PassOutcome, PassWaiting } from "./passLedger";

export type BackgroundWorkerId = "disk-cleanup" | "file-scan" | "account-migrations" | "release-retention";

export type BackgroundPass = {
  kind: MaintenancePassKind;
  at: string;
  outcome: PassOutcome;
  removed: number;
  errors: number;
  /** Set while a failed pass waits before running again. */
  nextAt?: string;
};

export type BackgroundWorker = {
  id: BackgroundWorkerId;
  running: boolean;
  /** Percent of one CPU; null where it cannot be measured. */
  cpuPercent: number | null;
  rssBytes: number | null;
  /** What the running process is doing now. */
  job: MaintenancePassKind | null;
  passes: BackgroundPass[];
  /** Jobs deferred since their last result, with why. */
  waiting: { kind: MaintenancePassKind; reason: PassWaiting }[];
};

export type BackgroundWork = {
  /** The automatic disk cleaner: its setting, or the environment that overrides it. */
  cleaner: "on" | "dry-run" | "off" | "forced-off";
  workers: BackgroundWorker[];
};
