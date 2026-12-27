import { expect, test } from "bun:test";

import { createFilesClientCache, filesApiUrl, filesPollCadence, filesRequestHeaders, type FilesData } from "./useFiles";
import { TASK_READ_TIMEOUT_MS } from "./boundedRead";
import { memoryFilesSnapshotStore } from "@/lib/client/filesSnapshotStore";
import { FILES_AUTHORITY_HEADER, filesAuthorityStamp } from "@/lib/filesAuthority";
import { buildPipeline } from "@/lib/pipelines/store";
import { laneRouteKey, laneRouteNow } from "@/lib/attention/routeTypes";
import type { BoardTask, TaskAssignment } from "@/lib/tasks/types";
import type { Pipeline } from "@/lib/pipelines/types";

const creationPipeline = (id: string) => buildPipeline({ id, project: "project-a", task: "Accepted work",
  taskIds: [], repoDir: "/fixture/repo", srcPath: null, srcConversationId: null,
  now: "2030-01-01T00:00:00Z", stages: [], state: "draft" });

test.each(["confirmed", "replaced", "rescoped", "revoked", "disposed"] as const)("a catalog discarded after authority is %s releases its response body", async (transition) => {
  let owner: { owner: string; signature: string } | null = transition === "confirmed"
    ? null : { owner: "member-a", signature: "member-a:project-a" };
  let received!: () => void;
  const started = new Promise<void>(resolve => { received = resolve; });
  let deliver!: (response: Response) => void;
  let cancelled = 0;
  let requests = 0;
  const stale = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ files: [], pipelines: [creationPipeline("stale")] }))); },
    cancel() { cancelled++; },
  }));
  const cache = createFilesClientCache(async () => {
    if (++requests > 1) return Response.json({ files: [], pipelines: [creationPipeline("current")] });
    received();
    return new Promise<Response>(resolve => { deliver = resolve; });
  }, { authority: () => owner });
  try {
    const pending = cache.revalidate();
    await started;
    owner = transition === "revoked" ? null : transition === "rescoped"
      ? { owner: "member-a", signature: "member-a:project-b" }
      : { owner: "member-b", signature: "member-b:project-a" };
    if (transition === "disposed") cache.dispose();
    else cache.refreshCreationAuthority();
    deliver(stale);
    await pending;
    expect(cancelled).toBe(1);
    expect(cache.read().pipelines).toEqual([]);
    if (transition !== "disposed") {
      owner = { owner: "member-b", signature: "member-b:project-a" };
      cache.refreshCreationAuthority();
      await cache.revalidate();
      expect(cache.read().pipelines.map(row => row.id)).toEqual(["current"]);
    }
  } finally { cache.dispose(); await stale.body?.cancel(); }
});

test.each(["pending", "rejected"] as const)("discarded catalog cancellation can be %s without holding later reads", async (outcome) => {
  let owner = { owner: "member-a", signature: "member-a:project-a" };
  let requests = 0;
  let cancelled = 0;
  let finishCancel!: () => void;
  const cancellation = new Promise<void>(resolve => { finishCancel = resolve; });
  const cache = createFilesClientCache(async () => {
    if (++requests > 1) return Response.json({ files: [], pipelines: [creationPipeline("current")] });
    owner = { owner: "member-b", signature: "member-b:project-a" };
    cache.refreshCreationAuthority();
    return new Response(new ReadableStream({ cancel() {
      cancelled++;
      return outcome === "pending" ? cancellation : Promise.reject(new Error("transport closed"));
    } }));
  }, { authority: () => owner });
  try {
    await cache.revalidate();
    expect(cancelled).toBe(1);
    await cache.revalidate();
    expect(cache.read().pipelines.map(row => row.id)).toEqual(["current"]);
  } finally { finishCancel(); cache.dispose(); }
});

test("accepted creation survives missing catalogs, reload and authorized refusal with one ID", async () => {
  const owner = { owner: "member-a", signature: "member-a:project-a" };
  const storage = memoryFilesSnapshotStore();
  const pipeline = creationPipeline("queued-card");
  const queuedAt = "2030-01-01T00:00:00Z";
  let state = "queued";
  let reads = 0;
  const fetcher = async (url: string) => {
    if (url.startsWith("/api/pipelines/")) {
      reads++;
      return Response.json({ code: state === "queued" ? "pipeline_queued" : "pipeline_creation_refused",
        queuedCreation: { id: pipeline.id, project: pipeline.project, title: pipeline.task, taskIds: [], queuedAt, state,
          reason: state === "queued" ? "store_unavailable" : "creation_refused" } }, { status: 404 });
    }
    return Response.json({ files: [], pipelines: [] }, { headers: { ETag: '"same-catalog"' } });
  };
  const cache = createFilesClientCache(fetcher, { authority: () => owner, creationStore: () => storage });
  const intent = cache.reserveCreation()!;
  expect(await intent.accept(pipeline, queuedAt)).toBe(true);
  intent.release();
  expect(cache.creationCards()[0]?.status).toBe("accepted");
  await cache.revalidate(); await cache.reconcileCreations();
  await cache.revalidate(); await cache.reconcileCreations();
  expect(cache.creationCards().map(card => card.receipt?.id)).toEqual([pipeline.id]);
  expect(cache.read().pipelines).toEqual([]);
  const saved = await storage.read();
  expect(saved?.creations?.entries).toEqual([{ id: pipeline.id }]);
  expect(saved?.text).not.toContain(pipeline.task);
  cache.dispose();
  const restored = createFilesClientCache(fetcher, { authority: () => owner, creationStore: () => storage });
  restored.restoreCreations(saved!.creations!);
  expect(restored.creationCards()[0]).toEqual({ id: pipeline.id, status: "restoring" });
  state = "refused";
  await restored.reconcileCreations();
  expect(restored.creationCards()[0]).toMatchObject({ id: pipeline.id, status: "refused", receipt: { id: pipeline.id } });
  await restored.dismissCreation(pipeline.id);
  expect(restored.creationCards()).toEqual([]);
  expect((await storage.read())?.creations?.entries).toEqual([]);
  expect(reads).toBeGreaterThanOrEqual(3);
  restored.dispose();
});

test("creation capacity reserves before effects and authority changes fence late body decoding", async () => {
  let owner = { owner: "member-a", signature: "member-a:project-a" };
  let decode!: (body: unknown) => void;
  let decoding!: () => void;
  const started = new Promise<void>(resolve => { decoding = resolve; });
  const cache = createFilesClientCache(async () => ({ status: 404, ok: false,
    json: () => { decoding(); return new Promise(resolve => { decode = resolve; }); },
  }) as Response, { authority: () => owner, creationStore: () => memoryFilesSnapshotStore() });
  const intents = Array.from({ length: 8 }, () => cache.reserveCreation()!);
  expect(intents.every(Boolean)).toBe(true);
  expect(cache.reserveCreation()).toBeNull();
  const pipeline = creationPipeline("queued-private");
  await intents[0]!.accept(pipeline, "2030-01-01T00:00:00Z");
  intents.forEach(intent => intent.release());
  const pending = cache.reconcileCreations();
  await started;
  owner = { owner: "member-b", signature: "member-b:project-a" };
  cache.refreshCreationAuthority();
  decode({ code: "pipeline_queued", queuedCreation: { id: pipeline.id, project: pipeline.project, title: pipeline.task,
    taskIds: [], queuedAt: "2030-01-01T00:00:00Z", state: "queued", reason: "store_unavailable" } });
  await pending;
  expect(cache.creationCards()).toEqual([{ id: "", status: "revoked" }]);
  expect(intents[0]!.current()).toBe(false);
  expect(cache.reserveCreation()).not.toBeNull();
  cache.dispose();
});

test("dismissal keeps the terminal card until its durable removal and fences a replaced owner", async () => {
  for (const outcome of ["saved", "failed", "revoked"] as const) {
    let owner = { owner: "member-a", signature: "member-a:project-a" };
    const storage = memoryFilesSnapshotStore();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let removals = 0;
    const update = storage.updateCreations!;
    storage.updateCreations = async (...args) => {
      if (args[2].length) {
        removals++;
        entered(); await held;
        if (outcome === "failed") throw new Error("storage unavailable");
      }
      return update(...args);
    };
    const pipeline = creationPipeline("dismissed-card");
    const cache = createFilesClientCache(async () => Response.json({ code: "pipeline_creation_refused",
      queuedCreation: { id: pipeline.id, project: pipeline.project, title: pipeline.task, taskIds: [],
        queuedAt: "2030-01-01T00:00:00Z", state: "refused", reason: "creation_refused" } }, { status: 404 }),
    { authority: () => owner, creationStore: () => storage });
    const intent = cache.reserveCreation()!;
    await intent.accept(pipeline, "2030-01-01T00:00:00Z"); intent.release();
    await cache.reconcileCreations();
    const pending = cache.dismissCreation(pipeline.id);
    await started;
    await cache.dismissCreation(pipeline.id);
    expect(removals).toBe(1);
    expect(cache.creationCards()[0]?.status).toBe("refused");
    expect((await storage.read())?.creations?.entries).toEqual([{ id: pipeline.id }]);
    if (outcome === "revoked") {
      owner = { owner: "member-b", signature: "member-b:project-a" };
      cache.refreshCreationAuthority();
    }
    release(); await pending;
    if (outcome === "saved") {
      expect(cache.creationCards()).toEqual([]);
      expect((await storage.read())?.creations?.entries).toEqual([]);
    } else if (outcome === "failed") {
      expect(cache.creationCards()[0]).toMatchObject({ status: "refused", recoveryUnavailable: true });
      expect((await storage.read())?.creations?.entries).toEqual([{ id: pipeline.id }]);
    } else expect(cache.creationCards()).toEqual([{ id: "", status: "revoked" }]);
    cache.dispose();
  }
});

test("an ID read materializes once and reload retains its locator until a certified catalog is saved", async () => {
  const owner = { owner: "solo", signature: "solo" };
  const storage = memoryFilesSnapshotStore();
  const pipeline = creationPipeline("queued-stored");
  let catalog = false;
  const cache = createFilesClientCache(async url => url.startsWith("/api/pipelines/")
    ? Response.json({ pipeline }) : Response.json({ files: [], pipelines: catalog ? [pipeline] : [] }, { headers: { ETag: catalog ? '"new"' : '"old"', [FILES_AUTHORITY_HEADER]: filesAuthorityStamp(owner.owner, owner.signature) } }),
  { authority: () => owner, creationStore: () => storage });
  await cache.revalidate();
  const intent = cache.reserveCreation()!;
  await intent.accept(pipeline, "2030-01-01T00:00:00Z"); intent.release();
  await cache.reconcileCreations();
  expect(cache.read().pipelines.map(row => row.id)).toEqual([pipeline.id]);
  expect(cache.readScope().pipelines.map(row => row.id)).toEqual([pipeline.id]);
  expect(cache.creationCards()).toEqual([]);
  expect((await storage.read())?.creations?.entries).toEqual([{ id: pipeline.id }]);
  catalog = true;
  await cache.revalidate();
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(cache.read().pipelines.map(row => row.id)).toEqual([pipeline.id]);
  expect((await storage.read())?.text).toContain(pipeline.id);
  cache.dispose();
});

test("filesApiUrl keeps project switches on the bounded scheme feed", () => {
  expect(filesApiUrl()).toBe("/api/files?view=summary");
  expect(filesApiUrl(null)).toBe("/api/files?view=summary");
  expect(filesApiUrl("example-dispatcher")).toBe("/api/files?view=summary");
  expect(filesApiUrl("space project")).toBe("/api/files?view=summary");
  expect(filesApiUrl("space project", "/sessions/quiet.jsonl")).toBe("/api/files?view=summary&path=%2Fsessions%2Fquiet.jsonl");
});

test("an older cached scope updates write health while keeping the newest rows", async () => {
  const pin = "/archive/health-pin.jsonl";
  let call = 0;
  const cache = createFilesClientCache(async () => {
    const index = call++;
    return new Response(JSON.stringify({
      files: [file(index === 1 ? "/new" : "/old", index === 1 ? "New" : "Old")],
      systemHealth: { storage: { writes: { state: index === 2 ? "disk-full" : "ok", freeBytes: 1024 ** 3, since: index === 2 ? "2026-10-01T00:00:00.000Z" : null } } },
    }), { headers: { ETag: `"health-${index}"`, "x-llv-files-built": index === 1 ? "e1.14.2" : "e1.12.1" } });
  });
  try {
    await cache.revalidate();
    await cache.revalidate(pin);
    await cache.revalidate();
    expect(cache.readScope(null).files.map((entry) => entry.path)).toEqual(["/new"]);
    expect(cache.readScope(null).systemHealth?.storage?.writes?.state).toBe("disk-full");
    await cache.revalidate();
    expect(cache.readScope(null).systemHealth?.storage?.writes?.state).toBe("ok");
    expect(cache.readScope(null).files.map((entry) => entry.path)).toEqual(["/new"]);
  } finally { cache.dispose(); }
});

