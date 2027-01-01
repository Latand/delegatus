import { expect, test } from "bun:test";
import path from "node:path";

import type { FileEntry } from "@/lib/types";

import {
  completedGenerationSelection,
  hydrateWithBudget,
  selectConversationEntries,
  type CompletedGenerationRead,
} from "./inventorySelection";

/**
 * #860 — the selection seam that bounds project-scoped catalog reads.
 *
 * Every assertion here is about work NOT done: rows filtered before hydration,
 * one completed generation instead of a private fresh sweep, and a hydration
 * pass that stops at its concurrency, byte and time bounds instead of walking
 * whatever the corpus happens to hold.
 */

function entry(overrides: Partial<FileEntry> & { path: string }): FileEntry {
  return {
    root: "claude-projects" as FileEntry["root"],
    name: path.basename(overrides.path),
    project: "viewer",
    title: "agent",
    engine: "codex",
    kind: "session",
    fmt: "claude" as FileEntry["fmt"],
    parent: null,
    mtime: 1_700_000_000,
    size: 4096,
    activity: "idle",
    activityReason: "mtime_old",
    proc: null,
    pid: null,
    ...overrides,
  } as FileEntry;
}

/** 10,000 historical rows, 1,000 of them in the requested project, six live. */
function productionShapedCorpus(): FileEntry[] {
  const files: FileEntry[] = [];
  for (let index = 0; index < 10_000; index += 1) {
    const inProject = index % 10 === 0;
    files.push(entry({
      path: `/corpus/${inProject ? "viewer" : `other-${index % 37}`}/session-${index}.jsonl`,
      project: inProject ? "viewer" : `other-${index % 37}`,
      mtime: 1_700_000_000 - index,
      activity: inProject && index < 60 && index % 10 === 0 ? "live" : "idle",
      engine: index % 3 === 0 ? "claude" : "codex",
    }));
  }
  return files;
}

test("selection filters project, engine and liveness and applies the row limit before any hydration", () => {
  const files = productionShapedCorpus();

  const selection = selectConversationEntries(files, { project: "viewer", liveOnly: true, limit: 10 });

  expect(selection.scanned).toBe(10_000);
  /* Six live rows exist; the limit never had to truncate them, and the 994
     other project rows were dropped before anything opened a transcript. */
  expect(selection.matched).toBe(6);
  expect(selection.entries).toHaveLength(6);
  expect(selection.entries.every((row) => row.project === "viewer")).toBe(true);
  expect(selection.entries.every((row) => row.activity === "live")).toBe(true);
});

test("the row limit truncates the project selection before hydration, newest first", () => {
  const files = productionShapedCorpus();

  const selection = selectConversationEntries(files, { project: "viewer", limit: 10 });

  expect(selection.matched).toBe(1_000);
  expect(selection.entries).toHaveLength(10);
  expect(selection.entries[0]!.path).toBe("/corpus/viewer/session-0.jsonl");
  expect(selection.entries.at(-1)!.path).toBe("/corpus/viewer/session-90.jsonl");
});

test("shell rows never enter a conversation selection", () => {
  const selection = selectConversationEntries(
    [entry({ path: "/corpus/viewer/shell.log", engine: "shell" }), entry({ path: "/corpus/viewer/a.jsonl" })],
    { limit: 10 },
  );

  expect(selection.entries.map((row) => row.path)).toEqual(["/corpus/viewer/a.jsonl"]);
});

test("a runtime-hosted path passes the liveness filter the completed generation still projects as idle", () => {
  /* The completed generation predates this launch: its projection says idle
     while the registry holds a live host for it. Dropping the row here is what
     forced the fresh whole-corpus sweep this seam replaces. */
  const files = [
    entry({ path: "/corpus/viewer/just-launched.jsonl", activity: "idle" }),
    entry({ path: "/corpus/viewer/old.jsonl", activity: "idle" }),
  ];

  const selection = selectConversationEntries(files, {
    liveOnly: true,
    limit: 10,
    hostedPaths: new Set(["/corpus/viewer/just-launched.jsonl"]),
  });

  expect(selection.entries.map((row) => row.path)).toEqual(["/corpus/viewer/just-launched.jsonl"]);
});

