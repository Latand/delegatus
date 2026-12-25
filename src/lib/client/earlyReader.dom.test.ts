/** What the application does with what the document fetched, while its modules load and before React has drawn anything. */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, location: dom.location });
const asked: string[] = [];
const me = { id: "member-a", name: "Member", role: "member", status: "active", color: "sky", initials: "M", telegram: null };
const answers: Record<string, unknown> = {
  "/api/team": { mode: "team", me, members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } },
  "/api/team/workspaces": { mode: "team", canManage: false, managedWorkspaceIds: [], reach: "atlas", workspaces: [] },
};
globalThis.fetch = (async (url: string) => { asked.push(url); return Response.json(answers[url]); }) as unknown as typeof fetch;

/** The browser's disk with one record in it. `state` decides what an open finds. */
let state: "saved" | "no database" | "refused" | "no store" = "saved";
let gets = 0;
let undone = 0;
const saved = { authority: { owner: "member-a", signature: "s" }, version: 1, savedAt: Date.now() - 60_000, etag: '"saved"', text: '{"files":[]}' };
const later = (work: () => void) => { queueMicrotask(work); };
const disk = { open: () => {
  const request: Record<string, unknown> = { transaction: { abort: () => { undone += 1; } } };
  const call = (name: string) => (request[name] as (() => void) | undefined)?.();
  request.result = { close: () => {}, transaction: () => ({ objectStore: () => {
    if (state === "no store") throw new Error("NotFoundError");
    return { get: () => {
      gets += 1;
      const get: Record<string, unknown> = { result: saved };
      later(() => (get.onsuccess as () => void)());
      return get;
    } };
  } }) };
  later(() => {
    if (state === "no database") call("onupgradeneeded");
    call(state === "saved" || state === "no store" ? "onsuccess" : "onerror");
  });
  return request;
} };
Object.assign(globalThis, { indexedDB: disk });
Object.assign(dom, { indexedDB: disk });

const { EARLY_READER_BOOT_SCRIPT, EARLY_READER_URLS } = await import("./earlyReader");
const boot = () => new Function("window", "location", "document", "fetch", "indexedDB", EARLY_READER_BOOT_SCRIPT)(dom, dom.location, dom.document, globalThis.fetch, disk);
const early = dom as unknown as { __llvEarlyRecord?: Promise<unknown>; __llvEarlyReader?: unknown };
boot();
await new Promise((resolve) => setTimeout(resolve, 0));
const { readTeamAuthority } = await import("@/components/team/teamClient");
const { readConfirmedWorkspaces, refreshWorkspaces } = await import("@/components/team/workspacesClient");
const { browserCreationAuthority } = await import("@/hooks/useFiles");
const { indexedDbFilesSnapshotStore } = await import("./filesSnapshotStore");

test("the reader is confirmed and the saved board read as the modules load, from the document's requests alone", async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(readTeamAuthority().view?.me?.id).toBe("member-a");
  expect(readConfirmedWorkspaces()?.mode).toBe("team");
  expect(browserCreationAuthority()?.owner).toBe("member-a");
  expect(asked).toEqual([...EARLY_READER_URLS]);
  expect(gets).toBe(1);
  expect(early.__llvEarlyRecord).toBeUndefined();
  await refreshWorkspaces();
  expect(asked).toEqual([...EARLY_READER_URLS, "/api/team/workspaces"]);
});

test("the document's record is used once, and the checks of the store still decide about it", async () => {
  const store = indexedDbFilesSnapshotStore()!;
  gets = 0;
  early.__llvEarlyRecord = Promise.resolve({ ...saved, version: 2 });
  expect(await store.read()).toBeNull();
  expect(gets).toBe(0);
  expect((await store.read())?.etag).toBe('"saved"');
  expect(gets).toBe(1);
});

test.each(["no database", "refused", "no store"] as const)("%s in the document leaves the reading to the application", async (found) => {
  const store = indexedDbFilesSnapshotStore()!;
  gets = undone = 0;
  state = found;
  boot();
  expect(await early.__llvEarlyRecord).toBeUndefined();
  // Undone, or the application would find a database without its store and never save again.
  expect(undone).toBe(found === "no database" ? 1 : 0);
  state = "saved";
  expect((await store.read())?.etag).toBe('"saved"');
  expect(gets).toBe(1);
});