test("global client cache serves stale rows while revalidation patches changed files", async () => {
  const bodies = [
    { files: [file("/a", "A"), file("/b", "B")], flows: [], pipelines: [], workflows: [], tasks: [], systemHealth: {} },
    { files: [file("/a", "A"), file("/b", "B2"), file("/c", "C")], flows: [], pipelines: [], workflows: [], tasks: [], systemHealth: {} },
  ];
  let call = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const cache = createFilesClientCache(async () => {
    const index = call++;
    if (index === 1) await gate;
    return new Response(JSON.stringify(bodies[index]), { status: 200, headers: { ETag: `"${index}"` } });
  });

  const first = await cache.revalidate();
  const refresh = cache.revalidate();

  expect(cache.read()).toBe(first);
  expect(cache.read().files.map((entry) => entry.title)).toEqual(["A", "B"]);
  release();
  const second = await refresh;
  expect(second.files.map((entry) => entry.title)).toEqual(["A", "B2", "C"]);
  expect(second.files[0]).toBe(first.files[0]);
  expect(second.files[1]).not.toBe(first.files[1]);
  expect(second.pipelines).toBe(first.pipelines);
  expect(second.workflows).toBe(first.workflows);
  expect(second.tasks).toBe(first.tasks);
});

test("a lane's PATCH echo keeps who answers it until the next scan, and only for the wait the scan named", async () => {
  const lane = { id: "lane", project: "p", task: "Lane", taskIds: [], state: "needs_decision", createdAt: "2026-10-01T00:00:00.000Z", stages: [{ id: "build", kind: "run" }], runs: [], cursor: { stageId: "build" } } as unknown as Pipeline;
  const routed = { ...lane, attentionRoute: { key: laneRouteKey(lane, "lane-decision"), owner: "seat" as const, seat: "conversation_seat" } };
  const cache = createFilesClientCache(async () => new Response(JSON.stringify({ files: [], pipelines: [routed] }), { headers: { ETag: '"lane"' } }));
  try {
    await cache.revalidate();
    const shown = () => cache.read().pipelines[0]!;
    /* The PATCH route answers with the stored row, which carries no route. */
    cache.applyPipeline({ ...lane, task: "Lane renamed" }, true);
    expect(shown().task).toBe("Lane renamed");
    expect(laneRouteNow(shown())?.owner).toBe("seat");
    cache.applyPipeline({ ...lane, runs: [{ stageId: "build", attempts: [{ n: 1, state: "needs_decision", startedAt: "2026-10-01T01:00:00.000Z", completedAt: "2026-10-01T01:05:00.000Z" }] }] } as unknown as Pipeline, true);
    expect(laneRouteNow(shown())).toBeNull();
  } finally { cache.dispose(); }
});

test("an unfetched scope is answered by the global rows, uncertified and identity-stable, until its own fetch lands (#1432)", async () => {
  const pin = "/archive/beyond-cap.jsonl";
  const cache = createFilesClientCache(async (input) => {
    const pinnedPath = new URL(String(input), "http://localhost").searchParams.get("path");
    return new Response(JSON.stringify({
      files: pinnedPath ? [file("/a", "A"), file(pinnedPath, "Pinned")] : [file("/a", "A")],
      pinOverlayPaths: pinnedPath ? [pinnedPath] : [],
    }), { status: 200 });
  });
  await cache.revalidate();

  const standIn = cache.readScope(pin);
  expect(standIn.requestScope).toBe(filesApiUrl(undefined, pin));
  expect(standIn.loaded).toBe(true);
  expect(standIn.scopeCertified).toBe(false);
  expect(standIn.files.map((entry) => entry.path)).toEqual(["/a"]);
  /* The same stand-in object comes back while nothing changed: a consumer
     rendering it repeatedly must not see a fresh identity each time. */
  expect(cache.readScope(pin)).toBe(standIn);

  await cache.revalidate(pin);
  const certified = cache.readScope(pin);
  expect(certified.scopeCertified).toBe(true);
  expect(certified.files.map((entry) => entry.path)).toEqual(["/a", pin]);
  /* Another scope asked while the pinned one is the freshest: the pin-only
     row stays with the request that admitted it. */
  const other = cache.readScope("/archive/other.jsonl");
  expect(other.scopeCertified).toBe(false);
  expect(other.files.map((entry) => entry.path)).toEqual(["/a"]);
});

test("an ordinary hydration waits for an in-flight forced revision refresh", async () => {
  let calls = 0;
  let forcedResolved = false;
  let releaseForced!: () => void;
  const forcedGate = new Promise<void>((resolve) => { releaseForced = resolve; });
  const cache = createFilesClientCache(async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ files: [file("/initial", "Initial")] }));
    }
    if (calls === 2) {
      await forcedGate;
      forcedResolved = true;
      return new Response(JSON.stringify({ files: [file("/fresh", "Fresh")] }));
    }
    const path = forcedResolved ? "/fresh" : "/stale";
    return new Response(JSON.stringify({ files: [file(path, path)] }));
  });

  await cache.revalidate();
  const forced = cache.revalidate(undefined, 17);
  const ordinary = cache.revalidate();
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toBe(2);

  releaseForced();
  await Promise.all([forced, ordinary]);
  expect(calls).toBe(3);
  expect(cache.read().files.map((entry) => entry.path)).toEqual(["/fresh"]);
});

test("URL-specific 304 responses restore the matching cached representation", async () => {
  const cache = createFilesClientCache(async (input, init) => {
    const headers = new Headers(init?.headers);
    if (input === "/api/files?view=summary" && headers.get("If-None-Match") === '"global"') {
      return new Response(null, { status: 304 });
    }
    if (input === "/api/files?view=summary") {
      return new Response(JSON.stringify({ files: [file("/global", "Global")] }), {
        headers: { ETag: '"global"' },
      });
    }
    return new Response(JSON.stringify({
      files: [file("/global", "Global"), file("/pinned", "Pinned")],
      pinOverlayPaths: ["/pinned"],
    }), {
      headers: { ETag: '"pinned"' },
    });
  });

  await cache.revalidate();
  await cache.revalidate("/pinned");
  const restored = await cache.revalidate();

  expect(restored.files.map((entry) => entry.path)).toEqual(["/global"]);
  expect(restored.requestScope).toBe("/api/files?view=summary");
  expect(cache.read()).toBe(restored);
});

test("an unchanged generation-wait 304 keeps the mounted snapshot asleep", async () => {
  let requests = 0;
  const cache = createFilesClientCache(async () => {
    requests += 1;
    if (requests === 1) {
      return new Response(JSON.stringify({ files: [file("/global", "Global")] }), {
        headers: { ETag: '"global"', "x-llv-files-generation": "1" },
      });
    }
    return new Response(null, {
      status: 304,
      headers: {
        ETag: '"global"',
        "x-llv-files-generation": "1",
        "x-llv-files-target-generation": "2",
      },
    });
  });
  let updates = 0;
  const unsubscribe = cache.subscribe(() => { updates += 1; });

  const initial = await cache.revalidate();
  updates = 0;
  const waiting = await cache.revalidate();
  unsubscribe();

  expect(waiting).toBe(initial);
  expect(updates).toBe(0);
});

test("client cache subscriptions receive updates only for their request scope", async () => {
  const pinnedPath = "/archive/scoped-pin.jsonl";
  const cache = createFilesClientCache(async (input) => {
    const files = input === "/api/files?view=summary"
      ? [file("/global", "Global")]
      : [file("/global", "Global"), file(pinnedPath, "Pinned")];
    return new Response(JSON.stringify({ files }));
  });
  const globalUpdates: string[][] = [];
  const pinnedUpdates: string[][] = [];
  const unsubscribeGlobal = cache.subscribe((data) => {
    globalUpdates.push(data.files.map((entry) => entry.path));
  });
  const unsubscribePinned = cache.subscribe((data) => {
    pinnedUpdates.push(data.files.map((entry) => entry.path));
  }, pinnedPath);

  await cache.revalidate(pinnedPath);
  expect(globalUpdates).toEqual([]);
  expect(pinnedUpdates).toEqual([["/global", pinnedPath]]);

  await cache.revalidate();
  expect(globalUpdates).toEqual([["/global"]]);
  expect(pinnedUpdates).toEqual([["/global", pinnedPath]]);
  unsubscribeGlobal();
  unsubscribePinned();
});

test("pipeline patches publish each cached URL representation without refetching", async () => {
  const pinnedPath = "/archive/scoped-pipeline-pin.jsonl";
  let fetches = 0;
  const cache = createFilesClientCache(async (input) => {
    fetches += 1;
    const pinned = input !== "/api/files?view=summary";
    return new Response(JSON.stringify({
      files: pinned
        ? [file("/global", "Global"), file(pinnedPath, "Pinned")]
        : [file("/global", "Global")],
      pinOverlayPaths: pinned ? [pinnedPath] : [],
      pipelines: [pipelineRow("p1", "server")],
    }));
  });
  const notifications: Array<{ listener: "pinned" | "global"; scope: string | null; files: string[]; pins: string[]; task: string }> = [];
  const unsubscribePinned = cache.subscribe((data) => notifications.push({
    listener: "pinned",
    scope: data.requestScope,
    files: data.files.map((entry) => entry.path),
    pins: data.pinOverlayPaths,
    task: data.pipelines[0]?.task ?? "",
  }), pinnedPath);
  const unsubscribeGlobal = cache.subscribe((data) => notifications.push({
    listener: "global",
    scope: data.requestScope,
    files: data.files.map((entry) => entry.path),
    pins: data.pinOverlayPaths,
    task: data.pipelines[0]?.task ?? "",
  }));

  await cache.revalidate(pinnedPath);
  await cache.revalidate();
  notifications.length = 0;

  cache.applyPipeline(pipelineRow("p1", "patched") as never, false);
  expect(fetches).toBe(2);
  expect(notifications).toEqual([
    {
      listener: "pinned",
      scope: filesApiUrl(undefined, pinnedPath),
      files: ["/global", pinnedPath],
      pins: [pinnedPath],
      task: "patched",
    },
    {
      listener: "global",
      scope: "/api/files?view=summary",
      files: ["/global"],
      pins: [],
      task: "patched",
    },
  ]);

  notifications.length = 0;
  cache.revertPipeline("p1");
  expect(fetches).toBe(2);
  expect(notifications.map(({ listener, scope, task }) => ({ listener, scope, task }))).toEqual([
    { listener: "pinned", scope: filesApiUrl(undefined, pinnedPath), task: "server" },
    { listener: "global", scope: "/api/files?view=summary", task: "server" },
  ]);

  unsubscribePinned();
  notifications.length = 0;
  cache.applyPipeline(pipelineRow("p1", "patched again") as never, false);
  expect(notifications.map(({ listener }) => listener)).toEqual(["global"]);
  unsubscribeGlobal();
});

test("a pinned generation retry restores its ETag representation with the local pipeline overlay", async () => {
  const pinnedPath = "/archive/retrying-pipeline-pin.jsonl";
  const pinnedUrl = filesApiUrl(undefined, pinnedPath);
  let pinnedRequests = 0;
  const cache = createFilesClientCache(async (input, init) => {
    if (input === "/api/files?view=summary") {
      return new Response(JSON.stringify({
        files: [file("/global", "Global")],
        pipelines: [pipelineRow("p1", "server")],
      }), { headers: { ETag: '"global"' } });
    }
    pinnedRequests += 1;
    if (pinnedRequests > 1) {
      expect(new Headers(init?.headers).get("If-None-Match")).toBe('"pinned"');
      expect(new Headers(init?.headers).get("x-llv-files-generation")).toBe(pinnedRequests === 2 ? null : "1");
      return new Response(null, {
        status: 304,
        headers: {
          "x-llv-files-generation": pinnedRequests === 2 ? "0" : "1",
          "x-llv-files-target-generation": "1",
        },
      });
    }
    return new Response(JSON.stringify({
      files: [file("/global", "Global"), file(pinnedPath, "Pinned")],
      pinOverlayPaths: [pinnedPath],
      pipelines: [pipelineRow("p1", "server")],
    }), { headers: { ETag: '"pinned"' } });
  });
  const notifications: string[] = [];
  const unsubscribePinned = cache.subscribe((data) => notifications.push(
    `pinned:${data.requestScope}:${data.files.map((entry) => entry.path).join(",")}:${data.pipelines[0]?.task}`,
  ), pinnedPath);
  const unsubscribeGlobal = cache.subscribe((data) => notifications.push(
    `global:${data.requestScope}:${data.files.map((entry) => entry.path).join(",")}:${data.pipelines[0]?.task}`,
  ));

  await cache.revalidate(pinnedPath);
  await cache.revalidate();
  cache.applyPipeline(pipelineRow("p1", "optimistic") as never, false);
  notifications.length = 0;
  await cache.revalidate(pinnedPath, 12);
  await Bun.sleep(60);

  expect(pinnedRequests).toBe(3);
  expect(notifications).toEqual([
    `pinned:${pinnedUrl}:/global,${pinnedPath}:optimistic`,
    `pinned:${pinnedUrl}:/global,${pinnedPath}:optimistic`,
  ]);
  unsubscribePinned();
  unsubscribeGlobal();
});

