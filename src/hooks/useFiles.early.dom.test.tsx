/** The catalog read the document starts before the application loads (src/lib/client/earlyFiles.ts). */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { TeamView, WorkspacesView } from "@/lib/team/contract";
import type { BoardTask } from "@/lib/tasks/types";
import type { EarlyFiles } from "@/lib/client/earlyFiles";

mock.module("./runtimeBus", () => ({
  isRuntimeUiEnabled: () => false,
  getRuntimeBus: () => ({ getState: () => ({ connection: "live" }), subscribe: () => () => {}, subscribeFilesRevision: () => () => {} }),
}));
// The page exists before the application's modules load, as in a browser.
const dom = new Window();
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event });

const { applyPushedRows, applyTaskSnapshot, resetFilesClientCacheForTests, useFiles } = await import("./useFiles");
const { EARLY_FILES_BOOT_SCRIPT, EARLY_FILES_MAX_AGE_MS, EARLY_FILES_SILENCE_MS, EARLY_FILES_URL, FILES_SAVED_KEY, FILES_SAVED_MAX_AGE_MS } = await import("@/lib/client/earlyFiles");
const { FILES_AUTHORITY_HEADER, filesAuthorityStamp, memberAuthoritySignature } = await import("@/lib/filesAuthority");
const { setTeamViewForTests } = await import("@/components/team/teamClient");
const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");
const { TASKS_CHANGED_EVENT } = await import("@/components/tasks/taskApi");
const { PIPELINES_CHANGED_EVENT } = await import("@/components/pipelines/pipelineEvents");
const { FILES_CHANGED_EVENT } = await import("@/lib/filesEvents");

const early = dom as unknown as { __llvEarlyFiles?: EarlyFiles };
const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
/** Waits at the silence limit that started. A test lets them pass by hand. */
let silences: Array<() => void> = [];
beforeEach(() => {
  silences = [];
  globalThis.setTimeout = ((work: () => void, ms?: number) => {
    if (ms === undefined || ms < 1_000) return originalSetTimeout(work, ms);
    if (ms > EARLY_FILES_SILENCE_MS - 1_000 && ms <= EARLY_FILES_SILENCE_MS) silences.push(work);
    return originalSetTimeout(() => {}, 0);
  }) as unknown as typeof setTimeout;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
  delete early.__llvEarlyFiles;
  setTeamViewForTests(null);
  setWorkspacesForTests(null);
  resetFilesClientCacheForTests();
});
afterAll(() => { dom.close(); });

const spaces: WorkspacesView = { mode: "team", canManage: false, workspaces: [
  { id: "space", name: "Space", color: "sky", createdAt: "2030-01-01T00:00:00Z", projects: ["atlas"] }] };
const view = (id: string): TeamView => ({ mode: "team", me: { id, name: "Member", role: "member", status: "active", color: "sky", initials: "M", telegram: null },
  members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
const confirm = (id: string) => { setTeamViewForTests(view(id)); setWorkspacesForTests(spaces); };
const stamp = (id: string) => filesAuthorityStamp(id, memberAuthoritySignature({
  memberId: id, role: "member", canManage: false, managedWorkspaceIds: [], workspaces: [{ id: "space", projects: ["atlas"] }], reach: "" }));
const task = (text: string) => ({ id: "task-1", text, status: "inbox", assignments: [], createdAt: "2030-01-01T00:00:00Z", updatedAt: "2030-01-01T00:00:00Z", project: "atlas" }) as unknown as BoardTask;
const body = (name: string) => JSON.stringify({ files: [{ path: `/sessions/${name}.jsonl`, title: name, project: "atlas" }], tasks: [task(name)] });
const answer = (name: string, id: string, content: BodyInit = body(name)) => new Response(content,
  { headers: { ETag: `"${name}"`, [FILES_AUTHORITY_HEADER]: stamp(id), "x-llv-files-built": "e.4.2" } });
const turns = async () => { for (let index = 0; index < 12; index += 1) await new Promise((resolve) => originalSetTimeout(resolve, 0)); flushSync(() => undefined); };

/** A page opened by `reader`'s cookie. Its usual catalog reads answer "asked";
    a conditional one answers that nothing changed. */
function openPage(reader: string) {
  const reads: Array<{ url: string; headers: Record<string, string> }> = [];
  const page = { reader, reads, conditional: 0, shown: [] as string[], data: null as ReturnType<typeof useFiles> | null, text: () => page.shown.at(-1), close: () => {} };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const headers = new Headers(init?.headers);
    if (headers.has("if-none-match") && url === EARLY_FILES_URL) page.conditional += 1;
    if (headers.has("if-none-match")) return new Response(null, { status: 304, headers: { [FILES_AUTHORITY_HEADER]: stamp(page.reader) } });
    if (url === EARLY_FILES_URL) reads.push({ url, headers: Object.fromEntries(headers) });
    return answer("asked", page.reader);
  }) as unknown as typeof fetch;
  resetFilesClientCacheForTests();
  function Probe() {
    const data = useFiles(null);
    page.data = data;
    page.shown.push(data.files.map((file) => file.title).join(",") || "empty");
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(<Probe />));
  page.close = () => flushSync(() => root.unmount());
  return page;
}

