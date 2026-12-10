import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
import { stateDir } from "@/lib/configDir";
import { historyDouble } from "./ownerHistory.fixture";
import { destinationRelay, destinationTarget } from "./ownerDestination.fixture";
import { OWNER_HISTORY_PRIVACY, readOwnerHistory, type OwnerHistoryPorts } from "./ownerHistory";
import { OwnerMediaRegistry } from "./ownerMedia";
import type { PairedRelay } from "./store";

/* D1a of docs/design/clone-telegram-hands.md §7: the chat directory over the
   groups of every enabled target, read through a local double of the paired
   service. Fixed clock, fixed ids, deterministic order. */
const double = await historyDouble();
afterAll(() => double.close());
double.state.targetGroups = {
  // -102 is also a destination group: it must appear once, under the destination's handle.
  second: [{ chat_id: -102, title: "Example group 2" }, { chat_id: -201, title: "Second clone group" }],
  third: [{ chat_id: -301, title: "Other pairing group" }],
  off: [{ chat_id: -401, title: "Disabled target group" }],
  fourth: [{ chat_id: -501, title: "Another owner's group" }],
};
let serial = 0;
let owner_tools = true;
beforeEach(() => { double.state.forced = null; double.state.admissions = 0; double.state.exchanges = []; owner_tools = true; });

function pairings(options: { otherPaused?: boolean; secondEnabled?: boolean } = {}): PairedRelay[] {
  const id = ++serial;
  const main = { ...structuredClone(double.relay), id: `main-${id}`, targets: [destinationTarget("first"),
    { ...destinationTarget("second"), name: "Second clone", answered_by: "service" as const, enabled: options.secondEnabled ?? true },
    { ...destinationTarget("off"), enabled: false }] };
  const other = { ...structuredClone(double.relay), id: `other-${id}`, paused: options.otherPaused ?? false,
    targets: [{ ...destinationTarget("third"), name: "Third clone" }] };
  const stranger = { ...structuredClone(double.relay), id: `stranger-${id}`, owner: { ...double.relay.owner, id: "42" },
    targets: [{ ...destinationTarget("fourth"), name: "Stranger clone" }] };
  return [main, other, stranger];
}
function ports(relays: PairedRelay[], discoverChats: OwnerHistoryPorts["discoverChats"] = async () => [
  { chatId: "-101", title: "Example group 1" }, { chatId: "-201", title: "Second clone group" }]): OwnerHistoryPorts {
  return { switches: () => ({ owner_tools }), relays: () => relays, timeZone: () => "UTC", now: () => double.state.now, discoverChats };
}
const requestedTargets = () => [...new Set(double.state.exchanges.map(exchange => exchange.request.path.split("/")[3]))].sort();

test("every group that groups lists appears once, with its title, the target it reads through and its channels", async () => {
  const relays = pairings();
  const groups = await readOwnerHistory({ action: "groups" }, ports(relays));
  if (!groups.available || !("groups" in groups)) throw new Error("groups unavailable");
  const chats = await readOwnerHistory({ action: "chats" }, ports(relays));
  expect(chats).toEqual({ available: true, privacy: OWNER_HISTORY_PRIVACY, nextCursor: null, chats: [
    { chat: "-101", kind: "group", title: "Example group 1", via: "first", channels: ["clone_post"] },
    { chat: "-102", kind: "group", title: "Example group 2", via: "first", channels: [] },
    { chat: "-103", kind: "group", title: "Example group 3", via: "first", channels: [] },
    { chat: "group:second:-201", kind: "group", title: "Second clone group", via: "Second clone", channels: ["clone_post"] },
    { chat: "group:third:-301", kind: "group", title: "Other pairing group", via: "Third clone", channels: [] },
  ] });
  if (!chats.available || !("chats" in chats)) throw new Error("directory unavailable");
  for (const group of groups.groups)
    expect(chats.chats.filter(entry => entry.chat === group.chat).map(entry => entry.title)).toEqual([group.title]);
  // Another owner's pairing and a disabled target are never asked.
  expect(requestedTargets()).toEqual(["first", "second", "third"]);
});

