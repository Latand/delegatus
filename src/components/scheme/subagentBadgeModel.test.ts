import { expect, test } from "bun:test";

import type { FileEntry } from "@/lib/types";

import { nativeSubagentFamilies, subagentsOf } from "./subagentBadgeModel";

function entry(overrides: Partial<FileEntry> & { path: string; conversationId: string }): FileEntry {
  return {
    root: "codex-sessions",
    name: overrides.name ?? overrides.path,
    project: "viewer",
    title: overrides.title ?? overrides.conversationId,
    engine: overrides.engine ?? "codex",
    kind: "session",
    fmt: "codex",
    parent: overrides.parent ?? null,
    mtime: overrides.mtime ?? 1,
    size: 1,
    activity: overrides.activity ?? "recent",
    proc: overrides.proc ?? null,
    pid: null,
    model: overrides.model ?? null,
    pendingQuestion: null,
    waitingInput: null,
    ...overrides,
    path: overrides.path,
    conversationId: overrides.conversationId,
  };
}

test("subagentsOf returns direct lineage children with active spawn order before closed retries", () => {
  const parent = entry({ path: "/parent", conversationId: "parent" });
  const closed = entry({
    path: "/closed",
    conversationId: "closed",
    parent: parent.path,
    sessionStartedAt: "2026-07-19T08:00:00Z",
    proc: "done",
  });
  const activeFirst = entry({
    path: "/active-first",
    conversationId: "active-first",
    sessionStartedAt: "2026-07-19T09:00:00Z",
    activity: "live",
    proc: "running",
    durableLineage: {
      kind: "spawn",
      role: "builder",
      parentConversationId: parent.conversationId!,
      reviewsConversationId: null,
      memberships: [],
    },
  });
  const activeSecond = entry({
    path: "/active-second",
    conversationId: "active-second",
    parent: parent.path,
    sessionStartedAt: "2026-07-19T10:00:00Z",
    activity: "recent",
  });
  const grandchild = entry({
    path: "/grandchild",
    conversationId: "grandchild",
    parent: activeFirst.path,
    activity: "live",
  });
  const backgroundTask = entry({
    path: "/background-task",
    conversationId: "background-task",
    parent: parent.path,
    root: "claude-tasks",
    engine: "shell",
    kind: "task",
    title: "Background task output",
    activity: "live",
  });

  expect(subagentsOf("parent", [closed, grandchild, backgroundTask, activeSecond, parent, activeFirst])).toEqual([
    {
      id: "active-first",
      path: "/active-first",
      title: "active-first",
      engine: "codex",
      model: null,
      state: "running",
      avatarSeed: "active-first",
    },
    {
      id: "active-second",
      path: "/active-second",
      title: "active-second",
      engine: "codex",
      model: null,
      state: "live",
      avatarSeed: "active-second",
    },
    {
      id: "closed",
      path: "/closed",
      title: "closed",
      engine: "codex",
      model: null,
      state: "closed",
      avatarSeed: "closed",
    },
  ]);
});

test("a live engine-native Workflow child renders as a titled badge under its parent (issue #339)", () => {
  const parent = entry({ path: "/proj/parent.jsonl", conversationId: "parent", engine: "claude", fmt: "claude", root: "claude-projects" });
  const workflowChild = entry({
    path: "/proj/parent/subagents/workflows/wf-1/agent-abc.jsonl",
    conversationId: "wf-child",
    parent: parent.path,
    engine: "claude",
    fmt: "claude",
    root: "claude-projects",
    kind: "subagent",
    title: "Audit the synthetic config loader",
    activity: "live",
    proc: "running",
    spawnOrigin: "engine",
    durableLineage: {
      kind: "spawn",
      role: null,
      parentConversationId: "parent",
      reviewsConversationId: null,
      memberships: [],
    },
  });

  expect(subagentsOf("parent", [parent, workflowChild])).toEqual([
    {
      id: "wf-child",
      path: "/proj/parent/subagents/workflows/wf-1/agent-abc.jsonl",
      title: "Audit the synthetic config loader",
      engine: "claude",
      model: null,
      state: "running",
      avatarSeed: "wf-child",
    },
  ]);
});

test("subagentsOf carries the current non-archived generation path for navigation", () => {
  const parent = entry({ path: "/parent", conversationId: "parent" });
  /* Two live generations of one child share a conversation id; the stale one
     sorts first in file order but must never be the navigation target. */
  const stale = entry({
    path: "/child-gen1",
    conversationId: "child",
    parent: parent.path,
    generation: 1,
    mtime: 5,
    title: "Child",
  });
  const current = entry({
    path: "/child-gen2",
    conversationId: "child",
    parent: parent.path,
    generation: 2,
    mtime: 6,
    title: "Child",
  });

  expect(subagentsOf("parent", [stale, current, parent])).toEqual([
    expect.objectContaining({ id: "child", path: "/child-gen2" }),
  ]);
});

test("subagentsOf keeps the highest generation when duplicate transcript entries disagree on mtime", () => {
  const parent = entry({ path: "/parent", conversationId: "parent" });
  const current = entry({
    path: "/child-current",
    conversationId: "child",
    parent: parent.path,
    generation: 2,
    mtime: 10,
    title: "Current generation",
  });
  const stale = entry({
    path: "/child-stale",
    conversationId: "child",
    parent: parent.path,
    generation: 1,
    mtime: 20,
    title: "Stale generation",
  });

  expect(subagentsOf("parent", [parent, current, stale])).toEqual([
    expect.objectContaining({ id: "child", title: "Current generation" }),
  ]);
});