test("active scoped representations survive LRU pressure during a pipeline patch", async () => {
  const pinnedPaths = Array.from({ length: 10 }, (_, index) => `/archive/active-pin-${index}.jsonl`);
  const cache = createFilesClientCache(async (input) => {
    const url = new URL(input, "http://127.0.0.1");
    const pinnedPath = url.searchParams.get("path")!;
    return new Response(JSON.stringify({
      files: [file("/global", "Global"), file(pinnedPath, "Pinned")],
      pinOverlayPaths: [pinnedPath],
      pipelines: [pipelineRow("p1", "server")],
    }));
  });
  const updates = new Map<string, FilesData>();
  const unsubscribes = pinnedPaths.map((pinnedPath) => cache.subscribe((data) => {
    updates.set(pinnedPath, data);
  }, pinnedPath));
  for (const pinnedPath of pinnedPaths) await cache.revalidate(pinnedPath);
  updates.clear();

  cache.applyPipeline(pipelineRow("p1", "patched") as never, false);

  expect([...updates]).toHaveLength(pinnedPaths.length);
  for (const pinnedPath of pinnedPaths) {
    expect(updates.get(pinnedPath)?.files.map((entry) => entry.path)).toEqual(["/global", pinnedPath]);
    expect(updates.get(pinnedPath)?.pipelines[0]?.task).toBe("patched");
  }
  for (const unsubscribe of unsubscribes) unsubscribe();
});

test("a global 304 restores its exact cached membership and values", async () => {
  let globalRequests = 0;
  const cache = createFilesClientCache(async (input, init) => {
    if (input === "/api/files?view=summary") {
      globalRequests += 1;
      if (globalRequests === 2) {
        expect(new Headers(init?.headers).get("If-None-Match")).toBe('"global-1"');
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify({
        files: [file("/global", "Global 1"), file("/restored", "Restored")],
        flows: [{ id: "flow-restored" }],
        tasks: [{ id: "task-restored" }],
      }), {
        headers: { ETag: '"global-1"' },
      });
    }
    return new Response(JSON.stringify({
      files: [file("/global", "Global 2"), file("/removed", "Removed"), file("/archive/pinned", "Pinned")],
      pinOverlayPaths: ["/archive/pinned"],
      flows: [{ id: "flow-removed" }],
      tasks: [{ id: "task-removed" }],
    }), { headers: { ETag: '"pinned-2"' } });
  });

  await cache.revalidate();
  const pinned = await cache.revalidate("/archive/pinned");
  expect(pinned.files.map((entry) => entry.title)).toEqual(["Global 2", "Removed", "Pinned"]);

  const restored = await cache.revalidate();
  expect(restored.files.map((entry) => entry.title)).toEqual(["Global 1", "Restored"]);
  expect(restored.flows.map((flow) => flow.id)).toEqual(["flow-restored"]);
  expect(restored.tasks.map((task) => task.id)).toEqual(["task-restored"]);
  expect(restored.requestScope).toBe("/api/files?view=summary");
});

test("releasing a migrated deep-link pin removes every pin-only closure row on a global 304", async () => {
  const predecessor = "/archive/predecessor.jsonl";
  const current = "/sessions/current.jsonl";
  const closure = "/sessions/closure-parent.jsonl";
  let globalRequests = 0;
  const cache = createFilesClientCache(async (input, init) => {
    if (input === "/api/files?view=summary") {
      globalRequests += 1;
      if (globalRequests === 2) {
        expect(new Headers(init?.headers).get("If-None-Match")).toBe('"global"');
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify({ files: [file("/global", "Global")] }), {
        headers: { ETag: '"global"' },
      });
    }
    return new Response(JSON.stringify({
      files: [
        file("/global", "Global"),
        file(predecessor, "Predecessor"),
        file(current, "Current"),
        file(closure, "Closure parent"),
      ],
      pinOverlayPaths: [predecessor, current, closure],
    }), { headers: { ETag: '"pinned"' } });
  });

  await cache.revalidate();
  await cache.revalidate(predecessor);
  const released = await cache.revalidate();

  expect(released.files.map((entry) => entry.path)).toEqual(["/global"]);
  expect(released.requestScope).toBe("/api/files?view=summary");
});

test("a global 304 restores an ordinary lineage row from its cached representation", async () => {
  const globalChild = "/sessions/global-child.jsonl";
  const pinnedChild = "/archive/pinned-child.jsonl";
  const sharedParent = "/sessions/shared-parent.jsonl";
  let globalRequests = 0;
  const cache = createFilesClientCache(async (input) => {
    if (input === "/api/files?view=summary") {
      globalRequests += 1;
      if (globalRequests === 2) return new Response(null, { status: 304 });
      return new Response(JSON.stringify({
        files: [file(globalChild, "Global child"), file(sharedParent, "Shared parent")],
      }), { headers: { ETag: '"global"' } });
    }
    return new Response(JSON.stringify({
      files: [
        file(globalChild, "Global child fresh"),
        file(pinnedChild, "Pinned child"),
        file(sharedParent, "Shared parent fresh"),
      ],
      pinOverlayPaths: [pinnedChild, sharedParent],
    }), { headers: { ETag: '"pinned"' } });
  });

  await cache.revalidate();
  await cache.revalidate(pinnedChild);
  const released = await cache.revalidate();

  expect(released.files.map((entry) => entry.path)).toEqual([globalChild, sharedParent]);
  expect(released.files.find((entry) => entry.path === sharedParent)?.title).toBe("Shared parent");
});

function file(path: string, title: string) {
  return {
    path,
    root: "codex-sessions" as const,
    name: path,
    project: path === "/c" ? "project-b" : "project-a",
    title,
    engine: "codex" as const,
    kind: "session",
    fmt: "codex" as const,
    parent: null,
    mtime: 1,
    size: 1,
    activity: "recent" as const,
    proc: null,
    pid: null,
    model: null,
    pendingQuestion: null,
    waitingInput: null,
  };
}

function pipelineRow(id: string, task: string, over: Record<string, unknown> = {}) {
  return { id, task, project: "project-a", state: "draft", stages: [], runs: [], cursor: null, hiddenAt: null, ...over };
}

test("a pipeline echo applies without a refetch and survives a STALE in-flight scan (issue #221 §3)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let call = 0;
  const cache = createFilesClientCache(async () => {
    const index = call++;
    /* Scan 2 was requested BEFORE the echo landed server-side: it still carries
       the pre-mutation record. */
    if (index === 1) await gate;
    return new Response(JSON.stringify({ files: [], pipelines: [pipelineRow("p1", "old task")] }), { headers: { ETag: `"${index}"` } });
  });

  await cache.revalidate();
  const stale = cache.revalidate();
  /* Let the stale scan's request actually START (mint its generation) before
     the mutation echoes — that is the real race: a fetch already in flight
     when the PATCH persists. */
  await Promise.resolve();
  await Promise.resolve();
  cache.applyPipeline(pipelineRow("p1", "patched task") as never, true);
  expect(cache.read().pipelines[0]!.task).toBe("patched task");

  release();
  await stale;
  /* The stale scan must not roll the confirmed patch back… */
  expect(cache.read().pipelines[0]!.task).toBe("patched task");
  /* …but a scan REQUESTED after the echo is authoritative and retires the overlay. */
  await cache.revalidate();
  expect(cache.read().pipelines[0]!.task).toBe("old task");
});

test("a generation retry preserves a pipeline echo newer than the scan it completes", async () => {
  let call = 0;
  let releaseStale!: () => void;
  const staleGate = new Promise<void>((resolve) => { releaseStale = resolve; });
  const cache = createFilesClientCache(async () => {
    call += 1;
    if (call === 2) await staleGate;
    const headers = call === 2
      ? { "x-llv-files-generation": "0", "x-llv-files-target-generation": "1" }
      : call === 3
        ? { "x-llv-files-generation": "1", "x-llv-files-target-generation": "1" }
        : undefined;
    return new Response(JSON.stringify({ files: [], pipelines: [pipelineRow("p1", "server")] }), { headers });
  });
  const unsubscribe = cache.subscribe(() => {});

  await cache.revalidate();
  const stale = cache.revalidate(undefined, 9);
  await Promise.resolve();
  await Promise.resolve();
  cache.applyPipeline(pipelineRow("p1", "patched") as never, true);
  releaseStale();
  await stale;
  await Bun.sleep(50);

  expect(call).toBe(3);
  expect(cache.read().pipelines[0]?.task).toBe("patched");
  await cache.revalidate();
  expect(cache.read().pipelines[0]?.task).toBe("server");
  unsubscribe();
});

test("multi-second generation completion uses one bounded retry chain per scope and stops after unsubscribe", async () => {
  const startedAt = performance.now();
  const requestedTargets: string[] = [];
  let calls = 0;
  const cache = createFilesClientCache(async (_input, init) => {
    calls += 1;
    const target = new Headers(init?.headers).get("x-llv-files-generation");
    if (target) requestedTargets.push(target);
    const complete = performance.now() - startedAt >= 2_100;
    return new Response(JSON.stringify({
      files: [file(complete ? "/complete" : "/stale", complete ? "Complete" : "Stale")],
      pipelines: [pipelineRow("p1", "server")],
    }), {
      headers: {
        "x-llv-files-generation": complete ? "1" : "0",
        "x-llv-files-target-generation": "1",
      },
    });
  });
  const firstUpdates: string[] = [];
  const secondUpdates: string[] = [];
  const unsubscribeFirst = cache.subscribe((data) => firstUpdates.push(data.files[0]?.path ?? ""));
  const unsubscribeSecond = cache.subscribe((data) => secondUpdates.push(data.files[0]?.path ?? ""));

  await Promise.all([
    cache.revalidate(undefined, 31),
    cache.revalidate(undefined, 31),
  ]);
  cache.applyPipeline(pipelineRow("p1", "patched") as never, true);
  for (let attempt = 0; attempt < 80 && cache.read().files[0]?.path !== "/complete"; attempt += 1) {
    await Bun.sleep(50);
  }

  expect(cache.read().files[0]?.path).toBe("/complete");
  expect(cache.read().pipelines[0]?.task).toBe("patched");
  expect(calls).toBeLessThanOrEqual(10);
  expect(requestedTargets.length).toBeGreaterThan(0);
  expect(new Set(requestedTargets)).toEqual(new Set(["1"]));
  expect(firstUpdates.at(-1)).toBe("/complete");
  expect(secondUpdates).toEqual(firstUpdates);

  await cache.revalidate();
  expect(cache.read().pipelines[0]?.task).toBe("server");
  unsubscribeFirst();
  unsubscribeSecond();

  let callsAfterResubscribe = 0;
  const cancellationCache = createFilesClientCache(async () => {
    callsAfterResubscribe += 1;
    return new Response(JSON.stringify({ files: [] }), {
      headers: {
        "x-llv-files-generation": "0",
        "x-llv-files-target-generation": "1",
      },
    });
  });
  const unsubscribe = cancellationCache.subscribe(() => {});
  await cancellationCache.revalidate();
  unsubscribe();
  const unsubscribeReplacement = cancellationCache.subscribe(() => {});
  await Bun.sleep(75);
  expect(callsAfterResubscribe).toBe(1);
  unsubscribeReplacement();
});

test("a queued completion retry stays canceled after final unsubscribe and resubscribe", async () => {
  const blockerPath = "/queue/blocker";
  const drainPath = "/queue/drain";
  let releaseBlocker!: () => void;
  let markBlockerStarted!: () => void;
  const blockerGate = new Promise<void>((resolve) => { releaseBlocker = resolve; });
  const blockerStarted = new Promise<void>((resolve) => { markBlockerStarted = resolve; });
  let globalCalls = 0;
  const cache = createFilesClientCache(async (input) => {
    if (input === filesApiUrl(undefined, blockerPath)) {
      markBlockerStarted();
      await blockerGate;
      return new Response(JSON.stringify({ files: [file(blockerPath, "Blocker")] }));
    }
    if (input === filesApiUrl(undefined, drainPath)) {
      return new Response(JSON.stringify({ files: [file(drainPath, "Drain")] }));
    }
    globalCalls += 1;
    return new Response(JSON.stringify({ files: [file(`/global/${globalCalls}`, "Global")] }), {
      headers: {
        "x-llv-files-generation": globalCalls === 1 ? "0" : "1",
        "x-llv-files-target-generation": "1",
      },
    });
  });
  const unsubscribe = cache.subscribe(() => {});

  await cache.revalidate();
  const blocker = cache.revalidate(blockerPath);
  await blockerStarted;
  await Bun.sleep(75);
  unsubscribe();
  const unsubscribeReplacement = cache.subscribe(() => {});
  releaseBlocker();
  await blocker;
  await cache.revalidate(drainPath);

  expect(globalCalls).toBe(1);
  await cache.revalidate();
  expect(globalCalls).toBe(2);
  unsubscribeReplacement();
});

test("disposing a cache aborts active completion and prevents timers and listeners from escaping", async () => {
  let calls = 0;
  let activeSignal: AbortSignal | undefined;
  let markActive!: () => void;
  const active = new Promise<void>((resolve) => { markActive = resolve; });
  const updates: string[] = [];
  const cache = createFilesClientCache(async (_input, init) => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ files: [file("/stale", "Stale")] }), {
        headers: {
          "x-llv-files-generation": "0",
          "x-llv-files-target-generation": "1",
        },
      });
    }
    activeSignal = init?.signal ?? undefined;
    markActive();
    return new Promise<Response>((_resolve, reject) => {
      activeSignal?.addEventListener("abort", () => reject(activeSignal?.reason), { once: true });
    });
  });
  cache.subscribe((data) => updates.push(data.files[0]?.path ?? ""));

  await cache.revalidate();
  await active;
  cache.dispose();
  const updatesAtDispose = [...updates];
  await Bun.sleep(75);
  cache.applyPipeline(pipelineRow("p1", "escaped") as never, false);

  expect(activeSignal?.aborted).toBe(true);
  expect(calls).toBe(2);
  expect(updates).toEqual(updatesAtDispose);
});

