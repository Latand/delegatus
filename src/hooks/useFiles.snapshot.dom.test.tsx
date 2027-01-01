/**
 * The cached-first board (#2071, docs/design/skeletons-and-transitions.md D4).
 *
 * A new document paints the last `/api/files` answer an earlier one
 * certified, flagged `cached`, and revalidates it with the request it would
 * have made anyway: conditional on the stored ETag, so an unchanged catalog
 * costs a bodyless `304`. `loaded` keeps meaning "certified by the network in
 * this document", so nothing that acts on data runs on the snapshot.
 */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { useEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { TeamView, WorkspacesView } from "@/lib/team/contract";

let runtimeEnabled = false;
mock.module("./runtimeBus", () => ({
  isRuntimeUiEnabled: () => runtimeEnabled,
  getRuntimeBus: () => ({
    getState: () => ({ connection: "live" }),
    subscribe: () => () => {},
    subscribeFilesRevision: () => () => {},
  }),
}));

const { createFilesClientCache, filesApiUrl, resetFilesClientCacheForTests, persistFilesSnapshotForTests, useFiles } = await import("./useFiles");
const { FILES_AUTHORITY_HEADER, filesAuthorityStamp, memberAuthoritySignature } = await import("@/lib/filesAuthority");
const { FILES_SNAPSHOT_MAX_AGE_MS, FILES_SNAPSHOT_VERSION, memoryFilesSnapshotStore, usableSnapshot } = await import("@/lib/client/filesSnapshotStore");

const dom = new Window();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
});
beforeEach(async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  setTeamViewForTests({ mode: "solo", me: null, members: [], methods: {
    approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false },
  } });
  resetFilesClientCacheForTests();
});

/* An invented catalog: one project, two conversations. */
const BODY = {
  files: [
    { path: "/sessions/alpha.jsonl", title: "Run the atlas board.", project: "atlas" },
    { path: "/sessions/beta.jsonl", title: "Fix the flaky reseat test.", project: "atlas" },
  ],
  projectCatalog: [{ project: "atlas", conversations: 2, smt: 1 }],
  projectDisplayNames: { atlas: "Atlas" },
};
const ETAG = '"files-v1-abc"';
const record = (overrides: Partial<{ etag: string; text: string; savedAt: number; version: number }> = {}) => ({
  authority: { owner: "solo", signature: "solo" },
  version: FILES_SNAPSHOT_VERSION,
  savedAt: Date.now(),
  etag: ETAG,
  text: JSON.stringify(BODY),
  ...overrides,
});

type Call = { url: string; headers: Record<string, string> };
function recordingFetcher(answer: () => Response) {
  const calls: Call[] = [];
  const fetcher = async (input: string, init?: RequestInit) => {
    calls.push({ url: input, headers: { ...(init?.headers as Record<string, string> | undefined) } });
    return answer();
  };
  return { calls, fetcher };
}
const notModified = () => new Response(null, { status: 304, headers: { ETag: ETAG } });

test("a restored snapshot paints as cached, never as loaded", () => {
  const { fetcher } = recordingFetcher(notModified);
  const cache = createFilesClientCache(fetcher);
  expect(cache.hydrate(record())).toBe(true);
  const data = cache.readScope();
  expect(data.files.map((file) => file.path)).toEqual(BODY.files.map((file) => file.path));
  expect(data.projectDisplayNames).toEqual({ atlas: "Atlas" });
  expect(data.cached).toBe(true);
  expect(data.loaded).toBe(false);
  expect(data.scopeCertified).toBe(false);
  /* Nothing certified yet, so there is nothing to store back. */
  expect(cache.certifiedGlobal()).toBeNull();
});

test("the first request is conditional on the stored ETag, and a 304 certifies the same rows in place", async () => {
  const { calls, fetcher } = recordingFetcher(notModified);
  const cache = createFilesClientCache(fetcher);
  cache.hydrate(record());
  const before = cache.readScope();
  const after = await cache.revalidate();
  expect(calls.length).toBe(1);
  expect(calls[0]!.url).toBe(filesApiUrl());
  expect(calls[0]!.headers["If-None-Match"]).toBe(ETAG);
  expect(after.loaded).toBe(true);
  expect(after.cached).toBe(false);
  expect(after.scopeCertified).toBe(true);
  /* Same row objects: nothing re-renders that did not change. */
  expect(after.files).toBe(before.files);
  expect(after.files[0]).toBe(before.files[0]);
  expect(cache.certifiedGlobal()?.etag).toBe(ETAG);
});

test("a cancelled body cannot overwrite the saved board or its replacement", async () => {
  const abort = new AbortController();
  let release!: (text: string) => void;
  const body = new Promise<string>(resolve => { release = resolve; });
  let reading!: () => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  const late = new Response(null);
  late.text = () => { reading(); return body; };
  const fresh = { files: [BODY.files[1]] };
  let first = true;
  const cache = createFilesClientCache(async () => {
    if (!first) return Response.json(fresh);
    first = false;
    return late;
  });
  try {
    cache.hydrate(record());
    const request = cache.revalidate(null, undefined, abort.signal);
    await started;
    abort.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(cache.readScope().files).toEqual<unknown>(BODY.files);
    expect(cache.readScope().catalogFailures).toBe(0);
    await cache.revalidate();
    release(JSON.stringify({ files: [] }));
    await body;
    expect(cache.readScope().files).toEqual<unknown>(fresh.files);
  } finally { release(""); cache.dispose(); }
});

test("a changed catalog replaces the snapshot with the full answer", async () => {
  const next = { ...BODY, files: [BODY.files[0]] };
  const { fetcher } = recordingFetcher(() => new Response(JSON.stringify(next), { status: 200, headers: { ETag: '"files-v1-def"' } }));
  const cache = createFilesClientCache(fetcher);
  cache.hydrate(record());
  const after = await cache.revalidate();
  expect(after.files.map((file) => file.path)).toEqual(["/sessions/alpha.jsonl"]);
  expect(after.loaded).toBe(true);
  expect(after.cached).toBeFalsy();
});