test("the requested work window admits older uncertain tails behind current owners and excludes completed turns", () => {
  const now = 1_800_000_000;
  const files = [
    entry({ path: "uncertain", mtime: now - 16 * 60, activityReason: "mtime_old" }),
    entry({ path: "terminal", mtime: now, lastAgentWorkAt: now * 1000, activityReason: "jsonl_turn_completed" }),
    entry({ path: "expired", mtime: now - 31 * 60, activityReason: "mtime_old" }),
    entry({ path: "owner", mtime: now - 40 * 60 }),
  ];
  const request = { liveOnly: true, hostedPaths: new Set(["owner"]), recentWorkAfterMs: (now - 30 * 60) * 1000 };
  expect(selectConversationEntries(files, { ...request, limit: 1 })).toMatchObject({ matched: 2, entries: [{ path: "owner" }] });
  expect(selectConversationEntries(files, { ...request, limit: 2 }).entries.map(row => row.path)).toEqual(["owner", "uncertain"]);
});

test("the query filter matches title, project and path", () => {
  const files = [
    entry({ path: "/corpus/viewer/a.jsonl", title: "Bound the latency" }),
    entry({ path: "/corpus/viewer/b.jsonl", title: "something else" }),
  ];

  expect(selectConversationEntries(files, { query: "LATENCY", limit: 10 }).entries.map((row) => row.path))
    .toEqual(["/corpus/viewer/a.jsonl"]);
});

test("the completed-generation read consumes the published generation and never asks for a fresh scan", async () => {
  const reads: Array<{ revalidate?: boolean; signal?: AbortSignal | null }> = [];
  const read: CompletedGenerationRead = async (options) => {
    reads.push(options ?? {});
    return {
      snapshot: { files: productionShapedCorpus(), projectCatalog: [], complete: true },
      generation: 7,
      targetGeneration: 7,
      cacheStatus: "hit",
      requestCount: 1,
      cloneDurationMs: 0,
    };
  };

  const selection = await completedGenerationSelection({ project: "viewer", liveOnly: true, limit: 10 }, { completedFileScan: read });

  expect(selection.generation).toBe(7);
  expect(selection.cacheStatus).toBe("hit");
  expect(selection.freshScan).toBe(false);
  expect(selection.entries).toHaveLength(6);
  expect(reads).toHaveLength(1);
  expect(selection.selectionMs).toBeGreaterThanOrEqual(0);
});

test("an already-cancelled caller never reaches the generation", async () => {
  const controller = new AbortController();
  controller.abort();
  let reads = 0;
  const read: CompletedGenerationRead = async () => {
    reads += 1;
    throw new Error("unreachable");
  };

  await expect(completedGenerationSelection({ limit: 10 }, { completedFileScan: read, signal: controller.signal }))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(reads).toBe(0);
});