test("an unconfirmed optimistic pipeline outlives every scan until reverted", async () => {
  const cache = createFilesClientCache(async () =>
    new Response(JSON.stringify({ files: [], pipelines: [pipelineRow("p1", "server")] })));
  await cache.revalidate();
  cache.applyPipeline(pipelineRow("p1", "optimistic") as never, false);
  await cache.revalidate();
  expect(cache.read().pipelines[0]!.task).toBe("optimistic");
  cache.revertPipeline("p1");
  expect(cache.read().pipelines[0]!.task).toBe("server");
});

function taskRow(id: string, text: string, over: Record<string, unknown> = {}) {
  return {
    id,
    project: "project-a",
    text,
    status: "inbox",
    placement: "unplaced",
    assignments: [],
    createdAt: "2026-09-19T08:27:35.616Z",
    updatedAt: "2026-09-19T08:27:35.616Z",
    ...over,
  };
}

test("a task row pushed with an attention request draws before any scan carries it, and the scan takes it back (#1836)", async () => {
  let rows: unknown[] = [];
  let call = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const cache = createFilesClientCache(async () => {
    const index = call++;
    /* Scan 2 was requested BEFORE the push: it still carries the stale
       corpus, which is exactly the fourteen-second scan the lane lost to. */
    if (index === 1) await gate;
    return new Response(JSON.stringify({ files: [], pipelines: [], tasks: rows }), { headers: { ETag: `"${index}"` } });
  });

  await cache.revalidate();
  expect(cache.read().tasks).toEqual([]);

  const stale = cache.revalidate();
  await Promise.resolve();
  await Promise.resolve();

  /* The lane the scan has not reached yet: its card exists at once. */
  cache.applyTask(taskRow("task-fresh", "A lane just created") as never);
  expect(cache.read().tasks.map((task) => task.id)).toEqual(["task-fresh"]);

  release();
  await stale;
  /* The stale scan must not take the card back off the board… */
  expect(cache.read().tasks.map((task) => task.id)).toEqual(["task-fresh"]);

  /* …and the server's own row replaces the pushed one in place: one card,
     the server's values, no duplicate. */
  rows = [taskRow("task-fresh", "A lane just created", { status: "assigned" })];
  await cache.revalidate();
  expect(cache.read().tasks.map((task) => [task.id, task.status])).toEqual([["task-fresh", "assigned"]]);
});

test("a created-draft echo appears before any scan lists it; a hidden (deleted) echo disappears", async () => {
  const cache = createFilesClientCache(async () =>
    new Response(JSON.stringify({ files: [], pipelines: [] })));
  await cache.revalidate();
  cache.applyPipeline(pipelineRow("fresh", "new draft") as never, true);
  expect(cache.read().pipelines.map((pipeline) => pipeline.id)).toEqual(["fresh"]);
  cache.applyPipeline(pipelineRow("fresh", "new draft", { hiddenAt: "1970" }) as never, true);
  expect(cache.read().pipelines).toEqual([]);
});

test("files revision reads identify the revision and retain ETag revalidation", () => {
  expect(filesRequestHeaders("", undefined)).toBeUndefined();
  expect(filesRequestHeaders('"cached"', 42)).toEqual({
    "If-None-Match": '"cached"',
    "x-llv-files-revision": "42",
  });
});

test("a healthy live stream disables the recurring files poll; every other state restores it", () => {
  expect(filesPollCadence("live")).toBe("live");
  expect(filesPollCadence("reconnecting")).toBe("poll");
  expect(filesPollCadence("degraded")).toBe("poll");
  expect(filesPollCadence("offline")).toBe("poll");
});

test("write-free health updates every scope without changing rows or conditional representations", async () => {
  let state: "ok" | "disk-full" = "ok";
  const cache = createFilesClientCache(async (url, init) => {
    if (url.includes("view=storage-health")) return Response.json({ state, freeBytes: 1024 ** 3, since: state === "disk-full" ? "2026-10-01T00:00:00Z" : null });
    if (new Headers(init?.headers).has("if-none-match")) return new Response(null, { status: 304 });
    return Response.json({ files: [file(url.includes("path=") ? "/pin" : "/global", "Cached")],
      systemHealth: { storage: { incidents: [], writes: { state: "ok", freeBytes: 1024 ** 3, since: null } } } }, { headers: { etag: '"stable"' } });
  });
  try {
    await cache.revalidate();
    await cache.revalidate("/pin");
    const globalRows = cache.readScope().files;
    const pinnedRows = cache.readScope("/pin").files;
    state = "disk-full";
    await cache.revalidateWriteHealth();
    expect(cache.readScope().systemHealth.storage?.writes?.state).toBe("disk-full");
    expect(cache.readScope("/pin").systemHealth.storage?.writes?.state).toBe("disk-full");
    expect(cache.readScope().files).toBe(globalRows);
    expect(cache.readScope("/pin").files).toBe(pinnedRows);
    await cache.revalidate(); // The old healthy body remains authoritative for rows.
    expect(cache.readScope().systemHealth.storage?.writes?.state).toBe("disk-full");
    expect(cache.readScope().files).toEqual(globalRows);
    state = "ok";
    await cache.revalidateWriteHealth();
    expect(cache.readScope("/pin").systemHealth.storage?.writes?.state).toBe("ok");
  } finally { cache.dispose(); }
});

test("health failure and recovery bypass a hung catalog and fence its late health", async () => {
  let state: "ok" | "disk-full" = "ok";
  let release!: (response: Response) => void;
  let catalogCalls = 0;
  const cache = createFilesClientCache(async (url) => {
    if (url.includes("view=storage-health")) return Response.json({ state, freeBytes: 1024 ** 3, since: null });
    if (++catalogCalls === 2) return new Promise<Response>((resolve) => { release = resolve; });
    return Response.json({ files: [file("/warm", "Warm")] });
  });
  try {
    await cache.revalidate();
    const pending = cache.revalidate();
    await Bun.sleep(0);
    state = "disk-full";
    const failure = cache.revalidateWriteHealth();
    expect(await Promise.race([failure.then(() => true), Bun.sleep(100).then(() => false)])).toBe(true);
    expect(cache.read().systemHealth.storage?.writes?.state).toBe("disk-full");
    state = "ok";
    await cache.revalidateWriteHealth();
    release(Response.json({ files: [file("/late", "Late")], systemHealth: { storage: { writes: { state: "disk-full", freeBytes: 0, since: null } } } }));
    await pending;
    expect(cache.read().files[0]?.path).toBe("/late");
    expect(cache.read().systemHealth.storage?.writes?.state).toBe("ok");
  } finally { cache.dispose(); }
});

test.each(["fetch", "body"])("health abort settles even when %s ignores cancellation and permits the next read", async (phase) => {
  let calls = 0;
  let release!: () => void;
  const hung = new Promise<void>((resolve) => { release = resolve; });
  const cache = createFilesClientCache(async () => {
    if (++calls === 1) {
      if (phase === "fetch") await hung;
      else return { ok: true, status: 200, json: async () => { await hung; return { state: "disk-full", freeBytes: 0, since: null }; } } as Response;
      return Response.json({ state: "disk-full", freeBytes: 0, since: null });
    }
    return Response.json({ state: "ok", freeBytes: 1024 ** 3, since: null });
  });
  try {
    const controller = new AbortController();
    const result = cache.revalidateWriteHealth(controller.signal).then(() => true, () => true);
    await Bun.sleep(0);
    controller.abort();
    expect(await Promise.race([result, Bun.sleep(100).then(() => false)])).toBe(true);
    await cache.revalidateWriteHealth();
    release();
    await Bun.sleep(0);
    expect(cache.read().systemHealth.storage?.writes?.state).toBe("ok");
  } finally { release(); cache.dispose(); }
});

test("cache disposal settles a pending health read without a caller signal", async () => {
  let release!: (response: Response) => void;
  let signal: AbortSignal | null | undefined;
  const cache = createFilesClientCache(async (_url, init) => {
    signal = init?.signal;
    return new Promise<Response>((resolve) => { release = resolve; });
  });
  const result = cache.revalidateWriteHealth().then(() => true, () => true);
  cache.dispose();
  expect(signal?.aborted).toBe(true);
  expect(await Promise.race([result, Bun.sleep(100).then(() => false)])).toBe(true);
  release(Response.json({ state: "disk-full", freeBytes: 0, since: null }));
  await Bun.sleep(0);
  expect(cache.read().systemHealth.storage?.writes).toBeUndefined();
});

test("an older health answer cannot replace a newer catalog health", async () => {
  let release!: (response: Response) => void;
  const cache = createFilesClientCache(async (url) => {
    if (url.includes("view=storage-health")) return new Promise<Response>((resolve) => { release = resolve; });
    return Response.json({ files: [], systemHealth: { storage: { writes: { state: "ok", freeBytes: 1024 ** 3, since: null } } } });
  });
  try {
    const health = cache.revalidateWriteHealth();
    await cache.revalidate();
    release(Response.json({ state: "disk-full", freeBytes: 0, since: null }));
    await health;
    expect(cache.read().systemHealth.storage?.writes?.state).toBe("ok");
  } finally { cache.dispose(); }
});

/* Audit B5–B7: an optimistic task write is drawn until it is confirmed or taken back. */
test("an unconfirmed task overlay outlives every scan until it is confirmed or reverted", async () => {
  let rows = [taskRow("task-a", "Stored")];
  const cache = createFilesClientCache(async () => new Response(JSON.stringify({ files: [], pipelines: [], tasks: rows })));
  await cache.revalidate();
  cache.applyTask(taskRow("task-a", "Drawn ahead") as never, false);
  cache.applyTask(taskRow("provisional:request-1", "New card") as never, false);
  await cache.revalidate();
  expect(cache.read().tasks.map((task) => [task.id, task.text])).toEqual([["task-a", "Drawn ahead"], ["provisional:request-1", "New card"]]);
  /* A refusal takes the drawn row back: the stored one shows again. */
  cache.revertTask("task-a");
  cache.revertTask("provisional:request-1");
  expect(cache.read().tasks.map((task) => [task.id, task.text])).toEqual([["task-a", "Stored"]]);
  /* A confirmed echo yields to the next scan that carries the row. */
  cache.applyTask(taskRow("task-a", "Echo") as never, true);
  rows = [taskRow("task-a", "Echo")];
  await cache.revalidate();
  expect(cache.read().tasks.map((task) => task.text)).toEqual(["Echo"]);
});


test.each(["headers", "body"] as const)("a catalog materialization fences a stale queue refusal at %s", async seam => {
  const pipeline = creationPipeline("materialized-before-read");
  const storage = memoryFilesSnapshotStore();
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const cache = createFilesClientCache(async url => {
    if (!url.startsWith("/api/pipelines/")) return Response.json({ files: [], pipelines: [pipeline] }, { headers: { ETag: '"stored"' } });
    if (seam === "headers") { entered(); await held; }
    const response = Response.json({ code: "pipeline_creation_refused", queuedCreation: {
      id: pipeline.id, project: pipeline.project, title: pipeline.task, taskIds: [], queuedAt: pipeline.createdAt,
      state: "refused", reason: "creation_refused",
    } }, { status: 404 });
    if (seam === "body") {
      const json = response.json.bind(response);
      response.json = async () => { entered(); await held; return json(); };
    }
    return response;
  }, { authority: () => ({ owner: "solo", signature: "solo" }), creationStore: () => storage });
  const reservation = cache.reserveCreation()!;
  await reservation.accept(pipeline, pipeline.createdAt); reservation.release();
  const read = cache.reconcileCreations();
  await started;
  await cache.revalidate();
  resume(); await read;
  expect(cache.creationCards()).toEqual([]);
  expect(cache.read().pipelines.map(row => row.id)).toEqual([pipeline.id]);
  cache.dispose();
});

