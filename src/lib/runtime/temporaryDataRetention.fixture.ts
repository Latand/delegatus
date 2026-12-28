import { TemporaryDataStore } from "./temporaryDataStore";
import { sweepTemporaryData } from "./temporaryDataRetention";
import fs from "node:fs";
import { attemptTempJournalPath } from "@/lib/tempSweep";
import { cleanerJournal } from "@/lib/cleaner/diskJournal";

const [filename, mode, time, pass] = process.argv.slice(2);
const store = new TemporaryDataStore(filename!);
if (mode === "production-recover") {
  Date.now = () => Number(time);
  const { runTemporaryDataSweep } = await import("./temporaryDataProduction");
  try {
    const report = await runTemporaryDataSweep({ scan: () => ({ ownNamespace: null, processes: [] }),
      containerReferences: async () => true }, { ...process.env, LLV_TEMP_SWEEP: "on" });
    process.stdout.write(JSON.stringify(report));
  } finally { store.close(); }
  process.exit(0);
}
if (mode === "crash-before-rename" || mode === "crash-after-restore") {
  const directory = store.due(Number(time))[0]!.directory, rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (mode === "crash-before-rename" && String(from) === directory) {
      process.stdout.write("intent-written\n"); process.exit(0);
    }
    rename(from, to);
    if (mode === "crash-after-restore" && String(to) === directory) {
      process.stdout.write("restored\n"); process.exit(0);
    }
  };
}
if (mode === "crash-after-remove" || mode === "cleaner-recover-after-audit") {
  const journal = attemptTempJournalPath(store.due(Number(time))[0]!.directory), unlink = fs.unlinkSync;
  fs.unlinkSync = file => { if (String(file) === journal) { process.stdout.write("removed\n"); process.exit(0); } return unlink(file); };
}
if (mode === "cleaner-report-emfile") {
  const open = fs.promises.open;
  fs.promises.open = async (file, flags, ...args) => {
    if (String(file).endsWith(".ndjson") && typeof flags === "number" && (flags & fs.constants.O_NOFOLLOW)
      && !(flags & fs.constants.O_APPEND))
      throw Object.assign(new Error("fixture report journal open failed: EMFILE"), { code: "EMFILE" });
    return open(file, flags, ...args);
  };
}
try {
  const report = await sweepTemporaryData(store, {
    now: () => Number(time), mounts: () => [], claim: async () => () => {},
    authority: async () => {
      if (mode === "authority-error") throw new Error("authority-unavailable");
      return { expiresAt: mode === "recover-held" || mode === "crash-after-restore" ? null : Number(time) - 1, reason: "open-lane", revision: "fixture", current: () => true };
    },
    references: async (row, current) => {
      if ((mode === "crash" || mode === "cleaner-crash") && current !== row.directory) { process.stdout.write("quarantined\n"); process.exit(0); }
      if (mode === "references-error") throw new Error("references-unavailable");
      return mode !== "references-held";
    },
    taskReferences: mode === "task-held" ? () => true : undefined,
    ...(pass ? { mode: "on", cleaner: { id: pass, allowed: () => true, journal: cleanerJournal(pass, "evidence"), processClear: () => true } } : {}),
  });
  process.stdout.write(JSON.stringify(report));
} finally { store.close(); }
