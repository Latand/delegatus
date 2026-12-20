import { relayReply } from "./request.fixture";
// Process fixture for durable restart recovery; never launches a real agent.
import fs from "node:fs";
import { runClaimedRequest, relayRequestInFlight } from "./runner";
import { sweepExternalRelayOrphans } from "./poller";
import { readRelayStore, readRunLedger } from "./store";
import { recordOwnerRelayHandoffOutcome } from "./ownerAuthority";
import { accountManager } from "@/lib/accounts/manager";
import { updateOperatorSettings } from "@/lib/operator/settings";

const { relay, request, phase, epoch, clockFile, observedAt, changeLocaleAtTimeout, finalText = relayReply("Restart answer"), controlFile, leaseWorker = false } =
  JSON.parse(fs.readFileSync(process.argv[2]!, "utf8"));
let now = epoch;
const cap = phase.startsWith("cap-");
// A hard cap fires on a real timer, so cap phases run on a moving clock: the
// owner execution deadline has passed when the cap fires, as in production.
const started = performance.now();
Date.now = () => clockFile ? Number(fs.readFileSync(clockFile, "utf8")) : cap ? now + Math.floor(performance.now() - started) : now;
let observations = 0;
accountManager.resolveHeadlessSpawn = () => ({ kind: "available", account: {
  engine: "codex", accountId: "fixture", kind: "managed", home: process.env.HOME!,
  transcriptRoot: process.env.HOME!, env: { ...process.env } } });
const ports = {
  launch: async (body: Record<string, unknown>) => {
    console.log(`fixture-launch:${body.clientAttemptId}`);
    return { status: 202, body: { conversationId: "conversation_restart_fixture", initialMessage: cap ? "queued" : "delivered" } };
  },
  observe: async () => {
    console.log("fixture-observing");
    if (phase === "complete-timeout") {
      if (++observations === 1) {
        if (changeLocaleAtTimeout && updateOperatorSettings({ locale: "en", source: "chosen" })?.locale?.value !== "en")
          throw new Error("fixture locale change failed");
        fs.writeFileSync(clockFile, String(observedAt));
      }
      return { state: "running" as const };
    }
    if (phase === "fail-handoff" || phase === "interrupt-handoff") {
      if (!await recordOwnerRelayHandoffOutcome("conversation_restart_fixture", { status: "uncertain", project: null, code: null }))
        throw new Error("fixture handoff receipt was refused");
    }
    if (phase === "interrupt-handoff" || phase === "interrupt-retry") {
      await fetch(new URL(`/fixture-${phase}`, relay.origin), { method: "POST" });
      await new Promise<void>(() => {});
    }
    if (phase === "fail-handoff") {
      return { state: "failed" as const, failure: { kind: "host-died" as const, detail: "Fixture observation failed" } };
    }
    if (cap) {
      if (++observations === 1) {
        now += 3100; // Admit the queued progress change without a wall-clock wait.
        return { state: "running" as const, firstMessagePending: true };
      }
      if (phase === "cap-stalled") {
        console.log("fixture-blocked");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      if (phase === "cap-unresponsive") await new Promise(() => {});
      while (await fs.promises.readFile(controlFile, "utf8") !== "finish") await Bun.sleep(10);
      return { state: "ended" as const, firstMessagePending: false, finalText: relayReply("Done") };
    }
    if (phase !== "finish" && phase !== "complete-now") await new Promise(() => {});
    if (observedAt !== undefined) await fs.promises.writeFile(clockFile, String(observedAt));
    return { state: "ended" as const, finalText };
  },
  stop: async (_id: string, action: string) => {
    console.log(`fixture-stop:${action}`);
    if (phase === "fail-handoff") {
      await fetch(new URL("/fixture-stop", relay.origin), { method: "POST" });
      await new Promise<void>(() => {});
    }
  },
  pollMs: 10,
};
const keepAlive = setInterval(() => {}, 1000);
try {
if (["start", "complete-now", "complete-timeout", "fail-handoff", "interrupt-handoff"].includes(phase) || cap) {
  const result = await runClaimedRequest(relay, request, undefined, { leaseWorker, ownerPorts: ports });
  console.log(`fixture-result:${JSON.stringify(result)}`);
}
else {
  if (!readRelayStore().relays.length) throw new Error("missing durable pairing");
  await sweepExternalRelayOrphans(ports);
  for (;;) {
    const row = readRunLedger().runs.find(row => row.requestId === request.request_id);
    if (!relayRequestInFlight(request.request_id) && (!row || row.ownerTurn?.lateAnswer || row.ownerTurn?.completionAttempt || row.ownerTurn?.diagnostic)) break;
    await fs.promises.stat(process.argv[2]!);
  }
  console.log("fixture-finished");
}
} finally { clearInterval(keepAlive); }
