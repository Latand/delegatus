import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate before importing the module graph that resolves state.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-owner-parked-"));
const previous = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(root, "state");
const { savedOwnerRequests } = await import("./ownerParked");
const { statePath } = await import("@/lib/configDir");
type Request = Parameters<typeof savedOwnerRequests>[1];

afterAll(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

// Invented relay, chat and requester keys only.
const relayId = "relay-fixture", targetId = "target-fixture", chatKey = "chat-fixture-key", requesterKey = "requester-fixture";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const directory = () => path.join(statePath("external-relay/owner-parked"), digest([relayId, targetId, chatKey, requesterKey]));
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();

function write(index: number, extra: Record<string, unknown> = {}, omit: string[] = []) {
  const identity = digest(["message", index]);
  const record: Record<string, unknown> = {
    v: 1, identity, relayId, targetId, chatKey, chatType: "private", guest: false,
    requester: { key: requesterKey, is_admin: false, can_restrict_members: false, can_delete_messages: false, is_anonymous_admin: false, is_owner: true },
    trigger: { id: `message-${index}`, text: `request ${index}` }, requestText: `request ${index}`, quoted: [],
    entryId: "entry-fixture", requestId: `request-${index}`, project: "repo-atlas", label: "Atlas Compose", installLabel: "Home desk",
    mentionedInstallLabel: null, basis: "context", key: `relay_owner_parked_${index}`, state: "queued", uncertain: false, attempts: 1,
    receivedAt: at(index), updatedAt: at(index), ...extra,
  };
  for (const field of omit) delete record[field];
  fs.mkdirSync(directory(), { recursive: true });
  fs.writeFileSync(path.join(directory(), `${identity}.json`), JSON.stringify(record));
}

const request = { target_id: targetId, chat: { key: chatKey, type: "private" },
  input: { requester: { key: requesterKey }, conversation: [] } } as unknown as Request;

test("a chat with more saved requests than one read page returns its newest first, including records written before the newer fields", () => {
  for (let index = 0; index < 70; index++) write(index);
  // Written by the earlier version: no mentioned install field.
  write(70, {}, ["mentionedInstallLabel"]);
  const saved = savedOwnerRequests(relayId, request);
  expect(saved.map(row => row.request)).toEqual(["request 70", "request 69", "request 68", "request 67", "request 66", "request 65", "request 64", "request 63"]);
  expect(saved[0]).toEqual({ received_at: at(70), state: "queued", project: "Atlas Compose", request: "request 70" });
  // A record another target wrote in the same directory is not this chat's.
  write(71, { targetId: "another-target" });
  expect(savedOwnerRequests(relayId, request)[0]?.request).toBe("request 70");
});