test("a same-member scope change hides receipts until fresh authorized readback, then permits regrant", async () => {
  const pipeline = creationPipeline("scope-change");
  const storage = memoryFilesSnapshotStore();
  let signature = "member-a:allowed", status = 404;
  const cache = createFilesClientCache(async () => Response.json({ code: "pipeline_queued", queuedCreation: {
    id: pipeline.id, project: pipeline.project, title: pipeline.task, taskIds: [], queuedAt: pipeline.createdAt,
    state: "queued", reason: "store_unavailable",
  } }, { status }), { authority: () => ({ owner: "member-a", signature }), creationStore: () => storage });
  const reservation = cache.reserveCreation()!;
  await reservation.accept(pipeline, pipeline.createdAt); reservation.release();
  const task: import("@/lib/tasks/types").BoardTask = { id: "protected-overlay", project: pipeline.project,
    text: "Protected task", status: "inbox", placement: "unplaced", assignments: [], createdAt: pipeline.createdAt, updatedAt: pipeline.createdAt };
  cache.applyTask(task, false);
  expect(cache.readScope().tasks).toEqual([task]);
  signature = "member-a:changed";
  cache.refreshCreationAuthority();
  expect(cache.readScope().tasks).toEqual([]);
  expect(cache.creationCards()).toEqual([{ id: pipeline.id, status: "restoring" }]);
  status = 403;
  await cache.reconcileCreations();
  expect(cache.creationCards()).toEqual([{ id: "", status: "revoked" }]);
  signature = "member-a:regranted"; status = 404;
  const fresh = cache.reserveCreation()!;
  expect(fresh.current()).toBe(true);
  await fresh.accept(creationPipeline("fresh-after-regrant"), pipeline.createdAt); fresh.release();
  expect(cache.creationCards().some(card => card.id === "fresh-after-regrant")).toBe(true);
  cache.dispose();
});


test("repeated cross-document restoration keeps memory bounded without evicting accepted IDs", () => {
  const cache = createFilesClientCache(async () => Response.json({}), {
    authority: () => ({ owner: "solo", signature: "solo" }), creationStore: () => memoryFilesSnapshotStore(),
  });
  const entries = Array.from({ length: 8 }, (_, index) => ({ id: `original-${index}` }));
  cache.restoreCreations({ owner: "solo", entries });
  for (let round = 0; round < 4; round++) cache.restoreCreations({ owner: "solo", entries: [{ id: `later-${round}` }] });
  expect(cache.creationCards().map(card => card.id)).toEqual(entries.map(entry => entry.id));
  expect(cache.reserveCreation()).toBeNull();
  cache.dispose();
});


test("conditional and pinned catalogs retain an accepted ID; missing readback remains unresolved", async () => {
  const pipeline = creationPipeline("conditional-accepted");
  const storage = memoryFilesSnapshotStore();
  let catalogReads = 0;
  const cache = createFilesClientCache(async url => {
    if (url.startsWith("/api/pipelines/")) return Response.json({ error: "not found" }, { status: 404 });
    catalogReads++;
    return catalogReads === 2 ? new Response(null, { status: 304 })
      : Response.json({ files: [], pipelines: [] }, { headers: { ETag: '"conditional"' } });
  }, { authority: () => ({ owner: "solo", signature: "solo" }), creationStore: () => storage });
  const reservation = cache.reserveCreation()!;
  await reservation.accept(pipeline, pipeline.createdAt); reservation.release();
  await cache.revalidate(); await cache.revalidate(); await cache.revalidate("/fixture/pin.jsonl");
  expect(cache.creationCards().map(card => card.id)).toEqual([pipeline.id]);
  await cache.reconcileCreations();
  expect(cache.creationCards()[0]).toMatchObject({ id: pipeline.id, status: "unavailable" });
  expect((await storage.read())?.creations?.entries).toEqual([{ id: pipeline.id }]);
  cache.dispose();
});

test.each(["headers", "body"] as const)("the creation deadline settles a hung %s read even when abort is ignored", async seam => {
  const pipeline = creationPipeline("deadline-accepted");
  let resume!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { resume = resolve; });
  const cache = createFilesClientCache(async () => {
    if (seam === "headers") { entered(); await held; }
    const response = Response.json({ pipeline });
    if (seam === "body") {
      const json = response.json.bind(response);
      response.json = async () => { entered(); await held; return json(); };
    }
    return response;
  }, { authority: () => ({ owner: "solo", signature: "solo" }), creationStore: () => memoryFilesSnapshotStore() });
  const reservation = cache.reserveCreation()!;
  await reservation.accept(pipeline, pipeline.createdAt); reservation.release();
  const original = globalThis.setTimeout;
  let expire!: () => void;
  globalThis.setTimeout = new Proxy(original, { apply(target, receiver, args) {
    if (args[1] === 5000) expire = () => Reflect.apply(args[0], undefined, args.slice(2));
    return Reflect.apply(target, receiver, args);
  } });
  try {
    const read = cache.reconcileCreations();
    expect(cache.reconcileCreations()).toBe(read);
    await started;
    expire(); await read;
    expect(cache.creationCards()[0]?.status).toBe("unavailable");
    resume(); await Promise.resolve(); await Promise.resolve();
    expect(cache.readScope().pipelines).toEqual([]);
  } finally { resume(); globalThis.setTimeout = original; cache.dispose(); }
});

test("a stalled snapshot transaction never accumulates persistence retries", async () => {
  const pipeline = creationPipeline("stalled-persistence");
  const store = memoryFilesSnapshotStore();
  const update = store.updateCreations!;
  let release!: () => void, started!: () => void, expire!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  let writes = 0;
  store.updateCreations = async (...args) => { writes++; started(); await held; return update(...args); };
  const cache = createFilesClientCache(async () => Response.json({ code: "pipeline_queued", queuedCreation: {
    id: pipeline.id, project: pipeline.project, title: pipeline.task, taskIds: [], queuedAt: pipeline.createdAt,
    state: "queued", reason: "store_unavailable",
  } }, { status: 404 }), { authority: () => ({ owner: "solo", signature: "solo" }), creationStore: () => store });
  const original = globalThis.setTimeout;
  globalThis.setTimeout = new Proxy(original, { apply(target, receiver, args) {
    if (args[1] === 1500) expire = () => Reflect.apply(args[0], undefined, args.slice(2));
    return Reflect.apply(target, receiver, args);
  } });
  try {
    const reservation = cache.reserveCreation()!;
    const accepted = reservation.accept(pipeline, pipeline.createdAt);
    await entered; expire();
    expect(await accepted).toBe(false); reservation.release();
    for (let index = 0; index < 20; index++) await cache.reconcileCreations();
    expect(writes).toBe(1);
    expect(cache.creationCards()[0]?.recoveryUnavailable).toBe(true);
    release();
    await held; await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    await cache.reconcileCreations();
    expect(writes).toBeLessThanOrEqual(2);
    expect(cache.creationCards()[0]?.id).toBe(pipeline.id);
  } finally { release(); globalThis.setTimeout = original; cache.dispose(); }
});

/* Card open on the board summary (docs/design/board-cold-load-summary.md):
   the full record of an opened card stands in for its summary row exactly
   while both carry the same revision. */
function summaryTask(id: string, revision: string, extra: Record<string, unknown> = {}) {
  return { id, project: "project-a", status: "done", text: `Task ${id}`, placement: "unplaced", assignments: [],
    createdAt: "2030-01-01T00:00:00Z", updatedAt: "2030-01-01T00:00:00Z", revision, omitted: { details: true }, ...extra };
}
function summaryLane(id: string, boardRevision: string) {
  return { ...creationPipeline(id), project: "project-a", stateDetail: "Projected detail", boardRevision, omitted: { texts: true } };
}

function summaryCache(bodies: { summary: () => unknown; tasks?: (url: string) => Response | Promise<Response>; pipeline?: (url: string) => Response | Promise<Response> }, authority?: () => { owner: string; signature: string } | null) {
  const requests: string[] = [];
  let etag = 0;
  const cache = createFilesClientCache(async (url) => {
    requests.push(url);
    if (url.startsWith("/api/tasks")) return bodies.tasks!(url);
    if (url.startsWith("/api/pipelines/")) return bodies.pipeline!(url);
    return Response.json(bodies.summary(), { headers: { ETag: `"summary-${++etag}"` } });
  }, authority ? { authority } : {});
  return { cache, requests };
}

test("changed workspace access fences full records at catalog headers even when revisions stand", async () => {
  const before = filesAuthorityStamp("member-a", "before");
  const after = filesAuthorityStamp("member-a", "after");
  const summary = { files: [], tasks: [summaryTask("task-1", "task-v1:r1")], pipelines: [summaryLane("lane-1", "rev-1")],
    flows: [], workflows: [], readProjection: "board-summary" };
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  let finish!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => { controller.enqueue(new TextEncoder().encode(JSON.stringify(summary))); controller.close(); };
    },
  });
  let received!: () => void;
  const headers = new Promise<void>(resolve => { received = resolve; });
  const lane = (spec: string) => Response.json({ pipeline: { ...creationPipeline("lane-1"), spec }, revision: "rev-1" });
  let changed = false;
  const cache = createFilesClientCache(async url => {
    if (url.startsWith("/api/tasks")) return Response.json({ tasks: [summaryTask("task-1", "task-v1:r1", { omitted: undefined, details: "Earlier detail" })] });
    if (url.startsWith("/api/pipelines/")) return changed ? lane("Current detail") : pending;
    if (changed) return new Response(body, { headers: { [FILES_AUTHORITY_HEADER]: after } });
    return Response.json(summary, { headers: { [FILES_AUTHORITY_HEADER]: before } });
  }, { served: stamp => { if (stamp === after) received(); } });
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("task-1")).toBe(true);
    await cache.revalidate();
    expect(cache.read().tasks[0]?.details).toBe("Earlier detail");
    const late = cache.readPipelineRecord("lane-1");
    changed = true;
    const refreshing = cache.revalidate();
    await headers;
    expect(cache.read().tasks).toEqual([]);
    finish();
    await refreshing;
    expect(cache.read().tasks[0]?.omitted).toEqual({ details: true });
    expect(await cache.readPipelineRecord("lane-1")).toBe(true);
    release(lane("Earlier detail"));
    expect(await late).toBe(false);
    expect(cache.read().pipelines[0]?.spec).toBe("Current detail");
  } finally { cache.dispose(); }
});

test("a full task record replaces its summary row only while the revisions match, and keeps the summary's derivations", async () => {
  let rows = [summaryTask("task-1", "task-v1:r1")];
  const full = { ...summaryTask("task-1", "task-v1:r1", { project: "stored-project", status: "assigned", details: "Agent context" }) } as Record<string, unknown>;
  delete full.omitted;
  const { cache, requests } = summaryCache({
    summary: () => ({ files: [], tasks: rows, pipelines: [], flows: [], workflows: [], readProjection: "board-summary" }),
    tasks: () => Response.json({ tasks: [full] }),
  });
  try {
    await cache.revalidate();
    expect(cache.read().tasks[0]!.details).toBeUndefined();
    expect(await cache.readTaskRecord("task-1")).toBe(true);
    expect(requests).toContain("/api/tasks?id=task-1");
    const shown = cache.read().tasks[0]!;
    expect(shown.details).toBe("Agent context");
    expect(shown.omitted).toBeUndefined();
    // The summary decided the project (catalog remap) and the status (finished work).
    expect(shown.project).toBe("project-a");
    expect(shown.status).toBe("done");
    // A publish that changes no task keeps the composed rows, so the board does not re-derive.
    const published: unknown[] = [];
    const stop = cache.subscribe((data) => published.push(data.tasks));
    cache.applySpawnedConversation({ path: "spawn:launch-one", project: "project-a" } as never);
    cache.applySpawnedConversation({ path: "spawn:launch-two", project: "project-a" } as never);
    stop();
    expect(published.length).toBeGreaterThanOrEqual(2);
    expect(published.at(-1)).toBe(published.at(-2));
    // A newer summary row displaces the full record until it is read again.
    rows = [summaryTask("task-1", "task-v1:r2")];
    await cache.revalidate();
    expect(cache.read().tasks[0]!.details).toBeUndefined();
    expect(cache.read().tasks[0]!.omitted).toEqual({ details: true });
  } finally { cache.dispose(); }
});

test("a full lane record replaces its summary row while its revision matches the summary's board revision", async () => {
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: [], pipelines: [summaryLane("lane-1", "rev-1")], flows: [], workflows: [], readProjection: "board-summary" }),
    pipeline: () => Response.json({ ok: true, pipeline: { ...creationPipeline("lane-1"), project: "stored-project", spec: "Full specification" }, revision: "rev-1" }),
  });
  try {
    await cache.revalidate();
    expect(await cache.readPipelineRecord("lane-1")).toBe(true);
    const shown = cache.read().pipelines[0]!;
    expect(shown.spec).toBe("Full specification");
    expect(shown.omitted).toBeUndefined();
    expect(shown.boardRevision).toBeUndefined();
    expect(shown.project).toBe("project-a");
    expect(shown.stateDetail).toBe("Projected detail");
  } finally { cache.dispose(); }
  const stale = summaryCache({
    summary: () => ({ files: [], tasks: [], pipelines: [summaryLane("lane-1", "rev-2")], flows: [], workflows: [], readProjection: "board-summary" }),
    pipeline: () => Response.json({ ok: true, pipeline: { ...creationPipeline("lane-1"), spec: "Older full record" }, revision: "rev-1" }),
  });
  try {
    await stale.cache.revalidate();
    // Another revision than the row's: answered, never drawn, and no failed read.
    expect(await stale.cache.readPipelineRecord("lane-1")).toBe("overtaken");
    expect(stale.cache.read().pipelines[0]!.spec).toBeUndefined();
    expect(stale.cache.read().pipelines[0]!.omitted).toEqual({ texts: true });
  } finally { stale.cache.dispose(); }
});