function heldGeneration() {
  const signals: AbortSignal[] = [];
  let publish!: () => void;
  const read: CompletedGenerationRead = ({ signal } = {}) => new Promise((resolve, reject) => {
    if (signal) {
      signals.push(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }
    publish = () => resolve({
      snapshot: { files: productionShapedCorpus(), projectCatalog: [], complete: true },
      generation: 3,
      targetGeneration: 3,
      cacheStatus: "miss",
      requestCount: 1,
      cloneDurationMs: 0,
    });
  });
  return { read, signals, publish: () => publish() };
}

test("a spent catalog budget answers pending and leaves the first generation subscribed", async () => {
  const held = heldGeneration();

  const selection = await completedGenerationSelection({ limit: 10 }, {
    completedFileScan: held.read,
    budgetMs: 5,
    lastCompletedFiles: () => null,
  });

  expect(selection).toMatchObject({ cacheStatus: "pending", generation: null, entries: [], scanned: 0, matched: 0 });
  expect(selection.hostedSeen.size).toBe(0);
  /* Releasing the wait would cancel a scan nobody else holds, and every later
     call would start it again. */
  expect(held.signals).toHaveLength(1);
  expect(held.signals[0]!.aborted).toBe(false);
  held.publish();
});

test("a spent catalog budget answers from the last completed rows as stale", async () => {
  const held = heldGeneration();

  const selection = await completedGenerationSelection({ project: "viewer", liveOnly: true, limit: 10 }, {
    completedFileScan: held.read,
    budgetMs: 5,
    lastCompletedFiles: () => productionShapedCorpus(),
  });

  expect(selection.cacheStatus).toBe("stale");
  expect(selection.generation).toBeNull();
  expect(selection.entries).toHaveLength(6);
  held.publish();
});

test.each([false, true])("project preparation consumes retained metadata before filtering, stale=%s", async stale => {
  const files = [entry({ path: "/corpus/own.jsonl", project: "own" }), entry({ path: "/corpus/other.jsonl", project: "other" })];
  const held = heldGeneration();
  let project: string | undefined;
  const read: CompletedGenerationRead = async () => ({ snapshot: { files, projectCatalog: [], complete: true },
    generation: 1, targetGeneration: 1, cacheStatus: "hit", requestCount: 1, cloneDurationMs: 0 });
  try {
    const selection = await completedGenerationSelection({
      limit: 1,
      prepareProjectMatches: async catalog => { project = catalog.files[0]?.project; },
      projectMatches: row => row.project === project,
    }, { completedFileScan: stale ? held.read : read, ...(stale ? { budgetMs: 1, lastCompletedFiles: () => files } : {}) });
    expect(selection.entries.map(row => row.path)).toEqual(["/corpus/own.jsonl"]);
    expect(selection.matched).toBe(1);
  } finally { if (stale) held.publish(); }
});

test.each([false, true])("cancellation during project preparation stops filtering, stale=%s", async stale => {
  const held = heldGeneration();
  const controller = new AbortController();
  let predicates = 0;
  const files = [entry({ path: "/corpus/own.jsonl" })];
  const read: CompletedGenerationRead = async () => ({ snapshot: { files, projectCatalog: [], complete: true },
    generation: 1, targetGeneration: 1, cacheStatus: "hit", requestCount: 1, cloneDurationMs: 0 });
  try {
    await expect(completedGenerationSelection({
      limit: 1,
      prepareProjectMatches: async () => { controller.abort(); },
      projectMatches: () => { predicates++; return true; },
    }, { completedFileScan: stale ? held.read : read, signal: controller.signal,
      ...(stale ? { budgetMs: 1, lastCompletedFiles: () => files } : {}) })).rejects.toMatchObject({ name: "AbortError" });
    expect(predicates).toBe(0);
  } finally { if (stale) held.publish(); }
});

test("a generation that arrives inside the catalog budget is the answer", async () => {
  const held = heldGeneration();
  const pending = completedGenerationSelection({ project: "viewer", liveOnly: true, limit: 10 }, {
    completedFileScan: held.read,
    budgetMs: 10_000,
    lastCompletedFiles: () => { throw new Error("the generation arrived; nothing falls back"); },
  });
  held.publish();

  expect(await pending).toMatchObject({ cacheStatus: "miss", generation: 3 });
});

test("a caller that cancels inside the catalog budget releases the generation", async () => {
  const held = heldGeneration();
  const controller = new AbortController();
  const pending = completedGenerationSelection({ limit: 10 }, {
    completedFileScan: held.read,
    signal: controller.signal,
    budgetMs: 10_000,
  });
  controller.abort();

  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(held.signals[0]!.aborted).toBe(true);
});

test("a caller that cancels after the catalog budget was spent releases its own subscription", async () => {
  const held = heldGeneration();
  const controller = new AbortController();

  const selection = await completedGenerationSelection({ limit: 10 }, {
    completedFileScan: held.read,
    signal: controller.signal,
    budgetMs: 5,
    lastCompletedFiles: () => null,
  });
  expect(selection.cacheStatus).toBe("pending");
  expect(held.signals[0]!.aborted).toBe(false);

  /* The call is still reading its hosts when its caller goes away. */
  controller.abort();
  expect(held.signals).toHaveLength(1);
  expect(held.signals[0]!.aborted).toBe(true);
});

test("a cancellation after the generation arrived has no scan left to release", async () => {
  const held = heldGeneration();
  const controller = new AbortController();
  const selection = await completedGenerationSelection({ limit: 10 }, {
    completedFileScan: held.read,
    signal: controller.signal,
    budgetMs: 5,
    lastCompletedFiles: () => null,
  });
  expect(selection.cacheStatus).toBe("pending");
  held.publish();
  await new Promise((resolve) => setTimeout(resolve, 0));

  controller.abort();
  expect(held.signals[0]!.aborted).toBe(false);
});

test("hydration never runs more than its concurrency and reports the bytes it charged", async () => {
  const items = Array.from({ length: 20 }, (_, index) => ({ index, size: 1_000 }));
  let inFlight = 0;
  let peak = 0;

  const outcome = await hydrateWithBudget(
    items,
    (item) => item.size,
    async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return item.index;
    },
    { concurrency: 4, maxBytes: 1_000_000, deadlineAt: null },
  );

  expect(peak).toBeLessThanOrEqual(4);
  expect(outcome.hydrated).toBe(20);
  expect(outcome.skipped).toBe(0);
  expect(outcome.bytes).toBe(20_000);
  expect(outcome.stopped).toBe("complete");
  expect([...outcome.results.keys()]).toHaveLength(20);
});

