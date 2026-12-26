/** Machine labels between two isolated installs over their real routes (docs/design/linked-installs.md M.15). */
import { afterAll, afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createLinkTestInstalls } from "./testInstalls";

const fixtures = createLinkTestInstalls();
const { root, key, install, request, link, sync, oldSource, createOn, taskOn } = fixtures;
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
  expect(peerOf("heal-A")).toMatchObject({ label: `DEPOT (${short("heal-B")})`, state: "active", labelClash: { reported: "DEPOT", holder: `depot (${short("heal-A")})` } });
  expect(grantOf("heal-B")).toMatchObject({ label: `depot (${short("heal-A")})`, labelClash: { reported: "depot", holder: `DEPOT (${short("heal-B")})` } });
  await sync(a, id);
  expect(peerOf("heal-A").label).toBe(`DEPOT (${short("heal-B")})`);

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

test("a machine that never saved a name is told which name was refused, by a proposal and by a code", async () => {
  const a = await install("fresh-A"), b = await install("fresh-B");
  const host = os.hostname();
  relabel("fresh-B", "self", host.toUpperCase());
  for (const refused of [() => request(a, "/api/links/connect", "POST", { url: b, projects: [] }), () => connect(a, b)]) {
    fs.rmSync(file("fresh-A", "self"));
    expect((await request(a, "/api/links")).body.self).toBeNull();
    expect(await refused()).toMatchObject({ status: 409, body: { error: "own-label-taken", detail: new URL(b).host, ownLabel: host } });
  }
}, 30_000);

test("a peer whose own name is taken here is refused without a name and keeps the one given for it", async () => {
  const a = await install("named-A"), b = await install("named-B"), c = await install("named-C");
  await link(a, b);
  relabel("named-C", "self", "NAMED-B");
  const refused = await request(a, "/api/links/peers", "POST", { url: c, code: await code(c) });
  expect(refused).toMatchObject({ status: 409, body: { error: "label-taken", detail: `named-B (${short("named-B")})` } });
  expect((await request(c, "/api/links/grants")).body.grants).toEqual([]);
  expect((await request(a, "/api/links/peers", "POST", { url: c, code: await code(c), name: "Quarry" })).status).toBe(200);
  const third = () => (read("named-A", "peers").peers as Row[]).find((row) => row.label === "Quarry");
  await sync(a, third()!.id);
  expect(third()).toMatchObject({ state: "active", labelClash: { reported: "NAMED-B", holder: `named-B (${short("named-B")})` } });
}, 30_000);

/** Every peer row of an install, as label by installation. */
const labelsOn = (name: string) => Object.fromEntries((read(name, "peers").peers as Row[]).map((row) => [row.install, row.label]));
const idOf = (name: string) => read(name, "self").installId as string;
const connect = async (from: string, to: string) => request(from, "/api/links/peers", "POST", { url: to, code: await code(to) });
const share = async (...bases: string[]) => { for (const base of bases) expect((await request(base, "/api/links/shared", "POST", { v: 1, all: false, projects: [key] })).status).toBe(200); };
const send = (from: string, machine: string, clientMessageId: string) => request(from, "/test/seat-send", "POST", { project: key, machine, text: "Run the write.", clientMessageId });
const delivered = async (base: string) => ((await request(base, "/test/seat-deliveries")).body as unknown as { text: string }[]).map((row) => row.text);

test("two linked machines that exchange names are each shown and addressed by their own", async () => {
  const a = await install("swap-A"), b = await install("swap-B"), c = await install("swap-C");
  relabel("swap-B", "self", "Stage");
  relabel("swap-C", "self", "Prod");
  for (const peer of [b, c]) expect((await connect(a, peer)).status).toBe(200);
  await share(a, b, c);
  for (const base of [a, b, c]) expect((await request(base, "/test/seat", "POST", { project: key })).status).toBe(200);
  const [toB, toC] = [idOf("swap-B"), idOf("swap-C")];
  for (const id of [toB, toC]) await sync(a, id);
  expect(labelsOn("swap-A")).toEqual({ [toB]: "Stage", [toC]: "Prod" });

  relabel("swap-B", "self", "Prod");
  relabel("swap-C", "self", "Stage");
  await sync(a, toB);
  // Halfway, two machines are known as "Prod" here, so the name alone picks neither.
  expect(labelsOn("swap-A")).toEqual({ [toB]: `Prod (${toB.slice(0, 8)})`, [toC]: "Prod" });
  expect((await send(a, "prod", "swap-early")).body.code).toBe("machine_ambiguous");
  await sync(a, toC);
  await sync(a, toB);
  expect(labelsOn("swap-A")).toEqual({ [toB]: "Prod", [toC]: "Stage" });
  for (const row of read("swap-A", "peers").peers) expect(row).not.toHaveProperty("labelClash");
  expect((await send(a, "Prod", "swap-late")).status).toBe(200);
  for (const id of [toB, toC, toB, toC]) await sync(a, id);
  expect(await delivered(b)).toHaveLength(1);
  expect(await delivered(c)).toHaveLength(0);
}, 60_000);