/** Runs the document's inline script over `page`, with a server answered by hand. */
function boot(pathname: string, hash = "", visibility = "visible", savedAt: number | null = null, page: { __llvEarlyFiles?: EarlyFiles } = {}) {
  const asked: Array<{ url: string; init: RequestInit }> = [];
  const timers: Array<{ work: () => void; ms: number }> = [];
  let release!: (response: Response) => void;
  let refuse!: (error: Error) => void;
  const pending = new Promise<Response>((resolve, reject) => { release = resolve; refuse = reject; });
  new Function("window", "location", "document", "localStorage", "fetch", "setTimeout", EARLY_FILES_BOOT_SCRIPT)(page, { pathname, hash },
    { visibilityState: visibility }, { getItem: (key: string) => (savedAt !== null && key === FILES_SAVED_KEY ? String(savedAt) : null) },
    (url: string, init: RequestInit) => { asked.push({ url, init }); init.signal!.addEventListener("abort", () => refuse(new Error("aborted"))); return pending; },
    (work: () => void, ms: number) => { timers.push({ work, ms }); });
  expect(Boolean(page.__llvEarlyFiles)).toBe(asked.length === 1);
  return { asked, page, timers, release, refuse };
}

/** The document of the page about to open asked `age` ms ago. */
function hold(age = 0) {
  const { release, refuse } = boot("/", "", "visible", null, early);
  const held = early.__llvEarlyFiles!;
  held.at -= age;
  held.seen -= age;
  /** The server says nothing for the whole limit. */
  const fallSilent = () => { held.seen -= EARLY_FILES_SILENCE_MS; silences.at(-1)!(); };
  return { held, stop: held.stop, release, refuse, fallSilent };
}

/** A body that arrives in two parts. */
function slowBody(name: string) {
  const bytes = new TextEncoder().encode(body(name));
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { source = controller; controller.enqueue(bytes.slice(0, 20)); } });
  return { stream, finish: () => { source.enqueue(bytes.slice(20)); source.close(); } };
}

test.each(["before the headers", "between the headers and the end of the body", "after the whole answer"])(
  "the document's answer is the only whole catalog read when the reader is confirmed %s", async (moment) => {
    const held = hold();
    const page = openPage("member-a");
    const slow = slowBody("early");
    const steps = [() => held.release(answer("early", "member-a", slow.stream)), slow.finish];
    steps.splice(moment.startsWith("before") ? 0 : moment.startsWith("between") ? 1 : 2, 0, () => confirm("member-a"));
    for (const step of steps) { step(); await turns(); }
    expect(page.text()).toBe("early");
    expect(page.reads).toEqual([]);
    expect(early.__llvEarlyFiles).toBeUndefined();
    page.close();
  });

test("the board from the document's answer equals the board from the usual read of the same answer", async () => {
  const usual = openPage("member-a");
  await turns();
  confirm("member-a");
  await turns();
  const expected = JSON.stringify(usual.data);
  expect(usual.reads.length).toBeGreaterThan(0);
  usual.close();
  setTeamViewForTests(null);
  setWorkspacesForTests(null);

  const held = hold();
  const page = openPage("member-a");
  held.release(answer("asked", "member-a"));
  confirm("member-a");
  await turns();
  expect(page.reads).toEqual([]);
  expect(JSON.stringify(page.data)).toBe(expected);
  page.close();
});

test("an account changed between the page and the confirmation never sees the first account's rows", async () => {
  const held = hold();
  held.release(answer("early", "member-a"));
  const page = openPage("member-b");
  await turns();
  expect(page.text()).toBe("empty");
  confirm("member-b");
  await turns();
  expect(page.shown).not.toContain("early");
  expect(page.text()).toBe("asked");
  expect(held.stop.signal.aborted).toBe(true);
  page.close();
});

