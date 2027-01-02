// Run each phase in a fresh process against one isolated relay file.
// Only the middle process uses the previous release.
import assert from "node:assert/strict";
import { elevatedRequesterFor } from "./profile";
import { requestSchema } from "./protocol";
import { contextRequest } from "./request.fixture";
import { readRelayStore, updateRelayStore, type PairedRelay } from "./store";
import { addTrustedRequester } from "./trustedRequesterStore";

const phase = process.argv[2];
assert(process.env.NODE_ENV === "test" && process.env.LLV_STATE_DIR);
assert(phase === "write" || phase === "rollback" || phase === "resume");
const keys = ["first", "second"];
if (phase === "write") {
  const relay: PairedRelay = {
    id: "relay", name: "Relay", origin: "http://127.0.0.1:1", api_base: "http://127.0.0.1:1/v1",
    description: "", credential: "", owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    paused: false, pairedAt: "2026-10-01T00:00:00Z", limits: { max_response_bytes: 65536, max_wait_s: 5, max_answer_chars: 4000 },
    targets: [{ id: contextRequest.target_id, name: "Target", enabled: true, ownerTier: true, project: null,
      answered_by: "install", fallback: "none", engine: "codex", model: "auto", effort: null, concurrency: 1, hardCapMinutes: 1 }],
  };
  updateRelayStore(store => {
    assert.equal(store.relays.length, 0);
    return { ...store, relays: [relay] };
  });
  for (const [revision, key] of keys.entries()) await addTrustedRequester(relay.id, contextRequest.target_id,
    revision, { key, label: key }, { surface: "board", approvedBy: "operator" });
}
const { relays } = readRelayStore();
const relay = relays[0]!;
const target = relay.targets[0]!;
assert.equal(target.concurrency, phase === "resume" ? 2 : 1);
const tier = (key: string, is_owner = false) => {
  const input = { ...contextRequest.input, requester: { ...contextRequest.input.requester, key, is_owner },
    conversation: contextRequest.input.conversation.map(row => ({ ...row, author: { ...row.author, key } })) };
  return elevatedRequesterFor(relay, target, requestSchema.parse({ ...contextRequest, input }), relays)?.entry.tier;
};
assert.equal(tier("owner", true), "owner");
for (const key of keys) assert.equal(tier(key), phase === "rollback" ? undefined : "requester");
if (phase === "rollback") updateRelayStore(store => ({ ...store, relays: store.relays.map(row => ({
  ...row, targets: row.targets.map(item => ({ ...item, concurrency: 2 })),
})) }));
console.log(phase, "owner retained, both requester decisions verified, concurrency", target.concurrency);
