import { expect, test } from "bun:test";

import type { RegistryFile } from "@/lib/agent/registry";

import { seatSenderRoles, withSeatSenderRole } from "./seatSenderRole";

/* Two seats as the registry records them: Legatus's own (its project from the
   launch profile) and a project's orchestrator (its project from ownership). */
const snapshot = {
  conversations: {
    conversation_legatus: { id: "conversation_legatus", generations: [{ launchProfile: { project: "legatus:install-a", cwd: "/work/legatus" } }] },
    conversation_project: { id: "conversation_project", projectOwnership: { project: "repo-github.com-example-app" }, generations: [{ launchProfile: { project: null, cwd: "/work/app" } }] },
    conversation_moved: { id: "conversation_moved", projectOwnership: { project: "legatus:install-a" }, generations: [{ launchProfile: { project: "repo-github.com-example-app" } }] },
  },
} as unknown as RegistryFile;

test("a message Legatus's seat sent reads as Legatus; a project seat's stays the orchestrator's", () => {
  expect(withSeatSenderRole({ senderRole: "orchestrator", senderConversationId: "conversation_legatus" }, snapshot).senderRole).toBe("legatus");
  expect(withSeatSenderRole({ senderRole: "orchestrator", senderConversationId: "conversation_project" }, snapshot).senderRole).toBe("orchestrator");
  /* The durable ownership wins over the launch profile, as the conversation's project does everywhere. */
  expect(withSeatSenderRole({ senderRole: "orchestrator", senderConversationId: "conversation_moved" }, snapshot).senderRole).toBe("legatus");
});

test("a sender the registry cannot place, a message with no sender, and every other role keep their stored word", () => {
  const unknown = { senderRole: "orchestrator", senderConversationId: "conversation_gone" };
  expect(withSeatSenderRole(unknown, snapshot)).toBe(unknown);
  const anonymous = { senderRole: "orchestrator" };
  expect(withSeatSenderRole(anonymous, snapshot)).toBe(anonymous);
  const reviewer = { senderRole: "reviewer", senderConversationId: "conversation_legatus" };
  expect(withSeatSenderRole(reviewer, snapshot)).toBe(reviewer);
  /* The other fields travel untouched. */
  expect(withSeatSenderRole({ origin: "agent" as const, senderRole: "orchestrator", senderProject: "Legatus", senderConversationId: "conversation_legatus" }, snapshot))
    .toEqual({ origin: "agent", senderRole: "legatus", senderProject: "Legatus", senderConversationId: "conversation_legatus" });
});

test("the registry is read once, only when a seat sent something, and an unreadable registry keeps every entry as stored", () => {
  let reads = 0;
  const counted = () => { reads += 1; return snapshot; };
  const plain = [{ senderRole: "reviewer", senderConversationId: "conversation_legatus" }, { senderRole: undefined }];
  expect(seatSenderRoles(plain, counted)).toEqual(plain);
  expect(reads).toBe(0);
  const mixed = [
    { senderRole: "orchestrator", senderConversationId: "conversation_legatus" },
    { senderRole: "orchestrator", senderConversationId: "conversation_project" },
    { senderRole: "builder", senderConversationId: "conversation_project" },
  ];
  expect(seatSenderRoles(mixed, counted).map((entry) => entry.senderRole)).toEqual(["legatus", "orchestrator", "builder"]);
  expect(reads).toBe(1);
  expect(seatSenderRoles(mixed, () => { throw new Error("registry unavailable"); })).toEqual(mixed);
});
