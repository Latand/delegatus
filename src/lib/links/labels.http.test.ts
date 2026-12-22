/** Machine labels between two isolated installs over their real routes (docs/design/linked-installs.md M.15). */
import { afterAll, afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createLinkTestInstalls } from "./testInstalls";

const fixtures = createLinkTestInstalls();
const { root, key, install, request, link, sync, oldSource } = fixtures;
afterEach(fixtures.stopAll);
afterAll(fixtures.cleanup);

type Row = { id: string; install: string; label: string; state?: string; labelClash?: { reported: string; holder: string } };
const file = (name: string, kind: string) => path.join(root, name, `links/${kind}.json`);
const read = (name: string, kind: string) => JSON.parse(fs.readFileSync(file(name, kind), "utf8"));
/** Seeds state as an earlier release left it, or a rename made on that machine. */
const relabel = (name: string, kind: "self" | "peers" | "grants", label: string) => {
  const value = read(name, kind);
  if (kind === "self") value.label = label; else value[kind][0].label = label;
  fs.writeFileSync(file(name, kind), JSON.stringify(value));
};
const peerOf = (name: string): Row => read(name, "peers").peers[0];
const grantOf = (name: string): Row => read(name, "grants").grants[0];
const short = (name: string) => (read(name, "self").installId as string).slice(0, 8);
const code = async (base: string) => String((await request(base, "/api/links/codes", "POST")).body.code);

test("a link with an old clashing label shows the peer's own name after one sync, on both sides", async () => {
  const a = await install("heal-A"), b = await install("heal-B");
  const id = await link(a, b);
  relabel("heal-A", "self", "depot");
  relabel("heal-B", "self", "Harbor");
  relabel("heal-A", "peers", "Depot");
  relabel("heal-B", "grants", "harbor");
  await sync(a, id);
  expect(peerOf("heal-A")).toMatchObject({ label: "Harbor", state: "active" });
  expect(grantOf("heal-B").label).toBe("depot");

  // Both machines come to one name: the link stays up on its distinct labels.
  relabel("heal-B", "self", " DEPOT ");
  await sync(a, id);
  expect(peerOf("heal-A")).toMatchObject({ label: "Harbor", state: "active", labelClash: { reported: "DEPOT", holder: `depot (${short("heal-A")})` } });
  expect(grantOf("heal-B")).toMatchObject({ label: `depot (${short("heal-A")})`, labelClash: { reported: "depot", holder: `DEPOT (${short("heal-B")})` } });
  await sync(a, id);
  expect(peerOf("heal-A").label).toBe("Harbor");

  relabel("heal-B", "self", "Mill");
  await sync(a, id);
  expect(peerOf("heal-A").label).toBe("Mill");
  expect(grantOf("heal-B").label).toBe("depot");
  for (const row of [peerOf("heal-A"), grantOf("heal-B")]) expect(row).not.toHaveProperty("labelClash");
}, 30_000);

test("a peer without the field syncs in both directions and an old clash takes the short id", async () => {
  const fresh = await install("mixed-new"), old = await install("mixed-old", {}, oldSource());
  const toOld = await link(fresh, old);
  const held = peerOf("mixed-new").label;
  await sync(fresh, toOld);
  expect(peerOf("mixed-new").label).toBe(held);
  relabel("mixed-new", "peers", "MIXED-NEW");
  await sync(fresh, toOld);
  expect(peerOf("mixed-new")).toMatchObject({ label: `MIXED-NEW (${short("mixed-old")})`, state: "active" });
  await sync(fresh, toOld);
  expect(peerOf("mixed-new").label).toBe(`MIXED-NEW (${short("mixed-old")})`);

  const accepting = await install("mixed-accepting"), caller = await install("mixed-caller", {}, oldSource());
  const toNew = await link(caller, accepting);
  relabel("mixed-accepting", "grants", "Mixed-Accepting");
  await sync(caller, toNew);
  expect(grantOf("mixed-accepting").label).toBe(`Mixed-Accepting (${short("mixed-caller")})`);
  expect(peerOf("mixed-caller")).toMatchObject({ label: "mixed-accepting", state: "active" });
}, 60_000);

