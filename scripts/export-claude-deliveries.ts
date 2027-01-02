/** Offline rollback preparation. Run against a quiescent runtime journal.
 * Never overwrite the original ledger directory or reuse a partial export. */
import fs from "node:fs";
import path from "node:path";
import { parseDeliveryRecords, replayClaudeDeliveries } from "../src/lib/runtime/claudeNativeDelivery";
import { scanDeliverySessions } from "../src/lib/runtime/claudeDeliveryStore";
import { fsyncPath, writeTextDurably } from "../src/lib/state/durableJson";

export function exportClaudeDeliveries(journal: string, destination: string): void {
  fs.mkdirSync(destination, { mode: 0o700 });
  if (!scanDeliverySessions(journal, (session, contents) => {
    // File-era brokers ignore the dispatch flag. Their unverified receipt
    // fences a retry without assigning an engine message or proving delivery.
    for (const row of replayClaudeDeliveries(parseDeliveryRecords(contents), session)) {
      if (!row.legacyDispatch || row.delivered) continue;
      if (!contents.endsWith("\n")) throw new Error("Cannot fence a partial Claude ledger for rollback");
      contents += JSON.stringify({ kind: "delivered", entryId: row.entry.id, engineMessageId: null,
        deliveredAt: row.queuedAt, confirmation: "unverified" }) + "\n";
    }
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
