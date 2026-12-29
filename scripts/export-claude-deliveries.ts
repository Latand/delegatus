/** Offline rollback preparation. Run against a quiescent runtime journal.
 * Never overwrite the original ledger directory or reuse a partial export. */
import fs from "node:fs";
import path from "node:path";
import { scanDeliverySessions } from "../src/lib/runtime/claudeDeliveryStore";
import { fsyncPath, writeTextDurably } from "../src/lib/state/durableJson";

export function exportClaudeDeliveries(journal: string, destination: string): void {
  fs.mkdirSync(destination, { mode: 0o700 });
  if (!scanDeliverySessions(journal, (session, contents) => {
    writeTextDurably(path.join(destination, encodeURIComponent(session) + ".jsonl"), contents);
  })) throw new Error("Claude delivery migration has not completed");
  fsyncPath(destination);
  fsyncPath(path.dirname(destination));
}

if (import.meta.main) {
  const [, , journal, destination] = process.argv;
  if (!journal || !destination) throw new Error("Expected runtime journal and a fresh export directory");
  exportClaudeDeliveries(journal, destination);
}
