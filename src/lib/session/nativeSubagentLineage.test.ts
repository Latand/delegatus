import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry, readOnlyConversationLookupFromSnapshot, type RegistryFile } from "@/lib/agent/registry";
import type { FileEntry } from "@/lib/types";

import { overlayNativeSubagentLineage, overlayNativeSubagentProjects } from "./nativeSubagentLineage";

/* The two account homes of one install, and the same pair on macOS: the layouts
   recorded transcripts were found under, with invented names. */
const HOMES = {
  linux: { a: "/home/user/.claude/projects", b: "/home/user/.config/delegatus/accounts/claude/account-b/projects" },
  macos: { a: "/Users/user/.claude/projects", b: "/Users/user/Library/Application Support/delegatus/accounts/claude/account-b/projects" },
};
const SLUG = "-Users-user-Projects-shop";
const thread = (serial: number) => ["01a00000", "0000", "7000", "8000", String(serial).padStart(12, "0")].join("-");
const rollout = (serial: number, home = "/home/user/.codex/sessions") => `${home}/2026/12/24/rollout-2026-12-24T10-00-00-${thread(serial)}.jsonl`;

let folder = "";
let registry: AgentRegistry;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "llv-native-lineage-"));
  registry = new AgentRegistry(path.join(folder, "registry.json"));
});
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

function row(pathname: string, extra: Partial<FileEntry> = {}): FileEntry {
  return {
    path: pathname, root: "codex-sessions", name: path.basename(pathname), project: "shop", title: path.basename(pathname), engine: "codex", kind: "session", fmt: "codex",
    parent: null, mtime: 1, size: 1, activity: "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null, ...extra,
  };
}
const claudeSession = (home: string, session: string, extra: Partial<FileEntry> = {}) =>
  row(`${home}/${SLUG}/${session}.jsonl`, { root: "claude-projects", engine: "claude", fmt: "claude", name: `${SLUG}/${session}.jsonl`, ...extra });
const claudeSubagent = (home: string, session: string, agent = "a1", extra: Partial<FileEntry> = {}) =>
  row(`${home}/${SLUG}/${session}/subagents/agent-${agent}.jsonl`, {
    root: "claude-projects", engine: "claude", fmt: "claude", kind: "subagent", name: `${SLUG}/${session}/subagents/agent-${agent}.jsonl`, ...extra,
  });

/** One pass over `files`, with the registry as `edit` leaves it. */
function overlay(files: FileEntry[], options: { edit?: (file: RegistryFile) => void; viewerOwned?: string[] } = {}): void {
  const snapshot = structuredClone(registry.snapshot());
  options.edit?.(snapshot);
  const lookup = readOnlyConversationLookupFromSnapshot(snapshot);
  /* The route names each registered row before it asks for the parents. */
  for (const file of files) file.conversationId ??= lookup.conversationForPath(file.path)?.id;
  overlayNativeSubagentLineage(files, snapshot, lookup, new Set(options.viewerOwned));
}
/** The conversation continues in another transcript: a resume, or an account switch. */
const continueIn = (id: string, pathname: string, sessionId: string) => (file: RegistryFile) => {
  const conversation = file.conversations[id]!;
  conversation.generations.push({ ...conversation.generations[0]!, id: sessionId, path: pathname, launchProfile: emptyLaunchProfile() });
};
const facts = (file: FileEntry) => [file.spawnOrigin, file.durableLineage?.parentConversationId, file.parent];

test("a subagent of either engine that the registry never admitted names its parent", () => {
  const codexParent = row(rollout(1));
  const codexChild = row(rollout(2), { nativeParentThreadId: thread(1) });
  const claudeParent = claudeSession(HOMES.linux.a, "session-one");
  const claudeChild = claudeSubagent(HOMES.linux.a, "session-one");
  const alone = row(rollout(3));
  overlay([codexParent, codexChild, claudeParent, claudeChild, alone]);
  expect(facts(codexChild)).toEqual(["engine", codexParent.path, codexParent.path]);
  expect(facts(claudeChild)).toEqual(["engine", claudeParent.path, claudeParent.path]);
  expect(facts(alone)).toEqual([undefined, undefined, null]);
});