test("the left-out tasks a lane's conversations link stay on its row through the full lane record and through a write's echo", async () => {
  let linked: Record<string, string[]> | undefined = { "project-a": ["older-1"] };
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: [], flows: [], workflows: [], readProjection: "board-summary",
      pipelines: [{ ...summaryLane("lane-1", "rev-1"), ...(linked ? { boardLinkedTaskIds: linked } : {}) }] }),
    pipeline: () => Response.json({ ok: true, pipeline: { ...creationPipeline("lane-1"), spec: "Full specification" }, revision: "rev-1" }),
  });
  try {
    await cache.revalidate();
    expect(await cache.readPipelineRecord("lane-1")).toBe(true);
    // The stored lane carries no such list: only the summary names those tasks.
    expect(cache.read().pipelines[0]).toMatchObject({ spec: "Full specification", boardLinkedTaskIds: { "project-a": ["older-1"] } });
    // A write's echo is the stored lane too, and stands in for the row until a later scan.
    cache.applyPipeline({ ...creationPipeline("lane-1"), project: "project-a", task: "Renamed lane" } as never, true);
    expect(cache.read().pipelines[0]).toMatchObject({ task: "Renamed lane", boardLinkedTaskIds: { "project-a": ["older-1"] } });
    // The summary's next list replaces the one the echo was given.
    linked = { "project-a": ["older-2"] };
    await cache.revalidate();
    expect(cache.read().pipelines[0]!.boardLinkedTaskIds).toEqual({ "project-a": ["older-2"] });
  } finally { cache.dispose(); }
});

test("a slow detail read cannot hold up a newer revision or replace its contents", async () => {
  let revision = "r1";
  let finish!: (response: Response) => void;
  const answer = (version: string) => Response.json({
    tasks: [summaryTask("item", version, { omitted: undefined, details: version })],
  });
  const { cache, requests } = summaryCache({
    summary: () => ({ files: [], tasks: [summaryTask("item", revision)], pipelines: [], flows: [], workflows: [] }),
    tasks: () => revision === "r1" ? new Promise(resolve => { finish = resolve; }) : answer(revision),
  });
  try {
    await cache.revalidate();
    const old = cache.readTaskRecord("item");
    revision = "r2";
    await cache.revalidate();
    const current = cache.readTaskRecord("item");
    expect(current).not.toBe(old);
    expect(await current).toBe(true);
    finish(answer("r1"));
    expect(await old).toBe("overtaken");
    expect(cache.read().tasks[0]?.details).toBe("r2");
    expect(requests.filter(url => url.startsWith("/api/tasks"))).toHaveLength(2);
  } finally { finish(answer("r1")); cache.dispose(); }
});

test("a detail reply for another revision leaves the row partial and is reported as overtaken, never as a failed read", async () => {
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: [summaryTask("item", "r2")], pipelines: [], flows: [], workflows: [] }),
    tasks: () => Response.json({ tasks: [summaryTask("item", "r1", { omitted: undefined, details: "obsolete" })] }),
  });
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("item")).toBe("overtaken");
    expect(cache.read().tasks[0]?.details).toBeUndefined();
    expect(cache.read().tasks[0]?.omitted).toEqual({ details: true });
  } finally { cache.dispose(); }
});

test("a full record newer than its catalog row waits for the catalog: nothing is drawn over the older row, and the row's own revision reads it", async () => {
  let catalog = "r1";
  let stored = "r2";
  const { cache, requests } = summaryCache({
    summary: () => ({ files: [], tasks: [summaryTask("item", `task-v1:${catalog}`)], pipelines: [summaryLane("lane", `lane-${catalog}`)], flows: [], workflows: [] }),
    tasks: () => Response.json({ tasks: [summaryTask("item", `task-v1:${stored}`, { omitted: undefined, details: `Details ${stored}` })] }),
    pipeline: () => Response.json({ revision: `lane-${stored}`, pipeline: { ...creationPipeline("lane"), project: "project-a", spec: `Spec ${stored}` } }),
  });
  const reads = (prefix: string) => requests.filter(url => url.startsWith(prefix)).length;
  try {
    await cache.revalidate();
    // The task and the lane changed after this catalog was built.
    expect(await cache.readTaskRecord("item")).toBe("overtaken");
    expect(await cache.readPipelineRecord("lane")).toBe("overtaken");
    expect(cache.read().tasks[0]).toMatchObject({ revision: "task-v1:r1", omitted: { details: true } });
    expect(cache.read().tasks[0]?.details).toBeUndefined();
    expect(cache.read().pipelines[0]).toMatchObject({ boardRevision: "lane-r1", omitted: { texts: true } });
    // Retry under the same row answers the same, and still draws nothing.
    expect(await cache.readTaskRecord("item", true)).toBe("overtaken");
    expect(await cache.readPipelineRecord("lane", true)).toBe("overtaken");
    expect(cache.read().tasks[0]?.details).toBeUndefined();
    // The catalog carries the newer rows: the same reads are accepted.
    catalog = "r2";
    await cache.revalidate();
    expect(await cache.readTaskRecord("item")).toBe(true);
    expect(await cache.readPipelineRecord("lane")).toBe(true);
    expect(cache.read().tasks[0]).toMatchObject({ revision: "task-v1:r2", details: "Details r2" });
    expect(cache.read().tasks[0]?.omitted).toBeUndefined();
    expect(cache.read().pipelines[0]).toMatchObject({ spec: "Spec r2" });
    expect(cache.read().pipelines[0]?.omitted).toBeUndefined();
    expect([reads("/api/tasks"), reads("/api/pipelines/")]).toEqual([3, 3]);
    // A record that changed again is overtaken again; the drawn one is displaced only by its own row.
    stored = "r3";
    catalog = "r3";
    await cache.revalidate();
    stored = "r4";
    expect(await cache.readTaskRecord("item")).toBe("overtaken");
    expect(cache.read().tasks[0]).toMatchObject({ revision: "task-v1:r3", omitted: { details: true } });
  } finally { cache.dispose(); }
});

test("a refused, malformed or foreign full answer stays a failed read beside the overtaken one", async () => {
  let task: () => Response = () => new Response(null, { status: 403 });
  let lane: () => Response = () => new Response(null, { status: 403 });
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: [summaryTask("item", "task-v1:r1")], pipelines: [summaryLane("lane", "lane-r1")], flows: [], workflows: [] }),
    tasks: () => task(),
    pipeline: () => lane(),
  });
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("item")).toBe(false);
    expect(await cache.readPipelineRecord("lane")).toBe(false);
    // A summary row in place of the full record, a record with no revision, another record's answer.
    task = () => Response.json({ tasks: [summaryTask("item", "task-v1:r2")] });
    expect(await cache.readTaskRecord("item", true)).toBe(false);
    task = () => Response.json({ tasks: [summaryTask("item", undefined as never, { omitted: undefined, details: "No revision" })] });
    expect(await cache.readTaskRecord("item", true)).toBe(false);
    task = () => Response.json({ tasks: [summaryTask("other", "task-v1:r2", { omitted: undefined, details: "Another task" })] });
    expect(await cache.readTaskRecord("item", true)).toBe(false);
    lane = () => Response.json({ revision: "lane-r2", pipeline: { ...creationPipeline("other"), project: "project-a" } });
    expect(await cache.readPipelineRecord("lane", true)).toBe(false);
    lane = () => Response.json({ pipeline: { ...creationPipeline("lane"), project: "project-a" } });
    expect(await cache.readPipelineRecord("lane", true)).toBe(false);
    lane = () => Response.json({ revision: "lane-r2", pipeline: summaryLane("lane", "lane-r2") });
    expect(await cache.readPipelineRecord("lane", true)).toBe(false);
    expect(cache.read().tasks[0]?.omitted).toEqual({ details: true });
    expect(cache.read().pipelines[0]?.omitted).toEqual({ texts: true });
  } finally { cache.dispose(); }
});

test("a failed or refused full read leaves the summary row and says so", async () => {
  let answer: () => Response = () => new Response("unavailable", { status: 503 });
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: [summaryTask("task-1", "task-v1:r1")], pipelines: [], flows: [], workflows: [] }),
    tasks: () => answer(),
  });
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("task-1")).toBe(false);
    answer = () => { throw new Error("offline"); };
    expect(await cache.readTaskRecord("task-1")).toBe(false);
    expect(await cache.readTaskRecord("absent")).toBe(false);
    answer = () => Response.json({ tasks: [] });
    expect(await cache.readTaskRecord("absent")).toBe("missing");
    expect(await cache.readTaskRecord("task-1")).toBe(false);
    expect(cache.read().tasks[0]!.omitted).toEqual({ details: true });
  } finally { cache.dispose(); }
});

test("a task the summary left out is carried for this document once read, and one read runs per record at a time", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  const older = summaryTask("older", "task-v1:old", { details: "Old details" }) as Record<string, unknown>;
  delete older.omitted;
  let carried = false;
  const boardWindow = { retainedAt: "2030-01-02T00:00:00Z", textClip: 600, omitted: { "project-a": { tasks: 120, set: "00000000000000a1" }, "project-b": { tasks: 7, set: "00000000000000b1" } } };
  const { cache } = summaryCache({
    summary: () => ({ files: [], boardWindow, tasks: [summaryTask("task-1", "task-v1:r1"), ...(carried ? [older] : [])], pipelines: [], flows: [], workflows: [] }),
    tasks: () => { reads++; return Response.json({ tasks: [older] }); },
  });
  try {
    await cache.revalidate();
    const first = cache.readTaskRecord("older");
    const second = cache.readTaskRecord("older");
    expect(second).toBe(first);
    release();
    await gate;
    expect(await first).toBe(true);
    expect(reads).toBe(1);
    expect(cache.read().tasks.map(task => task.id)).toEqual(["task-1", "older"]);
    const adjusted = cache.readBoardWindow();
    expect(adjusted?.omitted).toEqual({ "project-a": { tasks: 119, set: "00000000000000a1" }, "project-b": { tasks: 7, set: "00000000000000b1" } });
    expect(cache.readBoardWindow()).toBe(adjusted);
    expect(cache.read().boardWindow).toEqual(boardWindow);
    // A new catalog naming the same omitted set authorizes ID-only work again by one check; the open record stays meanwhile.
    await cache.revalidate();
    expect(cache.read().tasks.map(task => task.id)).toEqual(["task-1", "older"]);
    for (let turn = 0; turn < 8; turn++) await Promise.resolve();
    expect(reads).toBe(2);
    expect(cache.read().tasks.map(task => task.id)).toEqual(["task-1", "older"]);
    expect(cache.readBoardWindow()?.omitted["project-a"]?.tasks).toBe(119);
    carried = true;
    await cache.revalidate();
    expect(cache.readBoardWindow()).toEqual(boardWindow);
  } finally { cache.dispose(); }
});

test("Show counts a paged task once through overlay rollback, confirmation and a direct read", async () => {
  const boardWindow = { retainedAt: "2030-01-02T00:00:00Z", textClip: 600, omitted: { "project-a": { tasks: 120, set: "00000000000000a1" } } };
  const older: import("@/lib/tasks/types").BoardTask = {
    ...summaryTask("paged", "task-v1:paged"), status: "done", placement: "unplaced", omitted: undefined,
  };
  const { cache } = summaryCache({
    summary: () => ({ files: [], boardWindow, tasks: [], pipelines: [], flows: [], workflows: [] }),
    tasks: () => Response.json({ tasks: [older] }),
  });
  const check = (present: boolean) => {
    expect(cache.read().tasks.map(row => row.id)).toEqual(present ? [older.id] : []);
    expect(cache.readBoardWindow()?.omitted["project-a"]?.tasks).toBe(present ? 119 : 120);
    expect(cache.read().boardWindow).toEqual(boardWindow);
  };
  try {
    await cache.revalidate();
    check(false);
    cache.applyTask(older, false);
    check(true);
    cache.revertTask(older.id);
    check(false);
    cache.applyTask(older);
    check(true);
    await cache.revalidate();
    check(false);
    expect(await cache.readTaskRecord(older.id)).toBe(true);
    cache.applyTask(older);
    check(true);
    // The opened record carries the confirmed row on; it still counts once.
    await cache.revalidate();
    check(true);
  } finally { cache.dispose(); }
});

test("the hydrated map holds 32 records of each kind and drops the least recently read", async () => {
  const ids = Array.from({ length: 34 }, (_, index) => `task-${index}`);
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: ids.map(id => summaryTask(id, `task-v1:${id}`)), pipelines: [], flows: [], workflows: [] }),
    tasks: (url) => {
      const id = new URL(url, "http://localhost").searchParams.get("id")!;
      const row = summaryTask(id, `task-v1:${id}`, { details: `Details ${id}` }) as Record<string, unknown>;
      delete row.omitted;
      return Response.json({ tasks: [row] });
    },
  });
  try {
    await cache.revalidate();
    for (const id of ids) expect(await cache.readTaskRecord(id)).toBe(true);
    const hydrated = cache.read().tasks.filter(task => task.details).map(task => task.id);
    expect(hydrated).toEqual(ids.slice(2));
  } finally { cache.dispose(); }
});