test("a server bootstrap stays provisional through incomplete replies until a current generation arrives", async () => {
  for (const status of [200, 304]) {
    let phase = 0;
    const { fetcher } = recordingFetcher(() => {
      const headers = { ETag: ETAG, "x-llv-files-generation": phase === 2 ? "1" : "0", "x-llv-files-target-generation": "1",
        "x-llv-files-projection-cache": phase === 0 ? "bootstrap" : phase === 1 ? "stale" : "hit" };
      return phase === 0 || status === 200
        ? new Response(JSON.stringify(BODY), { headers })
        : new Response(null, { status: 304, headers });
    });
    const cache = createFilesClientCache(fetcher);
    try {
      for (phase = 0; phase < 2; phase++) {
        const data = await cache.revalidate();
        expect(data.files.map(file => [file.path, file.project, file.title])).toEqual(BODY.files.map(file => [file.path, file.project, file.title]));
        expect(data.cached).toBe(true);
        expect(data.loaded).toBe(false);
        expect(data.scopeCertified).toBe(false);
        expect(cache.readScope("/sessions/other.jsonl").scopeCertified).toBe(false);
        expect(cache.certifiedGlobal()).toBeNull();
      }
      const current = await cache.revalidate();
      expect(current.cached).not.toBe(true);
      expect(current.loaded).toBe(true);
      expect(current.scopeCertified).toBe(true);
      expect(cache.certifiedGlobal()?.etag).toBe(ETAG);
    } finally { cache.dispose(); }
  }
});

test("a server refusal discards a provisional bootstrap", async () => {
  let refused = false;
  const { fetcher } = recordingFetcher(() => refused
    ? new Response(null, { status: 403 })
    : new Response(JSON.stringify(BODY), { headers: { ETag: ETAG, "x-llv-files-projection-cache": "bootstrap", "x-llv-files-generation": "0", "x-llv-files-target-generation": "1" } }));
  const cache = createFilesClientCache(fetcher);
  try {
    await cache.revalidate();
    refused = true;
    await expect(cache.revalidate()).rejects.toThrow("files request failed: 403");
    expect(cache.read().files).toEqual([]);
    expect(cache.read().cached).toBeUndefined();
  } finally { cache.dispose(); }
});

test("a refused browser drops what it stored and stops painting the restored answer", async () => {
  for (const status of [401, 403]) {
    const accessDenied = mock(() => {});
    const cache = createFilesClientCache(recordingFetcher(() => new Response("", { status })).fetcher, { accessDenied });
    cache.hydrate(record());
    const seen: number[] = [];
    cache.subscribe((data) => seen.push(data.files.length));
    await cache.revalidate().catch(() => undefined);
    expect(accessDenied).toHaveBeenCalledTimes(1);
    const after = cache.readScope();
    expect(after.files).toEqual([]);
    expect(after.cached).toBeFalsy();
    expect(after.loaded).toBe(false);
    expect(seen).toContain(0);
    /* Nothing is left to revalidate conditionally, or to store back. */
    expect(cache.certifiedGlobal()).toBeNull();
  }
});

test("a refusal after this document certified its answer removes protected rows and conditional bytes", async () => {
  let status = 200;
  const cache = createFilesClientCache(async () => (status === 200 ? new Response(JSON.stringify(BODY), { status: 200, headers: { ETag: ETAG } }) : new Response("", { status })));
  await cache.revalidate();
  status = 403;
  await cache.revalidate().catch(() => undefined);
  expect(cache.readScope().files).toEqual([]);
  expect(cache.certifiedGlobal()).toBeNull();
});

test("a snapshot is never painted over an answer this document already has", async () => {
  const cache = createFilesClientCache(recordingFetcher(() => new Response(JSON.stringify(BODY), { status: 200, headers: { ETag: ETAG } })).fetcher);
  await cache.revalidate();
  expect(cache.hydrate(record({ text: JSON.stringify({ files: [] }) }))).toBe(false);
  expect(cache.readScope().files.length).toBe(2);
});

test("a stored record is used only while current, fresh, bounded and revalidatable", () => {
  const now = Date.now();
  expect(usableSnapshot(record(), now)).toBe(true);
  expect(usableSnapshot({ ...record(), authority: undefined }, now)).toBe(false);
  expect(usableSnapshot(record({ version: FILES_SNAPSHOT_VERSION + 1 }), now)).toBe(false);
  expect(usableSnapshot(record({ savedAt: now - FILES_SNAPSHOT_MAX_AGE_MS - 1 }), now)).toBe(false);
  expect(usableSnapshot(record({ etag: "" }), now)).toBe(false);
  expect(usableSnapshot(null, now)).toBe(false);
});

function Probe() {
  const data = useFiles();
  return <div data-loaded={String(data.loaded)} data-cached={String(Boolean(data.cached))}>{data.files.map((file) => file.path).join(",") || "empty"}</div>;
}

/* `held`: the superseded reply stays unanswered until the replacement has
   painted. The catalog reads share one queue, so a reply nobody may paint
   must not keep the new reader's board empty for as long as it takes. */