test.each(["linux", "macos"] as const)("a Claude parent resumed under another account keeps its earlier subagents: %s", (layout) => {
  const { a, b } = HOMES[layout];
  const first = claudeSession(a, "session-one");
  const conversation = registry.ensureConversation("claude", first.path, "account-a");
  const now = claudeSession(b, "session-two");
  const before = claudeSubagent(a, "session-one");
  const after = claudeSubagent(b, "session-two", "a2");
  overlay([now, before, after], { edit: continueIn(conversation.id, now.path, "session-two") });
  expect(facts(before)).toEqual(["engine", conversation.id, now.path]);
  expect(facts(after)).toEqual(["engine", conversation.id, now.path]);
});

test.each(["/home/user/.codex/sessions", "/Users/user/Library/Application Support/delegatus/accounts/codex/account-b/sessions"])("a Codex parent resumed as a new thread keeps its earlier subagents: %s", (home) => {
  const conversation = registry.ensureConversation("codex", rollout(1), "account-a");
  const now = row(rollout(2, home));
  const before = row(rollout(3), { nativeParentThreadId: thread(1) });
  const after = row(rollout(4, home), { nativeParentThreadId: thread(2) });
  overlay([now, before, after], { edit: continueIn(conversation.id, now.path, thread(2)) });
  expect(facts(before)).toEqual(["engine", conversation.id, now.path]);
  expect(facts(after)).toEqual(["engine", conversation.id, now.path]);
});

test("a parent whose transcript is gone is named as removed; one that is only outside the scan is not", () => {
  const present = path.join(folder, `rollout-${thread(1)}.jsonl`);
  fs.writeFileSync(present, "{}\n");
  const outside = registry.ensureConversation("codex", present, null);
  const gone = registry.ensureConversation("codex", path.join(folder, `rollout-${thread(2)}.jsonl`), null);
  const ofOutside = row(rollout(3), { nativeParentThreadId: thread(1) });
  const ofGone = row(rollout(4), { nativeParentThreadId: thread(2) });
  overlay([ofOutside, ofGone]);
  expect([ofOutside.durableLineage?.parentConversationId, ofOutside.parentRemoved]).toEqual([outside.id, undefined]);
  expect(ofGone.parentRemoved?.conversationId).toBe(gone.id);
});

test("a worker Delegatus launched, a recorded parent and an archived predecessor are left as they are", () => {
  const parent = row(rollout(1));
  registry.ensureConversation("codex", parent.path, null);
  const launched = row(rollout(2), { nativeParentThreadId: thread(1) });
  const launchedId = registry.ensureConversation("codex", launched.path, null).id;
  const recorded = row(rollout(3), {
    nativeParentThreadId: thread(1), spawnOrigin: "viewer",
    durableLineage: { kind: "spawn", role: "builder", parentConversationId: "conversation_recorded", reviewsConversationId: null, memberships: [] },
  });
  const archived = row(rollout(4), { nativeParentThreadId: thread(1), migratedTo: rollout(5) });
  const before = structuredClone([recorded, archived].map(facts));
  overlay([parent, launched, recorded, archived], { viewerOwned: [launchedId] });
  expect(facts(launched)).toEqual([undefined, undefined, null]);
  expect([recorded, archived].map(facts)).toEqual(before);
});

test("a subagent's own subagent names the subagent that started it", () => {
  const session = claudeSession(HOMES.linux.a, "session-one");
  const child = claudeSubagent(HOMES.linux.a, "session-one", "a1", { parent: session.path });
  /* The scan matched it to its launcher by the tool call. */
  const grandchild = claudeSubagent(HOMES.linux.a, "session-one", "a2", { parent: child.path });
  overlay([session, child, grandchild]);
  expect(facts(child)).toEqual(["engine", session.path, session.path]);
  expect(facts(grandchild)).toEqual(["engine", child.path, child.path]);
});

test("a subagent that worked in another folder stays in its parent's project", () => {
  const parent = row(rollout(1), { project: "shop", projectName: "Shop" });
  const child = row(rollout(2), { nativeParentThreadId: thread(1), project: "elsewhere", projectName: "Elsewhere" });
  const nested = row(rollout(3), { nativeParentThreadId: thread(2), project: "third", projectName: "Third" });
  const other = row(rollout(4), { project: "elsewhere", projectName: "Elsewhere" });
  const files = [parent, child, nested, other];
  overlay(files);
  overlayNativeSubagentProjects(files);
  expect(files.map((file) => [file.project, file.projectName])).toEqual([["shop", "Shop"], ["shop", "Shop"], ["shop", "Shop"], ["elsewhere", "Elsewhere"]]);
});