test("an account changed while the answer is on its way never sees the first account's rows", async () => {
  for (const part of ["headers", "body"] as const) {
    const held = hold();
    const page = openPage("member-b");
    const slow = slowBody("early");
    confirm("member-a");
    if (part === "body") held.release(answer("early", "member-a", slow.stream));
    await turns();
    confirm("member-b");
    await turns();
    if (part === "headers") held.release(answer("early", "member-a", slow.stream));
    slow.finish();
    await turns();
    expect(page.shown).not.toContain("early");
    expect(page.text()).toBe("asked");
    page.close();
    setTeamViewForTests(null);
    setWorkspacesForTests(null);
  }
});

test("a refusal, a failure, an unstamped answer and an old answer load the usual way", async () => {
  const cases: Array<[string, () => void]> = [
    ["401", () => hold().release(new Response(null, { status: 401 }))],
    ["403", () => hold().release(new Response("{}", { status: 403 }))],
    ["503", () => hold().release(new Response("{}", { status: 503 }))],
    ["network", () => hold().refuse(new Error("offline"))],
    ["unstamped", () => hold().release(new Response(body("early")))],
    ["old", () => hold(EARLY_FILES_MAX_AGE_MS + 1).release(answer("early", "member-a"))],
  ];
  for (const [name, start] of cases) {
    start();
    const page = openPage("member-a");
    confirm("member-a");
    await turns();
    expect([name, page.text()]).toEqual([name, "asked"]);
    expect(page.shown).not.toContain("early");
    page.close();
    setTeamViewForTests(null);
    setWorkspacesForTests(null);
  }
});

test.each(["no headers", "a body that stops"])("an early request with %s holds the board only for the silence limit", async (kind) => {
  expect(EARLY_FILES_SILENCE_MS).toBeLessThanOrEqual(8_000);
  const held = hold();
  const page = openPage("member-a");
  if (kind !== "no headers") held.release(answer("early", "member-a", slowBody("early").stream));
  confirm("member-a");
  await turns();
  expect(page.reads).toEqual([]);
  held.fallSilent();
  await turns();
  expect(page.text()).toBe("asked");
  expect(held.stop.signal.aborted).toBe(true);
  page.close();
});

test("time the scripts took counts towards the silence limit", async () => {
  hold(EARLY_FILES_SILENCE_MS);
  const page = openPage("member-a");
  confirm("member-a");
  await turns();
  expect(page.text()).toBe("asked");
  page.close();
});

test("a reader nobody confirms gets the usual read after the silence limit", async () => {
  hold().release(answer("early", "member-a"));
  const page = openPage("member-a");
  await turns();
  expect(page.reads).toEqual([]);
  silences.at(-1)!();
  await turns();
  expect(page.shown).not.toContain("early");
  expect(page.text()).toBe("asked");
  page.close();
});

test("an edit made before the first answer arrives is not overwritten by it", async () => {
  // The document's answer was built before the edit and still carries the old text.
  const held = hold();
  const page = openPage("member-a");
  confirm("member-a");
  await turns();
  applyTaskSnapshot(task("edited"));
  await turns();
  held.release(answer("early", "member-a"));
  await turns();
  window.dispatchEvent(new Event(TASKS_CHANGED_EVENT));
  await turns();
  expect(page.shown).not.toContain("early");
  expect(page.data!.tasks.map((row) => row.text)).not.toContain("early");
  expect(page.text()).toBe("asked");
  page.close();
});

test("a body that keeps arriving is never silent, however long it takes", async () => {
  const held = hold();
  const page = openPage("member-a");
  const slow = slowBody("early");
  confirm("member-a");
  held.release(answer("early", "member-a", slow.stream));
  await turns();
  // The first wait ends, but a piece arrived in the meantime.
  silences.at(-1)!();
  await turns();
  expect(page.reads).toEqual([]);
  slow.finish();
  await turns();
  expect(page.text()).toBe("early");
  page.close();
});

test("a row the server pushed keeps the early answer and asks once more behind it", async () => {
  const held = hold();
  const page = openPage("member-a");
  applyPushedRows([], [task("pushed")]);
  await turns();
  held.release(answer("early", "member-a"));
  confirm("member-a");
  await turns();
  expect(page.shown).toContain("early");
  expect(page.reads).toEqual([]);
  expect(page.conditional).toBeGreaterThan(0);
  page.close();

  // The same open without a pushed row asks one time less.
  const asked = page.conditional;
  setTeamViewForTests(null);
  setWorkspacesForTests(null);
  const quiet = hold();
  const other = openPage("member-a");
  await turns();
  quiet.release(answer("early", "member-a"));
  confirm("member-a");
  await turns();
  expect(other.conditional).toBe(asked - 1);
  other.close();
});

