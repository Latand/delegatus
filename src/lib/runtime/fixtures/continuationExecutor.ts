import { RuntimeJournal } from "@/runtime-host/journal";
import { StructuredDeliveryQueue, type StructuredDeliveryQueuePort } from "../structuredDeliveryQueue";
import { FakeEngineHost } from "./fakeEngineHost";

export function idleContinuationPort(journal: RuntimeJournal): StructuredDeliveryQueuePort {
  return {
    effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
    idleContinuationCurrent: async () => true,
    idleContinuationBeforeWrite: () => true,
  };
}

// Each Viewer has its own conversation actuation lock. Share only the journal
// with the stale reader, and keep the native confirmation pending on stdin.
if (import.meta.main) {
  await import("@/lib/testing/fixtureLifetime");
  const journal = new RuntimeJournal(process.argv[2]!, {
    structuredHosts: true, now: () => Date.parse("2026-11-01T08:50:00Z"),
  });
  const host = new FakeEngineHost();
  const idle = await host.health();
  host.health = async () => ({ ...idle, sessionKey: process.argv[3]! });
  const write = host.send.bind(host);
  host.send = async entry => {
    const receipt = await write(entry);
    process.send!("written");
    await Bun.stdin.text();
    return receipt;
  };
  const queue = new StructuredDeliveryQueue(idleContinuationPort(journal), () => host);
  try {
    const start = new Promise<void>(resolve => process.once("message", () => resolve()));
    process.send!("ready");
    await start;
    await queue.drain();
    console.log(JSON.stringify(host.ledger.writes.map(entry => entry.id)));
  } finally {
    queue.retire();
    journal.close();
    process.disconnect?.();
  }
}
