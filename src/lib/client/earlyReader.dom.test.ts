/** What the application does with what the document fetched, while its modules load and before React has drawn anything. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, location: dom.location });
const early = dom as unknown as { __llvEarlyRecord?: Promise<unknown>; __llvEarlyReader?: unknown };
const record = (etag: string) => ({ authority: { owner: "member-a", signature: "s" }, version: 1, savedAt: Date.now() - 60_000, etag, text: '{"files":[]}' });

type Found = "saved" | "no database" | "refused" | "no store" | "throws" | "silent";
/** A browser's disk. Each open finds the next of `finds`, the last one again
    after that, and reads the record named after its number. */
function disk(...finds: Found[]) {
  const seen = { opens: 0, gets: 0, undone: 0, late: [] as Array<() => void> };
  const open = () => {
    const found = finds[Math.min(seen.opens, finds.length - 1)]!;
    const etag = `"open ${seen.opens += 1}"`;
    if (found === "throws") throw new Error("SecurityError");
    const request: Record<string, unknown> = { transaction: { abort: () => { seen.undone += 1; } } };
    const call = (name: string) => (request[name] as (() => void) | undefined)?.();
    request.result = { close: () => {}, transaction: () => ({ objectStore: () => {
      if (found === "no store") throw new Error("NotFoundError");
      return { get: () => {
        seen.gets += 1;
        const get: Record<string, unknown> = { result: record(etag) };
        queueMicrotask(() => (get.onsuccess as () => void)());
        return get;
      } };
    } }) };
    const settle = () => {
      if (found === "no database") call("onupgradeneeded");
      call(found === "no database" || found === "refused" ? "onerror" : "onsuccess");
    };
    if (found === "silent") seen.late.push(settle); else queueMicrotask(settle);
    return request;
  };
  const indexedDB = { open };
  Object.assign(globalThis, { indexedDB });
  Object.assign(dom, { indexedDB });
  return seen;
}

const { EARLY_READER_BOOT_SCRIPT } = await import("./earlyReader");
/** The page head's script, on a disk of its own. */
const boot = (...finds: Found[]) => {
  const seen = disk(...finds);
  new Function("window", "location", "document", "fetch", "indexedDB", EARLY_READER_BOOT_SCRIPT)(dom, dom.location, dom.document, globalThis.fetch, (globalThis as { indexedDB?: unknown }).indexedDB);
  return seen;
};

/* One page opens here, once, as the modules load. What it did is kept before
   any case can open another. */
const asked: string[] = [];
const me = { id: "member-a", name: "Member", role: "member", status: "active", color: "sky", initials: "M", telegram: null };
const answers: Record<string, unknown> = {
  "/api/team": { mode: "team", me, members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } },
  "/api/team/workspaces": { mode: "team", reader: { id: me.id, role: me.role }, canManage: false, managedWorkspaceIds: [], reach: "atlas", workspaces: [] },
};
globalThis.fetch = (async (url: string) => { asked.push(url); return Response.json(answers[url]); }) as unknown as typeof fetch;
const pageDisk = boot("saved");
const { readTeamAuthority, subscribeTeamAuthority } = await import("@/components/team/teamClient");
const { browserCreationAuthority } = await import("@/hooks/useFiles");
const { EARLY_RECORD_WAIT_MS, indexedDbFilesSnapshotStore } = await import("./filesSnapshotStore");
if (!readTeamAuthority().view) await new Promise<void>((resolve) => { const stop = subscribeTeamAuthority(() => { stop(); resolve(); }); });
const opened = { asked: [...asked], reader: browserCreationAuthority()?.owner, gets: pageDisk.gets, recordLeft: "__llvEarlyRecord" in early, readerLeft: "__llvEarlyReader" in early };

const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
let waits: Array<{ ms: number; work: () => void }> = [];
beforeEach(() => {
  waits = [];
  globalThis.setTimeout = ((work: () => void, ms: number) => { const wait = { ms, work }; waits.push(wait); return wait; }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((wait: { ms: number; work: () => void }) => { waits = waits.filter((other) => other !== wait); }) as unknown as typeof clearTimeout;
});
afterEach(() => {
  Object.assign(globalThis, real);
  delete early.__llvEarlyRecord;
  delete early.__llvEarlyReader;
});

test("as the modules load the reader is confirmed by one request of the application's own, and the saved board is read once", () => {
  expect(opened).toEqual({ asked: ["/api/team", "/api/team/workspaces"], reader: "member-a", gets: 1, recordLeft: false, readerLeft: false });
});

test("the document's record is used once", async () => {
  const seen = boot("saved");
  const store = indexedDbFilesSnapshotStore()!;
  expect((await store.read())?.etag).toBe('"open 1"');
  expect(seen.opens).toBe(1);
  expect((await store.read())?.etag).toBe('"open 2"');
});

test("the checks of the store still decide about the document's record", async () => {
  const seen = disk("saved");
  early.__llvEarlyRecord = Promise.resolve({ ...record('"other version"'), version: 2 });
  expect(await indexedDbFilesSnapshotStore()!.read()).toBeNull();
  expect(seen.opens).toBe(0);
});

test.each(["no database", "refused", "no store", "throws"] as const)("%s in the document leaves the reading to the application at once", async (found) => {
  const seen = boot(found, "saved");
  // The page's own promise answers "nothing" and fails nobody.
  expect(await early.__llvEarlyRecord!).toBeUndefined();
  expect((await indexedDbFilesSnapshotStore()!.read())?.etag).toBe('"open 2"');
  // Undone, or the application would find a database without its store and never save again.
  expect(seen.undone).toBe(found === "no database" ? 1 : 0);
  expect({ opens: seen.opens, waits: waits.length }).toEqual({ opens: 2, waits: 0 });
});

test("a document read that stays silent is waited for once, briefly, and its late record replaces nothing", async () => {
  const seen = boot("silent", "saved");
  const store = indexedDbFilesSnapshotStore()!;
  let answered: unknown = "nothing yet";
  const read = store.read().then((found) => { answered = found; return found; });
  await Promise.resolve();
  expect({ opens: seen.opens, answered, waits: waits.map((wait) => wait.ms) }).toEqual({ opens: 1, answered: "nothing yet", waits: [EARLY_RECORD_WAIT_MS] });
  waits[0]!.work();
  const found = await read;
  expect(found?.etag).toBe('"open 2"');
  for (const settle of seen.late) settle();
  await early.__llvEarlyRecord;
  expect((answered as typeof found)?.etag).toBe('"open 2"');
  expect(seen.opens).toBe(2);
});

test("a document read that is only slow still answers, while the application's own hangs", async () => {
  const seen = boot("silent", "silent");
  const read = indexedDbFilesSnapshotStore()!.read();
  waits[0]!.work();
  seen.late[0]!();
  expect((await read)?.etag).toBe('"open 1"');
  expect(seen.opens).toBe(2);
});

test("a disk that fails twice is no saved board, and is not asked a third time", async () => {
  const seen = boot("throws", "refused");
  expect(await indexedDbFilesSnapshotStore()!.read()).toBeNull();
  expect(seen.opens).toBe(2);
});