test("channels are null when the clone directory fails, and query, kind and pages narrow the same list", async () => {
  const relays = pairings();
  const unknown = await readOwnerHistory({ action: "chats" }, ports(relays, async () => { throw new Error("directory down"); }));
  if (!unknown.available || !("chats" in unknown)) throw new Error("directory unavailable");
  expect(unknown.chats.map(entry => entry.channels)).toEqual([null, null, null, null, null]);
  expect(await readOwnerHistory({ action: "chats", query: "EXAMPLE" }, ports(relays))).toMatchObject({ chats: [{ chat: "-101" }, { chat: "-102" }, { chat: "-103" }], nextCursor: null });
  const first = await readOwnerHistory({ action: "chats", query: "group", limit: 2 }, ports(relays));
  if (!first.available || !("chats" in first) || !first.nextCursor) throw new Error("missing directory cursor");
  expect(first.chats.map(entry => entry.chat)).toEqual(["-101", "-102"]);
  const second = await readOwnerHistory({ action: "chats", cursor: first.nextCursor, limit: 2 }, ports(relays));
  expect(second).toMatchObject({ chats: [{ chat: "-103" }, { chat: "group:second:-201" }] });
  if (!second.available || !("chats" in second) || !second.nextCursor) throw new Error("missing second cursor");
  expect(await readOwnerHistory({ action: "chats", cursor: second.nextCursor, limit: 2 }, ports(relays)))
    .toMatchObject({ chats: [{ chat: "group:third:-301" }], nextCursor: null });
  expect(await readOwnerHistory({ action: "chats", cursor: first.nextCursor, query: "other" }, ports(relays))).toMatchObject({ reason: "invalid_arguments" });
  expect(await readOwnerHistory({ action: "chats", kind: "business" }, ports(relays))).toMatchObject({ available: false, reason: "business_not_enabled" });
  expect(await readOwnerHistory({ action: "chats", kind: "clone_private" }, ports(relays))).toMatchObject({ available: false, reason: "clone_private_not_enabled" });
  for (const args of [{ chat: "-101" }, { from: "2026-10-10" }, { topicId: 5 }])
    expect(await readOwnerHistory({ action: "chats", ...args }, ports(relays))).toMatchObject({ reason: "invalid_arguments" });
  for (const action of ["groups", "messages"])
    expect(await readOwnerHistory({ action, chat: "-101", query: "x" }, ports(relays))).toMatchObject({ reason: "invalid_arguments" });
});

test("a disabled target or a paused pairing contributes nothing, and its handles stop reading", async () => {
  const relays = pairings({ otherPaused: true, secondEnabled: false });
  const chats = await readOwnerHistory({ action: "chats" }, ports(relays));
  if (!chats.available || !("chats" in chats)) throw new Error("directory unavailable");
  expect(chats.chats.map(entry => entry.chat)).toEqual(["-101", "-102", "-103"]);
  expect(requestedTargets()).toEqual(["first"]);
  double.state.exchanges = [];
  for (const chat of ["group:second:-201", "group:third:-301", "group:off:-401", "group:fourth:-501"])
    expect(await readOwnerHistory({ action: "messages", chat }, ports(relays))).toMatchObject({ available: false, reason: "not_found" });
  expect(double.state.exchanges).toEqual([]);
  // The destination's own pairing paused: nothing at all.
  const paused = pairings().map(relay => ({ ...relay, paused: true }));
  expect(await readOwnerHistory({ action: "chats" }, ports(paused))).toMatchObject({ available: false, reason: "paused" });
  expect(double.state.exchanges).toEqual([]);
  owner_tools = false;
  expect(await readOwnerHistory({ action: "chats" }, ports(pairings()))).toMatchObject({ available: false, reason: "switch_off" });
});

test("one target's refusal leaves the others listed and names it; all refused answers as groups would", async () => {
  const relays = pairings();
  relays[1]!.targets[0]!.id = "missing";
  const chats = await readOwnerHistory({ action: "chats" }, ports(relays));
  expect(chats).toMatchObject({ available: true, incomplete: [{ via: "Third clone", reason: "not_found" }] });
  if (!chats.available || !("chats" in chats)) throw new Error("directory unavailable");
  expect(chats.chats.map(entry => entry.chat)).toEqual(["-101", "-102", "-103", "group:second:-201"]);
  double.state.forced = { status: 503, body: { error: { code: "unavailable", message: "unavailable" } } };
  expect(await readOwnerHistory({ action: "chats" }, ports(pairings()))).toMatchObject({ available: false, reason: "service_error" });
});

