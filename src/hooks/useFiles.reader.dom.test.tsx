/** The two answers that say who is reading, asked by the document, and the saved board that waits for them (src/lib/client/earlyReader.ts). */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { useEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { EarlyReader } from "@/lib/client/earlyReader";
import type { TeamView, WorkspacesView } from "@/lib/team/contract";

mock.module("./runtimeBus", () => ({
  isRuntimeUiEnabled: () => false,
  getRuntimeBus: () => ({ getState: () => ({ connection: "live" }), subscribe: () => () => {}, subscribeFilesRevision: () => () => {} }),
}));
const dom = new Window();
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event });

const { browserCreationAuthority, resetFilesClientCacheForTests, useFiles } = await import("./useFiles");
const { EARLY_READER_BOOT_SCRIPT, EARLY_READER_MAX_AGE_MS, EARLY_READER_PATIENCE_MS, EARLY_READER_URLS } = await import("@/lib/client/earlyReader");
const { memoryFilesSnapshotStore } = await import("@/lib/client/filesSnapshotStore");
const { FILES_AUTHORITY_HEADER, filesAuthorityStamp } = await import("@/lib/filesAuthority");
const { refreshTeamView, setTeamViewForTests, useSignInRequired, useTeamView } = await import("@/components/team/teamClient");
const { setWorkspacesForTests, useWorkspaces } = await import("@/components/team/workspacesClient");

const early = dom as unknown as { __llvEarlyReader?: Record<string, EarlyReader> };
const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
/** Ends the page a failed test left open, before it can disturb the next one. */
let close: (() => void) | null = null;
/** The waits for a silent document request. A test lets them pass by hand. */
let patience: Array<() => void> = [];
beforeEach(() => {
  patience = [];
  globalThis.setTimeout = ((work: () => void, ms?: number) => {
    if (ms === undefined || ms < 1_000) return originalSetTimeout(work, ms);
    if (ms > EARLY_READER_PATIENCE_MS - 500 && ms <= EARLY_READER_PATIENCE_MS) patience.push(work);
    return originalSetTimeout(() => {}, 0);
  }) as unknown as typeof setTimeout;
});
afterEach(() => {
  close?.();
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
  delete early.__llvEarlyReader;
  setTeamViewForTests(null);
  setWorkspacesForTests(null);
  resetFilesClientCacheForTests();
});
afterAll(() => { dom.close(); });

