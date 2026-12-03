/* Another process writing the installation's Legatus switch OFF under the
   settings file's own lock, the lock `updateOperatorSettings` holds. Used by
   formDeadlines.test.ts to race the answer timer's commits across processes.

   attempt          one nonblocking try: prints `written`, or `busy` when the lock is held
   hold <release>   take the lock, write OFF, print `held`, keep the lock until <release> exists */
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { FileTransactionBusyError, withFileTransactionAttempt, withFileTransactionSync } from "@/lib/state/fileTransaction";

const [mode, release] = process.argv.slice(2);
const file = statePath("operator-settings.json");
const say = (line: string) => fs.writeSync(1, `${line}\n`);
const off = () => fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, legatus: { enabled: false, changedAt: "2026-12-01T10:00:00.000Z", changedBy: { kind: "operator" } } }));

if (mode === "attempt") {
  try { withFileTransactionAttempt(file, "operator settings are busy", off); say("written"); }
  catch (error) { if (!(error instanceof FileTransactionBusyError)) throw error; say("busy"); }
} else if (mode === "hold" && release) {
  withFileTransactionSync(file, "operator settings are busy", () => {
    off();
    say("held");
    while (!fs.existsSync(release)) Bun.sleepSync(10);
  });
  say("released");
} else throw new Error("usage: attempt | hold <release-file>");
process.exit(0);