for (const held of [false, true]) for (const phase of ["headers", "body"] as const) {
  test.each(["solo confirmation", "team confirmation", "replacement", "rescope"] as const)(
    `a live board reloads after %s while its first catalog ${held ? "stays held in its" : "awaits"} ${phase}`, async (transition) => {
      const { setTeamViewForTests } = await import("@/components/team/teamClient");
      const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");
      const { buildPipeline } = await import("@/lib/pipelines/store");
      const pipeline = buildPipeline({ id: "refunds", project: "atlas", task: "Idempotent refunds", taskIds: [],
        repoDir: "/fixture/repo", srcPath: null, srcConversationId: null, now: "2030-01-01T00:00:00Z", stages: [], state: "draft" });
      const stale = { ...BODY, pipelines: [{ ...pipeline, id: "stale", task: "Stale card" }] };
      const team = (id: string): TeamView => ({ mode: "team", me: {
        id, name: "Member", role: "member", status: "active", color: "sky", initials: "M", telegram: null,
      }, members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
      const workspaces = (project: string, id = "member-a"): WorkspacesView => ({ mode: "team", reader: { id, role: "member" }, canManage: false,
        workspaces: [{ id: "workspace-a", name: "Workspace", color: "sky", createdAt: "2030-01-01T00:00:00Z", projects: [project] }] });
      setTeamViewForTests(transition.endsWith("confirmation") ? null : team("member-a"));
      setWorkspacesForTests(workspaces("atlas"));
      resetFilesClientCacheForTests(memoryFilesSnapshotStore());
      runtimeEnabled = true;
      let started!: () => void;
      const firstRequest = new Promise<void>(resolve => { started = resolve; });
      let answer!: () => void;
      const requests: string[] = [];
      let firstSignal: AbortSignal | null | undefined;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "HEAD") return new Response(null);
        expect(init?.method ?? "GET").toBe("GET");
        // The reader is asked for beside the catalog; this case names them itself.
        if (!String(input).startsWith("/api/files")) return new Response(null, { status: 503 });
        requests.push(String(input));
        if (requests.length === 1) {
          firstSignal = init?.signal;
          if (phase === "headers") return new Promise<Response>(resolve => {
            answer = () => resolve(Response.json(stale));
            started();
          });
          const response = Response.json(stale);
          const read = response.text.bind(response);
          response.text = async () => {
            await new Promise<void>(resolve => { answer = resolve; started(); });
            return read();
          };
          return response;
        }
        return Response.json({ ...BODY, files: [{ ...BODY.files[0], path: "/sessions/current.jsonl" }], pipelines: [pipeline] });
      }) as typeof fetch;
      let painted!: () => void;
      const currentPainted = new Promise<void>(resolve => { painted = resolve; });
      const seen: string[][] = [];
      function Board() {
        const data = useFiles(null, "/sessions/pinned.jsonl");
        useEffect(() => {
          seen.push([...data.files.map(file => file.path), ...data.pipelines.map(row => row.task)]);
          if (data.loaded && data.pipelines[0]?.id === pipeline.id) painted();
        }, [data]);
        return <span>{[...data.files.map(file => file.path), ...data.pipelines.map(row => row.task)].join(",")}</span>;
      }
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host as unknown as Element);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        flushSync(() => root.render(<Board />));
        await Promise.race([firstRequest, new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("initial catalog did not reach the response barrier")), 1500);
        })]);
        clearTimeout(deadline);
        if (transition === "solo confirmation") setTeamViewForTests({ ...team("member-a"), mode: "solo", me: null });
        else if (transition === "rescope") setWorkspacesForTests(workspaces("harbor"));
        else setTeamViewForTests(team(transition === "replacement" ? "member-b" : "member-a"));
        // A confirmed refresh with the same signature owes no additional read.
        setWorkspacesForTests(transition === "solo confirmation" ? { mode: "solo" }
          : workspaces(transition === "rescope" ? "harbor" : "atlas", transition === "replacement" ? "member-b" : "member-a"));
        if (!held) answer();
        await Promise.race([currentPainted, new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("authority replacement did not repaint the board")), 1500);
        })]);
        expect(host.textContent).toBe("/sessions/current.jsonl,Idempotent refunds");
        expect(requests).toEqual([filesApiUrl(null, "/sessions/pinned.jsonl"), filesApiUrl(null, "/sessions/pinned.jsonl")]);
        if (held) {
          /* The earlier reader's request was cancelled, and its reply, let go
             only now, paints over nothing. */
          expect(firstSignal?.aborted).toBe(true);
          answer();
          for (let turn = 0; turn < 10; turn += 1) await new Promise(resolve => setTimeout(resolve, 0));
          flushSync(() => undefined);
          expect(host.textContent).toBe("/sessions/current.jsonl,Idempotent refunds");
          expect(requests.length).toBe(2);
        }
        expect(seen.flat()).not.toContain("/sessions/alpha.jsonl");
        expect(seen.flat()).not.toContain("/sessions/beta.jsonl");
        expect(seen.flat()).not.toContain("Stale card");
      } finally {
        clearTimeout(deadline);
        flushSync(() => root.unmount());
        runtimeEnabled = false;
        setTeamViewForTests(null);
        setWorkspacesForTests(null);
      }
    },
  );
}

test.each(["confirmation", "replacement", "rescope", "revocation"] as const)(
  "a catalog body cannot publish across authority %s before the replacement read", async (transition) => {
    let authority: { owner: string; signature: string } | null = transition === "confirmation"
      ? null : { owner: "member-a", signature: "member-a:atlas" };
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void;
    let requests = 0;
    const cache = createFilesClientCache(async () => {
      if (++requests > 1) return Response.json(BODY);
      const response = Response.json({ ...BODY, files: [{ ...BODY.files[0], path: "/sessions/stale.jsonl" }] });
      const read = response.text.bind(response);
      response.text = async () => {
        await new Promise<void>(resolve => { finish = resolve; started(); });
        return read();
      };
      return response;
    }, { authority: () => authority });
    const seen: string[] = [];
    const unsubscribe = cache.subscribe(data => { seen.push(...data.files.map(file => file.path)); });
    try {
      const pending = cache.revalidate();
      await reading;
      authority = transition === "revocation" ? null : { owner: transition === "replacement" ? "member-b" : "member-a",
        signature: transition === "rescope" ? "member-a:harbor" : "current" };
      cache.refreshCreationAuthority();
      finish();
      expect((await pending).files).toEqual([]);
      expect(seen).not.toContain("/sessions/stale.jsonl");
      authority = { owner: "member-b", signature: "current" };
      cache.refreshCreationAuthority();
      expect((await cache.revalidate()).files.map(file => file.path)).toEqual(BODY.files.map(file => file.path));
    } finally { unsubscribe(); cache.dispose(); }
  },
);