type Role = "owner" | "member";
type Reader = { id: string; role: Role; projects: string[] };
const A: Reader = { id: "member-a", role: "member", projects: ["atlas"] };
const teamOf = (reader: Reader): TeamView => ({ mode: "team", me: { id: reader.id, name: "Member", role: reader.role, status: "active", color: "sky", initials: "M", telegram: null },
  members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
const spacesOf = (reader: Reader): WorkspacesView => ({ mode: "team", canManage: reader.role === "owner", managedWorkspaceIds: [], reach: reader.projects.join(),
  workspaces: [{ id: "space", name: "Space", color: "sky", createdAt: "2030-01-01T00:00:00Z", projects: reader.projects }] });
const authorityOf = (reader: Reader) => {
  setTeamViewForTests(teamOf(reader));
  setWorkspacesForTests(spacesOf(reader));
  const authority = browserCreationAuthority()!;
  setTeamViewForTests(null);
  setWorkspacesForTests(null);
  return authority;
};
const board = (name: string) => JSON.stringify({ files: [{ path: `/sessions/${name}.jsonl`, title: name, project: "atlas" }] });
const savedFor = (reader: Reader) => ({ authority: authorityOf(reader), version: 1, savedAt: Date.now() - 60_000, etag: '"saved"', text: board("saved") });
const refusal = (status: number) => Response.json({ error: "no", ...(status === 401 ? { code: "member_required" } : {}) }, { status });
const turns = async () => { for (let index = 0; index < 12; index += 1) await new Promise((resolve) => originalSetTimeout(resolve, 0)); flushSync(() => undefined); };

/** What the server answers: to the document, and to the application after it. */
type Server = { team: () => Response | Promise<Response>; workspaces: () => Response | Promise<Response> };
const server = (reader: Reader): Server => ({ team: () => Response.json(teamOf(reader)), workspaces: () => Response.json(spacesOf(reader)) });
const never = () => new Promise<Response>(() => {});

/** The document's script asks `first`; `age` ms later the application starts,
    asks `then`, and finds A's saved board. The list answers only when told to. */
async function open(first: Server | null, then: Server, { reader = A, age = 0 } = {}) {
  const authority = authorityOf(reader);
  const store = memoryFilesSnapshotStore(savedFor(A));
  const readStore = store.read;
  store.read = () => { page.reads += 1; return readStore(); };
  const asked: string[] = [];
  const answer = (from: Server) => async (url: string, init?: RequestInit) => {
    const path = url.split("?")[0]!;
    if (path === "/api/files") return new Promise<Response>((resolve) => { lists.push(resolve); });
    if (from === then) asked.push(url);
    init?.signal?.throwIfAborted();
    return path === "/api/team" ? from.team() : from.workspaces();
  };
  const lists: Array<(response: Response) => void> = [];
  if (first) {
    new Function("window", "location", "document", "fetch", EARLY_READER_BOOT_SCRIPT)(early, { pathname: "/", hash: "#p=atlas" },
      { visibilityState: "visible" }, answer(first));
    for (const held of Object.values(early.__llvEarlyReader!)) held.at -= age;
  }
  const document_ = { ...early.__llvEarlyReader };
  globalThis.fetch = answer(then) as unknown as typeof fetch;
  const page = { asked, store, document: document_, shown: [] as string[], reads: 0, restored: undefined as true | undefined, signIn: false, text: () => page.shown.at(-1),
    list: (make: () => Response) => { for (const resolve of lists.splice(0)) resolve(make()); },
    fresh: () => new Response(board("fresh"), { headers: { ETag: '"fresh"', [FILES_AUTHORITY_HEADER]: filesAuthorityStamp(authority.owner, authority.signature), "x-llv-files-built": "e.4.2" } }),
    close: () => {} };
  resetFilesClientCacheForTests(store);
  function Probe() {
    const team = useTeamView({ load: false });
    page.signIn = useSignInRequired();
    useWorkspaces({ enabled: team?.mode === "team" });
    useEffect(() => { void refreshTeamView(); }, []);
    const data = useFiles(null);
    page.restored = data.restored;
    page.shown.push(data.files.map((file) => file.title).join(",") || "empty");
    return null;
  }
  const root = createRoot(document.createElement("div") as unknown as Element);
  flushSync(() => root.render(<Probe />));
  page.close = () => { close = null; flushSync(() => root.unmount()); };
  close = page.close;
  await turns();
  return page;
}

test("the saved board stands on the document's two answers, before the list and without another reader request", async () => {
  const page = await open(server(A), server(A));
  expect(page.text()).toBe("saved");
  expect(page.restored).toBe(true);
  expect(page.asked).toEqual([]);
  page.list(page.fresh);
  await turns();
  expect(page.text()).toBe("fresh");
  expect(page.restored).toBeUndefined();
  page.close();
});

test("the saved record is read once, before the reader is confirmed, and a later reader's is read anew", async () => {
  const page = await open(server(A), server(A));
  expect(page.text()).toBe("saved");
  expect(page.reads).toBe(1);
  setTeamViewForTests(teamOf({ ...A, id: "member-b" }));
  await turns();
  expect(page.text()).toBe("empty");
  setTeamViewForTests(teamOf(A));
  await turns();
  expect(page.reads).toBe(3);
  page.close();
});

test("a list refused before the reader is confirmed clears the record that was already read", async () => {
  const page = await open(null, { team: never, workspaces: never });
  page.list(() => refusal(401));
  await turns();
  expect(page.store.current()).toBeNull();
  setTeamViewForTests(teamOf(A));
  setWorkspacesForTests(spacesOf(A));
  await turns();
  expect(page.shown).not.toContain("saved");
  page.close();
});

test("rows the server only confirms are still the saved board's", async () => {
  const page = await open(server(A), server(A));
  page.list(() => new Response(null, { status: 304, headers: { "x-llv-files-built": "e.4.2" } }));
  await turns();
  expect(page.text()).toBe("saved");
  expect(page.restored).toBe(true);
  page.close();
});

test("without the document's requests the application asks for both, as before", async () => {
  const page = await open(null, server(A));
  expect(page.asked).toEqual([...EARLY_READER_URLS]);
  expect(page.text()).toBe("saved");
  page.close();
});

test.each([
  ["refused with 401", () => refusal(401)], ["refused with 403", () => refusal(403)], ["failed with 503", () => refusal(503)],
  ["lost by the network", () => Promise.reject(new Error("offline"))],
] as Array<[string, () => Response | Promise<Response>]>)("document requests %s are asked again by the application", async (_name, fail) => {
  const page = await open({ team: fail, workspaces: fail }, server(A));
  expect(page.asked).toEqual([...EARLY_READER_URLS]);
  expect(page.signIn).toBe(false);
  expect(page.text()).toBe("saved");
  page.close();
});

test("document requests that hang hold the page for the patience only", async () => {
  expect(EARLY_READER_PATIENCE_MS).toBeLessThanOrEqual(2_000);
  const page = await open({ team: never, workspaces: never }, server(A));
  expect(page.asked).toEqual([]);
  expect(page.text()).toBe("empty");
  patience.splice(0).forEach((pass) => pass());
  await turns();
  patience.splice(0).forEach((pass) => pass());
  await turns();
  expect(page.asked).toEqual([...EARLY_READER_URLS]);
  expect(page.text()).toBe("saved");
  expect(Object.values(page.document).every((held) => held.stop.signal.aborted)).toBe(true);
  page.close();
});

test("a slow document answer still wins over the application's own request behind it", async () => {
  let release!: (response: Response) => void;
  const slow = new Promise<Response>((resolve) => { release = resolve; });
  const page = await open({ ...server(A), team: () => slow }, { ...server(A), team: never });
  patience.splice(0).forEach((pass) => pass());
  await turns();
  expect(page.asked).toEqual(["/api/team"]);
  release(Response.json(teamOf(A)));
  await turns();
  expect(page.text()).toBe("saved");
  page.close();
});

test("signed out: nothing of the saved board, and the page asks to sign in", async () => {
  const out: Server = { team: () => refusal(401), workspaces: () => refusal(401) };
  const page = await open(out, out);
  expect(page.signIn).toBe(true);
  expect(page.shown).not.toContain("saved");
  page.list(() => refusal(401));
  await turns();
  expect(page.shown).not.toContain("saved");
  page.close();
});

test.each([
  ["another account", { ...A, id: "member-b" }],
  ["the same account with another role", { ...A, role: "owner" }],
  ["the same account with a project taken away", { ...A, projects: [] }],
] as Array<[string, Reader]>)("%s sees nothing of the saved board", async (_name, reader) => {
  const page = await open(server(reader), server(reader), { reader });
  expect(page.asked).toEqual([]);
  expect(page.text()).toBe("empty");
  page.list(page.fresh);
  await turns();
  expect(page.shown).not.toContain("saved");
  expect(page.text()).toBe("fresh");
  page.close();
});

test("answers about two accounts, one from each request, show nothing of the saved board", async () => {
  const B: Reader = { id: "member-b", role: "member", projects: ["borealis"] };
  for (const mixed of [{ ...server(A), workspaces: server(B).workspaces }, { ...server(A), team: server(B).team }]) {
    const page = await open(mixed, mixed);
    expect(page.shown).not.toContain("saved");
    page.close();
    setTeamViewForTests(null);
    setWorkspacesForTests(null);
  }
});

test("an old document answer no longer says who is reading", async () => {
  const out: Server = { team: () => refusal(401), workspaces: () => refusal(401) };
  const page = await open(server(A), out, { age: EARLY_READER_MAX_AGE_MS + 1 });
  expect(page.asked).toContain("/api/team");
  expect(page.signIn).toBe(true);
  expect(page.shown).not.toContain("saved");
  page.close();
});

test.each([401, 403])("access that ended while the scripts loaded: the first list answer, %d, clears the screen and the disk", async (status) => {
  const page = await open(server(A), { team: () => refusal(status), workspaces: () => refusal(status) });
  page.list(() => refusal(status));
  await turns();
  expect(page.text()).toBe("empty");
  expect(page.store.current()).toBeNull();
  page.close();
});

test("a sign-out noticed after the saved board stood takes it off the screen", async () => {
  const then = server(A);
  const page = await open(server(A), then);
  expect(page.text()).toBe("saved");
  then.team = () => refusal(401);
  await refreshTeamView();
  await turns();
  expect(page.signIn).toBe(true);
  expect(page.text()).toBe("empty");
  page.close();
});

test("each answer is used once: a later read asks the server", async () => {
  const page = await open(server(A), server(A));
  await refreshTeamView();
  expect(page.asked).toEqual(["/api/team"]);
  page.close();
});

test("the document asks for the reader on every visible board open and nowhere else", () => {
  const asks = (pathname: string, hash = "", visibility = "visible") => {
    const urls: Array<[string, RequestInit]> = [];
    new Function("window", "location", "document", "fetch", EARLY_READER_BOOT_SCRIPT)({}, { pathname, hash }, { visibilityState: visibility },
      (url: string, init: RequestInit) => { urls.push([url, init]); return never(); });
    return urls;
  };
  for (const hash of ["", "#p=atlas", "#c=conversation_1"]) expect(asks("/", hash).map(([url]) => url)).toEqual([...EARLY_READER_URLS]);
  expect(asks("/", "", "hidden")).toEqual([]);
  expect(asks("/sign-in")).toEqual([]);
  // Nothing in the requests names a reader: only the browser's cookie does.
  for (const [, init] of asks("/")) expect(Object.keys(init).sort()).toEqual(["cache", "signal"]);
});
