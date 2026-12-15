import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

import { POST } from "@/app/api/pipelines/tick/route";
import { controllerFileScan, FlowPipelineController } from "@/lib/pipelines/controller";
import { statePath } from "@/lib/configDir";
import { DeadlineExceededError } from "@/lib/deadline";
import { passState } from "@/lib/maintenance/passLedger";
import { productionLivenessSources } from "@/lib/lifecycle/liveness";
import { completedScanForMcp } from "@/lib/mcp/completedScan";
import { postSnapshot } from "@/app/api/agent/snapshot/handler";
import { resetPresenceForTest, upsertPresence } from "@/lib/view/presenceStore";
import { coordinatedFileScan } from "./scanCoordinator";
import {
  cachedFileScan,
  completedFileScan,
  currentFileScan,
  currentResourceFileScan,
  fileScanCacheStatus,
  refreshFileCatalogMembership,
  type FileScanSnapshot,
  resetFilesRouteCacheForTests,
  setFileCatalogMembershipProbeForTests,
  setFileScanRunnerForTests,
} from "./scanCache";

afterEach(() => {
  setFileScanRunnerForTests(null);
  setFileCatalogMembershipProbeForTests(null);
  resetFilesRouteCacheForTests();
});

test.each(["memory-cap", "time-cap"] as const)("%s retains a warned catalog for every reader and holds one shared retry", async (cap) => {
  const previous = process.env.LLV_STATE_DIR;
  fs.mkdirSync(statePath(), { recursive: true });
  const directory = fs.mkdtempSync(path.join(statePath(), "scan-limit-"));
  process.env.LLV_STATE_DIR = directory;
  let now = 100_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let scans = 0, membership = "first";
  const started = Promise.withResolvers<void>();
  const replacement = Promise.withResolvers<FileScanSnapshot>();
  const row = { path: "/sessions/retained.jsonl", root: "codex-sessions", name: "retained.jsonl",
    project: "repo-fixture", title: "Retained", firstPrompt: "", engine: "codex", kind: "session",
    fmt: "codex", mtime: 1, size: 1, parent: null, activity: "idle", proc: null,
    pid: null, model: null, pendingQuestion: null, waitingInput: null } as const;
  const original = { files: [{ ...row }], projectCatalog: [{ project: "retained", smt: 1, conversations: 1 }], complete: true };
  setFileCatalogMembershipProbeForTests(async () => membership);
  setFileScanRunnerForTests(async (_intent, _options, _signal, metrics) => {
    if (++scans === 1) return original;
    if (scans === 2) {
      if (cap === "time-cap") throw new DeadlineExceededError("worker deadline", 300_000);
      metrics!.failure = "memory-cap";
      throw new Error("worker exceeded its cap");
    }
    started.resolve();
    return replacement.promise;
  });
  const within = async <T,>(read: Promise<T>): Promise<T> => {
    const timer = Promise.withResolvers<never>();
    const handle = setTimeout(() => timer.reject(new Error("reader waited for the held retry")), 2_000);
    try { return await Promise.race([read, timer.promise]); } finally { clearTimeout(handle); }
  };
  try {
    await completedFileScan();
    membership = "second";
    now += 10_000;
    const failedAt = now;
    const retained = await completedFileScan();
    expect(retained).toMatchObject({ generation: 1, cacheStatus: "stale", warning: cap, snapshot: original });
    expect(passState("file-scan")).toMatchObject({ failures: 0, notBefore: failedAt + 30_000, last: { outcome: cap } });

    // The pause is shared: readers keep the catalog, and no caller launches a worker.
    now = failedAt + 29_999;
    await expect(coordinatedFileScan({ persist: true, join: false }, async () => { throw new Error("worker launched during the pause"); })).rejects.toMatchObject({ code: "FILE_SCAN_INCOMPLETE" });
    expect(await completedScanForMcp()).toMatchObject({ warning: cap, cacheStatus: "stale", snapshot: original });
    expect(await cachedFileScan()).toMatchObject({ warning: cap, generation: 1 });
    await expect(completedScanForMcp({ allowStaleOnCap: false })).rejects.toMatchObject({ name: "McpUnadmittedRefusal" });
    expect(scans).toBe(2);

    // At expiry the first eligible reader starts the single retry.
    now = failedAt + 30_000;
    expect(await cachedFileScan()).toMatchObject({ warning: cap, generation: 1, snapshot: original });
    await started.promise;
    expect(scans).toBe(3);

    // While that retry is held, waiting readers answer from the retained catalog.
    resetPresenceForTest();
    upsertPresence({
      schemaVersion: 1, viewSessionId: "view", deviceId: "desktop", device: { kind: "desktop", browser: "chrome" },
      visibility: "visible", sequence: 1, inputSequence: 1, project: null, mode: "scheme",
      viewport: { width: 800, height: 600, dpr: 1 }, camera: null, focusedPath: null,
      selectedPaths: [], visiblePaths: [row.path], board: { renderedRevision: 1, durableRevision: 1, sync: "current" },
    });
    expect(await within(completedFileScan())).toMatchObject({ generation: 1, warning: cap, snapshot: original });
    expect(await within(completedScanForMcp({ signal: new AbortController().signal })))
      .toMatchObject({ generation: 1, warning: cap, snapshot: original });
    const response = await within(postSnapshot(new NextRequest("http://127.0.0.1:8898/api/agent/snapshot", {
      method: "POST", headers: { host: "127.0.0.1:8898" },
      body: JSON.stringify({ schemaVersion: 1, scope: { kind: "visible" }, text: { include: false } }),
    }), {
      completedFileScan, overlaySnapshotSessionTitles: () => {}, snapshotDeadlineMs: 1_000, scheduler: { setTimeout, clearTimeout },
    }));
    expect(response.status).toBe(200);
    const served = await response.json() as { conversations: Array<{ path: string }>; scanner: Record<string, unknown> };
    expect(served.conversations.map((entry) => entry.path)).toEqual([row.path]);
    expect(served.scanner).toMatchObject({ warning: cap, entryCount: 1 });
    expect(served.scanner.ageMs).toBeGreaterThanOrEqual(30_000);
    expect(scans).toBe(3);

    const recovered = completedFileScan();
    replacement.resolve({ files: [], projectCatalog: [], complete: true });
    await recovered;
    expect((await completedFileScan()).warning).toBeUndefined();
    expect(passState("file-scan")).toMatchObject({ failures: 0, notBefore: null, last: { outcome: "done" } });
    expect(scans).toBe(3);
  } finally {
    replacement.resolve(original);
    resetPresenceForTest();
    clock.mockRestore();
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed membership generation keeps an owned copy of the last good inventory and recovers", async () => {
  fs.mkdirSync(statePath(), { recursive: true });
  const directory = fs.mkdtempSync(path.join(statePath(), "scan-retained-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = directory;
  resetFilesRouteCacheForTests();
  let now = 100_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let membership = "first", scans = 0;
  const failure = new Error("fixture membership scan refused");
  const replacement = Promise.withResolvers<FileScanSnapshot>();
  const started = Promise.withResolvers<void>();
  const row = { path: "/sessions/retained.jsonl", root: "codex-sessions", name: "retained.jsonl",
    project: "repo-fixture", title: "Retained", firstPrompt: "", engine: "codex", kind: "session",
    fmt: "codex", mtime: 1, size: 1, parent: null, activity: "idle", proc: null,
    pid: null, model: null, pendingQuestion: null, waitingInput: null } as const;
  setFileCatalogMembershipProbeForTests(async () => membership);
  setFileScanRunnerForTests(async () => {
    scans++;
    if (scans === 1) return { files: [{ ...row }], projectCatalog: [], complete: true };
    if (scans === 2) throw failure;
    started.resolve();
    return replacement.promise;
  });
  try {
    await completedFileScan();
    membership = "second";
    now += 10_000;
    await expect(completedFileScan()).rejects.toBe(failure);
    expect(passState("file-scan")).toMatchObject({
      last: { generation: 2, trigger: "membership", outcome: "failed" }, failures: 1, notBefore: 140_000,
    });
    now += 29_999;
    const retained = await controllerFileScan();
    expect(retained).toMatchObject({ complete: true, files: [{ title: "Retained" }] });
    retained.files[0]!.title = "Caller edit";
    for (const read of [
      () => cachedFileScan(),
      () => cachedFileScan(undefined, "/sessions/pin.jsonl"),
      () => cachedFileScan(undefined, undefined, now, 12),
      () => cachedFileScan(undefined, undefined, now, undefined, 2),
    ]) {
      expect(await read()).toMatchObject({ generation: 1, cacheStatus: "stale", snapshot: { files: [{ title: "Retained" }] } });
    }
    await refreshFileCatalogMembership();
    for (const read of [() => currentFileScan({ fresh: true }), currentResourceFileScan, () => completedFileScan()]) {
      await expect(read()).rejects.toMatchObject({ code: "FILE_SCAN_INCOMPLETE" });
    }
    expect(scans).toBe(2);
    expect(fileScanCacheStatus().inFlight).toBe(false);
    now++;
    await controllerFileScan();
    await started.promise;
    expect(await controllerFileScan()).toMatchObject({ complete: true, files: [{ title: "Retained" }] });
    expect(scans).toBe(3);
    const completed = completedFileScan();
    replacement.resolve({ files: [{ ...row, title: "Recovered" }], projectCatalog: [], complete: true });
    await completed;
    expect(await controllerFileScan()).toMatchObject({ complete: true, files: [{ title: "Recovered" }] });
  } finally {
    replacement.resolve({ files: [], projectCatalog: [], complete: true });
    await completedFileScan({ revalidate: false }).catch(() => {});
    clock.mockRestore();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a retained scan failure stays diagnostic while controller ticks succeed and retry", async () => {
  fs.mkdirSync(statePath(), { recursive: true });
  const directory = fs.mkdtempSync(path.join(statePath(), "scan-failure-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = directory;
  resetFilesRouteCacheForTests();
  const failure = new Error("fixture scanner initialization refused");
  let now = 100_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let scans = 0;
  let release!: () => void;
  const ready = Promise.withResolvers<void>();
  const success = new Promise<{ files: []; projectCatalog: []; complete: true }>((resolve) => {
    release = () => resolve({ files: [], projectCatalog: [], complete: true });
  });
  setFileCatalogMembershipProbeForTests(async () => null);
  setFileScanRunnerForTests(async () => {
    if (++scans === 1) throw failure;
    ready.resolve();
    return success;
  });
  const sweeps: string[] = [];
  const errors: unknown[] = [];
  const controller = new FlowPipelineController({
    now: () => now,
    scan: controllerFileScan,
    tickPipelines: async () => ({ changed: false }),
    sweepForgeLinks: () => { sweeps.push("forge"); },
    sweepAutoMerge: () => { sweeps.push("merge"); },
    sweepSpawnNotices: () => { sweeps.push("notice"); },
    log: (_, error) => { if (error) errors.push(error); },
  }, { maxPasses: 2 });
  const tick = () => POST.withDependencies(new NextRequest("http://127.0.0.1:19000/api/pipelines/tick", {
    method: "POST", headers: { origin: "http://127.0.0.1:19000", host: "127.0.0.1:19000" },
  }), () => controller.tick());
  try {
    await expect(completedFileScan()).rejects.toBe(failure);
    now += 2_000;
    const deferred = await tick();
    expect(deferred.status).toBe(200);
    expect(await deferred.json()).toEqual({ ok: true });
    expect(sweeps).toEqual(["forge", "merge", "notice"]);
    await expect(completedFileScan({ wait: false })).rejects.toMatchObject({
      generation: 1, failedAt: 100_000, ageMs: 2_000, cause: failure,
    });
    expect(errors).toEqual([]);
    expect(scans).toBe(1);

    now += 28_000;
    expect((await tick()).status).toBe(200);
    await ready.promise;
    expect(scans).toBe(2);
    // More wakes while the replacement is held cannot start another scan.
    expect((await tick()).status).toBe(200);
    expect(scans).toBe(2);
    await expect(completedFileScan({ wait: false })).rejects.toMatchObject({
      generation: 1, ageMs: 30_000, refreshingGeneration: 2,
    });
    expect(errors).toEqual([]);
    const completed = completedFileScan();
    release();
    await completed;
    expect((await tick()).status).toBe(200);
    expect(scans).toBe(2);
    expect(sweeps).toHaveLength(12);
  } finally {
    release();
    await completedFileScan({ revalidate: false }).catch(() => {});
    clock.mockRestore();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an aborted replacement preserves failure age without poisoning the next controller tick", async () => {
  resetFilesRouteCacheForTests();
  let now = 100_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const failure = new Error("fixture scanner initialization refused");
  const cancellation = new Error("fixture cancelled generation");
  cancellation.name = "AbortError";
  let scans = 0;
  let sweeps = 0;
  setFileCatalogMembershipProbeForTests(async () => null);
  setFileScanRunnerForTests(async () => {
    scans++;
    if (scans === 1) throw failure;
    if (scans === 2) throw cancellation;
    return { files: [], projectCatalog: [], complete: true };
  });
  const controller = new FlowPipelineController({
    now: () => now,
    scan: controllerFileScan,
    tickPipelines: async () => ({ changed: false }),
    sweepForgeLinks: () => { sweeps++; },
    sweepAutoMerge: () => { sweeps++; },
    sweepSpawnNotices: () => { sweeps++; },
    log: () => {},
  });
  try {
    await expect(completedFileScan()).rejects.toBe(failure);
    now += 30_000;
    await expect(completedFileScan()).rejects.toBe(cancellation);
    expect(scans).toBe(2);
    // The aborted generation must neither reset the original failure's age
    // nor prevent the next controller wake from completing a fresh scan.
    const pending = completedFileScan({ wait: false });
    await expect(pending).rejects.toMatchObject({ generation: 1, failedAt: 100_000, ageMs: 30_000 });
    await completedFileScan();
    await controller.tick();
    expect(scans).toBe(3);
    expect(sweeps).toBe(3);
    expect(await controllerFileScan()).toEqual({ files: [], complete: true });
    expect(controller.idle()).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

test("a controller failure during the membership probe keeps a browser read on the validated generation", async () => {
  const previous = process.env.LLV_STATE_DIR;
  fs.mkdirSync(statePath(), { recursive: true });
  const directory = fs.mkdtempSync(path.join(statePath(), "scan-probe-"));
  process.env.LLV_STATE_DIR = directory;
  const probe = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  let scans = 0;
  setFileCatalogMembershipProbeForTests(async () => "initial");
  setFileScanRunnerForTests(async () => {
    scans++;
    return { files: [], projectCatalog: [], complete: true };
  });
  try {
    const initial = await cachedFileScan();
    setFileCatalogMembershipProbeForTests(() => {
      started.resolve();
      return probe.promise;
    });
    const read = cachedFileScan();
    await started.promise;
    await expect(coordinatedFileScan({ persist: true }, async () => {
      throw new Error("controller scan failed");
    })).rejects.toThrow("controller scan failed");
    probe.resolve("changed");
    expect(await read).toMatchObject({ generation: initial.generation, cacheStatus: "stale" });
    expect(fileScanCacheStatus().inFlight).toBe(false);
    expect(scans).toBe(1);
    expect(passState("file-scan")).toMatchObject({ failures: 1, last: { trigger: "controller" } });
  } finally {
    probe.resolve("changed");
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["memory-cap", "time-cap"] as const)("MCP inventory selection joins a retry that fails with a %s and reports the retained rows as stale", async (cap) => {
  const previous = process.env.LLV_STATE_DIR;
  fs.mkdirSync(statePath(), { recursive: true });
  const directory = fs.mkdtempSync(path.join(statePath(), "scan-inventory-"));
  process.env.LLV_STATE_DIR = directory;
  let membership = "first", scans = 0;
  const row = { path: "/sessions/retained.jsonl", root: "codex-sessions", name: "retained.jsonl",
    project: "repo-fixture", title: "Retained", firstPrompt: "", engine: "codex", kind: "session",
    fmt: "codex", mtime: 1, size: 1, parent: null, activity: "idle", proc: null,
    pid: null, model: null, pendingQuestion: null, waitingInput: null } as const;
  setFileCatalogMembershipProbeForTests(async () => membership);
  setFileScanRunnerForTests(async (_intent, _options, _signal, metrics) => {
    if (++scans === 1) return { files: [{ ...row }], projectCatalog: [], complete: true };
    if (cap === "time-cap") throw new DeadlineExceededError("worker deadline", 300_000);
    metrics!.failure = "memory-cap";
    throw new Error("worker exceeded its cap");
  });
  try {
    await completedFileScan();
    membership = "second";
    const sources = productionLivenessSources({ completedFileScan: completedScanForMcp, catalogBudgetMs: 650 });
    const selected = await sources.selectInventory!({ limit: 5 }, {});
    expect(selected).toMatchObject({ cacheStatus: "stale", entries: [{ path: row.path }] });
    expect(passState("file-scan").last?.outcome).toBe(cap);
    expect(scans).toBe(2);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
