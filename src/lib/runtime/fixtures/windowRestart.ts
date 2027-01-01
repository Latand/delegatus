import fs from "node:fs";
import path from "node:path";
import { RuntimeHost } from "@/runtime-host/host";
import { RuntimeJournal } from "@/runtime-host/journal";
import { serveRuntimeHost } from "@/runtime-host/socket";
import { UnixRuntimeHostClient } from "../client";
import { hostControlFactsFromHealth } from "@/lib/agentState/control";
import { DeliveryProgressStore } from "../deliveryProgress";
import type { EngineHost, HostState } from "../engineHost";
import { StructuredDeliveryQueue } from "../structuredDeliveryQueue";

// Independent process lifetimes with a controlled engine transport.
const [, , role, root] = process.argv;
const socket = path.join(root!, "host.sock");
const start = Date.parse("2026-12-01T00:00:00Z");
if (role === "runtime") {
  const journal = new RuntimeJournal(path.join(root!, "journal.sqlite"), { structuredHosts: true, now: () => start });
  journal.claimHostEpoch();
  const server = serveRuntimeHost(socket, new RuntimeHost(journal, undefined, undefined, true));
  server.once("listening", () => process.send!("ready"));
} else {
  const client = new UnixRuntimeHostClient(socket);
  const state: HostState = { status: "active", activeTurnRef: "running", sessionKey: "fixture",
    pendingAttention: [], activeFlags: [], endpoint: "fixture", pid: 1, processStartIdentity: "1",
    protocolVersion: "fixture", eventCursor: 1, account: null };
  const notification = role !== "viewer";
  let now = start + (role === "resumed" ? 300_000 : 0);
  const progress = new DeliveryProgressStore(path.join(root!, "progress.sqlite"), () => now);
  let writable = role === "viewer";
  let enabled = role !== "disabled" && role !== "legacy" && role !== "idle";
  const write = Promise.withResolvers<void>();
  const confirm = Promise.withResolvers<void>();
  if (notification) state.activeTurnRef = "claude-background:" + "a".repeat(64);
  let full = !notification;
  const listeners = new Set<(state: HostState) => void>();
  const host: EngineHost = {
    supportsSteer: false, get supportsQueuedSend() { return enabled; }, coalescesQueuedInput: true,
    get acceptsInputDuringTurn() { return enabled; }, usesNativeInputIdentity: true, sendWaitsForRunningTurn: true,
    get inputWindowFull() { return full; },
    onStateChange(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
    agentControlState: () => hostControlFactsFromHealth(state),
    health: async () => state,
    attach: () => ({ async *[Symbol.asyncIterator]() {} }),
    interrupt: async () => {}, answer: async () => {}, release: async () => {},
    async send(entry, _first, authorize, observe) {
      authorize?.();
      if (notification) {
        fs.appendFileSync(path.join(root!, "attempts"), entry.id + "\n");
        if (!writable) return { outcome: "rejected", reason: "stale-turn", refusal: "claude-native-broker/admission: background-turn" };
      }
      if (role === "idle") {
        progress.flush();
        await write.promise;
        authorize?.();
      }
      fs.appendFileSync(path.join(root!, "wire"), (full ? "premature" : entry.id) + "\n");
      observe?.("claude-write-end");
      progress.flush();
      if (role === "idle") await confirm.promise;
      return state.activeTurnRef ? { outcome: "steered", turnId: state.activeTurnRef }
        : { outcome: "turn-started", turnId: entry.id };
    },
  };
  const queue = new StructuredDeliveryQueue({
    progress,
    effects: (kinds, after) => client.effectBatch(kinds, after),
    status: async id => (await client.operationStatus(id))?.receipt ?? null,
    transition: async (...args) => { await client.transitionOperation(...args); },
  }, () => host, undefined, undefined, undefined, undefined, undefined, undefined, { now: () => now });
  process.on("message", message => {
    if (message === "write") write.resolve();
    if (message === "confirm") confirm.resolve();
    if (message === "free") {
      writable = enabled = true;
      full = false;
      if (notification) {
        if (role === "legacy") state.activeTurnRef = "claude-background:" + "b".repeat(64);
        else if (role === "idle") { state.status = "idle"; state.activeTurnRef = null; }
        else if (role === "resumed") state.processStartIdentity = "2";
        else if (role !== "disabled") state.activeTurnRef = "running";
        void queue.wakeConversation("window-session");
      }
      for (const listener of listeners) listener(state);
    }
  });
  await queue.drain();
  // One half of the same ten-minute interval on each side of the restart.
  // Flush each wake so the store's batching cannot conceal repeated writes.
  if (role === "notification" || role === "resumed") {
    for (let second = 0; second < 300; second++) {
      now += 1_000;
      await queue.wakeConversation("window-session");
      if (!progress.flush()) throw new Error("progress write failed");
    }
  }
  if (!progress.flush()) throw new Error("progress write failed");
  process.send!("ready");
}
