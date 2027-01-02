/** Who is reading, asked by the document and confirmed by the application, and the saved board that waits for it (src/lib/client/earlyReader.ts). */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { requestFilesRefresh } from "@/lib/filesEvents";
import type { EarlyReader } from "@/lib/client/earlyReader";
import type { TeamView, WorkspacesView } from "@/lib/team/contract";

mock.module("./runtimeBus", () => ({
  isRuntimeUiEnabled: () => false,
  getRuntimeBus: () => ({ getState: () => ({ connection: "live" }), subscribe: () => () => {}, subscribeFilesRevision: () => () => {} }),
}));
const dom = new Window();
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event });

const { browserCreationAuthority, resetFilesClientCacheForTests, useFiles } = await import("./useFiles");
const { EARLY_READER_BOOT_SCRIPT, EARLY_READER_MAX_AGE_MS, EARLY_READER_PATIENCE_MS, EARLY_READER_URL } = await import("@/lib/client/earlyReader");
const { memoryFilesSnapshotStore } = await import("@/lib/client/filesSnapshotStore");
const { FILES_AUTHORITY_HEADER, filesAuthorityStamp } = await import("@/lib/filesAuthority");
const { openReader, refreshTeamView, setTeamViewForTests, useSignInRequired, useTeamView } = await import("@/components/team/teamClient");
const { refreshWorkspaces, setWorkspacesForTests, useWorkspaces } = await import("@/components/team/workspacesClient");

const TEAM = "/api/team";
const SPACES = "/api/team/workspaces";
const early = dom as unknown as { __llvEarlyReader?: EarlyReader };
const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
const START = 1_900_000_000_000;

/** Ends the page a failed test left open, before it can disturb the next one. */
let close: (() => void) | null = null;
/** The clock stands still and every wait is held; `pass` moves both. */
let now = START;
let waits = new Map<object, { at: number; work: () => void }>();
beforeEach(() => {
  now = START;
  waits = new Map();
  Date.now = () => now;
  globalThis.setTimeout = ((work: () => void, ms = 0) => {
    const id = { unref: () => id, ref: () => id };
    waits.set(id, { at: now + ms, work });
    return id;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: object) => { waits.delete(id); }) as unknown as typeof clearTimeout;
});
afterEach(() => {
  close?.();
  Object.assign(globalThis, { fetch: real.fetch, setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
  Date.now = real.now;
  delete early.__llvEarlyReader;
  setTeamViewForTests(null);
  setWorkspacesForTests(null);
  resetFilesClientCacheForTests();
});
afterAll(() => { dom.close(); });

/** Lets everything already answered run through promises and React. The turns
    belong to the runtime, so no wait of the page passes with them. */
const turns = async () => { for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve)); flushSync(() => undefined); };
const pass = async (ms: number) => {
  now += ms;
  for (const [id, wait] of [...waits]) if (wait.at <= now) { waits.delete(id); wait.work(); }
  await turns();
};