for (const phase of ["headers", "body"] as const) {
  test.each(["confirmation", "replacement", "rescope", "revocation"] as const)(
    `a superseded catalog held in its ${phase} frees the queue at authority %s and publishes nothing when released`, async (transition) => {
      let authority: { owner: string; signature: string } | null = transition === "confirmation"
        ? null : { owner: "member-a", signature: "member-a:atlas" };
      let started!: () => void;
      const reading = new Promise<void>(resolve => { started = resolve; });
      let finish!: () => void;
      const signals: Array<AbortSignal | null | undefined> = [];
      let cancelled = 0;
      const cache = createFilesClientCache(async (_input, init) => {
        signals.push(init?.signal);
        if (signals.length > 1) return Response.json(BODY, { headers: { ETag: ETAG } });
        const response = Response.json({ ...BODY, files: [{ ...BODY.files[0], path: "/sessions/stale.jsonl" }] }, { headers: { ETag: '"stale"' } });
        const cancel = response.body!.cancel.bind(response.body);
        response.body!.cancel = async (reason?: unknown) => { cancelled += 1; return cancel(reason); };
        if (phase === "headers") return new Promise<Response>(resolve => { finish = () => resolve(response); started(); });
        const read = response.text.bind(response);
        response.text = async () => {
          await new Promise<void>(resolve => { finish = resolve; started(); });
          return read();
        };
        return response;
      }, { authority: () => authority });
      const seen: string[] = [];
      const unsubscribe = cache.subscribe(data => { seen.push(...data.files.map(file => file.path)); });
      const within = <T,>(work: Promise<T>, what: string) => {
        let timer: ReturnType<typeof setTimeout>;
        return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(what)), 1000); })])
          .finally(() => clearTimeout(timer));
      };
      try {
        const superseded = cache.revalidate();
        const queued = cache.revalidate();
        await reading;
        authority = transition === "revocation" ? null : { owner: transition === "replacement" ? "member-b" : "member-a",
          signature: transition === "rescope" ? "member-a:harbor" : "current" };
        cache.refreshCreationAuthority();
        /* The reply is still held: the earlier read ends with nothing, and the
           read queued behind it goes out for the reader that stands now. */
        expect((await within(superseded, "the superseded read kept the catalog queue")).files).toEqual([]);
        expect(signals[0]?.aborted).toBe(true);
        expect((await within(queued, "the queued read never left")).files.map(file => file.path)).toEqual(BODY.files.map(file => file.path));
        expect(signals.length).toBe(2);
        expect(signals[1]?.aborted).toBe(false);
        expect(cache.certifiedGlobal()?.etag).toBe(ETAG);
        finish();
        for (let turn = 0; turn < 10; turn += 1) await new Promise(resolve => setTimeout(resolve, 0));
        /* Its body is let go unread, and what this document certified stands. */
        expect(cancelled).toBe(1);
        expect(cache.read().files.map(file => file.path)).toEqual(BODY.files.map(file => file.path));
        expect(cache.certifiedGlobal()?.etag).toBe(ETAG);
        expect(seen).not.toContain("/sessions/stale.jsonl");
        expect(signals.length).toBe(2);
      } finally { unsubscribe(); cache.dispose(); }
    },
  );
}

test("a superseded catalog released after the replacement is never stored for the next document", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const store = memoryFilesSnapshotStore();
  setTeamViewForTests(null);
  resetFilesClientCacheForTests(store);
  const stamped = (body: unknown, etag: string) => Response.json(body, { headers: { ETag: etag, [FILES_AUTHORITY_HEADER]: filesAuthorityStamp("solo", "solo") } });
  const current = { ...BODY, files: [{ ...BODY.files[0], path: "/sessions/current.jsonl" }] };
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  let requests = 0;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "HEAD") return new Response(null);
    if (++requests > 1) return stamped(current, '"current"');
    const response = stamped({ ...BODY, files: [{ ...BODY.files[0], path: "/sessions/stale.jsonl" }] }, '"stale"');
    const read = response.text.bind(response);
    response.text = async () => {
      await new Promise<void>(resolve => { release = resolve; started(); });
      return read();
    };
    return response;
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host as unknown as Element);
  const settle = async () => {
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => undefined);
  };
  try {
    flushSync(() => root.render(<Probe />));
    await reading;
    setTeamViewForTests({ mode: "solo", me: null, members: [], methods: {
      approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false },
    } });
    await settle();
    expect(host.textContent).toBe("/sessions/current.jsonl");
    expect(requests).toBe(2);
    release();
    await settle();
    persistFilesSnapshotForTests();
    expect(host.textContent).toBe("/sessions/current.jsonl");
    expect(store.current()?.etag).toBe('"current"');
    expect(store.current()?.text).toBe(JSON.stringify(current));
  } finally {
    flushSync(() => root.unmount());
  }
});

/* The order a slow network gives: the catalog read goes out before the
   reader is known, the reader's answer ends that read, and the browser idles
   before the replacement answers. The idle turns are scripted; no seam
   writes for the document. */
test("a first read superseded by its reader still stores the replacement catalog, and never the superseded body", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { FILES_CHANGED_EVENT } = await import("@/lib/filesEvents");
  const solo = { mode: "solo", me: null, members: [], methods: {
    approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false },
  } } as TeamView;
  const store = memoryFilesSnapshotStore();
  setTeamViewForTests(null);
  resetFilesClientCacheForTests(store);
  const idle: Array<() => void> = [];
  const runIdle = () => { for (const turn of idle.splice(0)) turn(); };
  Object.assign(globalThis, { requestIdleCallback: (turn: () => void) => idle.push(turn) });
  const stamp = filesAuthorityStamp("solo", "solo");
  const stamped = (body: unknown, etag: string) => Response.json(body, { headers: { ETag: etag, [FILES_AUTHORITY_HEADER]: stamp } });
  const current = { ...BODY, files: [{ ...BODY.files[0], path: "/sessions/current.jsonl" }] };
  const answers: Array<(response: Response) => void> = [];
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "HEAD") return Promise.resolve(new Response(null));
    return new Promise<Response>(resolve => { answers.push(resolve); });
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host as unknown as Element);
  const settle = async () => {
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => undefined);
  };
  try {
    flushSync(() => root.render(<Probe />));
    await settle();
    expect(answers.length).toBe(1);
    // The reader answers while the first read is out: that read ends, a replacement goes out.
    setTeamViewForTests(solo);
    await settle();
    expect(answers.length).toBe(2);
    // The browser idles before the replacement answers: nothing is certified, nothing is stored.
    expect(idle.length).toBe(1);
    runIdle();
    await settle();
    expect(store.current()).toBeNull();
    // The superseded body arrives late and is never stored, on any idle turn.
    answers[0]!(stamped({ ...BODY, files: [{ ...BODY.files[0], path: "/sessions/stale.jsonl" }] }, '"stale"'));
    await settle();
    runIdle();
    await settle();
    expect(store.current()).toBeNull();
    expect(host.textContent).toBe("empty");
    // The replacement answers: its catalog reaches the store on the next idle turn, under the reader's stamp.
    answers[1]!(stamped(current, '"current"'));
    await settle();
    expect(host.textContent).toBe("/sessions/current.jsonl");
    expect(idle.length).toBe(1);
    runIdle();
    await settle();
    expect(store.current()?.etag).toBe('"current"');
    expect(store.current()?.text).toBe(JSON.stringify(current));
    expect(store.current()?.authority).toEqual({ owner: "solo", signature: "solo" });
    // The first write is done: a later load asks for no further idle turn.
    window.dispatchEvent(new Event(FILES_CHANGED_EVENT));
    await settle();
    expect(answers.length).toBe(3);
    answers[2]!(new Response(null, { status: 304, headers: { ETag: '"current"', [FILES_AUTHORITY_HEADER]: stamp } }));
    await settle();
    expect(idle.length).toBe(0);
  } finally {
    flushSync(() => root.unmount());
    delete (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
  }
});

