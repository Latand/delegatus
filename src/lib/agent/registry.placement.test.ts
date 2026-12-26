import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgentRegistry, type ConversationPlacement } from "./registry";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const session = (n: number) => ["0".repeat(8), "0".repeat(4), "4000", "8000", String(n).padStart(12, "0")].join("-");
const GONE = "/sessions/unrecorded.jsonl";
for (const sqliteMode of ["off", "sqlite"] as const) test(`one view places a conversation as each read on its own does, and follows every change (${sqliteMode})`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "registry-placement-"));
  roots.push(root);
  const filename = path.join(root, "registry.json"), registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
  const spawn = (n: number, project: string) => {
    const { launchId, conversationId } = registry.beginSpawn("claude", root, { project, title: project });
    const sessionId = session(n), file = path.join(root, `${sessionId}.jsonl`);
    registry.completeSpawn(launchId, { key: { engine: "claude", sessionId }, artifactPath: file, cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
    return { launchId, conversationId, sessionId, file };
  };
  const first = spawn(1, "repo-alpha"), second = spawn(2, "repo-beta");
  const waiting = registry.beginSpawn("claude", root, { project: "repo-alpha", title: "not started" });
  const moved = path.join(root, "moved.jsonl");
  const edit = (change: (row: { continuityPaths: string[]; projectOwnership: unknown }) => void) =>
    (registry as unknown as { mutate(edit: (file: { conversations: Record<string, never> }) => void): void }).mutate(file => change(file.conversations[first.conversationId]!));
  edit(row => { row.continuityPaths = [moved]; });

  const identities = [first, second].flatMap(row => [row.conversationId, row.file, `spawn:${row.launchId}`]).concat(waiting.conversationId, `spawn:${waiting.launchId}`, moved, GONE, "conversation_unrecorded", "spawn:unrecorded");
  const uuids = [first.sessionId, second.launchId, first.conversationId.slice("conversation_".length), session(9)];
  type Seen = [(ConversationPlacement | null)[], unknown[]];
  // Read twice: the second answer comes from what the first one kept.
  const viewed = (): Seen => registry.withPlacementView(view => { for (const id of identities) view.conversationPlacement(id); return [identities.map(id => view.conversationPlacement(id)), uuids.map(id => view.uuidOwner(id))]; });
  const alone = (): Seen => [identities.map(id => registry.conversationPlacement(id)), uuids.map(id => registry.uuidOwner(id))];
  const place = (id: string) => viewed()[0][identities.indexOf(id)];

  expect(viewed()).toEqual(alone());
  expect([first.conversationId, first.file, `spawn:${first.launchId}`, moved, `spawn:${waiting.launchId}`].map(id => place(id)?.project)).toEqual(Array(5).fill("repo-alpha"));
  expect(place(second.file)?.project).toBe("repo-beta");
  expect([GONE, "conversation_unrecorded", "spawn:unrecorded"].map(place)).toEqual([null, null, null]);

  /* A relocation written by another process reaches the next view, by every name. */
  const other = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
  (other as unknown as { mutate(edit: (file: { conversations: Record<string, { projectOwnership: unknown; continuityPaths: string[] }> }) => void): void }).mutate(file => {
    file.conversations[first.conversationId]!.projectOwnership = { project: "repo-beta", source: "relocation", setAt: "2026-12-24T00:00:00.000Z", operationId: "move" };
    file.conversations[second.conversationId]!.continuityPaths = [GONE];
  });
  expect([first.conversationId, first.file, `spawn:${first.launchId}`, moved].map(id => place(id)?.ownership)).toEqual(Array(4).fill("repo-beta"));
  expect(place(GONE)?.project).toBe("repo-beta");
  expect(viewed()).toEqual(alone());
});