test("a handle from chats reads through messages unchanged, continues on its own target and fetches media", async () => {
  const relays = pairings();
  const chats = await readOwnerHistory({ action: "chats" }, ports(relays));
  if (!chats.available || !("chats" in chats)) throw new Error("directory unavailable");
  for (const entry of chats.chats) {
    double.state.exchanges = [];
    const page = await readOwnerHistory({ action: "messages", chat: entry.chat }, ports(relays));
    expect(page).toMatchObject({ available: true, chat: entry.chat, title: entry.title });
    const id = entry.chat.split(":").at(-1);
    const target = entry.chat.startsWith("group:") ? entry.chat.split(":")[1] : "first";
    expect(double.state.exchanges.map(exchange => exchange.request.path)).toEqual([`/v1/targets/${target}/owner/groups/${id}/messages`]);
  }
  const first = await readOwnerHistory({ action: "messages", chat: "group:second:-201", limit: 1 }, ports(relays));
  if (!first.available || !("nextCursor" in first) || !first.nextCursor) throw new Error("missing continuation");
  expect(first.nextCursor.length).toBeLessThanOrEqual(400);
  const next = await readOwnerHistory({ action: "messages", chat: "group:second:-201", cursor: first.nextCursor, limit: 1 }, ports(relays));
  expect(next).toMatchObject({ available: true, chat: "group:second:-201" });
  expect(double.state.exchanges.at(-1)?.request.path).toBe("/v1/targets/second/owner/groups/-201/messages");
  expect(double.state.exchanges.at(-1)?.request.query).toContainEqual(["cursor", String((first as { messages: Array<{ messageId: number }> }).messages[0]!.messageId)]);
  expect(await readOwnerHistory({ action: "messages", chat: "-101", cursor: first.nextCursor }, ports(relays))).toMatchObject({ reason: "invalid_arguments" });
  expect(await readOwnerHistory({ action: "messages", cursor: first.nextCursor }, ports(pairings({ secondEnabled: false })))).toMatchObject({ reason: "not_found" });

  // media takes the same handle and fetches through the target it names.
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "owner-chats-media-"));
  const evidence = path.join(root, "evidence"), directory = path.join(evidence, "case");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); fs.chmodSync(evidence, 0o700);
  const body = Buffer.alloc(4096, 7), seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    res.writeHead(200, { "content-length": String(body.length), "content-type": "image/jpeg", "delegatus-media-kind": "photo", "delegatus-media-source": "bot_api" });
    res.end(body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const media = relays.map(relay => ({ ...relay, api_base: api, features: ["relay_owner_media"] }));
  const registry = new OwnerMediaRegistry({ evidenceRoot: evidence, history: ports(media), joinMs: 15, retryMs: 1, freeBytes: async () => 64 * 1024 ** 3 });
  try {
    const input = { action: "media", chat: "group:second:-201", messageId: 1, directory };
    let answer = await registry.fetch(input, "fixture-caller");
    for (let i = 0; answer.status === "in_progress" && i < 1000; i++) answer = await registry.fetch(input, "fixture-caller");
    expect(answer).toMatchObject({ available: true, status: "done", kind: "photo", size: body.length,
      sha256: createHash("sha256").update(body).digest("hex") });
    expect(seen).toEqual(["/v1/targets/second/owner/groups/-201/messages/1/media"]);
    expect(await registry.fetch({ ...input, chat: "group:off:-401" }, "fixture-caller")).toMatchObject({ status: "refused", reason: "not_found" });
    expect(await registry.fetch({ ...input, chat: "business:7" }, "fixture-caller")).toMatchObject({ status: "refused", reason: "invalid_arguments" });
    expect(seen).toHaveLength(1);
  } finally {
    await registry.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the directory and its reads store nothing: no board, task, lesson or other state file changes", async () => {
  const snapshot = () => {
    const files: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile()) files[path.relative(stateDir(), file)] = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      }
    };
    walk(stateDir());
    return files;
  };
  const relays = pairings();
  const before = snapshot();
  const chats = await readOwnerHistory({ action: "chats" }, ports(relays));
  if (!chats.available || !("chats" in chats)) throw new Error("directory unavailable");
  for (const entry of chats.chats) await readOwnerHistory({ action: "messages", chat: entry.chat }, ports(relays));
  expect(snapshot()).toEqual(before);
  expect(chats.privacy).toBe(OWNER_HISTORY_PRIVACY);
  for (const word of ["task text", "lessons", "bridge reports"]) expect(OWNER_HISTORY_PRIVACY).toContain(word);
});

test("a destination reached only through the clone fallback lists its groups under numeric handles", async () => {
  const relay = destinationRelay([{ ...destinationTarget("first"), answered_by: "service", engine: null, model: null }]);
  const fallback = { ...relay, api_base: double.relay.api_base, credential: double.credential, id: `fallback-${++serial}` };
  const local = { ...ports([fallback]), cloneTarget: () => ({ relay: fallback, targetId: "first" }) };
  expect(await readOwnerHistory({ action: "chats" }, local)).toMatchObject({ available: true, chats: [{ chat: "-101" }, { chat: "-102" }, { chat: "-103" }] });
});