/* The other side of the same count: a certified catalog that cannot be
   stored as it is settles the first write, so later loads serialize nothing. */
test("a certified catalog that is not storable settles the first write, and an unstamped one is asked about again without being stored", async () => {
  const { FILES_CHANGED_EVENT } = await import("@/lib/filesEvents");
  const stamp = filesAuthorityStamp("solo", "solo");
  for (const [name, body, headers, asksAgain] of [
    ["a catalog carrying secret request notices", { ...BODY, secretRequestNotices: [{ id: "notice" }] }, { [FILES_AUTHORITY_HEADER]: stamp }, false],
    ["an answer that names no reader", BODY, {}, true],
  ] as const) {
    const store = memoryFilesSnapshotStore();
    resetFilesClientCacheForTests(store);
    const idle: Array<() => void> = [];
    Object.assign(globalThis, { requestIdleCallback: (turn: () => void) => idle.push(turn) });
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => init?.method === "HEAD"
      ? new Response(null) : Response.json(body, { headers: { ETag: ETAG, ...headers } })) as typeof fetch;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host as unknown as Element);
    const settle = async () => {
      for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync(() => undefined);
    };
    try {
      flushSync(() => root.render(<Probe />));
      await settle();
      expect({ name, loaded: host.firstElementChild?.getAttribute("data-loaded"), turns: idle.length }).toEqual({ name, loaded: "true", turns: 1 });
      for (const turn of idle.splice(0)) turn();
      await settle();
      expect({ name, stored: store.current() }).toEqual({ name, stored: null });
      window.dispatchEvent(new Event(FILES_CHANGED_EVENT));
      await settle();
      expect({ name, turns: idle.length }).toEqual({ name, turns: asksAgain ? 1 : 0 });
      for (const turn of idle.splice(0)) turn();
      await settle();
      expect({ name, stored: store.current() }).toEqual({ name, stored: null });
    } finally {
      flushSync(() => root.unmount());
      document.body.replaceChildren();
      delete (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
    }
  }
});

test("the board's rows paint from the stored answer before the request answers, then certify on a 304", async () => {
  const store = memoryFilesSnapshotStore(record());
  resetFilesClientCacheForTests(store);
  let answer!: (response: Response) => void;
  const calls: Call[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: { ...(init?.headers as Record<string, string> | undefined) } });
    return new Promise<Response>((resolve) => { answer = resolve; });
  }) as unknown as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(<Probe />));
  const probe = () => host.firstElementChild as unknown as HTMLElement;
  const settle = async () => {
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => undefined);
  };
  await settle();
  /* Rows are on screen, flagged cached, while the request is still out. */
  expect(probe().textContent).toBe("/sessions/alpha.jsonl,/sessions/beta.jsonl");
  expect(probe().getAttribute("data-cached")).toBe("true");
  expect(probe().getAttribute("data-loaded")).toBe("false");
  expect(calls.length).toBe(1);
  expect(calls[0]!.headers["If-None-Match"]).toBe(ETAG);
  answer(notModified());
  await settle();
  expect(probe().getAttribute("data-loaded")).toBe("true");
  expect(probe().getAttribute("data-cached")).toBe("false");
  expect(probe().textContent).toBe("/sessions/alpha.jsonl,/sessions/beta.jsonl");
  flushSync(() => root.unmount());
});

test("what a document certified is stored for the next one, and an unchanged answer is not rewritten", async () => {
  const store = memoryFilesSnapshotStore();
  resetFilesClientCacheForTests(store);
  globalThis.fetch = mock(async () => new Response(JSON.stringify(BODY), { status: 200, headers: { ETag: ETAG, [FILES_AUTHORITY_HEADER]: filesAuthorityStamp("solo", "solo") } })) as unknown as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(<Probe />));
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  persistFilesSnapshotForTests();
  const stored = store.current();
  expect(stored?.etag).toBe(ETAG);
  expect(JSON.parse(stored!.text).files.map((file: { path: string }) => file.path)).toEqual(BODY.files.map((file) => file.path));
  const savedAt = stored!.savedAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  persistFilesSnapshotForTests();
  expect(store.current()!.savedAt).toBe(savedAt);
  flushSync(() => root.unmount());
});


test("a visible board heartbeats through files HEAD even with live streaming, and stops on hiding or closing", async () => {
  runtimeEnabled = true;
  const originalInterval = globalThis.setInterval;
  let heartbeat: (() => void) | undefined;
  let hidden = false;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => hidden ? "hidden" : "visible" });
  const calls: { url: string; method: string }[] = [];
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    if (ms === 15_000) heartbeat = callback;
    return originalInterval(callback, ms === 15_000 ? 100_000 : ms);
  }) as typeof setInterval;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    return init?.method === "HEAD" ? new Response(null, { status: 204 }) : Response.json(BODY);
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host as unknown as Element);
  function Board({ project }: { project?: string }) { useFiles(project); return null; }
  try {
    flushSync(() => root.render(<Board project="repo-open" />));
    expect(calls.filter((call) => call.method === "HEAD")).toEqual([{ url: "/api/files?project=repo-open", method: "HEAD" }]);
    heartbeat!();
    expect(calls.filter((call) => call.method === "HEAD")).toHaveLength(2);
    hidden = true;
    heartbeat!();
    expect(calls.filter((call) => call.method === "HEAD")).toHaveLength(2);
    hidden = false;
    document.dispatchEvent(new dom.Event("visibilitychange") as unknown as Event);
    expect(calls.filter((call) => call.method === "HEAD")).toHaveLength(3);
    flushSync(() => root.render(<Board />));
    document.dispatchEvent(new dom.Event("visibilitychange") as unknown as Event);
    expect(calls.filter((call) => call.method === "HEAD")).toHaveLength(3);
  } finally {
    flushSync(() => root.unmount());
    globalThis.setInterval = originalInterval;
    runtimeEnabled = false;
    delete (document as unknown as { visibilityState?: string }).visibilityState;
  }
});