test("a sign-in change clears hydrated records and drops a full read answered after it", async () => {
  let owner: { owner: string; signature: string } | null = { owner: "member-a", signature: "a" };
  let deliver!: (response: Response) => void;
  const full = summaryTask("task-1", "task-v1:r1", { details: "Member A's context" }) as Record<string, unknown>;
  delete full.omitted;
  let reads = 0;
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: [summaryTask("task-1", "task-v1:r1")], pipelines: [], flows: [], workflows: [] }),
    tasks: () => {
      reads++;
      if (reads === 1) return Response.json({ tasks: [full] });
      if (reads === 2) return new Promise<Response>(resolve => { deliver = resolve; });
      return Response.json({ tasks: [{ ...full, details: "Member C's context" }] });
    },
  }, () => owner);
  try {
    cache.refreshCreationAuthority();
    await cache.revalidate();
    expect(await cache.readTaskRecord("task-1")).toBe(true);
    expect(cache.read().tasks[0]?.details).toBe("Member A's context");
    owner = { owner: "member-b", signature: "b" };
    cache.refreshCreationAuthority();
    expect(cache.read().tasks).toEqual([]);
    await cache.revalidate();
    expect(cache.read().tasks[0]!.details).toBeUndefined();
    const late = cache.readTaskRecord("task-1");
    owner = { owner: "member-c", signature: "c" };
    cache.refreshCreationAuthority();
    await cache.revalidate();
    const current = cache.readTaskRecord("task-1");
    expect(current).not.toBe(late);
    expect(await current).toBe(true);
    deliver(Response.json({ tasks: [full] }));
    expect(await late).toBe(false);
    expect(cache.read().tasks[0]?.details).toBe("Member C's context");
  } finally { cache.dispose(); }
});

test("the board window is normalized beside the summary and a malformed one omits nothing", async () => {
  let window: unknown = { retainedAt: "2030-01-01T00:00:00.000Z", textClip: 600, omitted: { "project-a": { tasks: 3 }, broken: { tasks: -1 } } };
  const { cache } = summaryCache({ summary: () => ({ files: [], tasks: [], pipelines: [], flows: [], workflows: [], boardWindow: window }) });
  try {
    await cache.revalidate();
    expect(cache.read().boardWindow).toEqual({ retainedAt: "2030-01-01T00:00:00.000Z", textClip: 600, omitted: { "project-a": { tasks: 3 } } });
    window = { retainedAt: "never", textClip: 600, omitted: {} };
    await cache.revalidate();
    expect(cache.read().boardWindow).toBeUndefined();
  } finally { cache.dispose(); }
});

test("an omitted task follows the catalog project and expires on replacement, deletion and revoked scope", async () => {
  let allowed = true;
  const full = (revision: string) => ({ ...summaryTask("old", revision), omitted: undefined, details: revision, project: "source" });
  let response = () => Promise.resolve(Response.json({ tasks: [full("v1")] }));
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: [], pipelines: [], projectAliases: { source: "target" },
      boardWindow: { retainedAt: "2030-02-01T00:00:00Z", textClip: 600, omitted: allowed ? { target: { tasks: 1 } } : {} } }),
    tasks: () => response(),
  });
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("old")).toBe(true);
    expect(cache.read().tasks[0]?.project).toBe("target");
    expect(cache.readBoardWindow()?.omitted.target?.tasks).toBe(0);
    response = async () => Response.json({ tasks: [full("v2")] });
    cache.applyTask({ ...full("v2"), project: "target" } as BoardTask);
    await cache.revalidate();
    await settled();
    expect(cache.read().tasks).toMatchObject([{ revision: "v2", project: "target" }]);
    response = async () => Response.json({ tasks: [] });
    await cache.revalidate();
    await settled();
    expect(cache.read().tasks).toEqual([]);
    expect(await cache.readTaskRecord("old")).toBe("missing");
    let release!: (answer: Response) => void;
    response = () => new Promise(resolve => { release = resolve; });
    const pending = cache.readTaskRecord("old");
    allowed = false;
    await cache.revalidate();
    release(Response.json({ tasks: [full("v1")] }));
    // Its project left the catalog while the read was out: nothing to show.
    // The server still answers the task, so this is told apart from its answer
    // that the id is no task: a caller that would try another id next must not.
    expect(await pending).toBe("withheld");
    response = async () => Response.json({ tasks: [full("v2")] });
    expect(await cache.readTaskRecord("old")).toBe("withheld");
    expect(cache.read().tasks).toEqual([]);
    // No task by that id any more: the server's own answer.
    response = async () => Response.json({ tasks: [] });
    expect(await cache.readTaskRecord("old")).toBe("missing");
  } finally { cache.dispose(); }
});

test("opening a task keeps reconciled and appended assignments in their projected positions", async () => {
  const assignment = (conversationId: string, state: TaskAssignment["state"] = "linked"): TaskAssignment => ({
    conversationId, state, path: null, panePid: null, error: null, at: "2030-01-01T00:00:00Z",
  });
  const projected = [assignment("successor"), assignment("handoff", "handoff")];
  const history = assignment("history");
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: [summaryTask("task", "r", { assignments: projected,
      omitted: { details: true, assignments: 1, positions: [0, 2] } })] }),
    tasks: () => Response.json({ tasks: [summaryTask("task", "r", { omitted: undefined, details: "Body",
      assignments: [assignment("retired"), history] })] }),
  });
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("task")).toBe(true);
    expect(cache.read().tasks[0]?.assignments).toEqual([projected[0], history, projected[1]]);
  } finally { cache.dispose(); }
});

test("33 lane reads settle at capacity, retain routing and restore attempt content by identity", async () => {
  const lanes = Array.from({ length: 33 }, (_, index) => ({
    ...summaryLane("lane-" + index, "r"), restored: true, attentionRoute: { owner: "seat" },
    runs: [{ stageId: "build", attempts: [{ n: 2, agentPath: "current" }] }],
  }));
  const { cache, requests } = summaryCache({
    summary: () => ({ files: [], pipelines: lanes }),
    pipeline: url => Response.json({ revision: "r", pipeline: {
      ...creationPipeline(url.split("/").at(-1)!), runs: [{ stageId: "build", attempts: [{ n: 2, agentPath: "old", output: "Body" }] }],
    } }),
  });
  try {
    await cache.revalidate();
    await Promise.all(lanes.map(lane => cache.readPipelineRecord(lane.id)));
    const partial = cache.read().pipelines.filter(row => row.omitted);
    expect(partial).toHaveLength(1);
    expect(await cache.readPipelineRecord(partial[0]!.id)).toBe(false);
    expect(requests.filter(url => url.startsWith("/api/pipelines/"))).toHaveLength(33);
    expect(await cache.readPipelineRecord(partial[0]!.id, true)).toBe(true);
    expect(cache.read().pipelines.find(row => row.id === partial[0]!.id)).toMatchObject({
      restored: true, attentionRoute: { owner: "seat" },
      runs: [{ stageId: "build", attempts: [{ n: 2, agentPath: "current", output: "Body" }] }],
    });
  } finally { cache.dispose(); }
});

test("a full read of a carried task or lane that is never answered fails at the shared deadline and Retry sends a new request", async () => {
  /* The read deadline, fired by hand. */
  const originalSetTimeout = globalThis.setTimeout;
  const deadlines: Array<() => void> = [];
  globalThis.setTimeout = ((run: () => void, ms?: number) => {
    if (ms === TASK_READ_TIMEOUT_MS) { deadlines.push(run); return 0 as unknown as ReturnType<typeof setTimeout>; }
    return originalSetTimeout(run, ms);
  }) as typeof setTimeout;
  const full = { ...summaryTask("task", "task-v1:r1", { details: "Body" }), omitted: undefined };
  const signals: Record<string, AbortSignal[]> = { task: [], lane: [] };
  let answers = false;
  const cache = createFilesClientCache(async (url, init) => {
    if (url.startsWith("/api/files")) return Response.json({ files: [], tasks: [summaryTask("task", "task-v1:r1")], pipelines: [summaryLane("lane", "lane-r1")] }, { headers: { ETag: '"board"' } });
    const kind = url.startsWith("/api/tasks") ? "task" : "lane";
    signals[kind]!.push(init!.signal!);
    if (!answers) {
      // Headers for the lane, then a body that never ends; nothing at all for the task.
      if (kind === "lane") return new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "application/json" } });
      return new Promise<Response>(() => {});
    }
    return kind === "task" ? Response.json({ tasks: [full] }) : Response.json({ revision: "lane-r1", pipeline: creationPipeline("lane") });
  });
  try {
    await cache.revalidate();
    const settledReads = { task: null as unknown, lane: null as unknown };
    const task = cache.readTaskRecord("task");
    const lane = cache.readPipelineRecord("lane");
    void task.then(ok => { settledReads.task = ok; });
    void lane.then(ok => { settledReads.lane = ok; });
    await settled();
    // A second opening of the same record joins the read in flight.
    expect(cache.readTaskRecord("task")).toBe(task);
    expect(cache.readPipelineRecord("lane")).toBe(lane);
    expect(settledReads).toEqual({ task: null, lane: null });
    expect(deadlines).toHaveLength(2);
    expect([signals.task!.length, signals.lane!.length]).toEqual([1, 1]);
    expect([signals.task![0]!.aborted, signals.lane![0]!.aborted]).toEqual([false, false]);
    for (const fire of deadlines.splice(0)) fire();
    expect(await task).toBe(false);
    expect(await lane).toBe(false);
    expect([signals.task![0]!.aborted, signals.lane![0]!.aborted]).toEqual([true, true]);
    expect(cache.read().tasks[0]?.omitted).toEqual({ details: true });
    expect(cache.read().pipelines[0]?.omitted).toEqual({ texts: true });
    // Retry is a new request, and its answer is shown.
    answers = true;
    expect(await cache.readTaskRecord("task", true)).toBe(true);
    expect(await cache.readPipelineRecord("lane", true)).toBe(true);
    expect([signals.task!.length, signals.lane!.length]).toEqual([2, 2]);
    expect(cache.read().tasks[0]?.details).toBe("Body");
    expect(cache.read().pipelines[0]?.omitted).toBeUndefined();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    cache.dispose();
  }
});

/** Let every read already answered run its course. */
const settled = async () => { for (let turn = 0; turn < 40; turn++) await Promise.resolve(); };

/* An older task opened by id has no catalog row (docs/design/board-cold-load-summary.md). */
const OLD_LINKS = { links: [{ key: "owner/repo#7", kind: "issue", repository: "owner/repo", number: 7, url: "https://example.test/7", source: "manual", via: ["manual"], state: null, checkedAt: null }], noPr: false };
function olderBoard(unrelated: () => string) {
  const old = { ...summaryTask("old", "task-v1:old", { details: "Body" }), omitted: undefined };
  const state = { set: "0000000000000001", answer: (): Promise<Response> => Promise.resolve(Response.json({ tasks: [old], workLinks: { old: OLD_LINKS } })) };
  const { cache, requests } = summaryCache({
    summary: () => ({ files: [], tasks: [], pipelines: [], flows: [], workflows: [], projectDisplayNames: { unrelated: unrelated() },
      boardWindow: { retainedAt: "2030-02-01T00:00:00Z", textClip: 600, omitted: { "project-a": { tasks: 1, set: state.set } } } }),
    tasks: () => state.answer(),
  });
  return { cache, requests, state, old };
}

test("an in-flight older-task read survives unrelated catalog updates and issues no second request", async () => {
  let title = "one";
  const { cache, requests, state } = olderBoard(() => title);
  try {
    await cache.revalidate();
    let release!: (answer: Response) => void;
    state.answer = () => new Promise(resolve => { release = resolve; });
    const first = cache.readTaskRecord("old");
    title = "two";
    await cache.revalidate();
    const second = cache.readTaskRecord("old");
    title = "three";
    await cache.revalidate();
    expect(requests.filter(url => url.startsWith("/api/tasks"))).toHaveLength(1);
    state.answer = () => Promise.resolve(Response.json({ tasks: [{ ...summaryTask("old", "task-v1:old", { details: "Body" }), omitted: undefined }] }));
    release(Response.json({ tasks: [{ ...summaryTask("old", "task-v1:old", { details: "Body" }), omitted: undefined }], workLinks: { old: OLD_LINKS } }));
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(cache.read().tasks.map(task => task.id)).toEqual(["old"]);
    expect(cache.read().workLinks.tasks.old).toEqual(OLD_LINKS as never);
    // The catalog moved while it was out: one follow-up check, never an overlapping one.
    await Promise.resolve(); await Promise.resolve();
    expect(requests.filter(url => url.startsWith("/api/tasks")).length).toBeLessThanOrEqual(2);
    expect(cache.read().tasks.map(task => task.id)).toEqual(["old"]);
  } finally { cache.dispose(); }
});