test("rows pushed together draw the board once", async () => {
  const page = openPage("member-a");
  confirm("member-a");
  await turns();
  const before = page.shown.length;
  applyPushedRows([], ["one", "two", "three"].map((id) => ({ ...task(id), id })));
  expect(page.data!.tasks.map((row) => row.text)).toEqual(expect.arrayContaining(["one", "two", "three"]));
  expect(page.shown.length).toBe(before + 1);
  page.close();
});

test.each([TASKS_CHANGED_EVENT, PIPELINES_CHANGED_EVENT, FILES_CHANGED_EVENT])("%s before the reader is confirmed gives the early answer up", async (event) => {
  const held = hold();
  const page = openPage("member-a");
  held.release(answer("early", "member-a"));
  await turns();
  window.dispatchEvent(new Event(event));
  expect(held.stop.signal.aborted).toBe(true);
  confirm("member-a");
  await turns();
  expect(page.shown).not.toContain("early");
  expect(page.text()).toBe("asked");
  page.close();
});

test("the document asks early only for a visible, unpinned board this browser has not saved", () => {
  const asks = (...args: Parameters<typeof boot>) => boot(...args).asked.length === 1;
  expect(asks("/", "#p=atlas")).toBe(true);
  expect(asks("/", "", "visible", Date.now() - FILES_SAVED_MAX_AGE_MS - 1)).toBe(true);
  expect(asks("/", "", "visible", Date.now() - 1_000)).toBe(false);
  expect(asks("/", "#c=conversation_1")).toBe(false);
  expect(asks("/", "#p=atlas&f=/x.jsonl")).toBe(false);
  expect(asks("/", "", "hidden")).toBe(false);
  expect(asks("/activity")).toBe(false);
});

test("the document sends the application's own first request", async () => {
  const page = openPage("member-a");
  await turns();
  const { url, init } = boot("/").asked[0]!;
  expect({ url, headers: Object.fromEntries(new Headers(init.headers)) }).toEqual(page.reads[0]!);
  expect(Object.keys(init).sort()).toEqual(["headers", "signal"]);
  page.close();
});

test("an answer no application ever reads is dropped by the document", () => {
  const { page, timers } = boot("/");
  const held = page.__llvEarlyFiles!;
  expect(timers.map((timer) => timer.ms)).toEqual([EARLY_FILES_MAX_AGE_MS]);
  held.used = true;
  timers[0]!.work();
  expect(held.stop.signal.aborted).toBe(false);
  delete held.used;
  timers[0]!.work();
  expect(held.stop.signal.aborted).toBe(true);
  expect(page.__llvEarlyFiles).toBeUndefined();
});

test("the saved-board mark follows the browser's store", async () => {
  const { indexedDbFilesSnapshotStore } = await import("@/lib/client/filesSnapshotStore");
  /* One key of one IndexedDB store: requests succeed, then the transaction completes. */
  let stored: unknown;
  const later = (target: Record<string, unknown>, name: string) => queueMicrotask(() => (target[name] as (() => void) | undefined)?.());
  const request = (result: unknown) => { const made: Record<string, unknown> = { result }; later(made, "onsuccess"); return made; };
  const objectStore = () => ({ get: () => request(stored), put: (value: unknown) => { stored = value; return request(undefined); }, delete: () => { stored = undefined; return request(undefined); } });
  const transaction = () => { const made: Record<string, unknown> = { objectStore }; originalSetTimeout(() => later(made, "oncomplete"), 0); return made; };
  const marks = new Map<string, string>();
  const before = { indexedDB: globalThis.indexedDB, localStorage: globalThis.localStorage };
  Object.assign(globalThis, {
    indexedDB: { open: () => request({ transaction }) },
    localStorage: { setItem: (key: string, value: string) => marks.set(key, value), removeItem: (key: string) => marks.delete(key) },
  });
  try {
    const store = indexedDbFilesSnapshotStore()!;
    const savedAt = Date.now() - 5_000;
    const record = { authority: { owner: "member-a", signature: "s" }, version: 1, savedAt, etag: '"one"', text: "{}" };
    await store.write(record);
    expect(marks.get(FILES_SAVED_KEY)).toBe(String(savedAt));
    marks.clear();
    expect(await store.read()).toMatchObject(record);
    expect(marks.get(FILES_SAVED_KEY)).toBe(String(savedAt));
    await store.clear();
    expect(await store.read()).toBeNull();
    expect(marks.has(FILES_SAVED_KEY)).toBe(false);
  } finally {
    Object.assign(globalThis, before);
  }
});