test("subagentsOf marks an unscanned structured-spawn placeholder unavailable", () => {
  const parent = entry({ path: "/parent", conversationId: "parent" });
  const unscanned = entry({
    path: "spawn:launch-child",
    conversationId: "child",
    parent: parent.path,
    activity: "live",
    spawn: {
      launchId: "launch-child",
      clientAttemptId: null,
      accountId: null,
      state: "starting",
      initialMessage: "pending",
      retrySafe: false,
      error: null,
    },
  });

  expect(subagentsOf("parent", [parent, unscanned])).toEqual([
    expect.objectContaining({ id: "child", state: "dead" }),
  ]);
});

test("subagentsOf ranks a writing child above a silent-but-alive one above a finished one (issue #669)", () => {
  const now = 1_000_000;
  const parent = entry({ path: "/parent", conversationId: "parent" });
  /* Spawn order is the reverse of activity order, so only the state ranking can
     produce the expected sequence. */
  const finished = entry({
    path: "/finished",
    conversationId: "finished",
    parent: parent.path,
    sessionStartedAt: "2026-07-19T08:00:00Z",
    proc: "done",
    mtime: now - 4,
  });
  const wedged = entry({
    path: "/wedged",
    conversationId: "wedged",
    parent: parent.path,
    sessionStartedAt: "2026-07-19T09:00:00Z",
    activity: "stalled",
    proc: "running",
    mtime: now - 3_600,
  });
  const writing = entry({
    path: "/writing",
    conversationId: "writing",
    parent: parent.path,
    sessionStartedAt: "2026-07-19T10:00:00Z",
    /* The scan verdict has gone stale; the transcript says otherwise. */
    activity: "idle",
    proc: "running",
    mtime: now - 9,
  });

  expect(subagentsOf("parent", [finished, wedged, writing, parent], new Set(), now).map((badge) => [badge.id, badge.state])).toEqual([
    ["writing", "running"],
    ["wedged", "silent"],
    ["finished", "closed"],
  ]);
});

test("nativeSubagentFamilies lists what an engine started under its parent conversation, and the phone's list holds the same rows", () => {
  const parent = entry({ path: "/parent", conversationId: "parent", title: "Fix the store", engine: "claude" });
  const child = (name: string, overrides: Partial<FileEntry> = {}) => entry({ path: `/${name}`, conversationId: name, parent: parent.path, spawnOrigin: "engine", ...overrides });
  const files = [
    parent,
    child("done", { proc: "done", model: "claude-haiku-5-5", engine: "claude" }),
    child("working", { activity: "live", proc: "running", engine: "claude" }),
    /* An earlier transcript of a subagent that was moved is not a second one. */
    child("done-before", { conversationId: "done", migratedTo: "/done" }),
    /* A worker launched through Delegatus has a card of its own. */
    child("worker", { spawnOrigin: "viewer" }),
    child("nested", { parent: "/working" }),
    entry({ path: "/quiet", conversationId: "quiet" }),
  ];
  const families = nativeSubagentFamilies(files);
  expect([...families.values()].map((family) => [family.id, family.title, family.engine, family.subagents.map((row) => row.id)])).toEqual([
    ["parent", "Fix the store", "claude", ["working", "done"]],
    ["working", "working", "claude", ["nested"]],
  ]);
  const phone = subagentsOf("parent", files).filter((row) => row.id !== "worker");
  expect(families.get("parent")!.subagents).toEqual(phone);
});

test("a family lists the finished newest first and the unavailable last, while the phone keeps the order they were started in", () => {
  const parent = entry({ path: "/parent", conversationId: "parent" });
  const child = (name: string, startedAt: string, overrides: Partial<FileEntry> = {}) => entry({ path: `/${name}`, conversationId: name, parent: parent.path, spawnOrigin: "engine", sessionStartedAt: `2026-07-19T${startedAt}:00Z`, ...overrides });
  const ended = (at: string) => ({ authoritativeTurn: { state: "terminal", source: "lifecycle", terminalAt: `2026-07-19T${at}:00Z` } }) as const;
  const files = [
    parent,
    child("lost", "07:00", { path: "spawn:lost" }),
    child("long", "08:00", ended("12:00")),
    child("short", "09:00", ended("09:30")),
    /* No turn record: its last write is when it ended. */
    child("untold", "09:10", { proc: "done", mtime: Date.parse("2026-07-19T11:00:00Z") / 1_000 }),
    child("working", "10:00", { activity: "live", proc: "running" }),
  ];
  expect(nativeSubagentFamilies(files).get("parent")!.subagents.map((row) => row.id)).toEqual(["working", "long", "untold", "short", "lost"]);
  expect(subagentsOf("parent", files).map((row) => row.id)).toEqual(["working", "lost", "long", "short", "untold"]);
});

test("a family whose parent is outside the scan is still named by its conversation", () => {
  const orphan = entry({ path: "/orphan", conversationId: "orphan", spawnOrigin: "engine",
    durableLineage: { kind: "spawn", role: null, parentConversationId: "elsewhere", reviewsConversationId: null, memberships: [] } });
  expect([...nativeSubagentFamilies([orphan]).values()].map((family) => [family.id, family.title, family.engine])).toEqual([["elsewhere", null, "codex"]]);
});
