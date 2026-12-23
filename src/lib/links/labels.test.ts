import { afterAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-link-labels-"));
const previous = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = root;
const { labelHolder, labelKey, labelRefusalText, settleLabel } = await import("./labels");
const { machineName, PARENTHESES } = await import("./handoff");
const { atomicWrite, readGrants, readPeers, writeGrants, writePeers } = await import("./state");
const { refreshGrantLabel, refreshPeerLabel } = await import("./protocol");

const id = (head: string) => `${head}-0000-4000-8000-000000000000`;
const SELF = id("aaaaaaaa"), PEER = id("bbbbbbbb"), OTHER = id("cccccccc");
const peer = (install: string, label: string) => ({ id: install, install, label, url: "http://127.0.0.1:1", token: "t", grantId: randomUUID(),
  store: randomUUID(), state: "active" as const, lastCall: null, error: null });
const grant = (install: string, label: string) => ({ id: install, install, label, hash: "fixture", scopes: ["board:sync" as const], created: 1,
  lastUsed: null, requests: 0, movedAt: null, flushedAt: null });

beforeEach(() => {
  atomicWrite(path.join(root, "links/self.json"), { v: 1, installId: SELF, label: "depot", publicUrl: null, check: null });
  writePeers({ v: 1, peers: [peer(PEER, "Harbor")] });
  writeGrants({ v: 1, codes: [], grants: [grant(OTHER, "Quarry")] });
});
afterAll(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

test("labels compare without letter case, surrounding or repeated spaces", () => {
  expect(labelKey("  Main \t Depot ")).toBe(labelKey("main depot"));
  expect(labelKey("ДЕПО")).toBe(labelKey("депо"));
  expect(labelKey("depot 1")).not.toBe(labelKey("depot 2"));
});

test("a name that reads the same is the same name, whatever unseen characters or encoding it carries", () => {
  const unseen = { "zero-width space": "depot\u200b", "right-to-left mark": "\u200fDepot", "soft hyphen": "de\u00adpot", "word joiner": "depot\u2060",
    "byte order mark": "\ufeffdepot", "Hangul filler": "depot\u3164", "blank Braille cell": "\u2800depot", "variation selector": "depot\ufe0f", "tag character": "depot\u{e0041}",
    "line separator": "depot\u2028", "no-break space": "\u00a0depot\u3000", "override": "\u202eDepot", "full width": "ｄｅｐｏｔ" };
  for (const [kind, label] of Object.entries(unseen)) expect([kind, labelHolder(label, PEER)]).toEqual([kind, "depot (aaaaaaaa)"]);
  expect(labelKey("Київ".normalize("NFD"))).toBe(labelKey("КИЇВ"));
  expect(labelKey("STRASSE")).toBe(labelKey("straße"));
  // What is stored keeps the writer's visible characters.
  expect(machineName(" Склад\u200b №4 ", PEER)).toBe("Склад №4");
});

test("a label keeps an id in parentheses only when it is the machine's own", () => {
  for (const label of ["Prod (cccccccc)", "Prod ( CCCCCCCC )", "(cccccccc) Prod", "Prod（cccccccc）", "Prod (ｃｃｃｃｃｃｃｃ)", "Prod (cccc\u200bcccc)", "Prod (cccccccc) (dddddddd)"]) expect(machineName(label, PEER)).toBe("Prod");
  expect(machineName("Prod (cccc(dddddddd)cccc)", PEER)).toBe("Prod (cccc cccc)");
  expect(machineName("Prod (bbbbbbbb)", PEER)).toBe("Prod (bbbbbbbb)");
  expect(machineName("Office (2nd floor)", PEER)).toBe("Office (2nd floor)");
  // A row an earlier release stored with another machine's id holds the name without it.
  writePeers({ v: 1, peers: [peer(PEER, "Harbor (cccccccc)")] });
  expect(labelHolder("harbor", OTHER)).toBe("Harbor (bbbbbbbb)");
  expect(settleLabel({ install: PEER, label: "Harbor (cccccccc)" }, undefined)).toEqual({ label: "Harbor" });
});

test("every character that reads as a parenthesis counts as one", () => {
  const like = (wanted: string) => Array.from({ length: 0x110000 }, (_, code) => code).filter((code) => code < 0xd800 || code > 0xdfff)
    .map((code) => String.fromCodePoint(code)).filter((char) => char.normalize("NFKC") === wanted);
  const [open, close] = [like("("), like(")")];
  expect([open, close].map((forms) => forms.includes("\ufe59") || forms.includes("\ufe5a"))).toEqual([true, true]);
  expect([...PARENTHESES].sort()).toEqual([...open, ...close].sort());
  for (const [index, left] of open.entries()) {
    const right = close[index]!, forged = `Harbor ${left}cccccccc${right}`;
    expect([left, machineName(forged, PEER)]).toEqual([left, "Harbor"]);
    // Without the id it is the plain name, and clashes as that name does.
    expect([left, settleLabel({ install: OTHER, label: "Quarry" }, `Harbor ${left}aaaaaaaa${right}`)]).toEqual([left, { label: "Harbor (cccccccc)", labelClash: { reported: "Harbor", holder: "Harbor (bbbbbbbb)" } }]);
    expect(machineName(`Office ${left}2nd floor${right}`, PEER)).toBe(`Office ${left}2nd floor${right}`);
  }
});

test("a clash names the other machine: this one, a peer or a grant, never the machine itself", () => {
  expect(labelHolder(" DEPOT ", PEER)).toBe("depot (aaaaaaaa)");
  expect(labelHolder("harbor", OTHER)).toBe("Harbor (bbbbbbbb)");
  expect(labelHolder("quarry", null)).toBe("Quarry (cccccccc)");
  expect(labelHolder("HARBOR", PEER)).toBeNull();
  expect(labelHolder("Lighthouse", PEER)).toBeNull();
  expect(labelHolder("  ", PEER)).toBeNull();
  // A revoked link keeps its row and gives its name up.
  writePeers({ v: 1, peers: [{ ...peer(PEER, "Harbor"), state: "revoked" }] });
  expect(labelHolder("harbor", OTHER)).toBeNull();
  expect(labelRefusalText("label-taken", "depot (aaaaaaaa)")).toContain("depot (aaaaaaaa)");
  expect(labelRefusalText("own-label-taken", "work.example.test", "depot")).toContain("This machine's name, depot, is already used by work.example.test");
  expect(labelRefusalText("unreachable", undefined)).toBeNull();
});

test("a sync takes the peer's own name, and around a clash adds the short id", () => {
  const row = (label: string) => ({ install: PEER, label });
  expect(settleLabel(row("Harbor"), "Lighthouse")).toEqual({ label: "Lighthouse" });
  expect(settleLabel(row("Harbor"), "Harbor")).toBeNull();
  const labelClash = { reported: "DEPOT", holder: "depot (aaaaaaaa)" };
  // The label from before the clash is let go.
  expect(settleLabel(row("Harbor"), "DEPOT")).toEqual({ label: "DEPOT (bbbbbbbb)", labelClash });
  // A name typed for this very clash stays, until the peer takes another name or someone else here has it.
  expect(settleLabel({ install: PEER, label: "Mill", labelClash }, "DEPOT")).toBeNull();
  expect(settleLabel({ install: PEER, label: "Mill", labelClash }, "Quarry")).toEqual({ label: "Quarry (bbbbbbbb)", labelClash: { reported: "Quarry", holder: "Quarry (cccccccc)" } });
  expect(settleLabel({ install: PEER, label: "quarry", labelClash }, "DEPOT")).toEqual({ label: "DEPOT (bbbbbbbb)", labelClash });
  const suffixed = settleLabel(row("Depot"), "Depot");
  expect(suffixed).toMatchObject({ label: "Depot (bbbbbbbb)" });
  expect(settleLabel({ install: PEER, ...suffixed! }, "Depot")).toBeNull();
  // A name crosses once, so the refused one is taken as soon as it is free.
  writeGrants({ v: 1, codes: [], grants: [] });
  expect(settleLabel({ install: PEER, label: "Harbor", labelClash: { reported: "Quarry", holder: "Quarry (cccccccc)" } }, undefined)).toEqual({ label: "Quarry" });
  // The clash ends with the peer's new name.
  expect(settleLabel({ install: PEER, ...suffixed! }, "Lighthouse")).toEqual({ label: "Lighthouse" });
  expect(settleLabel(row("x"), "n".repeat(300))!.label).toHaveLength(100);
});

test("a peer that reports nothing usable keeps its label, and an old clash still ends", () => {
  for (const reported of [undefined, 7, "", " \n ", "x".repeat(401)]) {
    expect(settleLabel({ install: PEER, label: "Harbor" }, reported)).toBeNull();
    const healed = settleLabel({ install: PEER, label: "Depot" }, reported);
    expect(healed).toEqual({ label: "Depot (bbbbbbbb)", labelClash: { reported: "Depot", holder: "depot (aaaaaaaa)" } });
    expect(settleLabel({ install: PEER, ...healed! }, reported)).toBeNull();
  }
});

test("both sides of a link store the settled label and write nothing when it stands", () => {
  const files = ["peers", "grants"].map((name) => path.join(root, `links/${name}.json`));
  refreshPeerLabel(PEER, "Lighthouse");
  refreshGrantLabel(OTHER, "LIGHTHOUSE");
  expect(readPeers().peers[0]).toMatchObject({ label: "Lighthouse" });
  expect(readGrants().grants[0]).toMatchObject({ label: "LIGHTHOUSE (cccccccc)", labelClash: { reported: "LIGHTHOUSE", holder: "Lighthouse (bbbbbbbb)" } });
  const inodes = files.map((file) => fs.statSync(file).ino);
  refreshPeerLabel(PEER, "Lighthouse");
  refreshGrantLabel(OTHER, "LIGHTHOUSE");
  expect(files.map((file) => fs.statSync(file).ino)).toEqual(inodes);
  refreshGrantLabel(OTHER, "Mill");
  expect(readGrants().grants[0]!.label).toBe("Mill");
  expect(readGrants().grants[0]).not.toHaveProperty("labelClash");
});