test("a member's Overview sends no presence HEAD, while their project and an owner's Overview keep theirs", async () => {
  const { OVERVIEW } = await import("@/lib/client/projectNameCache");
  const { WORKSPACE_ERROR_HEADER } = await import("@/lib/team/contract");
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  resetFilesClientCacheForTests(memoryFilesSnapshotStore());
  const member = memberView("member-a");
  const owner: TeamView = { ...member, me: { ...member.me!, id: "owner-a", name: "Owner", role: "owner" } };
  const originalInterval = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  const heartbeats = new Map<unknown, () => void>();
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    const timer = originalInterval(callback, 100_000);
    if (ms === 15_000) heartbeats.set(timer, callback);
    return timer;
  }) as typeof setInterval;
  globalThis.clearInterval = ((timer: Parameters<typeof clearInterval>[0]) => {
    heartbeats.delete(timer);
    originalClear(timer);
  }) as typeof clearInterval;
  const heads: string[] = [];
  let refused = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method !== "HEAD") return Response.json(BODY);
    heads.push(String(input));
    return refused
      ? new Response(null, { status: 403, headers: { [WORKSPACE_ERROR_HEADER]: "workspace_forbidden" } })
      : new Response(null);
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host as unknown as Element);
  function Board({ project }: { project: string }) { return <span>{String(useFiles(project).accessDenied === true)}</span>; }
  const show = (project: string) => flushSync(() => root.render(<Board project={project} />));
  const beat = () => {
    for (const heartbeat of [...heartbeats.values()]) heartbeat();
    document.dispatchEvent(new dom.Event("visibilitychange") as unknown as Event);
  };
  const overview = `/api/files?project=${OVERVIEW}`;
  const atlas = "/api/files?project=atlas";
  try {
    // A reader nobody has confirmed yet may be a member.
    setTeamViewForTests(null);
    show(OVERVIEW);
    beat();
    flushSync(() => setTeamViewForTests(member));
    beat();
    expect(heads).toEqual([]);

    show("atlas");
    beat();
    expect(heads).toEqual([atlas, atlas, atlas]);
    refused = true;
    beat();
    for (let turn = 0; turn < 50 && host.textContent !== "true"; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.textContent).toBe("true");
    show(OVERVIEW);
    beat();
    expect(heads).toHaveLength(5);
    expect(host.textContent).toBe("false");

    refused = false;
    heads.length = 0;
    flushSync(() => setTeamViewForTests(owner));
    expect(heads).toEqual([overview]);
    beat();
    expect(heads).toEqual([overview, overview, overview]);

    // Confirming the reader again costs an open project no extra request.
    show("atlas");
    heads.length = 0;
    flushSync(() => setTeamViewForTests(null));
    flushSync(() => setTeamViewForTests(owner));
    expect(heads).toEqual([]);
  } finally {
    flushSync(() => root.unmount());
    globalThis.setInterval = originalInterval;
    globalThis.clearInterval = originalClear;
  }
});


test("quiet live boards read accepted IDs on the existing health cadence without another catalog or POST", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { reservePipelineCreation, usePipelineCreationCards, retryPipelineCreationRead } = await import("./useFiles");
  const { buildPipeline } = await import("@/lib/pipelines/store");
  setTeamViewForTests({ mode: "solo", me: null, members: [], methods: {
    approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false },
  } });
  resetFilesClientCacheForTests(memoryFilesSnapshotStore());
  runtimeEnabled = true;
  const originalInterval = globalThis.setInterval;
  let tick!: () => void;
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    if (ms === 10_000) tick = callback;
    return originalInterval(callback, 100_000);
  }) as typeof setInterval;
  const pipeline = buildPipeline({ id: "quiet-accepted", project: "atlas", task: "Quiet accepted work", taskIds: [],
    srcPath: null, srcConversationId: null, repoDir: "/fixture/repo", now: "2030-01-01T00:00:00Z", stages: [], state: "draft" });
  let reads = 0, catalogs = 0, terminal = false;
  let readDone!: () => void;
  let done = new Promise<void>(resolve => { readDone = resolve; });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.method ?? "GET").not.toBe("POST");
    if (String(input).startsWith("/api/pipelines/")) {
      reads++;
      const response = Response.json({ code: terminal ? "pipeline_creation_refused" : "pipeline_queued", queuedCreation: {
        id: pipeline.id, project: pipeline.project, title: pipeline.task, taskIds: [], queuedAt: pipeline.createdAt,
        state: terminal ? "refused" : "queued", reason: terminal ? "creation_refused" : "store_unavailable",
      } }, { status: 404 });
      const json = response.json.bind(response);
      response.json = async () => { const result = await json(); queueMicrotask(readDone); return result; };
      return response;
    }
    if (String(input).includes("view=storage-health")) return Response.json({ state: "ok", freeBytes: null, since: null });
    if (String(input).startsWith("/api/files")) catalogs++;
    return Response.json(BODY);
  }) as typeof fetch;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host as unknown as Element);
  function Board() { useFiles(); return <span>{usePipelineCreationCards().map(card => card.status).join(",")}</span>; }
  try {
    flushSync(() => root.render(<Board />));
    const reservation = reservePipelineCreation()!;
    await reservation.accept(pipeline, pipeline.createdAt); reservation.release();
    tick(); await done;
    await retryPipelineCreationRead();
    const beforeCatalogs = catalogs;
    terminal = true;
    done = new Promise<void>(resolve => { readDone = resolve; });
    tick(); await done;
    await retryPipelineCreationRead();
    flushSync(() => root.render(<Board />));
    expect(host.textContent).toBe("refused");
    expect(reads).toBe(2);
    expect(catalogs).toBe(beforeCatalogs);
  } finally {
    flushSync(() => root.unmount());
    globalThis.setInterval = originalInterval;
    runtimeEnabled = false;
    setTeamViewForTests(null);
    resetFilesClientCacheForTests();
  }
});