test("an open older task stays through unrelated updates, follows a replacement and leaves on a deletion or revocation", async () => {
  let title = "one";
  const { cache, requests, state, old } = olderBoard(() => title);
  const reads = () => requests.filter(url => url.startsWith("/api/tasks")).length;
  const settle = settled;
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("old")).toBe(true);
    // An unrelated change: the open record stays while one check runs.
    let release!: (answer: Response) => void;
    state.answer = () => new Promise(resolve => { release = resolve; });
    title = "two";
    await cache.revalidate();
    expect(cache.read().tasks.map(task => task.id)).toEqual(["old"]);
    expect(cache.read().workLinks.tasks.old).toBeDefined();
    title = "three";
    state.set = "0000000000000002";
    await cache.revalidate();
    expect(reads()).toBe(2);
    const replaced = { tasks: [{ ...old, revision: "task-v1:replaced", details: "New body" }], workLinks: {} };
    state.answer = () => Promise.resolve(Response.json(replaced));
    release(Response.json(replaced));
    await settle();
    expect(reads()).toBe(3);
    // A replacement revision replaces the record, one more check follows for the update that arrived meanwhile.
    expect(cache.read().tasks[0]?.details).toBe("New body");
    expect(cache.read().workLinks.tasks.old).toBeUndefined();
    // A failed check after an update elsewhere proves nothing.
    state.answer = () => Promise.resolve(new Response("busy", { status: 503 }));
    title = "four";
    await cache.revalidate();
    await settle();
    expect(cache.read().tasks.map(task => task.id)).toEqual(["old"]);
    // An authoritative answer without the task removes it.
    state.answer = () => Promise.resolve(Response.json({ tasks: [] }));
    title = "five";
    await cache.revalidate();
    await settle();
    expect(cache.read().tasks).toEqual([]);
  } finally { cache.dispose(); }
});

test("an older-task read held while its project's set moves is asked again before anything is drawn", async () => {
  const { cache, requests, state, old } = olderBoard(() => "same");
  const reads = () => requests.filter(url => url.startsWith("/api/tasks")).length;
  for (const outcome of ["gone", "refused", "unavailable", "replaced"] as const) {
    let release!: (answer: Response) => void;
    state.answer = () => new Promise(resolve => { release = resolve; });
    await cache.revalidate();
    const before = reads();
    const first = cache.readTaskRecord("old");
    const second = cache.readTaskRecord("old");
    const sent = release;
    state.set = `moved-${outcome}`;
    await cache.revalidate();
    sent(Response.json({ tasks: [old], workLinks: { old: OLD_LINKS } }));
    await settled();
    // The answer that preceded the move draws nothing while the next one is out.
    expect(cache.read().tasks).toEqual([]);
    expect(reads()).toBe(before + 2);
    release(outcome === "gone" ? Response.json({ tasks: [] })
      : outcome === "refused" ? new Response("refused", { status: 403 })
      : outcome === "unavailable" ? new Response("busy", { status: 503 })
      : Response.json({ tasks: [{ ...old, revision: "task-v1:next", details: "Next body" }] }));
    expect(await first).toBe(outcome === "gone" ? "missing" : outcome === "replaced");
    expect(await second).toBe(await first);
    expect(cache.read().tasks.map(task => task.details)).toEqual(outcome === "replaced" ? ["Next body"] : []);
    expect(reads()).toBe(before + 2);
  }
  cache.dispose();
});

test("an older task whose project's set keeps moving under its read ends unread after a bounded number of requests", async () => {
  const { cache, requests, state, old } = olderBoard(() => "same");
  try {
    await cache.revalidate();
    let move = 0;
    state.answer = async () => {
      state.set = `move-${++move}`;
      await cache.revalidate();
      return Response.json({ tasks: [old] });
    };
    expect(await cache.readTaskRecord("old")).toBe(false);
    expect(cache.read().tasks).toEqual([]);
    expect(requests.filter(url => url.startsWith("/api/tasks"))).toHaveLength(3);
  } finally { cache.dispose(); }
});

test("a check that fails after the open task's set moved closes the record, and one that a move overtakes confirms nothing", async () => {
  const { cache, state, old } = olderBoard(() => "same");
  const open = () => cache.read().tasks.map(task => task.id);
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("old")).toBe(true);
    state.answer = () => Promise.resolve(new Response("busy", { status: 503 }));
    state.set = "moved";
    await cache.revalidate();
    await settled();
    expect(open()).toEqual([]);
    expect(cache.read().workLinks.tasks.old).toBeUndefined();

    state.answer = () => Promise.resolve(Response.json({ tasks: [old] }));
    expect(await cache.readTaskRecord("old")).toBe(true);
    const releases: Array<(answer: Response) => void> = [];
    state.answer = () => new Promise(resolve => { releases.push(resolve); });
    state.set = "moved-again";
    await cache.revalidate();
    state.set = "moved-once-more";
    await cache.revalidate();
    releases.shift()!(Response.json({ tasks: [old] }));
    await settled();
    expect(releases).toHaveLength(1);
    releases.shift()!(new Response("busy", { status: 503 }));
    await settled();
    expect(open()).toEqual([]);
  } finally { cache.dispose(); }
});

/* The catalog replaced the project's omitted set and kept its count (one older
   task left the reader's reach as another joined). What an opened record
   showed before that is not shown again until a current read confirms it. */
for (const scope of ["global", "pinned"] as const) {
  for (const outcome of ["confirmed", "replaced", "gone", "refused", "unavailable", "stalled"] as const) {
    test(`an open older task and its links leave the ${scope} scope when its set is replaced, and a check that ends ${outcome} decides`, async () => {
      const { cache, requests, state, old } = olderBoard(() => "same");
      const pin = scope === "pinned" ? "/sessions/synthetic.jsonl" : null;
      const reads = () => requests.filter(url => url.startsWith("/api/tasks")).length;
      const shown = () => [null, "/sessions/synthetic.jsonl"].map(path => {
        const data = cache.readScope(path);
        return [data.tasks.map(task => [task.id, task.details]), Boolean(data.workLinks.tasks.old)];
      });
      const open = [[["old", "Body"]], true];
      const closed = [[], false];
      const published: Array<[string[], boolean]> = [];
      const originalSetTimeout = globalThis.setTimeout;
      try {
        await cache.revalidate();
        await cache.revalidate(pin);
        expect(await cache.readTaskRecord("old")).toBe(true);
        await settled();
        expect(shown()).toEqual([open, open]);
        const before = reads();
        let release!: (answer: Response) => void;
        state.answer = () => new Promise(resolve => { release = resolve; });
        if (outcome === "stalled") {
          /* The read deadline, fired by hand: the request never answers. */
          const deadlines: Array<() => void> = [];
          globalThis.setTimeout = ((run: () => void, ms?: number) => {
            if (ms === TASK_READ_TIMEOUT_MS) { deadlines.push(run); return 0 as unknown as ReturnType<typeof setTimeout>; }
            return originalSetTimeout(run, ms);
          }) as typeof setTimeout;
          state.answer = () => new Promise(() => {});
          release = () => { expect(deadlines).toHaveLength(1); for (const fire of deadlines.splice(0)) fire(); };
        }
        const stop = cache.subscribe(data => published.push([data.tasks.map(task => task.id), Boolean(data.workLinks.tasks.old)]), pin);
        state.set = "0000000000000002";
        await cache.revalidate(pin);
        // The publish of the accepted catalog already carries neither, in either scope.
        expect(published.at(-1)).toEqual([[], false]);
        expect(shown()).toEqual([closed, closed]);
        expect(cache.read().tasks).toEqual([]);
        expect(reads()).toBe(before + 1);
        // However long the check takes, and through further unrelated publishes.
        await settled();
        cache.applyTask({ ...old, id: "other", project: "project-b" } as unknown as BoardTask, false);
        cache.revertTask("other");
        expect(shown()).toEqual([closed, closed]);
        expect(published.every(([tasks, links]) => !tasks.includes("old") && !links)).toBe(true);
        const next = { ...old, revision: "task-v1:next", details: "Next body" };
        state.answer = () => Promise.resolve(Response.json({ tasks: [outcome === "replaced" ? next : old], workLinks: { old: OLD_LINKS } }));
        release(outcome === "confirmed" ? Response.json({ tasks: [old], workLinks: { old: OLD_LINKS } })
          : outcome === "replaced" ? Response.json({ tasks: [next], workLinks: { old: OLD_LINKS } })
          : outcome === "gone" ? Response.json({ tasks: [] })
          : outcome === "refused" ? new Response("refused", { status: 403 })
          : new Response("busy", { status: 503 }));
        await settled();
        const after = outcome === "confirmed" ? open : outcome === "replaced" ? [[["old", "Next body"]], true] : closed;
        expect(shown()).toEqual([after, after]);
        expect(published.at(-1)).toEqual(after === closed ? [[], false] : [["old"], true]);
        // One check decided it: nothing is asked twice.
        expect(reads()).toBe(before + 1);
        stop();
      } finally {
        globalThis.setTimeout = originalSetTimeout;
        cache.dispose();
      }
    });
  }
}

test("a catalog that sends no fingerprint of its omitted set fences an open older task on every accepted body", async () => {
  const old = { ...summaryTask("old", "task-v1:old", { details: "Body" }), omitted: undefined };
  let answer = (): Promise<Response> => Promise.resolve(Response.json({ tasks: [old], workLinks: { old: OLD_LINKS } }));
  let title = "one";
  const { cache } = summaryCache({
    summary: () => ({ files: [], tasks: [], pipelines: [], flows: [], workflows: [], projectDisplayNames: { unrelated: title },
      boardWindow: { retainedAt: "2030-02-01T00:00:00Z", textClip: 600, omitted: { "project-a": { tasks: 1 } } } }),
    tasks: () => answer(),
  });
  const shown = () => [cache.read().tasks.map(task => task.id), Boolean(cache.read().workLinks.tasks.old)];
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("old")).toBe(true);
    expect(shown()).toEqual([["old"], true]);
    let release!: (answer: Response) => void;
    answer = () => new Promise(resolve => { release = resolve; });
    title = "two";
    await cache.revalidate();
    // The same count proves nothing about which tasks it counts.
    expect(shown()).toEqual([[], false]);
    release(Response.json({ tasks: [old], workLinks: { old: OLD_LINKS } }));
    await settled();
    expect(shown()).toEqual([["old"], true]);
  } finally { cache.dispose(); }
});

test("an older task its confirmed write moved to another project waits for a current answer there", async () => {
  const { cache, state, old } = olderBoard(() => "same");
  const moved = { ...old, project: "project-b", revision: "task-v1:moved", updatedAt: "2030-01-03T00:00:00Z" } as unknown as BoardTask;
  try {
    await cache.revalidate();
    expect(await cache.readTaskRecord("old")).toBe(true);
    let release!: (answer: Response) => void;
    state.answer = () => new Promise(resolve => { release = resolve; });
    cache.acceptTaskEcho(moved);
    // Its answer was read under project-a's set; project-b's has not confirmed it.
    expect(cache.read().tasks).toEqual([]);
    release(Response.json({ tasks: [] }));
    await settled();
    expect(cache.read().tasks).toEqual([]);
    expect(cache.read().workLinks.tasks.old).toBeUndefined();
  } finally { cache.dispose(); }
});

test("the publish that shows an older task already carries its links in both scopes", async () => {
  const { cache } = olderBoard(() => "same");
  const seen: Array<[boolean, boolean, boolean]> = [];
  const note = (data: FilesData) => { if (data.tasks.some(task => task.id === "old")) seen.push([data === cache.readScope(), Boolean(data.workLinks.tasks.old), Boolean(cache.readScope().workLinks.tasks.old)]); };
  try {
    await cache.revalidate();
    const stop = cache.subscribe(note);
    cache.watch(() => { note(cache.read()); note(cache.readScope()); });
    expect(await cache.readTaskRecord("old")).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(([, links, scoped]) => links && scoped)).toBe(true);
    expect(cache.readScope().workLinks).toBe(cache.readScope().workLinks);
    stop?.();
  } finally { cache.dispose(); }
});

test("a saved edit updates the opened older task in place and an earlier check cannot undo it", async () => {
  const { cache, state, old } = olderBoard(() => "same");
  const row = () => cache.read().tasks.find(task => task.id === "old");
  const history = [{ conversationId: "conversation-1", state: "linked" }];
  const saved = { ...old, assignments: history, details: "Edited body", revision: "task-v1:edited", updatedAt: "2030-01-03T00:00:00Z" } as unknown as BoardTask;
  try {
    await cache.revalidate();
    state.answer = () => Promise.resolve(Response.json({ tasks: [{ ...old, assignments: history }], workLinks: { old: OLD_LINKS } }));
    expect(await cache.readTaskRecord("old")).toBe(true);
    let release!: (answer: Response) => void;
    state.answer = () => new Promise(resolve => { release = resolve; });
    await cache.revalidate();
    const early = release;
    cache.acceptTaskEcho(saved);
    expect(row()).toMatchObject({ details: "Edited body", assignments: history });
    expect(cache.read().workLinks.tasks.old).toEqual(OLD_LINKS as never);
    early(Response.json({ tasks: [{ ...old, assignments: history }], workLinks: { old: OLD_LINKS } }));
    await settled();
    expect(row()).toMatchObject({ details: "Edited body" });
    release(Response.json({ tasks: [saved], workLinks: { old: OLD_LINKS } }));
    await settled();
    expect(row()).toMatchObject({ details: "Edited body", assignments: history });
    expect(cache.read().workLinks.tasks.old).toEqual(OLD_LINKS as never);
    // An echo older than the record, and one of a task nobody opened, change nothing.
    cache.acceptTaskEcho(old as unknown as BoardTask);
    cache.acceptTaskEcho({ ...saved, id: "unopened" });
    expect(cache.read().tasks.map(task => [task.id, task.details])).toEqual([["old", "Edited body"]]);
  } finally { cache.dispose(); }
});