test("connecting with a code refuses a taken name on either side and links once it differs", async () => {
  const a = await install("pair-A"), b = await install("pair-B");
  // B already knows a machine by the name A gives itself.
  relabel("pair-A", "self", "PAIR-B");
  const spent = await code(b);
  expect(await request(a, "/api/links/peers", "POST", { url: b, code: spent })).toMatchObject({ status: 409, body: { error: "own-label-taken", detail: new URL(b).host } });
  // The name typed for the peer is this machine's own.
  relabel("pair-A", "self", "depot");
  expect(await request(a, "/api/links/peers", "POST", { url: b, code: spent, name: " Depot" })).toMatchObject({ status: 409, body: { error: "label-taken", detail: `depot (${short("pair-A")})` } });
  expect(fs.existsSync(file("pair-A", "peers"))).toBe(false);
  expect((await request(b, "/api/links/grants")).body.grants).toEqual([]);
  // Neither refusal spent the code.
  expect((await request(a, "/api/links/peers", "POST", { url: b, code: spent })).status).toBe(200);
  expect(peerOf("pair-A").label).toBe("pair-B");
  // Renaming this machine to a linked one's name is refused the same way.
  expect(await request(a, "/api/links", "POST", { action: "save", publicUrl: "", label: "PAIR-b" })).toMatchObject({ status: 409, body: { error: "label-taken", detail: `pair-B (${short("pair-B")})` } });
  expect(read("pair-A", "self").label).toBe("depot");
  expect((await request(a, "/api/links", "POST", { action: "save", publicUrl: "", label: "Mill" })).status).toBe(200);
}, 30_000);

test("a peer whose own name is taken here is refused without a name and keeps the one given for it", async () => {
  const a = await install("named-A"), b = await install("named-B"), c = await install("named-C");
  await link(a, b);
  relabel("named-C", "self", "NAMED-B");
  const refused = await request(a, "/api/links/peers", "POST", { url: c, code: await code(c) });
  expect(refused).toMatchObject({ status: 409, body: { error: "label-taken", detail: `named-B (${short("named-B")})` } });
  expect((await request(c, "/api/links/grants")).body.grants).toEqual([]);
  expect((await request(a, "/api/links/peers", "POST", { url: c, code: await code(c), name: "Quarry" })).status).toBe(200);
  const third = (read("named-A", "peers").peers as Row[]).find((row) => row.label === "Quarry");
  expect(third).toMatchObject({ state: "active", labelClash: { reported: "NAMED-B", holder: `named-B (${short("named-B")})` } });
}, 30_000);

test("a proposal and its confirmation refuse a taken name", async () => {
  const a = await install("ask-A"), b = await install("ask-B");
  const propose = (body: object = {}) => request(a, "/api/links/connect", "POST", { url: b, projects: [key], ...body });
  expect(await propose({ name: "ASK-a" })).toMatchObject({ status: 409, body: { error: "label-taken", detail: `ask-A (${short("ask-A")})` } });
  relabel("ask-A", "self", "Ask-B");
  expect(await propose()).toMatchObject({ status: 409, body: { error: "own-label-taken", detail: new URL(b).host } });
  // The answer to a stranger names no machine, and its request can no longer be confirmed.
  const asked = await request(b, "/api/peer/v1/link/request", "POST", { v: 1, install: randomUUID(), label: "ask-b", challenge: "a".repeat(64), projects: [] });
  expect(asked).toEqual({ status: 409, body: { error: "label-taken" } });
  expect((read("ask-B", "requests").requests as { status: string }[]).map((row) => row.status)).toEqual(["refused", "refused"]);

  relabel("ask-A", "self", "depot");
  const { proposal } = (await propose()).body as { proposal: { confirmUrl: string } };
  const id = new URL(proposal.confirmUrl).searchParams.get("request")!;
  // This machine took the name while the request waited.
  relabel("ask-B", "self", "DEPOT");
  const headers = { cookie: "llv_auth=key", "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const view = await (await fetch(`${b}/api/links/authorize?request=${id}`, { headers })).json();
  expect(view).toMatchObject({ refusal: "label-taken", labelHolder: `DEPOT (${short("ask-B")})` });
  const decide = () => fetch(`${b}/api/links/authorize`, { method: "POST", headers, body: JSON.stringify({ request: id, decision: "link", share: [] }) });
  const refused = await decide();
  expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 409, body: { error: "label-taken" } });
  relabel("ask-B", "self", "ask-B");
  expect((await decide()).status).toBe(200);
}, 30_000);