test("receipt envelopes merge concurrent documents, survive expired catalogs, and fence old owners", async () => {
  const { usableCreationLocators, CREATION_LOCATORS_MAX_BYTES } = await import("@/lib/client/filesSnapshotStore");
  const store = memoryFilesSnapshotStore(record({ savedAt: Date.now() - FILES_SNAPSHOT_MAX_AGE_MS - 1 }));
  await Promise.all([
    store.updateCreations!("member-a", [{ id: "first" }], [], () => true, undefined, "scope-a"),
    store.updateCreations!("member-a", [{ id: "second" }], [], () => true, undefined, "scope-a"),
  ]);
  expect((await store.read())?.creations?.entries).toEqual([{ id: "first" }, { id: "second" }]);
  await store.write(record());
  expect((await store.read())?.creations?.entries).toEqual([{ id: "first" }, { id: "second" }]);
  await store.updateCreations!("member-a", [], ["first"], () => true, undefined, "scope-a");
  expect((await store.read())?.creations?.entries).toEqual([{ id: "second" }]);
  await expect(store.updateCreations!("member-a", [{ id: "late" }], [], () => false)).rejects.toThrow("owner changed");
  await store.updateCreations!("member-b", [{ id: "new-owner" }], [], () => true, undefined, "scope-b");
  await store.clear("member-a");
  expect((await store.read())?.creations).toEqual({ owner: "member-b", scope: "scope-b", entries: [{ id: "new-owner" }] });
  expect((await store.read())?.text).toBe("");
  expect(usableCreationLocators({ owner: "member-a", scope: "x".repeat(CREATION_LOCATORS_MAX_BYTES), entries: [] })).toBe(false);
  const maximum = { owner: "member-a", entries: Array.from({ length: 8 }, (_, index) => ({ id: `accepted-${index}` })) };
  expect(usableCreationLocators(maximum)).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(maximum)).byteLength).toBeLessThan(1024);
  expect(usableCreationLocators({ ...maximum, entries: [...maximum.entries, { id: "ninth" }] })).toBe(false);
});

test("a receipt-free catalog never paints after an owner switch while network and storage reads are held", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");
  const store = memoryFilesSnapshotStore(record());
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const read = store.read;
  store.read = async () => { const saved = await read(); await held; return saved; };
  resetFilesClientCacheForTests(store);
  const headers: Headers[] = [];
  globalThis.fetch = ((_url: string, init: RequestInit) => {
    headers.push(new Headers(init.headers));
    return new Promise<Response>(() => {});
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host as unknown as Element);
  try {
    flushSync(() => root.render(<Probe />));
    setWorkspacesForTests({ mode: "team", reader: { id: "member-b", role: "member" }, canManage: false, workspaces: [
      { id: "second", name: "Other", color: "sky", createdAt: "2030-01-01T00:00:00Z", projects: ["other"] },
    ] });
    setTeamViewForTests({ mode: "team", me: {
      id: "member-b", name: "Member", role: "member", status: "active", color: "sky", initials: "M", telegram: null,
    }, members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
    expect(store.current()).toBeNull();
    release();
    const deadline = performance.now() + 2000;
    while (!headers.length && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 0));
    expect(headers.length).toBeGreaterThan(0);
    expect(headers.some(row => row.has("if-none-match"))).toBe(false);
    expect(host.textContent).toBe("empty");
  } finally {
    flushSync(() => root.unmount());
    setTeamViewForTests(null);
    setWorkspacesForTests(null);
  }
});

const memberView = (id: string): TeamView => ({ mode: "team", me: {
  id, name: "Member", role: "member", status: "active", color: "sky", initials: "M", telegram: null,
}, members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
const memberWorkspaces = (project: string, reach?: string, id = "member-a"): WorkspacesView => ({ mode: "team", reader: { id, role: "member" }, canManage: false, workspaces: [
  { id: `space-${project}`, name: "Space", color: "sky", createdAt: "2030-01-01T00:00:00Z", projects: [project] },
], ...(reach === undefined ? {} : { reach }) });
const memberStamp = (id: string, project: string, reach = "") => filesAuthorityStamp(id, memberAuthoritySignature({
  memberId: id, role: "member", canManage: false, managedWorkspaceIds: [], workspaces: [{ id: `space-${project}`, projects: [project] }], reach,
}));

test("a catalog is stored only for the member it was served to, whoever the tab still shows", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");
  const bodyOf = (project: string) => ({ ...BODY, files: [{ path: `/sessions/${project}.jsonl`, title: "Private", project }] });
  const open = async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host as unknown as Element);
    flushSync(() => root.render(<Probe />));
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => undefined);
    return { text: () => host.textContent, close: () => flushSync(() => root.unmount()) };
  };
  try {
    setTeamViewForTests(memberView("member-a"));
    setWorkspacesForTests(memberWorkspaces("atlas"));
    for (const [name, stamp, kept] of [
      ["another member's session", memberStamp("member-b", "secret"), false],
      ["the same member with another reach", memberStamp("member-a", "secret"), false],
      ["an answer that names no scope", null, false],
      ["this member", memberStamp("member-a", "atlas"), true],
    ] as const) {
      const store = memoryFilesSnapshotStore();
      resetFilesClientCacheForTests(store);
      globalThis.fetch = (async () => Response.json(bodyOf("secret"), { headers: { ETag: ETAG, ...(stamp ? { [FILES_AUTHORITY_HEADER]: stamp } : {}) } })) as unknown as typeof fetch;
      const first = await open();
      expect(first.text()).toBe("/sessions/secret.jsonl");
      persistFilesSnapshotForTests();
      await Promise.resolve();
      expect({ name, stored: store.current()?.text ?? null }).toEqual({ name, stored: kept ? JSON.stringify(bodyOf("secret")) : null });
      first.close();
      // The next document of the same member, its network held: only its own catalog paints.
      resetFilesClientCacheForTests(store);
      globalThis.fetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
      const second = await open();
      expect({ name, text: second.text() }).toEqual({ name, text: kept ? "/sessions/secret.jsonl" : "empty" });
      second.close();
    }
  } finally {
    setTeamViewForTests(null);
    setWorkspacesForTests(null);
  }
});