test("hydration stops at the byte budget and reports the rows it refused", async () => {
  const items = Array.from({ length: 20 }, (_, index) => ({ index, size: 100 }));
  const started: number[] = [];

  const outcome = await hydrateWithBudget(
    items,
    (item) => item.size,
    async (item) => {
      started.push(item.index);
      return item.index;
    },
    { concurrency: 1, maxBytes: 500, deadlineAt: null },
  );

  expect(started).toHaveLength(5);
  expect(outcome.hydrated).toBe(5);
  expect(outcome.skipped).toBe(15);
  expect(outcome.bytes).toBe(500);
  expect(outcome.stopped).toBe("byte_budget");
});

test("hydration stops at its deadline and leaves the remaining rows unread", async () => {
  const items = Array.from({ length: 10 }, (_, index) => ({ index, size: 1 }));
  const started: number[] = [];
  let clock = 1_000;

  const outcome = await hydrateWithBudget(
    items,
    () => 1,
    async (item) => {
      started.push(item.index);
      clock += 10;
      return item.index;
    },
    { concurrency: 1, maxBytes: 1_000, deadlineAt: 1_030, now: () => clock },
  );

  expect(started).toEqual([0, 1, 2]);
  expect(outcome.hydrated).toBe(3);
  expect(outcome.skipped).toBe(7);
  expect(outcome.stopped).toBe("deadline");
});

test("a cancelled caller stops the hydration pass and starts no further reads", async () => {
  const controller = new AbortController();
  const items = Array.from({ length: 20 }, (_, index) => ({ index, size: 1 }));
  const started: number[] = [];

  const pending = hydrateWithBudget(
    items,
    () => 1,
    async (item) => {
      started.push(item.index);
      if (item.index === 2) controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 1));
      return item.index;
    },
    { concurrency: 1, maxBytes: 1_000, deadlineAt: null, signal: controller.signal },
  );

  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const settled = started.length;
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(started.length).toBe(settled);
  expect(settled).toBeLessThanOrEqual(3);
});

test("a cancelled pass with several workers in flight leaves no unhandled rejection behind", async () => {
  const controller = new AbortController();
  const items = Array.from({ length: 40 }, (_, index) => ({ index, size: 1 }));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const pending = hydrateWithBudget(
      items,
      () => 1,
      async (item) => {
        if (item.index === 3) controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 2));
        return item.index;
      },
      { concurrency: 4, maxBytes: 1_000, deadlineAt: null, signal: controller.signal },
    );

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    /* Three siblings were mid-read when the fourth aborted; each rejects after
       the pass already failed. */
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
