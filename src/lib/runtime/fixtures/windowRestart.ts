import fs from "node:fs";
import path from "node:path";
import { RuntimeHost } from "@/runtime-host/host";
import { RuntimeJournal } from "@/runtime-host/journal";
import { serveRuntimeHost } from "@/runtime-host/socket";
import { UnixRuntimeHostClient } from "../client";
import type { EngineHost, HostState } from "../engineHost";
import { StructuredDeliveryQueue } from "../structuredDeliveryQueue";

// Independent process lifetimes with a controlled engine transport.
const [, , role, root] = process.argv;
const socket = path.join(root!, "host.sock");
if (role === "runtime") {
  const journal = new RuntimeJournal(path.join(root!, "journal.sqlite"), { structuredHosts: true });
  journal.claimHostEpoch();
  const server = serveRuntimeHost(socket, new RuntimeHost(journal, undefined, undefined, true));
  server.once("listening", () => process.send!("ready"));
} else {
  const client = new UnixRuntimeHostClient(socket);
  const state: HostState = { status: "active", activeTurnRef: "running", sessionKey: "fixture",
    pendingAttention: [], activeFlags: [], endpoint: "fixture", pid: 1, processStartIdentity: "1",
    protocolVersion: "fixture", eventCursor: 1, account: null };
  const notification = role === "notification";
  if (notification) state.activeTurnRef = "claude-background:" + "a".repeat(64);
  let full = !notification;
  const listeners = new Set<(state: HostState) => void>();
  const host: EngineHost = {
    supportsSteer: false, supportsQueuedSend: true, coalescesQueuedInput: true,
    acceptsInputDuringTurn: true, usesNativeInputIdentity: true, sendWaitsForRunningTurn: true,
    get inputWindowFull() { return full; },
    onStateChange(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
    health: async () => state,
    attach: () => ({ async *[Symbol.asyncIterator]() {} }),
    interrupt: async () => {}, answer: async () => {}, release: async () => {},
    async send(entry, _first, authorize) {
      authorize?.();
      if (notification && state.activeTurnRef !== "running") {
        fs.appendFileSync(path.join(root!, "attempts"), entry.id + "\n");
        return { outcome: "rejected", reason: "stale-turn", refusal: "claude-native-broker/admission: background-turn" };
      }
      fs.appendFileSync(path.join(root!, "wire"), (full ? "premature" : entry.id) + "\n");
      return { outcome: "steered", turnId: "running" };
    },
  };
  const queue = new StructuredDeliveryQueue({
    effects: (kinds, after) => client.effectBatch(kinds, after),
    status: async id => (await client.operationStatus(id))?.receipt ?? null,
    transition: async (...args) => { await client.transitionOperation(...args); },
  }, () => host);
  process.on("message", message => {
    if (message === "free") {
      full = false;
      if (notification) {
        state.activeTurnRef = "running";
        void queue.wakeConversation("window-session");
      }
      for (const listener of listeners) listener(state);
    }
  });
  await queue.drain();
  process.send!("ready");
}