test("a saved board is not painted once the member's project reach moved under unchanged workspace lists", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");
  /* A manager read an unassigned project; it was then placed into a workspace
     they are not in. Their workspaces and managed ids read the same. */
  const body = { ...BODY, files: [{ path: "/sessions/unassigned.jsonl", title: "Earlier run", project: "unassigned" }] };
  const open = async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host as unknown as Element);
    flushSync(() => root.render(<Probe />));
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => undefined);
    return { text: () => host.textContent, close: () => flushSync(() => root.unmount()) };
  };
  try {
    setTeamViewForTests(memberView("member-a"));
    setWorkspacesForTests(memberWorkspaces("atlas", "reach-with-unassigned"));
    const store = memoryFilesSnapshotStore();
    resetFilesClientCacheForTests(store);
    globalThis.fetch = (async () => Response.json(body, { headers: { ETag: ETAG, [FILES_AUTHORITY_HEADER]: memberStamp("member-a", "atlas", "reach-with-unassigned") } })) as unknown as typeof fetch;
    const first = await open();
    expect(first.text()).toBe("/sessions/unassigned.jsonl");
    persistFilesSnapshotForTests();
    await Promise.resolve();
    expect(store.current()?.text).toBe(JSON.stringify(body));
    first.close();
    // Control: the same reach in the next document paints the saved board with its network held.
    resetFilesClientCacheForTests(store);
    globalThis.fetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const same = await open();
    expect(same.text()).toBe("/sessions/unassigned.jsonl");
    same.close();
    // The placement moved: the server's view names another reach, and nothing saved paints.
    for (const reach of ["reach-without-unassigned", undefined]) {
      setWorkspacesForTests(memberWorkspaces("atlas", reach));
      resetFilesClientCacheForTests(store);
      const headers: Headers[] = [];
      globalThis.fetch = ((_url: string, init: RequestInit) => {
        headers.push(new Headers(init.headers));
        return new Promise<Response>(() => {});
      }) as unknown as typeof fetch;
      const moved = await open();
      expect({ reach, text: moved.text() }).toEqual({ reach, text: "empty" });
      expect(headers.length).toBeGreaterThan(0);
      expect(headers.some(row => row.has("if-none-match"))).toBe(false);
      moved.close();
    }
    // An answer stamped for the earlier reach is not stored under the current one.
    setWorkspacesForTests(memberWorkspaces("atlas", "reach-without-unassigned"));
    const fresh = memoryFilesSnapshotStore();
    resetFilesClientCacheForTests(fresh);
    globalThis.fetch = (async () => Response.json(body, { headers: { ETag: ETAG, [FILES_AUTHORITY_HEADER]: memberStamp("member-a", "atlas", "reach-with-unassigned") } })) as unknown as typeof fetch;
    const late = await open();
    persistFilesSnapshotForTests();
    await Promise.resolve();
    expect(fresh.current()).toBeNull();
    late.close();
  } finally {
    setTeamViewForTests(null);
    setWorkspacesForTests(null);
  }
});

test("a change of reach asks for the new catalog without waiting for storage, and a change of member still reads it", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");
  const store = memoryFilesSnapshotStore();
  const read = store.read;
  let reads = 0;
  let hold = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  store.read = async () => { reads += 1; const saved = await read(); if (hold) await held; return saved; };
  const turns = async () => { for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host as unknown as Element);
  try {
    setTeamViewForTests(memberView("member-a"));
    setWorkspacesForTests(memberWorkspaces("atlas"));
    resetFilesClientCacheForTests(store);
    let requests = 0;
    globalThis.fetch = (async (url: string) => {
      if (!url.startsWith("/api/files")) return new Response(null, { status: 503 });
      requests += 1;
      return Response.json(BODY, { headers: { ETag: ETAG } });
    }) as unknown as typeof fetch;
    flushSync(() => root.render(<Probe />));
    await turns();
    expect(reads).toBe(1);
    // The same member, one project moved, with every storage read held.
    hold = true;
    requests = 0;
    setWorkspacesForTests(memberWorkspaces("harbor"));
    await turns();
    flushSync(() => undefined);
    expect({ reads, asked: requests > 0, text: host.textContent }).toEqual({ reads: 1, asked: true, text: "/sessions/alpha.jsonl,/sessions/beta.jsonl" });
    // Another member may have a board saved here: that read is awaited.
    requests = 0;
    setTeamViewForTests(memberView("member-b"));
    setWorkspacesForTests(memberWorkspaces("harbor", undefined, "member-b"));
    await turns();
    expect({ reads, requests }).toEqual({ reads: 2, requests: 0 });
    release();
    await turns();
    expect(requests).toBeGreaterThan(0);
  } finally {
    release();
    flushSync(() => root.unmount());
    setTeamViewForTests(null);
    setWorkspacesForTests(null);
  }
});

test("an unchanged answer re-stamps the catalog it confirms", async () => {
  const first = memberStamp("member-a", "atlas");
  const second = memberStamp("member-b", "atlas");
  let stamp: string | null = first;
  let status = 200;
  const { fetcher } = recordingFetcher(() => {
    const headers = { ETag: ETAG, ...(stamp ? { [FILES_AUTHORITY_HEADER]: stamp } : {}) };
    return status === 200 ? Response.json(BODY, { headers }) : new Response(null, { status, headers });
  });
  const cache = createFilesClientCache(fetcher);
  await cache.revalidate();
  expect(cache.certifiedGlobal()?.served).toBe(first);
  status = 304;
  stamp = second;
  await cache.revalidate();
  expect(cache.certifiedGlobal()?.served).toBe(second);
  stamp = null;
  await cache.revalidate();
  expect(cache.certifiedGlobal()?.served).toBeUndefined();
  cache.dispose();
});