type Role = "owner" | "member";
type Reader = { id: string; role: Role; projects: string[] };
const A: Reader = { id: "member-a", role: "member", projects: ["atlas"] };
/** Another account that reads exactly what A reads. */
const TWIN: Reader = { ...A, id: "member-b" };
const REDUCED: Reader = { ...A, projects: [] };
const teamOf = (reader: Reader): TeamView => ({ mode: "team", me: { id: reader.id, name: "Member", role: reader.role, status: "active", color: "sky", initials: "M", telegram: null },
  members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
const spacesOf = (reader: Reader): WorkspacesView => ({ mode: "team", reader: { id: reader.id, role: reader.role }, canManage: reader.role === "owner", managedWorkspaceIds: [], reach: reader.projects.join(),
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

type Answer = () => Response | Promise<Response>;
/** What the server answers whoever holds the cookie. */
type Server = Record<typeof TEAM | typeof SPACES, Answer>;
const server = (reader: Reader): Server => ({ [TEAM]: () => Response.json(teamOf(reader)), [SPACES]: () => Response.json(spacesOf(reader)) });
const signedOut: Server = { [TEAM]: () => refusal(401), [SPACES]: () => refusal(401) };
const never = () => new Promise<Response>(() => {});
/** An answer the server made already, on its way until `release`. */
const held = (make: () => Response) => {
  const response = make();
  let release!: () => void;
  const answer = new Promise<Response>((resolve) => { release = () => resolve(response); });
  return { answer: () => answer, release: async () => { release(); await turns(); } };
};

/** The document asks `first`. `age` ms later the application's modules load and
    ask `then`, and A's saved board is on the disk. A list answers only when
    told to. Replace `page.server` to change who holds the cookie. */
async function open(first: Answer | null, then: Server, { age = 0, saved = savedFor(A), silentDisk = false } = {}) {
  const store = memoryFilesSnapshotStore(saved);
  const stamps = new Map([A, TWIN, REDUCED].map((reader) => { const authority = authorityOf(reader); return [reader, filesAuthorityStamp(authority.owner, authority.signature)]; }));
  const readStore = store.read;
  store.read = () => { page.reads += 1; return silentDisk ? new Promise(() => {}) : readStore(); };
  const lists: Array<(response: Response) => void> = [];
  const page = { server: then, store, asked: [] as string[], document: undefined as EarlyReader | undefined, shown: [] as string[], members: [] as string[], reads: 0,
    restored: undefined as true | undefined, signIn: false, text: () => page.shown.at(-1), lists: () => lists.length,
    list: async (make: Answer) => { for (const resolve of lists.splice(0)) resolve(await make()); await turns(); },
    /** The list, served to `reader`. */
    fresh: (reader: Reader) => () => new Response(board(`fresh ${reader.id}`), { headers: { ETag: `"fresh-${reader.id}"`, [FILES_AUTHORITY_HEADER]: stamps.get(reader)!, "x-llv-files-built": "e.4.2" } }),
    close: () => {} };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = url.split("?")[0]!;
    if (path === "/api/files") return new Promise<Response>((resolve) => { lists.push(resolve); });
    page.asked.push(url);
    init?.signal?.throwIfAborted();
    return page.server[path as keyof Server]();
  }) as unknown as typeof fetch;
  if (first) {
    new Function("window", "location", "document", "fetch", EARLY_READER_BOOT_SCRIPT)(early, { pathname: "/", hash: "#p=atlas" },
      { visibilityState: "visible" }, async () => first());
    page.document = early.__llvEarlyReader;
    await turns();
  }
  now += age;
  /* The modules load: the reader is asked for, then the disk is read. */
  openReader();
  resetFilesClientCacheForTests(store);
  function Probe() {
    const team = useTeamView();
    if (team?.mode === "team") page.members.push(`${team.me?.id} ${team.me?.role}`);
    page.signIn = useSignInRequired();
    useWorkspaces({ enabled: team?.mode === "team" });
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

test("a restart during the opening team read retries once for all subscribers", async () => {
  const page = await open(null, { ...server(A), [TEAM]: () => refusal(503) });
  expect(page.asked).toEqual([TEAM]);
  expect(page.text()).toBe("empty");
  page.server = server(A);
  await pass(2000);
  expect(page.text()).toBe("saved");
  await pass(30_000);
  expect(page.asked).toEqual([TEAM, TEAM, SPACES]);
});

test("the saved board stands before the list, on the one answer the application asked for itself", async () => {
  const page = await open(server(A)[TEAM], server(A));
  expect(page.asked).toEqual([SPACES]);
  expect(page.text()).toBe("saved");
  expect(page.restored).toBe(true);
  await page.list(page.fresh(A));
  expect(page.text()).toBe("fresh member-a");
  expect(page.restored).toBeUndefined();
  expect(page.shown.slice(page.shown.indexOf("saved"))).not.toContain("empty");
});

test("until the application's own answer is there, the document's draws nothing", async () => {
  const spaces = held(() => Response.json(spacesOf(A)));
  const page = await open(server(A)[TEAM], { ...server(A), [SPACES]: spaces.answer });
  expect(page.shown).not.toContain("saved");
  await spaces.release();
  expect(page.text()).toBe("saved");
});

test("a late reader confirmation restores the board through a failed list and the retry replaces it", async () => {
  const spaces = held(() => Response.json(spacesOf(A)));
  const page = await open(server(A)[TEAM], { ...server(A), [SPACES]: spaces.answer });
  expect(page.reads).toBe(1);
  expect(page.shown).not.toContain("saved");
  await spaces.release();
  expect(page.text()).toBe("saved");
  await page.list(() => refusal(503));
  expect(page.restored).toBe(true);
  expect(page.text()).toBe("saved");
  // Late confirmation supersedes the initial request. Exercise the same
  // explicit retry as a reader tapping Retry on the degraded board.
  requestFilesRefresh();
  await turns();
  expect(page.lists()).toBe(1);
  await page.list(page.fresh(A));
  expect(page.text()).toBe("fresh member-a");
  expect(page.shown.slice(page.shown.indexOf("saved"))).not.toContain("empty");
});

/* The document was answered for A. Then, before the scripts started: */
const CHANGES: Array<[string, Server]> = [
  ["a sign-out", signedOut],
  ["another account with the same projects", server(TWIN)],
  ["a project taken away", server(REDUCED)],
  ["another role", server({ ...A, role: "owner" })],
];
for (const [change, after] of CHANGES) for (const slow of [null, TEAM, SPACES] as const) {
  test(`${change} before the scripts start: no render shows A's saved board while the list hangs (${slow ?? "neither answer"} late)`, async () => {
    const late = slow ? held(after[slow] as () => Response) : null;
    const page = await open(server(A)[TEAM], late ? { ...after, [slow!]: late.answer } : after);
    await pass(600);
    await late?.release();
    await pass(EARLY_READER_PATIENCE_MS);
    expect(page.shown).not.toContain("saved");
    expect(page.text()).toBe("empty");
    // Nor does the page call the reader by A's name or role, unless both are theirs.
    if (change !== "a project taken away") expect(page.members).not.toContain(`${A.id} ${A.role}`);
    if (after === signedOut) expect(page.signIn).toBe(true);
    if (after === signedOut) await page.list(() => refusal(401));
    expect(page.shown).not.toContain("saved");
  });
}

/* One of the two answers fails or hangs, and the cookie moves while the other
   question is asked again. Either answer can be the one that still says A. */
for (const [who, next] of [["another account with the same projects", TWIN], ["the same account with less access", REDUCED]] as const) {
  for (const [how, broken] of [["fails", () => refusal(503)], ["hangs", never]] as Array<[string, Answer]>) {
    for (const moved of [1, 2]) {
      test(`the first workspaces answer ${how}, and question ${moved + 1} is answered to ${who}: nothing of A's is drawn`, async () => {
        let asked = 0;
        const ask = (path: typeof TEAM | typeof SPACES) => () => {
          const reader = asked >= moved ? next : A;
          asked += 1;
          return asked === 1 ? broken() : server(reader)[path]();
        };
        const page = await open(server(A)[TEAM], { [TEAM]: ask(TEAM), [SPACES]: ask(SPACES) });
        await pass(EARLY_READER_PATIENCE_MS);
        await pass(EARLY_READER_MAX_AGE_MS);
        expect(page.asked.slice(0, 2)).toEqual([SPACES, TEAM]);
        expect(page.shown).not.toContain("saved");
        // A hanging answer confirms nobody; a failed one is asked for again.
        expect(browserCreationAuthority()?.owner).toBe(how === "fails" ? next.id : undefined);
      });
    }
    test(`the document's team ${how} and the application's answers are ${who}'s, in both orders: nothing of A's is drawn`, async () => {
      for (const slow of [TEAM, SPACES] as const) {
        const late = held(() => server(next)[slow]() as Response);
        const page = await open(how === "fails" ? () => refusal(503) : never, { ...server(next), [slow]: late.answer });
        await pass(EARLY_READER_PATIENCE_MS);
        await late.release();
        expect(page.shown).not.toContain("saved");
        expect(browserCreationAuthority()?.owner).toBe(next.id);
        page.close();
        setTeamViewForTests(null);
        setWorkspacesForTests(null);
      }
    });
  }
}

test("team news about somebody else leaves the earlier workspaces standing for nobody", async () => {
  const page = await open(server(A)[TEAM], server(A));
  expect(page.text()).toBe("saved");
  const spaces = held(() => Response.json(spacesOf(TWIN)));
  page.server = { ...server(TWIN), [SPACES]: spaces.answer };
  await refreshTeamView();
  await turns();
  expect(browserCreationAuthority()).toBeNull();
  expect(page.text()).toBe("empty");
  await spaces.release();
  expect(browserCreationAuthority()?.owner).toBe(TWIN.id);
  expect(page.text()).toBe("empty");
});

/* The list names the reader too, and it can be the newest to do so. */
test.each([["team", TEAM], ["workspaces", SPACES]] as const)("a late %s answer about A never undoes the list served to somebody else", async (_name, slow) => {
  for (const next of [TWIN, REDUCED]) {
    const late = held(() => server(A)[slow]() as Response);
    const page = await open(slow === TEAM ? late.answer : server(A)[TEAM], slow === SPACES ? { ...server(A), [SPACES]: late.answer } : server(next));
    await page.list(page.fresh(next));
    expect(page.text()).toBe(`fresh ${next.id}`);
    const before = page.shown.length;
    page.server = server(next);
    await late.release();
    await pass(EARLY_READER_PATIENCE_MS);
    // The replacement list never answers: what stands is the newest the server said.
    expect(page.shown.slice(before).filter((text) => text !== `fresh ${next.id}`)).toEqual([]);
    expect(browserCreationAuthority()?.owner).toBe(next.id);
    page.close();
    setTeamViewForTests(null);
    setWorkspacesForTests(null);
  }
});

test("a list served to somebody else has the reader asked again, and the board stays while nobody answers", async () => {
  const page = await open(server(A)[TEAM], server(A));
  expect(page.text()).toBe("saved");
  page.asked.length = 0;
  const spaces = held(() => Response.json(spacesOf(TWIN)));
  page.server = { ...server(TWIN), [SPACES]: spaces.answer };
  await page.list(page.fresh(TWIN));
  expect(page.asked).toEqual([SPACES]);
  expect(browserCreationAuthority()).toBeNull();
  expect(page.text()).toBe("fresh member-b");
  await spaces.release();
  expect(browserCreationAuthority()?.owner).toBe(TWIN.id);
  expect(page.text()).toBe("fresh member-b");
  expect(page.shown.slice(page.shown.indexOf("fresh member-b"))).not.toContain("empty");
});

test("the saved record is read once, before the reader is confirmed, and a later reader's is read anew", async () => {
  const page = await open(server(A)[TEAM], server(A));
  expect(page.text()).toBe("saved");
  expect(page.reads).toBe(1);
  page.server = server(TWIN);
  await refreshWorkspaces();
  await turns();
  expect(page.text()).toBe("empty");
  expect(page.reads).toBe(2);
});

test("a list refused before the reader is confirmed clears the record that was already read", async () => {
  const page = await open(null, { [TEAM]: never, [SPACES]: never });
  await page.list(() => refusal(401));
  expect(page.store.current()).toBeNull();
  setTeamViewForTests(teamOf(A));
  setWorkspacesForTests(spacesOf(A));
  await turns();
  expect(page.shown).not.toContain("saved");
});

test("a disk that never answers holds the list for its bound only", async () => {
  const { EARLY_RECORD_WAIT_MS } = await import("@/lib/client/filesSnapshotStore");
  const page = await open(server(A)[TEAM], server(A), { silentDisk: true });
  expect(page.lists()).toBe(0);
  await pass(1_499);
  expect(page.lists()).toBe(0);
  await pass(1);
  expect(page.lists()).toBe(1);
  // The document's read has its own bound inside that one.
  expect(EARLY_RECORD_WAIT_MS).toBeLessThan(1_000);
  await page.list(page.fresh(A));
  expect(page.text()).toBe("fresh member-a");
});

test("rows the server only confirms are still the saved board's", async () => {
  const page = await open(server(A)[TEAM], server(A));
  await page.list(() => new Response(null, { status: 304, headers: { "x-llv-files-built": "e.4.2" } }));
  expect(page.text()).toBe("saved");
  expect(page.restored).toBe(true);
});

test("without the document's request the application asks for both, as before", async () => {
  const page = await open(null, server(A));
  expect(page.asked).toEqual([TEAM, SPACES]);
  expect(page.text()).toBe("saved");
});

/** A 200 that is no answer, for either endpoint. */
const UNUSABLE: Array<[string, () => Response]> = [
  ["cut short", () => new Response('{"mode":"team","me":{"id":"member-a"')],
  ["empty", () => new Response("")],
  ["an empty object", () => Response.json({})],
  ["null", () => Response.json(null)],
  ["a list", () => Response.json([])],
  ["a team that names nobody", () => Response.json({ mode: "team", me: null, members: [], canManage: false, workspaces: [] })],
  ["a team without its lists", () => Response.json({ mode: "team", me: { id: "member-a", role: "member" }, reader: { id: "member-a", role: "member" } })],
];
const FAILING: Array<[string, Answer]> = [
  ["refused with 401", () => refusal(401)], ["refused with 403", () => refusal(403)], ["failed with 503", () => refusal(503)],
  ["lost by the network", () => Promise.reject(new Error("offline"))], ...UNUSABLE,
];
test.each(FAILING)("a document answer that is %s is asked for again by the application", async (_name, fail) => {
  const page = await open(fail, server(A));
  expect(page.asked).toEqual([SPACES, TEAM]);
  expect(page.signIn).toBe(false);
  expect(page.text()).toBe("saved");
});

test.each(FAILING)("a first workspaces answer that is %s is asked for again without a reload", async (_name, fail) => {
  let answers = 0;
  const page = await open(server(A)[TEAM], { ...server(A), [SPACES]: () => (++answers === 1 ? fail() : server(A)[SPACES]()) });
  expect(page.asked).toEqual([SPACES, TEAM, SPACES]);
  expect(page.text()).toBe("saved");
});

test("a first workspaces answer that fails after the team is known is still asked for again", async () => {
  const first = held(() => refusal(503));
  let answers = 0;
  const page = await open(() => refusal(503), { ...server(A), [SPACES]: () => (++answers === 1 ? first.answer() : server(A)[SPACES]()) });
  expect(page.asked).toEqual([SPACES, TEAM]);
  await first.release();
  expect(page.asked).toEqual([SPACES, TEAM, SPACES]);
  expect(page.text()).toBe("saved");
});

test("an unusable answer never replaces one that stands", async () => {
  const page = await open(server(A)[TEAM], server(A));
  for (const [, fail] of UNUSABLE) {
    page.server = { [TEAM]: fail, [SPACES]: fail };
    await refreshTeamView();
    await refreshWorkspaces();
    await turns();
    expect([browserCreationAuthority()?.owner, page.text()]).toEqual([A.id, "saved"]);
  }
});

test("a document request that hangs holds the page for the patience only", async () => {
  expect(EARLY_READER_PATIENCE_MS).toBeLessThanOrEqual(2_000);
  const page = await open(never, server(A), { age: 300 });
  await pass(EARLY_READER_PATIENCE_MS - 301);
  expect(page.asked).toEqual([SPACES]);
  await pass(1);
  expect(page.asked).toEqual([SPACES, TEAM]);
  expect(page.text()).toBe("saved");
  expect(page.document!.stop.signal.aborted).toBe(true);
});

test("a slow document answer still wins over the application's own request behind it", async () => {
  const slow = held(() => Response.json(teamOf(A)));
  const page = await open(slow.answer, { ...server(A), [TEAM]: never });
  await pass(EARLY_READER_PATIENCE_MS);
  expect(page.asked).toEqual([SPACES, TEAM]);
  await slow.release();
  expect(page.text()).toBe("saved");
});

test("a document answer past its age is not used, whether it was there or came late", async () => {
  const kept = await open(server(A)[TEAM], server(A), { age: EARLY_READER_MAX_AGE_MS + 1 });
  expect(kept.asked).toEqual([SPACES, TEAM]);
  kept.close();
  setTeamViewForTests(null);
  setWorkspacesForTests(null);
  const slow = held(() => Response.json(teamOf(A)));
  const page = await open(slow.answer, { ...server(A), [TEAM]: never });
  await pass(EARLY_READER_MAX_AGE_MS + 1);
  await slow.release();
  expect(page.asked).toEqual([SPACES, TEAM]);
  expect(page.shown).not.toContain("saved");
});

test("a workspaces answer that hangs leaves the team to the application's own request", async () => {
  const page = await open(server(A)[TEAM], { ...server(A), [SPACES]: never });
  expect(page.asked).toEqual([SPACES]);
  await pass(500);
  expect(page.asked).toEqual([SPACES, TEAM]);
  expect(page.shown).not.toContain("saved");
});

test("an installation without a team draws its saved board on the same one answer", async () => {
  const solo: Server = { [TEAM]: () => Response.json({ mode: "solo", me: null, members: [], methods: {} }), [SPACES]: () => Response.json({ mode: "solo" }) };
  const page = await open(solo[TEAM], solo, { saved: { ...savedFor(A), authority: { owner: "solo", signature: "solo" } } });
  expect(page.asked).toEqual([SPACES]);
  expect(page.text()).toBe("saved");
});

test.each([401, 403])("access that ended after the board stood: the first list answer, %d, clears the screen and the disk", async (status) => {
  const page = await open(server(A)[TEAM], server(A));
  expect(page.text()).toBe("saved");
  await page.list(() => refusal(status));
  expect(page.text()).toBe("empty");
  expect(page.store.current()).toBeNull();
});

test("a sign-out noticed after the saved board stood takes it off the screen", async () => {
  const page = await open(server(A)[TEAM], server(A));
  expect(page.text()).toBe("saved");
  page.server = signedOut;
  await refreshTeamView();
  await turns();
  expect(page.signIn).toBe(true);
  expect(page.text()).toBe("empty");
});

test("two answers that keep disagreeing are asked for a few times and then left", async () => {
  const page = await open(null, { [TEAM]: server(A)[TEAM], [SPACES]: server(TWIN)[SPACES] });
  expect(page.asked.length).toBeGreaterThan(2);
  expect(page.asked.length).toBeLessThanOrEqual(6);
  expect(page.shown).not.toContain("saved");
});

test("the document asks for the reader on every visible board open and nowhere else", () => {
  const asks = (pathname: string, hash = "", visibility = "visible") => {
    const urls: Array<[string, RequestInit]> = [];
    new Function("window", "location", "document", "fetch", EARLY_READER_BOOT_SCRIPT)({}, { pathname, hash }, { visibilityState: visibility },
      (url: string, init: RequestInit) => { urls.push([url, init]); return never(); });
    return urls;
  };
  for (const hash of ["", "#p=atlas", "#c=conversation_1"]) expect(asks("/", hash).map(([url]) => url)).toEqual([EARLY_READER_URL]);
  expect(asks("/", "", "hidden")).toEqual([]);
  expect(asks("/sign-in")).toEqual([]);
  // Nothing in the request names a reader: only the browser's cookie does.
  for (const [, init] of asks("/")) expect(Object.keys(init).sort()).toEqual(["cache", "signal"]);
});