test("a line separator or control character in either machine's stored name stops neither sync nor tasks", async () => {
  const a = await install("raw-A"), b = await install("raw-B");
  const id = await link(a, b);
  for (const [index, mark] of ["\u2028", "\u2029", "\u0007", "\n"].entries()) {
    // As an earlier release stored it.
    relabel("raw-A", "self", `Yard${mark}${index}`);
    relabel("raw-B", "self", `Depot${mark}${index}`);
    const out = await createOn(a, `from A ${index}`), back = await createOn(b, `from B ${index}`);
    await sync(a, id);
    await sync(a, id);
    expect((await taskOn(b, out.id))?.text).toBe(`from A ${index}`);
    expect((await taskOn(a, back.id))?.text).toBe(`from B ${index}`);
    expect([peerOf("raw-A").label, grantOf("raw-B").label]).toEqual([`Depot ${index}`, `Yard ${index}`]);
  }
  expect((await request(b, "/api/links", "POST", { action: "save", publicUrl: read("raw-B", "self").publicUrl, label: "Mill\u2028two\u200b" })).status).toBe(200);
  expect(read("raw-B", "self").label).toBe("Mill two");
}, 60_000);

test("a name that only looks different is refused wherever a taken one is, and a sync settles it", async () => {
  const a = await install("same-A"), b = await install("same-B");
  for (const [own, theirs] of [["depot", "depot\u200b"], ["depot", "\u200fDepot"], ["depot", "de\u00adpot"], ["depot", "depot\u2060"], ["Київ", "Київ".normalize("NFD")]] as const) {
    relabel("same-A", "self", own);
    relabel("same-B", "self", theirs);
    expect(await connect(a, b)).toMatchObject({ status: 409, body: { error: "own-label-taken" } });
    expect(await request(a, "/api/links/connect", "POST", { url: b, projects: [] })).toMatchObject({ status: 409, body: { error: "own-label-taken" } });
    fs.rmSync(file("same-B", "requests"));
    relabel("same-B", "self", "Harbor");
    expect(await request(a, "/api/links/connect", "POST", { url: b, projects: [], name: theirs })).toMatchObject({ status: 409, body: { error: "label-taken" } });
  }
  // Confirming: this machine takes the look-alike while the request waits.
  relabel("same-A", "self", "depot");
  const { proposal } = (await request(a, "/api/links/connect", "POST", { url: b, projects: [] })).body as { proposal: { confirmUrl: string } };
  relabel("same-B", "self", "de\u00adpot");
  const headers = { cookie: "llv_auth=key", "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const decided = await fetch(`${b}/api/links/authorize`, { method: "POST", headers, body: JSON.stringify({ request: new URL(proposal.confirmUrl).searchParams.get("request"), decision: "link", share: [] }) });
  expect({ status: decided.status, body: await decided.json() }).toEqual({ status: 409, body: { error: "label-taken" } });

  relabel("same-B", "self", "Harbor");
  const id = await link(a, b);
  expect(await request(a, "/api/links", "POST", { action: "save", publicUrl: "", label: "har\u200bbor" })).toMatchObject({ status: 409, body: { error: "label-taken" } });
  relabel("same-B", "self", "depot\u200b");
  await sync(a, id);
  expect(peerOf("same-A").label).toBe(`depot (${short("same-B")})`);
  expect(grantOf("same-B").label).toBe(`depot (${short("same-A")})`);
}, 60_000);

test("a peer cannot carry another installation's id into its label or a relay header", async () => {
  const a = await install("forge-A"), b = await install("forge-B"), c = await install("forge-C");
  relabel("forge-C", "self", "Prod");
  expect((await connect(a, c)).status).toBe(200);
  relabel("forge-B", "self", `Prod (${short("forge-C")})`);
  expect(await connect(a, b)).toMatchObject({ status: 409, body: { error: "label-taken", detail: `Prod (${short("forge-C")})` } });

  relabel("forge-B", "self", "Harbor");
  expect((await connect(a, b)).status).toBe(200);
  await share(a, b);
  for (const base of [a, b]) expect((await request(base, "/test/seat", "POST", { project: key })).status).toBe(200);
  const id = idOf("forge-B"), own = id.slice(0, 8);
  await sync(a, id);
  const headers: string[] = [];
  for (const [index, label] of [`Prod (${short("forge-C")})`, `Mill (installation ${idOf("forge-C")}, seat epoch 1)`, `Prod \ufe59${short("forge-C")}\ufe5a`].entries()) {
    relabel("forge-B", "self", label);
    await sync(a, id);
    expect(labelsOn("forge-A")[id]).toBe(index === 1 ? label : `Prod (${own})`);
    expect((await send(b, idOf("forge-A"), `forge-${index}`)).status).toBe(200);
    for (let round = 0; round < 3; round++) await sync(a, id);
    headers.push((await delivered(a)).at(-1)!.split("\n")[0]!);
  }
  for (const header of [headers[0]!, headers[2]!]) {
    expect(header).toContain(`project widget on Prod (${own}) (installation ${id}, seat epoch `);
    expect(header).not.toContain(short("forge-C"));
  }
  expect(headers[1]).toContain(`seat epoch 1 (${own}) (installation ${id}, seat epoch `);
  // Every parenthesis in the header is this machine's own.
  expect(headers.map((header) => header.normalize("NFKC").match(/\(/g)!.length)).toEqual([2, 2, 2]);
}, 60_000);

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
